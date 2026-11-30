import { randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  UnauthorizedError,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { OAuthError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { BrokerAdapter, BrokerConnectionStatus } from "gloomberb/types/broker";
import type { BrokerInstanceConfig } from "gloomberb/types/config";
import { normalizeRobinhoodSnapshot, type BrokerPortfolioSnapshot } from "./normalize";
import {
  RepeatedSignInError,
  RobinhoodSignInError,
  SignInTrace,
  describeError,
  startOAuthCallback,
  type OAuthCallback,
} from "./sign-in";

const ROBINHOOD_MCP_URL = "https://agent.robinhood.com/mcp/trading";
export const ROBINHOOD_POSITION_TOOLS = Object.freeze(["get_accounts", "get_equity_positions"]);

interface ListedRobinhoodTool {
  name: string;
  inputSchema?: unknown;
  annotations?: { readOnlyHint?: boolean };
}

export function requireRobinhoodPositionTools(tools: ListedRobinhoodTool[]): Map<string, ListedRobinhoodTool> {
  const available = new Map(tools.map((tool) => [tool.name, tool]));
  for (const toolName of ROBINHOOD_POSITION_TOOLS) {
    const tool = available.get(toolName);
    if (!tool || tool.annotations?.readOnlyHint === false) {
      throw new Error(`Robinhood did not expose the read-only ${toolName} tool.`);
    }
  }
  return new Map(ROBINHOOD_POSITION_TOOLS.map((toolName) => [toolName, available.get(toolName)!]));
}

interface RobinhoodOAuthData {
  clientInformation?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  codeVerifier?: string;
  discoveryState?: OAuthDiscoveryState;
}

const pendingOAuth = new Map<string, RobinhoodOAuthData>();
const statuses = new Map<string, BrokerConnectionStatus>();
const statusListeners = new Map<string, Set<() => void>>();

function setStatus(instanceId: string, state: BrokerConnectionStatus["state"], message?: string): void {
  statuses.set(instanceId, { state, message, mode: "oauth", updatedAt: Date.now() });
  for (const listener of statusListeners.get(instanceId) ?? []) listener();
}

function cloneOAuth(value: unknown): RobinhoodOAuthData {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return structuredClone(value) as RobinhoodOAuthData;
}

async function openExternal(url: string): Promise<void> {
  const command = process.platform === "darwin"
    ? ["open", url]
    : process.platform === "win32"
      ? ["cmd", "/c", "start", "", url]
      : ["xdg-open", url];
  const processHandle = Bun.spawn(command, { stdout: "ignore", stderr: "ignore" });
  const exitCode = await processHandle.exited;
  if (exitCode !== 0) throw new Error(`${command[0]} exited with code ${exitCode}`);
}

/**
 * What Gloom registers as. Robinhood's metadata lists `none` as the only
 * token endpoint auth method: this is a public client, and PKCE is what binds
 * the code to it. Asking for `client_secret_post` was a request the server
 * cannot honour.
 */
export function robinhoodClientMetadata(redirectUrl: string): OAuthClientMetadata {
  return {
    client_name: "Gloom Robinhood Position Sync",
    redirect_uris: [redirectUrl],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}

class RobinhoodOAuthProvider implements OAuthClientProvider {
  /** Set once the sign-in page has been opened in this sync. */
  browserOpened = false;
  /** Cleared once Robinhood has issued a token in this sync; see RepeatedSignInError. */
  allowBrowser = true;

  constructor(
    readonly redirectUrl: string,
    private readonly oauth: RobinhoodOAuthData,
    private readonly oauthState: string,
    private readonly openBrowser: (url: string) => Promise<void>,
  ) {}

  get clientMetadata() {
    return robinhoodClientMetadata(this.redirectUrl);
  }

  state() { return this.oauthState; }
  clientInformation() { return this.oauth.clientInformation; }
  saveClientInformation(value: OAuthClientInformationMixed) { this.oauth.clientInformation = value; }
  tokens() { return this.oauth.tokens; }
  saveTokens(value: OAuthTokens) { this.oauth.tokens = value; }
  async redirectToAuthorization(url: URL) {
    if (!this.allowBrowser) throw new RepeatedSignInError();
    this.browserOpened = true;
    try {
      await this.openBrowser(url.toString());
    } catch (error) {
      throw new RobinhoodSignInError("browser sign-in", {
        detail: `Gloom could not open the sign-in page in your browser: ${describeError(error)}`,
      });
    }
  }
  saveCodeVerifier(value: string) { this.oauth.codeVerifier = value; }
  codeVerifier() {
    if (!this.oauth.codeVerifier) throw new Error("The Robinhood OAuth verifier is missing.");
    return this.oauth.codeVerifier;
  }
  saveDiscoveryState(value: OAuthDiscoveryState) { this.oauth.discoveryState = value; }
  discoveryState() { return this.oauth.discoveryState; }
  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery") {
    if (scope === "all" || scope === "client") delete this.oauth.clientInformation;
    if (scope === "all" || scope === "tokens") delete this.oauth.tokens;
    if (scope === "all" || scope === "verifier") delete this.oauth.codeVerifier;
    if (scope === "all" || scope === "discovery") delete this.oauth.discoveryState;
  }
}

interface McpConnection {
  client: Client;
  transport: StreamableHTTPClientTransport;
}

/**
 * Connects, signing in first when Robinhood asks for it. Each phase starts a
 * fresh trace, so a failure is pinned to the step that produced it: the first
 * connect covers discovery, registration and opening the browser; then the
 * callback; then the token exchange; then the connect with the new token.
 */
async function connectMcp(
  mcpUrl: URL,
  provider: RobinhoodOAuthProvider,
  callback: OAuthCallback,
  trace: SignInTrace,
): Promise<McpConnection> {
  const open = (): McpConnection => ({
    transport: new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider, fetch: trace.fetch }),
    client: new Client({ name: "gloom-robinhood-sync", version: "1.0.0" }, { capabilities: {} }),
  });

  trace.begin();
  const first = open();
  try {
    await first.client.connect(first.transport);
    return first;
  } catch (error) {
    await first.client.close().catch(() => {});
    // UnauthorizedError after opening the browser is the SDK saying "now
    // finish signing in"; anything else is a failure of its own.
    if (!(error instanceof UnauthorizedError) || !provider.browserOpened) throw trace.describe(error, "MCP connect");
  }

  const authorizationCode = await callback.waitForCode();

  trace.begin();
  try {
    await first.transport.finishAuth(authorizationCode);
  } catch (error) {
    throw trace.describe(error, "token exchange");
  }
  provider.allowBrowser = false;

  trace.begin({ challengeExpected: false });
  const second = open();
  try {
    await second.client.connect(second.transport);
    return second;
  } catch (error) {
    await second.client.close().catch(() => {});
    throw trace.describe(error, "MCP connect");
  }
}

/** Errors from the connection itself, as opposed to what Robinhood's tools answered. */
function isConnectionFailure(error: unknown, trace: SignInTrace): boolean {
  return error instanceof StreamableHTTPError
    || error instanceof OAuthError
    || error instanceof UnauthorizedError
    || trace.threw(error);
}

function toolPayload(result: unknown): unknown {
  const value = result as {
    isError?: boolean;
    content?: Array<{ type?: string; text?: string }>;
    structuredContent?: unknown;
  };
  const text = value.content
    ?.filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n")
    .trim();
  if (value.isError) throw new Error(text || "Robinhood returned an error.");
  if (!text) return value.structuredContent ?? result;
  const cleaned = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    return JSON.parse(cleaned);
  } catch {
    throw new Error("Robinhood returned an invalid tool response.");
  }
}

function accountIds(payload: unknown): string[] {
  const ids = new Set<string>();
  const visit = (value: unknown) => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    const item = value as Record<string, unknown>;
    for (const key of ["accountId", "account_id", "accountNumber", "account_number"]) {
      if (typeof item[key] === "string" && item[key]) ids.add(item[key]);
    }
    for (const child of Object.values(item)) visit(child);
  };
  visit(payload);
  return [...ids];
}

function positionArguments(inputSchema: unknown, accountId: string): Record<string, string> {
  if (!inputSchema || typeof inputSchema !== "object") return {};
  const properties = (inputSchema as { properties?: unknown }).properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return {};
  const accountKey = Object.keys(properties).find((key) => /account/i.test(key));
  return accountKey ? { [accountKey]: accountId } : {};
}

export interface RobinhoodSyncOptions {
  /** The Robinhood Trading MCP endpoint; replaced in tests by a local stand-in. */
  mcpUrl?: string;
  /** Opens the sign-in page; the system browser unless replaced. */
  openBrowser?: (url: string) => Promise<void>;
  /** How long to wait for the browser to come back after sign-in. */
  callbackTimeoutMs?: number;
}

export async function loadRobinhoodPortfolio(
  instance: BrokerInstanceConfig,
  options: RobinhoodSyncOptions = {},
): Promise<BrokerPortfolioSnapshot> {
  setStatus(instance.id, "connecting", "Waiting for Robinhood");
  const mcpUrl = new URL(options.mcpUrl ?? ROBINHOOD_MCP_URL);
  const oauth = cloneOAuth(pendingOAuth.get(instance.id) ?? instance.config.oauth);
  const oauthState = randomBytes(24).toString("hex");
  const callback = await startOAuthCallback(oauthState, { timeoutMs: options.callbackTimeoutMs });
  const provider = new RobinhoodOAuthProvider(callback.redirectUrl, oauth, oauthState, options.openBrowser ?? openExternal);
  const trace = new SignInTrace(mcpUrl);
  let connection: McpConnection | null = null;
  try {
    connection = await connectMcp(mcpUrl, provider, callback, trace);
    const listed = await connection.client.listTools();
    pendingOAuth.set(instance.id, oauth);
    const tools = requireRobinhoodPositionTools(listed.tools);
    const accountsPayload = toolPayload(await connection.client.callTool({ name: "get_accounts", arguments: {} }));
    const ids = accountIds(accountsPayload);
    const positionTool = tools.get("get_equity_positions")!;
    const positionPayloads = ids.length > 0
      ? await Promise.all(ids.map((accountId) => connection!.client.callTool({
        name: "get_equity_positions",
        arguments: positionArguments(positionTool.inputSchema, accountId),
      }).then(toolPayload)))
      : [toolPayload(await connection.client.callTool({ name: "get_equity_positions", arguments: {} }))];
    const snapshot = normalizeRobinhoodSnapshot(accountsPayload, positionPayloads);
    setStatus(instance.id, "connected", "Read-only OAuth connection");
    return snapshot;
  } catch (caught) {
    const error = isConnectionFailure(caught, trace) ? trace.describe(caught, "MCP connect") : caught;
    const message = error instanceof Error ? error.message : "Robinhood sync failed.";
    setStatus(instance.id, "error", message);
    throw new Error(`Gloom could not sync Robinhood. ${message}`, { cause: error });
  } finally {
    await connection?.client.close().catch(() => {});
    await callback.close();
  }
}

export const robinhoodBroker: BrokerAdapter = {
  id: "robinhood",
  name: "Robinhood",
  configSchema: [{
    key: "connectionMode",
    label: "Connection",
    type: "select",
    required: true,
    defaultValue: "oauth",
    options: [{
      label: "Robinhood sign-in (read-only sync)",
      value: "oauth",
      description: "Gloom opens Robinhood in your browser.",
    }],
  }],

  async validate(instance) {
    return instance.config.connectionMode === "oauth";
  },

  async importPositions(instance) {
    return (await loadRobinhoodPortfolio(instance)).positions;
  },

  async importPortfolioSnapshot(instance) {
    return loadRobinhoodPortfolio(instance);
  },

  async listAccounts(instance) {
    return (await loadRobinhoodPortfolio(instance)).accounts;
  },

  async connect(instance) {
    await loadRobinhoodPortfolio(instance);
  },

  async disconnect(instance) {
    pendingOAuth.delete(instance.id);
    setStatus(instance.id, "disconnected");
  },

  getStatus(instance) {
    return statuses.get(instance.id) ?? {
      state: instance.config.oauth ? "connected" : "disconnected",
      message: instance.config.oauth ? "Read-only OAuth connection" : "Sign in during the first sync",
      mode: "oauth",
      updatedAt: 0,
    };
  },

  subscribeStatus(instance, listener) {
    const listeners = statusListeners.get(instance.id) ?? new Set();
    listeners.add(listener);
    statusListeners.set(instance.id, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) statusListeners.delete(instance.id);
    };
  },

  getPersistedConfigUpdate(instance) {
    const oauth = pendingOAuth.get(instance.id);
    if (!oauth) return null;
    pendingOAuth.delete(instance.id);
    return { connectionMode: "oauth", oauth };
  },

  toConfigValues() {
    return { connectionMode: "oauth" };
  },

  fromConfigValues(_values, previous) {
    return {
      connectionMode: "oauth",
      ...(previous?.config.oauth ? { oauth: previous.config.oauth } : {}),
    };
  },
};
