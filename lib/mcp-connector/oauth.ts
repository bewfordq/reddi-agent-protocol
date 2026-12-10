/**
 * Server only. The connector's OAuth 2.1 authorization server (#1378): the
 * person pastes their Budget key on RAP's connect page, and the chat app gets
 * only RAP tokens for one connection to that Budget.
 *
 * - Authorization code grant with PKCE S256 only; public clients only
 *   (`./clients`); codes single use and short lived.
 * - Access tokens last an hour; refresh tokens rotate on every use, and a
 *   refresh token presented after it was replaced revokes the connection.
 * - The agent secret is sealed under each token (`./crypto`), never stored
 *   or returned in the clear.
 *
 * Every function here takes its dependencies, so tests run without a server.
 */

import { createHash, timingSafeEqual } from "crypto";
import type { BudgetCustodyStore, BudgetNetwork, SpenderRecord } from "@/lib/budget/store";
import { budgetTokenForMint } from "@/lib/budget/network";
import { readClient, type RegisteredClient } from "./clients";
import {
  ACCESS_TOKEN_TTL_SECONDS,
  AUTH_CODE_TTL_SECONDS,
  CONNECTION_MAX_SECONDS,
  FORM_TTL_SECONDS,
  MAX_CONNECTIONS_PER_BUDGET,
  isLoopback,
  redirectMatches,
} from "./config";
import { isToken, newConnectionId, newToken, pkceMatches, safeEqual, sign, tokenHash, unwrapSecret, wrapSecret } from "./crypto";
import type { ConnectionRecord, ConnectorStore } from "./store";

export const CONNECTOR_SCOPE = "budget";

const KEY_SECRET = /^rap_budget_[A-Za-z0-9_-]{20,100}$/;
const HEX32 = /^[0-9a-f]{32}$/;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const TOKEN_DECIMALS: Record<string, number> = { SOL: 9, USDC: 6, AUDD: 6 };

export type OAuthDeps = {
  store: ConnectorStore;
  custody: Pick<BudgetCustodyStore, "byId">;
  serverSecret: Buffer;
  network: BudgetNetwork;
  /** The connector's issuer (its origin): sent back with the code (RFC 9207). */
  issuer: string;
  nowMs?: () => number;
};

const now = (deps: { nowMs?: () => number }) => (deps.nowMs ?? Date.now)();
const iso = (ms: number) => new Date(ms).toISOString();

/** Splits a Budget key, `<agentSecret>.<recordId>`, as the relay does. */
export function splitBudgetKey(value: unknown): { id: string; agentSecret: string } | undefined {
  if (typeof value !== "string") return undefined;
  const raw = value.trim().replace(/^Bearer\s+/i, "");
  const dot = raw.lastIndexOf(".");
  if (dot < 0) return undefined;
  const agentSecret = raw.slice(0, dot);
  const id = raw.slice(dot + 1);
  return HEX32.test(id) && KEY_SECRET.test(agentSecret) ? { id, agentSecret } : undefined;
}

function secretMatches(record: SpenderRecord, secret: string): boolean {
  if (!record.agentSecretSha256) return false;
  const a = createHash("sha256").update(secret).digest();
  const b = Buffer.from(record.agentSecretSha256, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

const clientIdHash = (clientId: string) => createHash("sha256").update(clientId, "utf8").digest("hex");

// ---------------------------------------------------------------- authorize

export type AuthorizeRequest = {
  clientId: string;
  client: RegisteredClient;
  redirectUri: string;
  state?: string;
  codeChallenge: string;
  resource?: string;
};

/**
 * Checks an authorization request. An unknown client or a redirect it did not
 * register is shown on the page (`kind: "show"`), never redirected to: an
 * error is sent back to a chat app only once its redirect is known good.
 */
export function readAuthorizeRequest(
  params: Record<string, string | undefined>,
  input: { serverSecret: Buffer; resource: string },
): { ok: true; request: AuthorizeRequest } | { ok: false; kind: "show"; message: string } | { ok: false; kind: "redirect"; redirect: string } {
  const client = readClient(params.client_id, input.serverSecret);
  if (!client) return { ok: false, kind: "show", message: "This chat app is not registered with RAP. Remove the connector and add it again." };
  const redirectUri = params.redirect_uri ?? (client.redirectUris.length === 1 ? client.redirectUris[0] : undefined);
  if (!redirectUri || !redirectMatches(redirectUri, client.redirectUris)) {
    return { ok: false, kind: "show", message: "This chat app asked to send you somewhere it did not register. Nothing was shared." };
  }
  const state = params.state;
  const back = (error: string, description: string) => {
    const url = new URL(redirectUri);
    url.searchParams.set("error", error);
    url.searchParams.set("error_description", description);
    if (state) url.searchParams.set("state", state);
    return { ok: false as const, kind: "redirect" as const, redirect: url.toString() };
  };
  if (state !== undefined && state.length > 1024) return back("invalid_request", "state is too long");
  if (params.response_type !== "code") return back("unsupported_response_type", "Only response_type=code is supported.");
  if (params.code_challenge_method !== "S256" || !params.code_challenge || !CHALLENGE.test(params.code_challenge)) {
    return back("invalid_request", "PKCE with code_challenge_method=S256 is required.");
  }
  if (params.resource !== undefined && params.resource !== input.resource) return back("invalid_target", "This server issues tokens only for its own MCP address.");
  if (params.scope !== undefined && !params.scope.split(" ").every((s) => s === CONNECTOR_SCOPE || s === "offline_access" || s === "")) {
    return back("invalid_scope", `The only scope is ${CONNECTOR_SCOPE}.`);
  }
  return {
    ok: true,
    request: { clientId: params.client_id as string, client, redirectUri, ...(state !== undefined ? { state } : {}), codeChallenge: params.code_challenge, ...(params.resource ? { resource: params.resource } : {}) },
  };
}

/** What the connect page shows about the asking app. */
export function describeRequest(request: AuthorizeRequest): { appName: string; redirectHost: string; loopbackOnly: boolean } {
  return { appName: request.client.name, redirectHost: new URL(request.redirectUri).host, loopbackOnly: request.client.redirectUris.every(isLoopback) };
}

/**
 * A signature over the request the page showed and when, carried by the
 * form: the form's POST is honoured only for the exact request the person
 * saw, and only for a while.
 */
export function formToken(request: AuthorizeRequest, issuedAtSeconds: number, serverSecret: Buffer): string {
  return `${issuedAtSeconds}.${sign(serverSecret, "form", formMessage(request, issuedAtSeconds))}`;
}

/** A form token issued now. */
export function freshFormToken(request: AuthorizeRequest, serverSecret: Buffer): string {
  return formToken(request, Math.floor(Date.now() / 1000), serverSecret);
}

function formMessage(r: AuthorizeRequest, t: number): string {
  return JSON.stringify([t, r.clientId, r.redirectUri, r.state ?? null, r.codeChallenge, r.resource ?? null]);
}

export function formTokenValid(token: unknown, request: AuthorizeRequest, serverSecret: Buffer, nowSeconds: number): boolean {
  if (typeof token !== "string") return false;
  const dot = token.indexOf(".");
  const t = Number(token.slice(0, dot));
  if (dot <= 0 || !Number.isInteger(t) || nowSeconds - t > FORM_TTL_SECONDS || t - nowSeconds > 60) return false;
  return safeEqual(token.slice(dot + 1), sign(serverSecret, "form", formMessage(request, t)));
}

// ---------------------------------------------------------------- consent

export type ConsentFailure = { ok: false; code: string; message: string };

/** Base units from a decimal amount with at most `decimals` places, or undefined. */
export function parseAmount(text: string, decimals: number): bigint | undefined {
  const m = /^(\d{1,12})(?:\.(\d+))?$/.exec(text.trim());
  if (!m || (m[2] && m[2].length > decimals)) return undefined;
  return BigInt(m[1]) * BigInt(10) ** BigInt(decimals) + BigInt((m[2] ?? "").padEnd(decimals, "0") || "0");
}

/** The Budget's total and token decimals from its record, when it says. */
export function budgetTerms(record: SpenderRecord): { total: bigint; decimals: number; token: string } | undefined {
  const token = budgetTokenForMint(record.network, record.mint ?? null);
  const total = record.terms?.total;
  if (!token || !total || !/^\d{1,20}$/.test(total)) return undefined;
  return { total: BigInt(total), decimals: TOKEN_DECIMALS[token], token };
}

/** Half the Budget, the default cap for one connected app (Nissan, 11 Dec 2026), at least one base unit. */
export function defaultCap(total: bigint): bigint {
  const half = total / BigInt(2);
  return half > BigInt(0) ? half : BigInt(1);
}

/**
 * The person submitted their Budget key (and optionally a cap) on the connect
 * page. On success: where to send them back, with a single-use code.
 */
export async function consent(
  input: { request: AuthorizeRequest; key: unknown; cap?: unknown },
  deps: OAuthDeps,
): Promise<{ ok: true; redirect: string; connectionId: string } | ConsentFailure> {
  const key = splitBudgetKey(input.key);
  if (!key) return { ok: false, code: "budget_key_invalid", message: "That is not a Budget key. Copy the whole key from your Budget page." };
  let record: SpenderRecord | undefined;
  try {
    record = await deps.custody.byId(key.id);
  } catch {
    return { ok: false, code: "store_unavailable", message: "RAP could not check that key just now. Nothing was shared; try again." };
  }
  if (!record || !secretMatches(record, key.agentSecret)) return { ok: false, code: "budget_key_invalid", message: "That Budget key is not valid on this network." };
  if (record.network !== deps.network) return { ok: false, code: "budget_key_invalid", message: "That Budget key is not valid on this network." };
  if (record.status !== "open" || !record.budget) return { ok: false, code: "budget_not_open", message: `This Budget is ${record.status === "pending" ? "not open yet" : record.status}. Connect once it is open.` };
  const terms = budgetTerms(record);
  if (!terms) return { ok: false, code: "budget_terms_unknown", message: "This Budget was opened before connectors existed. Open a new Budget to connect a chat app." };
  let cap = defaultCap(terms.total);
  const capText = typeof input.cap === "string" ? input.cap.trim() : "";
  if (capText) {
    const parsed = parseAmount(capText, terms.decimals);
    if (parsed === undefined || parsed <= BigInt(0)) return { ok: false, code: "cap_invalid", message: `Write the most this app may spend as a number of ${terms.token}, like 2.5.` };
    if (parsed > terms.total) return { ok: false, code: "cap_invalid", message: "The most this app may spend cannot be more than the whole Budget." };
    cap = parsed;
  }
  let live: ConnectionRecord[];
  try {
    live = await deps.store.liveForSpender(key.id);
  } catch {
    return { ok: false, code: "store_unavailable", message: "RAP could not record the connection just now. Nothing was shared; try again." };
  }
  const t = now(deps);
  const active = live.filter((c) => !(c.status === "pending" && c.code && Date.parse(c.code.expiresAt) < t));
  if (active.length >= MAX_CONNECTIONS_PER_BUDGET) {
    return { ok: false, code: "too_many_connections", message: `This Budget already has ${MAX_CONNECTIONS_PER_BUDGET} connected apps. Disconnect some first.` };
  }
  const id = newConnectionId();
  const code = newToken("code");
  const connection: ConnectionRecord = {
    id,
    network: deps.network,
    spenderId: key.id,
    budget: record.budget,
    clientName: input.request.client.name,
    clientIdHash: clientIdHash(input.request.clientId),
    redirectUri: input.request.redirectUri,
    status: "pending",
    capBase: cap.toString(),
    spentBase: "0",
    code: {
      hash: tokenHash(code),
      sealed: wrapSecret(key.agentSecret, { serverSecret: deps.serverSecret, token: code, connectionId: id, kind: "code" }),
      challenge: input.request.codeChallenge,
      expiresAt: iso(t + AUTH_CODE_TTL_SECONDS * 1000),
    },
    expiresAt: iso(t + CONNECTION_MAX_SECONDS * 1000),
    version: 1,
    createdAt: iso(t),
  };
  const written = await deps.store.create(connection);
  if (!written.ok) return { ok: false, code: "store_unavailable", message: "RAP could not record the connection just now. Nothing was shared; try again." };
  const back = new URL(input.request.redirectUri);
  back.searchParams.set("code", code);
  if (input.request.state !== undefined) back.searchParams.set("state", input.request.state);
  back.searchParams.set("iss", deps.issuer);
  return { ok: true, redirect: back.toString(), connectionId: id };
}

// ---------------------------------------------------------------- token

export type TokenSuccess = { ok: true; body: { access_token: string; token_type: "Bearer"; expires_in: number; refresh_token: string; scope: string } };
export type TokenFailure = { ok: false; status: 400 | 401 | 503; body: { error: string; error_description: string } };

const tokenError = (error: string, description: string, status: 400 | 401 | 503 = 400): TokenFailure => ({ ok: false, status, body: { error, error_description: description } });

function issue(connection: ConnectionRecord, secret: string, deps: OAuthDeps, t: number): { next: ConnectionRecord; body: TokenSuccess["body"] } {
  const access = newToken("access");
  const refresh = newToken("refresh");
  const seal = (token: string, kind: "access" | "refresh") => wrapSecret(secret, { serverSecret: deps.serverSecret, token, connectionId: connection.id, kind });
  const next: ConnectionRecord = {
    ...connection,
    status: "active",
    code: undefined,
    access: { hash: tokenHash(access), sealed: seal(access, "access"), expiresAt: iso(t + ACCESS_TOKEN_TTL_SECONDS * 1000) },
    refresh: { hash: tokenHash(refresh), sealed: seal(refresh, "refresh") },
    version: connection.version + 1,
  };
  delete next.code;
  return { next, body: { access_token: access, token_type: "Bearer", expires_in: ACCESS_TOKEN_TTL_SECONDS, refresh_token: refresh, scope: CONNECTOR_SCOPE } };
}

async function revoke(store: ConnectorStore, connection: ConnectionRecord, reason: string): Promise<void> {
  for (let attempt = 0, current: ConnectionRecord | undefined = connection; attempt < 3 && current; attempt += 1) {
    if (current.status === "revoked") return;
    const next: ConnectionRecord = { ...current, status: "revoked", revokedReason: reason, version: current.version + 1 };
    delete next.access;
    delete next.refresh;
    delete next.code;
    const written = await store.update(next);
    if (written.ok || written.code === "store_unavailable") return;
    current = await store.byId(connection.id).catch(() => undefined);
  }
}

/** The token endpoint, form fields as sent (`application/x-www-form-urlencoded`). */
export async function token(form: Record<string, string | undefined>, deps: OAuthDeps): Promise<TokenSuccess | TokenFailure> {
  const clientId = form.client_id;
  if (!clientId || !readClient(clientId, deps.serverSecret)) return tokenError("invalid_client", "Unknown client.", 401);
  try {
    if (form.grant_type === "authorization_code") return await exchangeCode(form, clientId, deps);
    if (form.grant_type === "refresh_token") return await refresh(form, clientId, deps);
  } catch {
    return tokenError("temporarily_unavailable", "RAP could not read its connections just now; try again.", 503);
  }
  return tokenError("unsupported_grant_type", "Use authorization_code or refresh_token.");
}

async function exchangeCode(form: Record<string, string | undefined>, clientId: string, deps: OAuthDeps): Promise<TokenSuccess | TokenFailure> {
  const code = form.code;
  if (!isToken(code, "code")) return tokenError("invalid_grant", "The code is not valid.");
  const connection = await deps.store.byCodeHash(tokenHash(code));
  const t = now(deps);
  if (!connection || connection.status !== "pending" || !connection.code) return tokenError("invalid_grant", "The code is not valid, or was used already.");
  if (Date.parse(connection.code.expiresAt) < t) return tokenError("invalid_grant", "The code has expired. Connect again.");
  if (!safeEqual(connection.clientIdHash, clientIdHash(clientId))) return tokenError("invalid_grant", "The code was issued to another client.");
  if (form.redirect_uri !== undefined && form.redirect_uri !== connection.redirectUri) return tokenError("invalid_grant", "redirect_uri does not match the one the code was sent to.");
  if (!form.code_verifier || !pkceMatches(form.code_verifier, connection.code.challenge)) return tokenError("invalid_grant", "The PKCE code_verifier does not match.");
  const secret = unwrapSecret(connection.code.sealed, { serverSecret: deps.serverSecret, token: code, connectionId: connection.id, kind: "code" });
  if (!secret) return tokenError("invalid_grant", "The code is not valid.");
  const { next, body } = issue(connection, secret, deps, t);
  const written = await deps.store.update(next);
  // A lost race means the code was used twice at once: only one wins.
  if (!written.ok) return written.code === "conflict" ? tokenError("invalid_grant", "The code was used already.") : tokenError("temporarily_unavailable", "RAP could not record the connection; try again.", 503);
  return { ok: true, body };
}

async function refresh(form: Record<string, string | undefined>, clientId: string, deps: OAuthDeps): Promise<TokenSuccess | TokenFailure> {
  const presented = form.refresh_token;
  if (!isToken(presented, "refresh")) return tokenError("invalid_grant", "The refresh token is not valid.");
  const hash = tokenHash(presented);
  const connection = await deps.store.byRefreshHash(hash);
  if (!connection || connection.status !== "active") return tokenError("invalid_grant", "The connection has ended. Connect again.");
  if (connection.previousRefreshHash === hash && connection.refresh?.hash !== hash) {
    // A replaced refresh token came back: someone else holds a copy. End the connection.
    await revoke(deps.store, connection, "refresh_token_reused");
    return tokenError("invalid_grant", "This refresh token was already used. The connection was ended for safety; connect again.");
  }
  if (!connection.refresh || !safeEqual(connection.clientIdHash, clientIdHash(clientId))) return tokenError("invalid_grant", "The refresh token is not valid.");
  const t = now(deps);
  if (Date.parse(connection.expiresAt) < t) {
    await revoke(deps.store, connection, "connection_expired");
    return tokenError("invalid_grant", "The connection has expired. Connect again.");
  }
  const record = await deps.custody.byId(connection.spenderId);
  if (!record || record.status === "closed" || record.status === "closing") {
    await revoke(deps.store, connection, "budget_closed");
    return tokenError("invalid_grant", "The Budget this app was connected to has closed.");
  }
  const secret = unwrapSecret(connection.refresh.sealed, { serverSecret: deps.serverSecret, token: presented, connectionId: connection.id, kind: "refresh" });
  if (!secret) return tokenError("invalid_grant", "The refresh token is not valid.");
  const { next, body } = issue(connection, secret, deps, t);
  next.previousRefreshHash = hash;
  const written = await deps.store.update(next);
  if (!written.ok) return written.code === "conflict" ? tokenError("invalid_grant", "The refresh token was used already.") : tokenError("temporarily_unavailable", "RAP could not refresh the connection; try again.", 503);
  return { ok: true, body };
}

// ---------------------------------------------------------------- revoke and disconnect

/** RFC 7009: ends the connection a token belongs to. Answers the same whether or not the token was known. */
export async function revokeToken(form: Record<string, string | undefined>, deps: Pick<OAuthDeps, "store">): Promise<void> {
  const value = form.token;
  let connection: ConnectionRecord | undefined;
  if (isToken(value, "access")) connection = await deps.store.byAccessHash(tokenHash(value)).catch(() => undefined);
  else if (isToken(value, "refresh")) connection = await deps.store.byRefreshHash(tokenHash(value)).catch(() => undefined);
  if (connection) await revoke(deps.store, connection, "revoked_by_app");
}

/** The person pasted their Budget key on the connect page to disconnect every app connected to it. */
export async function disconnectAll(input: { key: unknown }, deps: Pick<OAuthDeps, "store" | "custody" | "network">): Promise<{ ok: true; ended: number } | ConsentFailure> {
  const key = splitBudgetKey(input.key);
  if (!key) return { ok: false, code: "budget_key_invalid", message: "That is not a Budget key." };
  try {
    const record = await deps.custody.byId(key.id);
    if (!record || record.network !== deps.network || !secretMatches(record, key.agentSecret)) return { ok: false, code: "budget_key_invalid", message: "That Budget key is not valid on this network." };
    const live = await deps.store.liveForSpender(key.id);
    for (const c of live) await revoke(deps.store, c, "disconnected_by_person");
    return { ok: true, ended: live.length };
  } catch {
    return { ok: false, code: "store_unavailable", message: "RAP could not reach its connections just now; try again." };
  }
}

// ---------------------------------------------------------------- access

export type Access = { ok: true; connection: ConnectionRecord; budgetKey: string } | { ok: false; code: "connector_token_invalid" | "store_unavailable"; message: string };

/**
 * The connection an access token opens, and the Budget key to send to the
 * relay for this one call. The key lives in memory for the call only.
 * Whether the Budget is still open is the relay's to say, with its own codes.
 */
export async function resolveAccess(accessToken: unknown, deps: Pick<OAuthDeps, "store" | "serverSecret" | "nowMs">): Promise<Access> {
  const invalid = { ok: false as const, code: "connector_token_invalid" as const, message: "This connection has ended or its token expired. Reconnect RAP in your chat app." };
  if (!isToken(accessToken, "access")) return invalid;
  let connection: ConnectionRecord | undefined;
  try {
    connection = await deps.store.byAccessHash(tokenHash(accessToken));
  } catch {
    return { ok: false, code: "store_unavailable", message: "RAP could not read this connection just now. Nothing was charged; try again." };
  }
  const t = now(deps);
  if (!connection || connection.status !== "active" || !connection.access) return invalid;
  if (Date.parse(connection.access.expiresAt) < t || Date.parse(connection.expiresAt) < t) return invalid;
  const secret = unwrapSecret(connection.access.sealed, { serverSecret: deps.serverSecret, token: accessToken, connectionId: connection.id, kind: "access" });
  if (!secret) return invalid;
  return { ok: true, connection, budgetKey: `${secret}.${connection.spenderId}` };
}
