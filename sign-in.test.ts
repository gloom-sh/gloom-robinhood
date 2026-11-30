import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { BrokerInstanceConfig } from "gloomberb/types/config";
import { loadRobinhoodPortfolio, robinhoodBroker } from "./native";
import { RobinhoodSignInError, startOAuthCallback, type OAuthCallback } from "./sign-in";

/**
 * A local stand-in for Robinhood, shaped like the live endpoints: protected
 * resource and authorization server metadata at the MCP path, a registration
 * endpoint that hands out one public client whatever it is asked for, a token
 * endpoint that checks PKCE, and an MCP endpoint behind a bearer token.
 */
type Override = (request: Request) => Response | undefined | Promise<Response | undefined>;

function fakeRobinhood(overrides: { register?: Override; token?: Override; mcpAfterAuth?: Override } = {}) {
  const grants = new Map<string, { challenge: string; redirectUri: string }>();
  const registrations: Record<string, unknown>[] = [];
  const tokenRequests: { params: URLSearchParams; authorization: string | null }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request): Promise<Response> {
      const url = new URL(request.url);
      const mcp = `${base}/mcp/trading`;
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp/trading") {
        return Response.json({ resource: mcp, authorization_servers: [mcp], scopes_supported: ["internal"], bearer_methods_supported: ["header"] });
      }
      if (url.pathname === "/.well-known/oauth-authorization-server/mcp/trading") {
        return Response.json({
          issuer: mcp,
          authorization_endpoint: `${base}/oauth`,
          token_endpoint: `${base}/oauth2/token/`,
          registration_endpoint: `${base}/oauth/trading/register`,
          token_endpoint_auth_methods_supported: ["none"],
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          scopes_supported: ["internal"],
          authorization_response_iss_parameter_supported: true,
        });
      }
      if (url.pathname === "/oauth/trading/register" && request.method === "POST") {
        const body = await request.clone().json() as Record<string, unknown>;
        registrations.push(body);
        return await overrides.register?.(request) ?? Response.json({
          client_id: "public-client",
          client_name: "Robinhood Trading",
          redirect_uris: body.redirect_uris,
          token_endpoint_auth_method: "none",
        });
      }
      if (url.pathname === "/oauth2/token/" && request.method === "POST") {
        const params = new URLSearchParams(await request.clone().text());
        tokenRequests.push({ params, authorization: request.headers.get("authorization") });
        const overridden = await overrides.token?.(request);
        if (overridden) return overridden;
        const tokens = { access_token: "access-1", token_type: "Bearer", expires_in: 3600, refresh_token: "refresh-1", scope: "internal" };
        if (params.get("grant_type") === "refresh_token") return Response.json(tokens);
        const grant = grants.get(params.get("code") ?? "");
        const verifier = params.get("code_verifier") ?? "";
        const challenge = createHash("sha256").update(verifier).digest("base64url");
        if (!grant || grant.challenge !== challenge || grant.redirectUri !== params.get("redirect_uri")) {
          return Response.json({ error: "invalid_grant" }, { status: 401 });
        }
        return Response.json(tokens);
      }
      if (url.pathname === "/mcp/trading") {
        if (request.method !== "POST") return new Response("method not allowed", { status: 405, headers: { Allow: "POST" } });
        if (request.headers.get("authorization") !== "Bearer access-1") {
          return new Response("authentication required", {
            status: 401,
            headers: { "WWW-Authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp/trading"` },
          });
        }
        return await overrides.mcpAfterAuth?.(request) ?? answerMcp(await request.json() as JsonRpcMessage);
      }
      return new Response("404 page not found", { status: 404 });
    },
  });
  const base: string = `http://127.0.0.1:${server.port}`;
  const opened: URL[] = [];

  /** Plays the browser: Robinhood approves and sends it back to the callback, as `redirect` shapes it. */
  const browser = (redirect: (redirectUri: string, code: string, state: string) => string = (uri, code, state) =>
    `${uri}?code=${code}&state=${state}&iss=${encodeURIComponent(`${base}/mcp/trading`)}`) =>
    async (authorizeUrl: string) => {
      const url = new URL(authorizeUrl);
      opened.push(url);
      const code = `code-${opened.length}`;
      grants.set(code, { challenge: url.searchParams.get("code_challenge")!, redirectUri: url.searchParams.get("redirect_uri")! });
      // Like a real browser: the sign-in page comes back later, not inside `open`.
      setTimeout(() => {
        fetch(redirect(url.searchParams.get("redirect_uri")!, code, url.searchParams.get("state")!)).catch(() => {});
      }, 0);
    };

  return { base, mcpUrl: `${base}/mcp/trading`, registrations, tokenRequests, opened, browser, stop: () => server.stop(true) };
}

interface JsonRpcMessage { id?: number; method: string; params?: Record<string, any> }

function answerMcp(message: JsonRpcMessage): Response {
  if (message.id === undefined) return new Response(null, { status: 202 });
  const result = message.method === "initialize"
    ? { protocolVersion: message.params!.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake-robinhood", version: "0" } }
    : message.method === "tools/list"
      ? { tools: [
        { name: "get_accounts", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
        { name: "get_equity_positions", inputSchema: { type: "object", properties: { account_number: { type: "string" } } }, annotations: { readOnlyHint: true } },
      ] }
      : { content: [{ type: "text", text: JSON.stringify(message.params!.name === "get_accounts"
        ? { accounts: [{ account_number: "RH-1", account_type: "INDIVIDUAL" }] }
        : { positions: [{ account_number: message.params!.arguments.account_number, instrument: { symbol: "HOOD" }, quantity: "2", average_cost: "40", market_value: "100" }] }) }] };
  return Response.json({ jsonrpc: "2.0", id: message.id, result });
}

let instanceCount = 0;
function newInstance(config: Record<string, unknown> = {}): BrokerInstanceConfig {
  instanceCount += 1;
  return { id: `rh-${instanceCount}`, brokerType: "robinhood", label: "Robinhood", enabled: true, config: { connectionMode: "oauth", ...config } };
}

const stops: Array<() => unknown> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

function withFake(overrides?: Parameters<typeof fakeRobinhood>[0]) {
  const fake = fakeRobinhood(overrides);
  stops.push(fake.stop);
  return fake;
}

async function syncError(promise: Promise<unknown>): Promise<Error> {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(Error);
  return error as Error;
}

describe("Robinhood sign-in", () => {
  test("registers as a public client on localhost, signs in once, and later syncs on the saved token", async () => {
    const fake = withFake();
    const instance = newInstance();

    const snapshot = await loadRobinhoodPortfolio(instance, { mcpUrl: fake.mcpUrl, openBrowser: fake.browser() });

    expect(snapshot.positions).toEqual([expect.objectContaining({ accountId: "RH-1", ticker: "HOOD", shares: 2 })]);
    // Robinhood's metadata allows only `none`: a public client, bound by PKCE.
    expect(fake.registrations).toEqual([expect.objectContaining({ token_endpoint_auth_method: "none" })]);
    const redirectUri = (fake.registrations[0]!.redirect_uris as string[])[0]!;
    expect(redirectUri).toMatch(/^http:\/\/localhost:\d+\/callback$/);
    expect(fake.opened).toHaveLength(1);
    expect(fake.opened[0]!.searchParams.get("redirect_uri")).toBe(redirectUri);
    expect(fake.opened[0]!.searchParams.get("code_challenge_method")).toBe("S256");
    // No secret, in the body or as Basic auth.
    expect(fake.tokenRequests).toHaveLength(1);
    expect(fake.tokenRequests[0]!.params.get("client_id")).toBe("public-client");
    expect(fake.tokenRequests[0]!.params.has("client_secret")).toBe(false);
    expect(fake.tokenRequests[0]!.authorization).toBeNull();

    const saved = await robinhoodBroker.getPersistedConfigUpdate!(instance);
    const again = await loadRobinhoodPortfolio({ ...instance, config: { ...instance.config, ...saved } }, {
      mcpUrl: fake.mcpUrl,
      openBrowser: async () => { throw new Error("a saved token must not open the browser"); },
    });
    expect(again.accounts).toEqual([expect.objectContaining({ accountId: "RH-1" })]);
  });

  test("names registration and its HTTP status when Robinhood refuses to register the client", async () => {
    const fake = withFake({
      register: () => Response.json({ error: "invalid_client_metadata", error_description: "redirect_uris is not allowed" }, { status: 400 }),
    });

    const error = await syncError(loadRobinhoodPortfolio(newInstance(), { mcpUrl: fake.mcpUrl, openBrowser: fake.browser() }));

    expect(error.message).toContain(
      `Robinhood registration failed: HTTP 400 from ${new URL(fake.base).host}/oauth/trading/register (invalid_client_metadata: redirect_uris is not allowed).`,
    );
    expect(fake.opened).toHaveLength(0);
  });

  test("names the token exchange when the code cannot be redeemed", async () => {
    const fake = withFake({ token: () => new Response("404 page not found", { status: 404 }) });

    const error = await syncError(loadRobinhoodPortfolio(newInstance(), { mcpUrl: fake.mcpUrl, openBrowser: fake.browser() }));

    expect(error.message).toContain(
      `Robinhood token exchange failed: HTTP 404 from ${new URL(fake.base).host}/oauth2/token/ (404 page not found).`,
    );
  });

  test("names MCP connect when the endpoint answers 404 after a successful sign-in", async () => {
    const fake = withFake({ mcpAfterAuth: () => new Response("404 page not found", { status: 404 }) });

    const error = await syncError(loadRobinhoodPortfolio(newInstance(), { mcpUrl: fake.mcpUrl, openBrowser: fake.browser() }));

    expect(error.message).toContain(
      `Robinhood MCP connect failed: HTTP 404 from ${new URL(fake.base).host}/mcp/trading (404 page not found).`,
    );
    expect(fake.tokenRequests).toHaveLength(1);
  });

  test("reports a token the MCP endpoint turns away instead of opening a second sign-in", async () => {
    // The SDK answers the 401 by refreshing, and when that fails too, by
    // starting a new sign-in: the failure to report is the first one.
    const fake = withFake({
      mcpAfterAuth: () => new Response("JWT verification failed", { status: 401 }),
      token: async (request) => new URLSearchParams(await request.text()).get("grant_type") === "refresh_token"
        ? Response.json({ error: "invalid_grant" }, { status: 400 })
        : undefined,
    });

    const error = await syncError(loadRobinhoodPortfolio(newInstance(), { mcpUrl: fake.mcpUrl, openBrowser: fake.browser() }));

    expect(error.message).toContain(
      `Robinhood MCP connect failed: HTTP 401 from ${new URL(fake.base).host}/mcp/trading (JWT verification failed).`,
    );
    expect(fake.opened).toHaveLength(1);
  });

  test("still connects when Robinhood sends the browser back to a different path", async () => {
    const fake = withFake();
    const openBrowser = fake.browser((uri, code, state) => `${new URL(uri).origin}/callback/?code=${code}&state=${state}`);

    const snapshot = await loadRobinhoodPortfolio(newInstance(), { mcpUrl: fake.mcpUrl, openBrowser });

    expect(snapshot.accounts).toHaveLength(1);
  });
});

describe("sign-in callback", () => {
  const open: OAuthCallback[] = [];
  afterEach(async () => {
    for (const callback of open.splice(0)) await callback.close();
  });
  async function callback(state = "expected-state", timeoutMs?: number) {
    const started = await startOAuthCallback(state, { timeoutMs });
    open.push(started);
    return started;
  }
  const at = (started: OAuthCallback, path: string) => new URL(path, started.redirectUrl).toString();

  test("accepts the response on any path when it carries this sign-in's state", async () => {
    for (const path of ["/callback?", "/callback/?", "/?", "/oauth/callback?"]) {
      const started = await callback();
      const response = await fetch(at(started, `${path}code=abc&state=expected-state&iss=https%3A%2F%2Fagent.robinhood.com%2Fmcp%2Ftrading`));
      expect(response.status).toBe(200);
      expect(await started.waitForCode()).toBe("abc");
    }
  });

  test("keeps waiting through a request that is not a sign-in response", async () => {
    const started = await callback();

    expect((await fetch(at(started, "/favicon.ico"))).status).toBe(404);
    await fetch(at(started, "/callback?code=abc&state=expected-state"));

    expect(await started.waitForCode()).toBe("abc");
  });

  test("refuses a response carrying another state, at the callback step", async () => {
    const started = await callback();

    expect((await fetch(at(started, "/callback?code=abc&state=forged"))).status).toBe(400);

    const error = await started.waitForCode().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RobinhoodSignInError);
    expect(error).toMatchObject({ step: "callback" });
  });

  test("reports a refusal in Robinhood's page at the browser sign-in step", async () => {
    const started = await callback();

    await fetch(at(started, "/callback?error=access_denied&error_description=User%20declined&state=expected-state"));

    const error = await started.waitForCode().catch((caught: unknown) => caught);
    expect(error).toMatchObject({ step: "browser sign-in", message: "Robinhood browser sign-in failed: Robinhood returned access_denied: User declined." });
  });

  test("gives up at the browser sign-in step when nothing comes back", async () => {
    const started = await callback("expected-state", 20);

    const error = await started.waitForCode().catch((caught: unknown) => caught);

    expect(error).toMatchObject({ step: "browser sign-in" });
    expect((error as Error).message).toContain("no sign-in response reached Gloom");
  });
});
