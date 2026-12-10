/**
 * Server only. The secrets of the chat-app connector (#1378): random tokens,
 * their hashes, and the token-wrapped Budget key.
 *
 * The relay and the signer need the agent secret of a Budget key on every
 * call, so a connection has to keep it. It is kept so that no one thing opens
 * it: the secret is sealed with AES-256-GCM under a key derived (HKDF-SHA256)
 * from the token the chat app holds AND the server's `MCP_WRAP_SECRET`. The
 * database holds only token hashes and sealed secrets; the server secret alone
 * opens nothing; a token alone opens nothing without the server.
 */

import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "crypto";

/** What a token says it is, so a refresh token is never taken for an access token. */
export type TokenKind = "code" | "access" | "refresh";

const PREFIX: Record<TokenKind, string> = { code: "rapc_code_", access: "rapc_at_", refresh: "rapc_rt_" };
const TOKEN_BODY = /^[A-Za-z0-9_-]{43}$/;

/** A new random token of a kind: its prefix and 32 random bytes, base64url. */
export function newToken(kind: TokenKind): string {
  return PREFIX[kind] + randomBytes(32).toString("base64url");
}

/** True when `value` is shaped like a token of this kind (says nothing of whether it is valid). */
export function isToken(value: unknown, kind: TokenKind): value is string {
  return typeof value === "string" && value.startsWith(PREFIX[kind]) && TOKEN_BODY.test(value.slice(PREFIX[kind].length));
}

/** SHA-256 hex of a token: what the store keeps and looks up by. */
export function tokenHash(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** A new connection id: 32 hex characters. */
export function newConnectionId(): string {
  return randomBytes(16).toString("hex");
}

/** Constant-time string compare. */
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

/** A subkey of the server secret for one purpose, so no two uses share a key. */
export function subkey(serverSecret: Buffer, purpose: "wrap" | "client" | "form"): Buffer {
  return Buffer.from(hkdfSync("sha256", serverSecret, Buffer.alloc(0), `rap-mcp/${purpose}/1`, 32));
}

function wrapKey(serverSecret: Buffer, token: string, connectionId: string, kind: TokenKind): Buffer {
  return Buffer.from(hkdfSync("sha256", Buffer.from(token, "utf8"), subkey(serverSecret, "wrap"), `rap-mcp-wrap/1|${connectionId}|${kind}`, 32));
}

/** Seals the agent secret under a token: `v1.<iv>.<ciphertext>.<tag>`, base64url parts. */
export function wrapSecret(secret: string, input: { serverSecret: Buffer; token: string; connectionId: string; kind: TokenKind }): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", wrapKey(input.serverSecret, input.token, input.connectionId, input.kind), iv);
  cipher.setAAD(Buffer.from(`${input.connectionId}|${input.kind}`, "utf8"));
  const body = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), body.toString("base64url"), cipher.getAuthTag().toString("base64url")].join(".");
}

/** Opens a sealed secret with its token, or undefined when the token, the connection or the server secret is not the one it was sealed with. */
export function unwrapSecret(sealed: string, input: { serverSecret: Buffer; token: string; connectionId: string; kind: TokenKind }): string | undefined {
  const parts = sealed.split(".");
  if (parts.length !== 4 || parts[0] !== "v1") return undefined;
  try {
    const decipher = createDecipheriv("aes-256-gcm", wrapKey(input.serverSecret, input.token, input.connectionId, input.kind), Buffer.from(parts[1], "base64url"));
    decipher.setAAD(Buffer.from(`${input.connectionId}|${input.kind}`, "utf8"));
    decipher.setAuthTag(Buffer.from(parts[3], "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(parts[2], "base64url")), decipher.final()]).toString("utf8");
  } catch {
    return undefined;
  }
}

/** HMAC-SHA256 base64url of a message under a subkey. */
export function sign(serverSecret: Buffer, purpose: "client" | "form", message: string): string {
  return createHmac("sha256", subkey(serverSecret, purpose)).update(message, "utf8").digest("base64url");
}

/** PKCE S256: base64url(SHA-256(verifier)) equals the challenge. */
export function pkceMatches(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  return safeEqual(createHash("sha256").update(verifier, "ascii").digest("base64url"), challenge);
}
