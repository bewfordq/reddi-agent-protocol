/**
 * The connector's OAuth routes end to end (#1378): register, the connect
 * form, token and refresh, revoke, disconnect, discovery and the mainnet
 * switch, through the real route handlers with in-memory stores.
 */
jest.mock("server-only", () => ({}));

import { createHash, randomBytes } from "crypto";
import type { SpenderRecord } from "@/lib/budget/store";

const SECRET = "rap_budget_" + "Z".repeat(40);
const ID = "fedcba9876543210fedcba9876543210";
const KEY = `${SECRET}.${ID}`;
const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
const ORIGIN = "https://devnet.example";

const records = new Map<string, SpenderRecord>();
let network = "solana-devnet";

jest.mock("@/lib/budget/runtime", () => ({
  get BUDGET_NETWORK() {
    return network;
  },
  budgetStore: () => ({ byId: async (id: string) => records.get(id) }),
}));

jest.mock("@/lib/mcp-connector/store", () => {
  const actual = jest.requireActual("@/lib/mcp-connector/store");
  const store = new actual.MemoryConnectorStore();
  return { ...actual, connectorStore: () => store, __store: store };
});

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { __store: store } = require("@/lib/mcp-connector/store");

function spender(): SpenderRecord {
  const { BUDGET_USDC_MINT } = jest.requireActual("@/lib/budget/network");
  return {
    id: ID, spender: "S", spenderKey: "02", payer: "P", network: "solana-devnet", status: "open",
    budget: "Bud9et1111111111111111111111111111111111111", createdSlot: "1", mint: BUDGET_USDC_MINT["solana-devnet"].toBase58(), contact: {}, expectedPayees: [],
    terms: { site: "x", programId: "p", mint: null, tokenName: "USDC", total: "4000000", judge: null, openSlots: "1", disputeSlots: "1", judgeSlots: "1", spenderMayWaive: true },
    agentSecretSha256: createHash("sha256").update(SECRET).digest("hex"), seen: {}, version: 1, createdAt: "x",
  };
}

const form = (fields: Record<string, string>, headers: Record<string, string> = {}) =>
  ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(fields).toString() });

beforeEach(() => {
  process.env.MCP_WRAP_SECRET = randomBytes(32).toString("base64");
  delete process.env.MCP_CONNECTOR;
  network = "solana-devnet";
  records.clear();
  records.set(ID, spender());
  store.rows.clear();
});

async function register(): Promise<string> {
  const { POST } = await import("@/app/api/mcp/oauth/register/route");
  const res = await POST(new Request(`${ORIGIN}/api/mcp/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: [CLAUDE], token_endpoint_auth_method: "none" }) }));
  expect(res.status).toBe(201);
  return (await res.json()).client_id;
}

async function connectFlow(clientId: string, extra: Record<string, string> = {}) {
  const { freshFormToken, readAuthorizeRequest } = await import("@/lib/mcp-connector/oauth");
  const { readServerSecret } = await import("@/lib/mcp-connector/config");
  const verifier = randomBytes(32).toString("base64url");
  const params = { client_id: clientId, redirect_uri: CLAUDE, response_type: "code", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", state: "s1", resource: `${ORIGIN}/api/mcp` };
  const read = readAuthorizeRequest(params, { serverSecret: readServerSecret(process.env)!, resource: `${ORIGIN}/api/mcp` });
  if (!read.ok) throw new Error("authorize");
  const form_token = freshFormToken(read.request, readServerSecret(process.env)!);
  const { POST } = await import("@/app/api/mcp/oauth/authorize/route");
  const res = await POST(new Request(`${ORIGIN}/api/mcp/oauth/authorize`, form({ ...params, form_token, key: KEY, ...extra }, { origin: ORIGIN, "sec-fetch-site": "same-origin" })));
  return { res, verifier, params, form_token };
}

describe("connector OAuth routes", () => {
  it("serves discovery documents that point at each other", async () => {
    const pr = await (await import("@/app/.well-known/oauth-protected-resource/[[...path]]/route")).GET(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/api/mcp`));
    const prm = await pr.json();
    expect(prm).toMatchObject({ resource: `${ORIGIN}/api/mcp`, authorization_servers: [ORIGIN] });
    const as = await (await import("@/app/.well-known/oauth-authorization-server/[[...path]]/route")).GET(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`));
    expect(await as.json()).toMatchObject({ issuer: ORIGIN, authorization_endpoint: `${ORIGIN}/connect`, code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"] });
  });

  it("connects, exchanges, refreshes and revokes; the key never appears in a response", async () => {
    const clientId = await register();
    const { res, verifier } = await connectFlow(clientId);
    expect(res.status).toBe(303);
    const location = res.headers.get("location")!;
    expect(location.startsWith(`${CLAUDE}?`)).toBe(true);
    expect(location).not.toContain(SECRET);
    const code = new URL(location).searchParams.get("code")!;
    const { POST: TOKEN } = await import("@/app/api/mcp/oauth/token/route");
    const tok = await TOKEN(new Request(`${ORIGIN}/api/mcp/oauth/token`, form({ grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier, redirect_uri: CLAUDE })));
    const tokText = await tok.text();
    expect(tok.status).toBe(200);
    expect(tok.headers.get("cache-control")).toBe("no-store");
    expect(tokText).not.toContain(SECRET);
    const body = JSON.parse(tokText);
    const refreshed = await TOKEN(new Request(`${ORIGIN}/api/mcp/oauth/token`, form({ grant_type: "refresh_token", client_id: clientId, refresh_token: body.refresh_token })));
    expect(refreshed.status).toBe(200);
    const next = await refreshed.json();
    const { POST: REVOKE } = await import("@/app/api/mcp/oauth/revoke/route");
    expect((await REVOKE(new Request(`${ORIGIN}/api/mcp/oauth/revoke`, form({ token: next.access_token })))).status).toBe(200);
    const after = await TOKEN(new Request(`${ORIGIN}/api/mcp/oauth/token`, form({ grant_type: "refresh_token", client_id: clientId, refresh_token: next.refresh_token })));
    expect(after.status).toBe(400);
    expect((await after.json()).error).toBe("invalid_grant");
  });

  it("sends a bad key back to the page with a code, never in the address", async () => {
    const clientId = await register();
    const { POST } = await import("@/app/api/mcp/oauth/authorize/route");
    const { params, form_token } = await connectFlow(clientId);
    const wrong = `rap_budget_${"Q".repeat(40)}.${ID}`;
    const res = await POST(new Request(`${ORIGIN}/api/mcp/oauth/authorize`, form({ ...params, form_token, key: wrong }, { origin: ORIGIN })));
    const location = res.headers.get("location")!;
    expect(new URL(location).pathname).toBe("/connect");
    expect(new URL(location).searchParams.get("error")).toBe("budget_key_invalid");
    expect(location).not.toContain("QQQQ");
  });

  it("refuses a form posted from another site or with a forged form token", async () => {
    const clientId = await register();
    const { params, form_token } = await connectFlow(clientId);
    const { POST } = await import("@/app/api/mcp/oauth/authorize/route");
    const cross = await POST(new Request(`${ORIGIN}/api/mcp/oauth/authorize`, form({ ...params, form_token, key: KEY }, { origin: "https://evil.example", "sec-fetch-site": "cross-site" })));
    expect(new URL(cross.headers.get("location")!).searchParams.get("error")).toBe("cross_site");
    const forged = await POST(new Request(`${ORIGIN}/api/mcp/oauth/authorize`, form({ ...params, form_token: "1.abc", key: KEY }, { origin: ORIGIN })));
    expect(new URL(forged.headers.get("location")!).searchParams.get("error")).toBe("form_expired");
  });

  it("disconnects every app by key", async () => {
    const clientId = await register();
    await connectFlow(clientId);
    await connectFlow(clientId);
    const { POST } = await import("@/app/api/mcp/oauth/disconnect/route");
    const res = await POST(new Request(`${ORIGIN}/api/mcp/oauth/disconnect`, form({ key: KEY }, { origin: ORIGIN })));
    expect(new URL(res.headers.get("location")!).searchParams.get("disconnected")).toBe("2");
  });

  it("refuses a registration with a foreign redirect", async () => {
    const { POST } = await import("@/app/api/mcp/oauth/register/route");
    const res = await POST(new Request(`${ORIGIN}/api/mcp/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://evil.example/cb"] }) }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("invalid_redirect_uri");
  });

  it("is closed on mainnet until MCP_CONNECTOR=open (S9)", async () => {
    network = "solana-mainnet-beta";
    const { POST } = await import("@/app/api/mcp/oauth/register/route");
    const res = await POST(new Request(`${ORIGIN}/api/mcp/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [CLAUDE] }) }));
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe("connector_not_open");
  });
});
