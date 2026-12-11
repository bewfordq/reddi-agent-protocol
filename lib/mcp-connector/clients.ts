/**
 * Server only. Dynamic Client Registration (RFC 7591) for the connector
 * (#1378), without a table: the client id is the client's own registered
 * name and redirects, signed by the server. A chat app may register as often
 * as it likes and nothing piles up; a client id cannot be forged or changed,
 * because its signature would no longer match.
 *
 * Every client is public (`token_endpoint_auth_method: none`) and must use
 * PKCE S256, as the MCP authorization spec and Claude expect.
 */

import { safeEqual, sign } from "./crypto";
import { redirectAllowed, redirectForLog } from "./config";

export type RegisteredClient = { name: string; redirectUris: string[]; issuedAt: number };

export type RegistrationResult =
  | { ok: true; clientId: string; response: Record<string, unknown> }
  | { ok: false; error: "invalid_redirect_uri" | "invalid_client_metadata"; description: string; refusedRedirect?: string };

const MAX_NAME = 80;
const MAX_URIS = 5;
const MAX_URI = 300;

/** A client name safe to show on the connect page: printable, trimmed, at most 80 characters. */
export function cleanClientName(value: unknown): string {
  const raw = typeof value === "string" ? value : "";
  const clean = raw.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, "").trim().slice(0, MAX_NAME);
  return clean || "An unnamed app";
}

export function registerClient(metadata: Record<string, unknown>, input: { serverSecret: Buffer; env: Record<string, string | undefined>; nowSeconds: number }): RegistrationResult {
  const uris = metadata.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_URIS || !uris.every((u) => typeof u === "string" && u.length <= MAX_URI)) {
    return { ok: false, error: "invalid_redirect_uri", description: `Send 1 to ${MAX_URIS} redirect_uris.` };
  }
  const refused = (uris as string[]).find((u) => !redirectAllowed(u, input.env));
  if (refused) return { ok: false, error: "invalid_redirect_uri", description: "This connector sends people back only to a known chat app's callback or to a loopback address.", refusedRedirect: redirectForLog(refused) };
  const method = metadata.token_endpoint_auth_method;
  if (method !== undefined && method !== "none") return { ok: false, error: "invalid_client_metadata", description: "Only public clients (token_endpoint_auth_method none) with PKCE are accepted." };
  const grants = metadata.grant_types;
  if (grants !== undefined && (!Array.isArray(grants) || grants.some((g) => g !== "authorization_code" && g !== "refresh_token"))) {
    return { ok: false, error: "invalid_client_metadata", description: "Only the authorization_code and refresh_token grants are offered." };
  }
  const client: RegisteredClient = { name: cleanClientName(metadata.client_name), redirectUris: [...new Set(uris as string[])], issuedAt: input.nowSeconds };
  const body = Buffer.from(JSON.stringify({ n: client.name, r: client.redirectUris, t: client.issuedAt }), "utf8").toString("base64url");
  const clientId = `rapc_client_${body}.${sign(input.serverSecret, "client", body)}`;
  return {
    ok: true,
    clientId,
    response: {
      client_id: clientId,
      client_id_issued_at: client.issuedAt,
      client_name: client.name,
      redirect_uris: client.redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    },
  };
}

/** The client a client id names, or undefined when it was not issued by this server. */
export function readClient(clientId: unknown, serverSecret: Buffer): RegisteredClient | undefined {
  if (typeof clientId !== "string" || clientId.length > 4096 || !clientId.startsWith("rapc_client_")) return undefined;
  const rest = clientId.slice("rapc_client_".length);
  const dot = rest.lastIndexOf(".");
  if (dot <= 0) return undefined;
  const body = rest.slice(0, dot);
  if (!safeEqual(rest.slice(dot + 1), sign(serverSecret, "client", body))) return undefined;
  try {
    const value = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as { n?: unknown; r?: unknown; t?: unknown };
    if (typeof value.n !== "string" || !Array.isArray(value.r) || !value.r.every((u) => typeof u === "string") || typeof value.t !== "number") return undefined;
    return { name: value.n, redirectUris: value.r as string[], issuedAt: value.t };
  } catch {
    return undefined;
  }
}
