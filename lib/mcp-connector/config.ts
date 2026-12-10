/**
 * Server only. When the chat-app connector (#1378) is served, and the rules
 * for the addresses a chat app may send a person back to.
 *
 * Devnet serves it once `MCP_WRAP_SECRET` is set. Mainnet also needs
 * `MCP_CONNECTOR=open`, set by the owner after the devnet proof runs; until
 * then every connector route on a mainnet build refuses (scenario S9).
 */

import type { BudgetNetwork } from "@/lib/budget/store";

export type ConnectorConfig = { serverSecret: Buffer };

export type ConnectorProblem = { code: "connector_not_configured" | "connector_not_open"; message: string };

/** `MCP_WRAP_SECRET`: 32 or more random bytes, as base64 or hex. */
export function readServerSecret(env: Record<string, string | undefined>): Buffer | undefined {
  const raw = env.MCP_WRAP_SECRET?.trim();
  if (!raw) return undefined;
  const bytes = /^[0-9a-fA-F]+$/.test(raw) && raw.length % 2 === 0 ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  return bytes.length >= 32 ? bytes : undefined;
}

export function connectorConfig(env: Record<string, string | undefined>, network: BudgetNetwork): { ok: true; config: ConnectorConfig } | { ok: false; problem: ConnectorProblem } {
  if (network === "solana-mainnet-beta" && env.MCP_CONNECTOR?.trim() !== "open") {
    return { ok: false, problem: { code: "connector_not_open", message: "The chat-app connector is not open on mainnet yet." } };
  }
  const serverSecret = readServerSecret(env);
  if (!serverSecret) return { ok: false, problem: { code: "connector_not_configured", message: "The chat-app connector is not set up on this server yet." } };
  return { ok: true, config: { serverSecret } };
}

/**
 * The hosted chat apps' OAuth callbacks, matched exactly. Claude (web,
 * desktop, mobile, Cowork) uses one callback; ChatGPT uses its connector
 * platform's. Grok Bot's callbacks come from public reports, not a vendor
 * page (#1378): its web connector, its agents and its desktop app's
 * private-use scheme (RFC 8252 §7.1; PKCE is required on every sign-in).
 * `MCP_EXTRA_REDIRECT_URIS` (comma separated, https only) adds more without
 * a release, for an app whose callback is not known yet; a refused callback
 * is logged by the registration route so it can be added.
 */
export const HOSTED_REDIRECT_URIS: readonly string[] = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
  "https://chatgpt.com/connector_platform_oauth_redirect",
  "https://grok.com/connectors-oauth-exchange-code/",
  "https://www.cursor.com/agents/mcp/oauth/callback",
  "cursor://anysphere.cursor-mcp/oauth/callback",
];

/**
 * A callback safe to write to the server log when it is refused: scheme,
 * host and path only (no query, no user info), capped. Callbacks are public
 * addresses, never secrets.
 */
export function redirectForLog(uri: unknown): string {
  if (typeof uri !== "string") return "(not a string)";
  try {
    const url = new URL(uri);
    return `${url.protocol}//${url.host}${url.pathname}`.slice(0, 200);
  } catch {
    return "(not a URL)";
  }
}

export function allowedRedirectUris(env: Record<string, string | undefined>): string[] {
  const extra = (env.MCP_EXTRA_REDIRECT_URIS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => {
      try {
        const url = new URL(s);
        return url.protocol === "https:" && !url.username && !url.password && !url.hash;
      } catch {
        return false;
      }
    });
  return [...HOSTED_REDIRECT_URIS, ...extra];
}

/**
 * Whether a chat app may name this redirect: one of the hosted callbacks, or a
 * loopback address on any port (`http://localhost` or `http://127.0.0.1`, as
 * Claude Code and other command-line clients use, RFC 8252).
 */
export function redirectAllowed(uri: string, env: Record<string, string | undefined>): boolean {
  if (allowedRedirectUris(env).includes(uri)) return true;
  return isLoopback(uri);
}

export function isLoopback(uri: string): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  return url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]") && !url.username && !url.password && !url.hash;
}

/**
 * Whether a redirect at authorize time matches one the client registered.
 * Exact, except that a loopback address matches on any port (RFC 8252 §7.3).
 */
export function redirectMatches(requested: string, registered: readonly string[]): boolean {
  if (registered.includes(requested)) return true;
  if (!isLoopback(requested)) return false;
  const want = new URL(requested);
  return registered.some((r) => {
    if (!isLoopback(r)) return false;
    const have = new URL(r);
    return have.hostname === want.hostname && have.pathname === want.pathname && have.search === want.search;
  });
}

/** The connector's public origin: `MCP_CONNECTOR_ORIGIN` when set (an https origin), else the request's. */
export function connectorOrigin(requestUrl: string, env: Record<string, string | undefined>): string {
  const set = env.MCP_CONNECTOR_ORIGIN?.trim();
  if (set) {
    try {
      const url = new URL(set);
      if (url.protocol === "https:" && (url.pathname === "/" || url.pathname === "")) return url.origin;
    } catch {
      /* fall through */
    }
  }
  return new URL(requestUrl).origin;
}

/** Lifetimes. */
export const AUTH_CODE_TTL_SECONDS = 60;
export const ACCESS_TOKEN_TTL_SECONDS = 3_600;
/** A connection lasts at most this long, even while its Budget stays open. */
export const CONNECTION_MAX_SECONDS = 30 * 24 * 3_600;
/** The connect form is good for this long after the page showed it. */
export const FORM_TTL_SECONDS = 15 * 60;
/** Connections one Budget may have that are not revoked. */
export const MAX_CONNECTIONS_PER_BUDGET = 10;
