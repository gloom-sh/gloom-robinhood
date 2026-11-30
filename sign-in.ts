import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { OAuthError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";

/**
 * The steps of connecting to Robinhood, in the order they run. Every failure
 * names the one it stopped at, so "it 404s" becomes "token exchange failed:
 * HTTP 404 from api.robinhood.com/oauth2/token/".
 */
export type SignInStep =
  | "discovery"
  | "registration"
  | "browser sign-in"
  | "callback"
  | "token exchange"
  | "token refresh"
  | "MCP connect";

export interface SignInFailureDetail {
  /** HTTP status Robinhood answered with, when the step was an HTTP exchange that got an answer. */
  status?: number;
  /** Host and path of the endpoint, without query: never carries a code or token. */
  endpoint?: string;
  detail?: string;
}

/**
 * Robinhood asked for a fresh sign-in right after issuing a token in the same
 * sync. Opening a second browser tab would only hide why; the failure before
 * it (usually the MCP endpoint refusing the new token) is reported instead.
 */
export class RepeatedSignInError extends Error {
  constructor() {
    super("Robinhood asked to sign in again right after issuing a token");
    this.name = "RepeatedSignInError";
  }
}

export class RobinhoodSignInError extends Error {
  readonly step: SignInStep;
  readonly status?: number;
  readonly endpoint?: string;

  constructor(step: SignInStep, { status, endpoint, detail }: SignInFailureDetail) {
    super(formatFailure(step, { status, endpoint, detail }));
    this.name = "RobinhoodSignInError";
    this.step = step;
    this.status = status;
    this.endpoint = endpoint;
  }
}

function formatFailure(step: SignInStep, { status, endpoint, detail }: SignInFailureDetail): string {
  const note = detail ? ` (${detail})` : "";
  const what = status !== undefined
    ? `HTTP ${status}${endpoint ? ` from ${endpoint}` : ""}${note}`
    : endpoint
      ? `could not reach ${endpoint}${note}`
      : detail || "no further detail";
  return `Robinhood ${step} failed: ${what.replace(/[.\s]+$/, "")}.`;
}

/** One line of what went wrong, short enough for a status line. */
export function describeError(error: unknown): string {
  const text = error instanceof OAuthError
    ? error.message ? `${error.errorCode}: ${error.message}` : error.errorCode
    : error instanceof Error ? error.message : String(error);
  return clip(text);
}

function clip(text: string, max = 240): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length > max ? `${compact.slice(0, max - 1)}…` : compact;
}

/** The step an HTTP request belongs to, or null for one that is not part of signing in. */
export function classifyRequest(url: URL, init: RequestInit | undefined, mcpUrl: URL): SignInStep | null {
  const method = (init?.method ?? "GET").toUpperCase();
  if (url.origin === mcpUrl.origin && url.pathname === mcpUrl.pathname) {
    // GET is the optional server-to-client stream; Robinhood answers 405 and
    // the SDK carries on, so it never decides whether connecting worked.
    return method === "POST" ? "MCP connect" : null;
  }
  if (url.pathname.includes("/.well-known/")) return "discovery";
  const body = init?.body;
  const form = body instanceof URLSearchParams ? body : typeof body === "string" ? new URLSearchParams(body) : null;
  const grant = form?.get("grant_type");
  if (grant === "refresh_token") return "token refresh";
  if (grant) return "token exchange";
  return method === "POST" ? "registration" : "discovery";
}

interface Exchange {
  step: SignInStep;
  endpoint: string;
  /** Undefined when the request never got an answer. */
  status?: number;
  detail?: string;
}

async function responseDetail(response: Response): Promise<string> {
  const text = await response.clone().text().catch(() => "");
  try {
    const body = JSON.parse(text) as { error?: unknown; error_description?: unknown };
    if (typeof body.error === "string") {
      return clip(typeof body.error_description === "string" && body.error_description
        ? `${body.error}: ${body.error_description}`
        : body.error);
    }
    // A JSON-RPC error from the MCP endpoint.
    const rpc = body.error as { message?: unknown } | undefined;
    if (rpc && typeof rpc.message === "string") return clip(rpc.message);
  } catch {
    // Not JSON: the raw body is the best description there is.
  }
  return clip(text) || response.statusText;
}

/**
 * Wraps the fetch the MCP SDK uses for discovery, registration, the token
 * calls and MCP itself, and remembers which step each request belonged to and
 * what it answered. The SDK runs several of those steps inside one call and
 * its errors rarely say which; this is what lets a failure name its step and
 * its HTTP status.
 */
export class SignInTrace {
  private last?: Exchange;
  private firstFailure?: Exchange;
  private lastFailure?: Exchange;
  private challengeExpected = true;
  /** Errors fetch itself threw (refused connection, DNS), which the SDK passes on as they are. */
  private readonly unanswered = new WeakSet<object>();
  private readonly mcpUrl: URL;
  private readonly baseFetch: FetchLike;

  constructor(mcpUrl: URL, baseFetch: FetchLike = fetch) {
    this.mcpUrl = mcpUrl;
    this.baseFetch = baseFetch;
  }

  /**
   * Starts a new phase; nothing recorded before it is blamed for what fails
   * after. `challengeExpected: false` once a token has been issued: a 401 from
   * the MCP endpoint is then the failure, not the start of signing in.
   */
  begin({ challengeExpected = true }: { challengeExpected?: boolean } = {}): void {
    this.last = undefined;
    this.firstFailure = undefined;
    this.lastFailure = undefined;
    this.challengeExpected = challengeExpected;
  }

  readonly fetch: FetchLike = async (input, init) => {
    const url = new URL(String(input));
    const step = classifyRequest(url, init, this.mcpUrl);
    const endpoint = `${url.host}${url.pathname}`;
    let response: Response;
    try {
      response = await this.baseFetch(input, init);
    } catch (error) {
      if (error && typeof error === "object") this.unanswered.add(error);
      if (step) this.record({ step, endpoint, detail: describeError(error) }, true);
      throw error;
    }
    if (step) {
      const failed = response.status >= 400;
      this.record({
        step,
        endpoint,
        status: response.status,
        detail: failed ? await responseDetail(response) : undefined,
      }, failed && !this.isExpected(step, response.status));
    }
    return response;
  };

  /** Whether `error` is one a request made through this trace threw. */
  threw(error: unknown): boolean {
    return !!error && typeof error === "object" && this.unanswered.has(error);
  }

  private record(exchange: Exchange, failure: boolean): void {
    this.last = exchange;
    if (!failure) return;
    this.firstFailure ??= exchange;
    this.lastFailure = exchange;
  }

  /**
   * Answers the SDK expects and recovers from on its own: discovery tries
   * several well-known paths and a 404 only means "try the next", and before
   * sign-in the MCP endpoint's 401 is the challenge that starts it.
   */
  private isExpected(step: SignInStep, status: number): boolean {
    return step === "discovery" || (this.challengeExpected && step === "MCP connect" && status === 401);
  }

  /**
   * The error to show for `error`, thrown during the current phase: the step
   * and status of the exchange it came from, or `fallback` when the phase made
   * no request at all.
   */
  describe(error: unknown, fallback: SignInStep): RobinhoodSignInError {
    if (error instanceof RobinhoodSignInError) return error;
    const last = this.last;
    // The SDK throws right after the exchange that failed, except when it
    // recovers first (an invalid client is forgotten and discovery runs again
    // before the real error surfaces), so a failure earlier in the phase wins
    // over a later success.
    const lastAnswered = last?.status !== undefined && last.status < 300;
    const source = error instanceof RepeatedSignInError
      ? this.firstFailure ?? last
      : last && !lastAnswered ? last : this.lastFailure ?? last;
    if (!source) return new RobinhoodSignInError(fallback, { detail: describeError(error) });
    return new RobinhoodSignInError(source.step, {
      status: source.status,
      endpoint: source.endpoint,
      detail: source.detail ?? describeError(error),
    });
  }
}

export interface OAuthCallback {
  /** Where Robinhood sends the browser back to. */
  redirectUrl: string;
  /** The authorization code, once Robinhood sends one; starts the timeout on the first call. */
  waitForCode(): Promise<string>;
  close(): Promise<void>;
}

export interface OAuthCallbackOptions {
  timeoutMs?: number;
}

const DEFAULT_CALLBACK_TIMEOUT_MS = 5 * 60_000;

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    // A browser holds its connection open; without this, close() waits for it.
    (server as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
    server.close(() => resolve());
  });
}

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(port, host, () => {
      server.off("error", onError);
      resolve();
    });
  });
}

/**
 * Listens on one port on both loopback addresses. The redirect names
 * `localhost`, which a browser may resolve to either, and a port that only one
 * of them holds could hand the other to whatever else is listening there.
 */
async function listenOnLoopback(handler: (request: IncomingMessage, response: ServerResponse) => void): Promise<{
  port: number;
  servers: Server[];
}> {
  for (let attempt = 0; ; attempt += 1) {
    const ipv4 = createServer(handler);
    await listen(ipv4, 0, "127.0.0.1");
    const port = (ipv4.address() as AddressInfo).port;
    const ipv6 = createServer(handler);
    try {
      await listen(ipv6, port, "::1");
      return { port, servers: [ipv4, ipv6] };
    } catch (error) {
      if ((error as { code?: unknown }).code === "EADDRINUSE" && attempt < 4) {
        await closeServer(ipv4);
        continue;
      }
      // No IPv6 loopback on this machine: browsers then reach 127.0.0.1.
      return { port, servers: [ipv4] };
    }
  }
}

function minutes(ms: number): string {
  const value = Math.round(ms / 60_000);
  return value >= 1 ? `${value} minute${value === 1 ? "" : "s"}` : `${Math.max(1, Math.round(ms / 1000))} seconds`;
}

/**
 * The local page Robinhood sends the browser back to after sign-in.
 *
 * The response is accepted on any path. Robinhood builds the redirect itself,
 * and a trailing slash or a rewritten path must not turn a finished sign-in
 * into a "Not found" page while Gloom waits for a callback that already came.
 * The random `state` is what ties a response to this sign-in, not the path.
 * An `iss` parameter is accepted and not compared: this client only ever talks
 * to Robinhood's one authorization server, and the code is bound to it by
 * PKCE, so there is no second server to mix it up with.
 */
export async function startOAuthCallback(expectedState: string, options: OAuthCallbackOptions = {}): Promise<OAuthCallback> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_CALLBACK_TIMEOUT_MS;
  let resolveCode!: (code: string) => void;
  let rejectCode!: (error: Error) => void;
  const code = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });
  // A response can be refused before anyone waits (a sync that never needed
  // the browser); that must not surface as an unhandled rejection.
  code.catch(() => {});
  let settled = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const finish = (action: () => void) => {
    if (settled) return;
    settled = true;
    clearTimeout(timeout);
    action();
  };
  const fail = (step: SignInStep, detail: string) => finish(() => rejectCode(new RobinhoodSignInError(step, { detail })));

  const handler = (request: IncomingMessage, response: ServerResponse) => {
    const reply = (status: number, text: string) => {
      response.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", Connection: "close" });
      response.end(text);
    };
    const params = new URL(request.url ?? "/", "http://localhost").searchParams;
    if (!params.has("code") && !params.has("error") && !params.has("state")) {
      // The browser asking for a favicon, or someone opening the address by
      // hand: not a sign-in response, so the sign-in keeps waiting.
      reply(404, "This address only receives the Robinhood sign-in response for Gloom. Return to Gloom.");
      return;
    }
    if (settled) {
      reply(409, "This Robinhood sign-in has already finished. Return to Gloom.");
      return;
    }
    const error = params.get("error");
    if (error) {
      const description = params.get("error_description");
      reply(400, `Robinhood sign-in did not complete (${error}). Return to Gloom for details.`);
      fail("browser sign-in", `Robinhood returned ${clip(error, 80)}${description ? `: ${clip(description, 160)}` : ""}`);
      return;
    }
    if (params.get("state") !== expectedState) {
      reply(400, "Gloom could not verify this Robinhood sign-in. Return to Gloom and try again.");
      fail("callback", "the sign-in response did not carry the state Gloom sent, so it was refused");
      return;
    }
    const authorizationCode = params.get("code");
    if (!authorizationCode) {
      reply(400, "Robinhood sent no authorization code. Return to Gloom and try again.");
      fail("callback", "the sign-in response carried no authorization code");
      return;
    }
    // Honest about what is known here: the code arrived, but Gloom has not
    // exchanged it or reached the MCP server yet, and either can still fail.
    reply(200, "Robinhood sign-in received. Return to Gloom, which finishes connecting; you can close this tab.");
    finish(() => resolveCode(authorizationCode));
  };

  const { port, servers } = await listenOnLoopback(handler);
  return {
    redirectUrl: `http://localhost:${port}/callback`,
    waitForCode() {
      if (!settled && timeout === undefined) {
        timeout = setTimeout(() => fail(
          "browser sign-in",
          `no sign-in response reached Gloom within ${minutes(timeoutMs)}`,
        ), timeoutMs);
      }
      return code;
    },
    async close() {
      clearTimeout(timeout);
      await Promise.all(servers.map(closeServer));
    },
  };
}
