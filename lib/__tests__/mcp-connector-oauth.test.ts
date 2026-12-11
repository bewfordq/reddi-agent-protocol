import { createHash, randomBytes } from "crypto";
import { registerClient, readClient } from "@/lib/mcp-connector/clients";
import { redirectAllowed, redirectMatches, connectorConfig, AUTH_CODE_TTL_SECONDS, ACCESS_TOKEN_TTL_SECONDS } from "@/lib/mcp-connector/config";
import { unwrapSecret, wrapSecret, newToken } from "@/lib/mcp-connector/crypto";
import {
  consent,
  defaultCap,
  disconnectAll,
  formToken,
  formTokenValid,
  parseAmount,
  readAuthorizeRequest,
  resolveAccess,
  revokeToken,
  token,
  type AuthorizeRequest,
  type OAuthDeps,
} from "@/lib/mcp-connector/oauth";
import { MemoryConnectorStore } from "@/lib/mcp-connector/store";
import type { SpenderRecord } from "@/lib/budget/store";
import { BUDGET_USDC_MINT } from "@/lib/budget/network";

const SERVER = randomBytes(32);
const ENV = {};
const RESOURCE = "https://devnet.example/api/mcp";
const SECRET = "rap_budget_" + "a".repeat(40);
const ID = "0123456789abcdef0123456789abcdef";
const KEY = `${SECRET}.${ID}`;
const CLAUDE = "https://claude.ai/api/mcp/auth_callback";

function record(over: Partial<SpenderRecord> = {}): SpenderRecord {
  return {
    id: ID,
    spender: "S",
    spenderKey: "02",
    payer: "P",
    network: "solana-devnet",
    status: "open",
    budget: "Bud9et1111111111111111111111111111111111111",
    createdSlot: "100",
    mint: BUDGET_USDC_MINT["solana-devnet"].toBase58(),
    contact: {},
    expectedPayees: [],
    terms: { site: "x", programId: "p", mint: null, tokenName: "USDC", total: "5000000", judge: null, openSlots: "1", disputeSlots: "1", judgeSlots: "1", spenderMayWaive: true },
    agentSecretSha256: createHash("sha256").update(SECRET).digest("hex"),
    seen: {},
    version: 1,
    createdAt: "2026-12-11T00:00:00Z",
    ...over,
  };
}

function setup(rec: SpenderRecord | undefined = record()) {
  let clock = Date.parse("2026-12-11T00:00:00Z");
  const store = new MemoryConnectorStore();
  const records = new Map<string, SpenderRecord>(rec ? [[rec.id, rec]] : []);
  const deps: OAuthDeps = { store, custody: { byId: async (id) => records.get(id) }, serverSecret: SERVER, network: "solana-devnet", issuer: "https://devnet.example", nowMs: () => clock };
  const reg = registerClient({ client_name: "Claude", redirect_uris: [CLAUDE] }, { serverSecret: SERVER, env: ENV, nowSeconds: 1 });
  if (!reg.ok) throw new Error("register failed");
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const read = readAuthorizeRequest(
    { client_id: reg.clientId, redirect_uri: CLAUDE, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", state: "st", resource: RESOURCE },
    { serverSecret: SERVER, resource: RESOURCE },
  );
  if (!read.ok) throw new Error("authorize failed");
  return { store, records, deps, clientId: reg.clientId, verifier, request: read.request as AuthorizeRequest, advance: (ms: number) => (clock += ms) };
}

async function connect(s: ReturnType<typeof setup>, cap?: string) {
  const out = await consent({ request: s.request, key: KEY, ...(cap !== undefined ? { cap } : {}) }, s.deps);
  if (!out.ok) throw new Error(out.code);
  const code = new URL(out.redirect).searchParams.get("code")!;
  const tok = await token({ grant_type: "authorization_code", client_id: s.clientId, code, code_verifier: s.verifier, redirect_uri: CLAUDE }, s.deps);
  if (!tok.ok) throw new Error(tok.body.error);
  return { ...tok.body, code, connectionId: out.connectionId, redirect: out.redirect };
}

describe("client registration", () => {
  it("accepts known chat-app callbacks and loopback, refuses anything else", () => {
    expect(redirectAllowed(CLAUDE, ENV)).toBe(true);
    expect(redirectAllowed("http://localhost:4312/callback", ENV)).toBe(true);
    expect(redirectAllowed("http://127.0.0.1:9/callback", ENV)).toBe(true);
    expect(redirectAllowed("https://evil.example/cb", ENV)).toBe(false);
    expect(redirectAllowed("https://claude.ai/api/mcp/auth_callback/../x", ENV)).toBe(false);
    expect(redirectAllowed("https://evil.example/cb", { MCP_EXTRA_REDIRECT_URIS: "https://evil.example/cb" })).toBe(true);
    const bad = registerClient({ redirect_uris: ["https://evil.example/cb?token=x"] }, { serverSecret: SERVER, env: ENV, nowSeconds: 1 });
    expect(bad.ok).toBe(false);
    // The refused callback is reported for the log without its query.
    expect(!bad.ok && bad.refusedRedirect).toBe("https://evil.example/cb");
  });

  it("takes Grok Bot's callbacks, exactly", () => {
    for (const uri of ["https://grok.com/connectors-oauth-exchange-code/", "https://www.cursor.com/agents/mcp/oauth/callback", "cursor://anysphere.cursor-mcp/oauth/callback", "http://localhost:8787/callback"]) {
      expect(redirectAllowed(uri, ENV)).toBe(true);
    }
    expect(redirectAllowed("https://grok.com/connectors-oauth-exchange-code", ENV)).toBe(false);
    expect(redirectAllowed("cursor://anysphere.cursor-mcp/oauth/callback/x", ENV)).toBe(false);
    expect(redirectAllowed("cursor://evil/oauth/callback", ENV)).toBe(false);
    expect(redirectMatches("cursor://anysphere.cursor-mcp/oauth/callback", ["cursor://anysphere.cursor-mcp/oauth/callback"])).toBe(true);
  });

  it("refuses confidential clients and unknown grants", () => {
    expect(registerClient({ redirect_uris: [CLAUDE], token_endpoint_auth_method: "client_secret_post" }, { serverSecret: SERVER, env: ENV, nowSeconds: 1 }).ok).toBe(false);
    expect(registerClient({ redirect_uris: [CLAUDE], grant_types: ["client_credentials"] }, { serverSecret: SERVER, env: ENV, nowSeconds: 1 }).ok).toBe(false);
  });

  it("issues a client id that cannot be altered or used with another server secret", () => {
    const reg = registerClient({ client_name: "Claude‮ evil", redirect_uris: [CLAUDE] }, { serverSecret: SERVER, env: ENV, nowSeconds: 1 });
    if (!reg.ok) throw new Error();
    expect(readClient(reg.clientId, SERVER)?.name).toBe("Claude evil");
    expect(readClient(reg.clientId, randomBytes(32))).toBeUndefined();
    const forged = reg.clientId.replace("rapc_client_", "rapc_client_e");
    expect(readClient(forged, SERVER)).toBeUndefined();
  });

  it("matches a loopback redirect on any port but nothing else loosely", () => {
    expect(redirectMatches("http://localhost:5555/callback", ["http://localhost:1/callback"])).toBe(true);
    expect(redirectMatches("http://localhost:5555/other", ["http://localhost:1/callback"])).toBe(false);
    expect(redirectMatches("https://claude.ai/api/mcp/auth_callback?x=1", [CLAUDE])).toBe(false);
  });
});

describe("mainnet switch (S9)", () => {
  it("refuses mainnet until MCP_CONNECTOR=open, and any network without a secret", () => {
    const secret = randomBytes(32).toString("base64");
    expect(connectorConfig({ MCP_WRAP_SECRET: secret }, "solana-mainnet-beta").ok).toBe(false);
    expect(connectorConfig({ MCP_WRAP_SECRET: secret, MCP_CONNECTOR: "open" }, "solana-mainnet-beta").ok).toBe(true);
    expect(connectorConfig({ MCP_WRAP_SECRET: secret }, "solana-devnet").ok).toBe(true);
    expect(connectorConfig({ MCP_WRAP_SECRET: "short" }, "solana-devnet").ok).toBe(false);
    expect(connectorConfig({}, "solana-devnet").ok).toBe(false);
  });
});

describe("authorization request", () => {
  it("shows, never redirects, an unknown client or unregistered redirect (S8)", () => {
    const s = setup();
    const unknown = readAuthorizeRequest({ client_id: "nope", redirect_uri: CLAUDE, response_type: "code" }, { serverSecret: SERVER, resource: RESOURCE });
    expect(unknown).toMatchObject({ ok: false, kind: "show" });
    const elsewhere = readAuthorizeRequest({ client_id: s.clientId, redirect_uri: "https://evil.example/cb", response_type: "code" }, { serverSecret: SERVER, resource: RESOURCE });
    expect(elsewhere).toMatchObject({ ok: false, kind: "show" });
  });

  it("sends a missing PKCE or a foreign resource back as an OAuth error", () => {
    const s = setup();
    const noPkce = readAuthorizeRequest({ client_id: s.clientId, redirect_uri: CLAUDE, response_type: "code", state: "z" }, { serverSecret: SERVER, resource: RESOURCE });
    expect(noPkce.ok).toBe(false);
    if (!noPkce.ok && noPkce.kind === "redirect") expect(new URL(noPkce.redirect).searchParams.get("state")).toBe("z");
    const other = readAuthorizeRequest(
      { client_id: s.clientId, redirect_uri: CLAUDE, response_type: "code", code_challenge: "a".repeat(43), code_challenge_method: "S256", resource: "https://other/api/mcp" },
      { serverSecret: SERVER, resource: RESOURCE },
    );
    expect(other).toMatchObject({ ok: false, kind: "redirect" });
  });

  it("honours the form only for the request shown, and only for 15 minutes", () => {
    const s = setup();
    const t = 1_000_000;
    const ft = formToken(s.request, t, SERVER);
    expect(formTokenValid(ft, s.request, SERVER, t + 60)).toBe(true);
    expect(formTokenValid(ft, { ...s.request, state: "other" }, SERVER, t + 60)).toBe(false);
    expect(formTokenValid(ft, s.request, SERVER, t + 16 * 60)).toBe(false);
  });
});

describe("consent", () => {
  it("refuses a missing, wrong or closed-Budget key and creates nothing (S3)", async () => {
    const s = setup();
    for (const key of ["", "rubbish", `rap_budget_${"b".repeat(40)}.${ID}`, `${SECRET}.ffffffffffffffffffffffffffffffff`]) {
      const out = await consent({ request: s.request, key }, s.deps);
      expect(out).toMatchObject({ ok: false, code: "budget_key_invalid" });
    }
    const closed = setup(record({ status: "closed" }));
    expect(await consent({ request: closed.request, key: KEY }, closed.deps)).toMatchObject({ ok: false, code: "budget_not_open" });
    const mainnetKey = setup(record({ network: "solana-mainnet-beta" }));
    expect(await consent({ request: mainnetKey.request, key: KEY }, mainnetKey.deps)).toMatchObject({ ok: false, code: "budget_key_invalid" });
    expect(s.store.rows.size + closed.store.rows.size + mainnetKey.store.rows.size).toBe(0);
  });

  it("caps an app at half the Budget by default, or at what the person sets up to the whole", async () => {
    const s = setup();
    const a = await consent({ request: s.request, key: KEY }, s.deps);
    if (!a.ok) throw new Error();
    expect(s.store.rows.get(a.connectionId)?.capBase).toBe("2500000");
    const b = await consent({ request: s.request, key: KEY, cap: "1.25" }, s.deps);
    if (!b.ok) throw new Error();
    expect(s.store.rows.get(b.connectionId)?.capBase).toBe("1250000");
    expect(await consent({ request: s.request, key: KEY, cap: "5.000001" }, s.deps)).toMatchObject({ ok: false, code: "cap_invalid" });
    expect(await consent({ request: s.request, key: KEY, cap: "0" }, s.deps)).toMatchObject({ ok: false, code: "cap_invalid" });
    expect(await consent({ request: s.request, key: KEY, cap: "1.0000001" }, s.deps)).toMatchObject({ ok: false, code: "cap_invalid" });
    expect(defaultCap(BigInt(1))).toBe(BigInt(1));
    expect(parseAmount("2.5", 6)).toBe(BigInt(2_500_000));
  });

  it("sends the code back to the registered callback with state and issuer", async () => {
    const s = setup();
    const out = await consent({ request: s.request, key: KEY }, s.deps);
    if (!out.ok) throw new Error();
    const url = new URL(out.redirect);
    expect(url.origin + url.pathname).toBe(CLAUDE);
    expect(url.searchParams.get("state")).toBe("st");
    expect(url.searchParams.get("iss")).toBe("https://devnet.example");
    expect(out.redirect).not.toContain(SECRET);
  });

  it("stops at ten live connections per Budget", async () => {
    const s = setup();
    for (let i = 0; i < 10; i += 1) await connect(s);
    expect(await consent({ request: s.request, key: KEY }, s.deps)).toMatchObject({ ok: false, code: "too_many_connections" });
  });
});

describe("token endpoint", () => {
  it("exchanges a code once, with the right verifier and client only", async () => {
    const s = setup();
    const out = await consent({ request: s.request, key: KEY }, s.deps);
    if (!out.ok) throw new Error();
    const code = new URL(out.redirect).searchParams.get("code")!;
    const other = registerClient({ client_name: "x", redirect_uris: [CLAUDE] }, { serverSecret: SERVER, env: ENV, nowSeconds: 2 });
    if (!other.ok) throw new Error();
    expect(await token({ grant_type: "authorization_code", client_id: other.clientId, code, code_verifier: s.verifier }, s.deps)).toMatchObject({ ok: false, body: { error: "invalid_grant" } });
    expect(await token({ grant_type: "authorization_code", client_id: s.clientId, code, code_verifier: "x".repeat(43) }, s.deps)).toMatchObject({ ok: false, body: { error: "invalid_grant" } });
    expect(await token({ grant_type: "authorization_code", client_id: s.clientId, code, code_verifier: s.verifier, redirect_uri: "http://localhost:1/callback" }, s.deps)).toMatchObject({ ok: false });
    const good = await token({ grant_type: "authorization_code", client_id: s.clientId, code, code_verifier: s.verifier }, s.deps);
    expect(good).toMatchObject({ ok: true, body: { token_type: "Bearer", expires_in: ACCESS_TOKEN_TTL_SECONDS, scope: "budget" } });
    expect(await token({ grant_type: "authorization_code", client_id: s.clientId, code, code_verifier: s.verifier }, s.deps)).toMatchObject({ ok: false, body: { error: "invalid_grant" } });
  });

  it("refuses an expired code", async () => {
    const s = setup();
    const out = await consent({ request: s.request, key: KEY }, s.deps);
    if (!out.ok) throw new Error();
    s.advance((AUTH_CODE_TTL_SECONDS + 1) * 1000);
    const code = new URL(out.redirect).searchParams.get("code")!;
    expect(await token({ grant_type: "authorization_code", client_id: s.clientId, code, code_verifier: s.verifier }, s.deps)).toMatchObject({ ok: false, body: { error: "invalid_grant" } });
  });

  it("rotates refresh tokens and ends the connection when an old one comes back", async () => {
    const s = setup();
    const first = await connect(s);
    const second = await token({ grant_type: "refresh_token", client_id: s.clientId, refresh_token: first.refresh_token }, s.deps);
    if (!second.ok) throw new Error(second.body.error);
    expect(second.body.refresh_token).not.toBe(first.refresh_token);
    expect((await resolveAccess(first.access_token, s.deps)).ok).toBe(false);
    expect((await resolveAccess(second.body.access_token, s.deps)).ok).toBe(true);
    const replay = await token({ grant_type: "refresh_token", client_id: s.clientId, refresh_token: first.refresh_token }, s.deps);
    expect(replay).toMatchObject({ ok: false, body: { error: "invalid_grant" } });
    expect(s.store.rows.get(first.connectionId)?.status).toBe("revoked");
    expect((await resolveAccess(second.body.access_token, s.deps)).ok).toBe(false);
  });

  it("ends the connection at refresh once the Budget has closed (S7)", async () => {
    const s = setup();
    const first = await connect(s);
    s.records.set(ID, record({ status: "closed" }));
    expect(await token({ grant_type: "refresh_token", client_id: s.clientId, refresh_token: first.refresh_token }, s.deps)).toMatchObject({ ok: false, body: { error: "invalid_grant" } });
    expect(s.store.rows.get(first.connectionId)?.status).toBe("revoked");
  });

  it("refuses unknown clients and grants", async () => {
    const s = setup();
    expect(await token({ grant_type: "client_credentials", client_id: s.clientId }, s.deps)).toMatchObject({ ok: false, body: { error: "unsupported_grant_type" } });
    expect(await token({ grant_type: "authorization_code", client_id: "x" }, s.deps)).toMatchObject({ ok: false, status: 401 });
  });
});

describe("access, revoke and disconnect", () => {
  it("opens the Budget key for a live access token only", async () => {
    const s = setup();
    const c = await connect(s);
    const access = await resolveAccess(c.access_token, s.deps);
    expect(access).toMatchObject({ ok: true, budgetKey: KEY });
    expect(await resolveAccess(c.refresh_token, s.deps)).toMatchObject({ ok: false, code: "connector_token_invalid" });
    expect(await resolveAccess("rapc_at_" + "A".repeat(43), s.deps)).toMatchObject({ ok: false });
    s.advance((ACCESS_TOKEN_TTL_SECONDS + 1) * 1000);
    expect(await resolveAccess(c.access_token, s.deps)).toMatchObject({ ok: false, code: "connector_token_invalid" });
  });

  it("revokes by token (RFC 7009) and disconnects every app by key (S7)", async () => {
    const s = setup();
    const a = await connect(s);
    const b = await connect(s);
    await revokeToken({ token: a.access_token }, s.deps);
    expect((await resolveAccess(a.access_token, s.deps)).ok).toBe(false);
    expect((await resolveAccess(b.access_token, s.deps)).ok).toBe(true);
    expect(await disconnectAll({ key: `rap_budget_${"c".repeat(40)}.${ID}` }, s.deps)).toMatchObject({ ok: false });
    expect(await disconnectAll({ key: KEY }, s.deps)).toEqual({ ok: true, ended: 1 });
    expect((await resolveAccess(b.access_token, s.deps)).ok).toBe(false);
    expect(await token({ grant_type: "refresh_token", client_id: s.clientId, refresh_token: b.refresh_token }, s.deps)).toMatchObject({ ok: false, body: { error: "invalid_grant" } });
  });
});

describe("the stored key (S4, T3)", () => {
  it("never stores the Budget key, a token or the agent secret in the clear", async () => {
    const s = setup();
    const c = await connect(s);
    const stored = JSON.stringify([...s.store.rows.values()]);
    for (const secret of [SECRET, KEY, c.access_token, c.refresh_token, c.code]) expect(stored).not.toContain(secret);
  });

  it("opens a sealed secret only with its token, connection, kind and server secret", () => {
    const tok = newToken("access");
    const sealed = wrapSecret(SECRET, { serverSecret: SERVER, token: tok, connectionId: ID, kind: "access" });
    expect(unwrapSecret(sealed, { serverSecret: SERVER, token: tok, connectionId: ID, kind: "access" })).toBe(SECRET);
    expect(unwrapSecret(sealed, { serverSecret: randomBytes(32), token: tok, connectionId: ID, kind: "access" })).toBeUndefined();
    expect(unwrapSecret(sealed, { serverSecret: SERVER, token: newToken("access"), connectionId: ID, kind: "access" })).toBeUndefined();
    expect(unwrapSecret(sealed, { serverSecret: SERVER, token: tok, connectionId: "f".repeat(32), kind: "access" })).toBeUndefined();
    expect(unwrapSecret(sealed, { serverSecret: SERVER, token: tok, connectionId: ID, kind: "refresh" })).toBeUndefined();
  });
});
