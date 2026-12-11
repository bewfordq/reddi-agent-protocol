import "server-only";

/**
 * Server only. The connector's wiring for this build's network (#1378): its
 * config, its store, the custody store it checks keys against, its origin,
 * and the durable rate limit its OAuth routes share.
 */

import { BUDGET_NETWORK, budgetStore } from "@/lib/budget/runtime";
import { budgetRateLimited, supabaseCounter } from "@/lib/budget/rate-limit";
import { rateLimited, tryError } from "@/lib/try/http";
import { connectorConfig, connectorOrigin } from "./config";
import type { OAuthDeps } from "./oauth";
import type { BudgetCustodyStore } from "@/lib/budget/store";
import { connectorStore } from "./store";

const counter = supabaseCounter(BUDGET_NETWORK);

/** The connector's MCP address on this origin. */
export const MCP_PATH = "/api/mcp";

export type ConnectorRuntime = Omit<OAuthDeps, "custody"> & { custody: BudgetCustodyStore; origin: string; resource: string };

/** The connector's dependencies, or the response to send when it is not served here. */
export function connectorRuntime(request: Request): { ok: true; deps: ConnectorRuntime } | { ok: false; response: Response } {
  return connectorRuntimeAt(request.url);
}

/** The same, for a page that knows its own address rather than a request. */
export function connectorRuntimeAt(requestUrl: string): { ok: true; deps: ConnectorRuntime } | { ok: false; response: Response } {
  const config = connectorConfig(process.env, BUDGET_NETWORK);
  if (!config.ok) return { ok: false, response: tryError(config.problem.code === "connector_not_open" ? 404 : 503, config.problem.code, config.problem.message) };
  const store = connectorStore(process.env, BUDGET_NETWORK);
  const custody = budgetStore();
  if (!store || !custody) return { ok: false, response: tryError(503, "connector_not_configured", "The chat-app connector is not set up on this server yet.") };
  const origin = connectorOrigin(requestUrl, process.env);
  return { ok: true, deps: { store, custody, serverSecret: config.config.serverSecret, network: BUDGET_NETWORK, issuer: origin, origin, resource: `${origin}${MCP_PATH}` } };
}

/**
 * The OAuth routes' limits. `form`: the connect and disconnect forms, sent by
 * a person's browser, limited per address (in memory, then durably).
 * `server`: registration, token and revoke, sent by chat apps' servers that
 * share addresses among all their users, so only a global ceiling.
 */
export async function connectLimited(request: Request, kind: "form" | "server"): Promise<Response | undefined> {
  if (kind === "server") return budgetRateLimited(request, "connect_server", { network: BUDGET_NETWORK, counter });
  const quick = rateLimited(request, "start");
  if (quick) return quick;
  return budgetRateLimited(request, "connect", { network: BUDGET_NETWORK, counter });
}

/** Form fields or JSON body as a flat map of strings, at most `maxBytes`. */
export async function readFields(request: Request, maxBytes = 8192): Promise<Record<string, string> | undefined> {
  let text: string;
  try {
    text = await request.text();
  } catch {
    return undefined;
  }
  if (Buffer.byteLength(text, "utf8") > maxBytes) return undefined;
  const type = request.headers.get("content-type") ?? "";
  if (type.includes("application/json")) {
    try {
      const value = JSON.parse(text) as unknown;
      if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(value)) if (typeof v === "string") out[k] = v;
      return out;
    } catch {
      return undefined;
    }
  }
  return Object.fromEntries(new URLSearchParams(text));
}

/** Discovery documents (RFC 9728 and RFC 8414). */
export function protectedResourceMetadata(deps: Pick<ConnectorRuntime, "origin" | "resource">) {
  return {
    resource: deps.resource,
    authorization_servers: [deps.origin],
    scopes_supported: ["budget"],
    bearer_methods_supported: ["header"],
    resource_name: "Reddi Agent Protocol Budget",
    resource_documentation: `${deps.origin}/budget`,
  };
}

export function authorizationServerMetadata(deps: Pick<ConnectorRuntime, "origin">) {
  return {
    issuer: deps.origin,
    authorization_endpoint: `${deps.origin}/connect`,
    token_endpoint: `${deps.origin}/api/mcp/oauth/token`,
    registration_endpoint: `${deps.origin}/api/mcp/oauth/register`,
    revocation_endpoint: `${deps.origin}/api/mcp/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: ["budget", "offline_access"],
    authorization_response_iss_parameter_supported: true,
    service_documentation: `${deps.origin}/budget`,
  };
}

export const OAUTH_JSON_HEADERS = { "cache-control": "no-store", pragma: "no-cache" };
