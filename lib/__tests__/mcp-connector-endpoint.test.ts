/**
 * The connector's MCP endpoint end to end (#1378): 401 discovery for chat
 * apps, the OAuth token path and the raw-key path, and a paid call reaching
 * the relay with the Budget key only in memory.
 */
jest.mock("server-only", () => ({}));

import { createHash, randomBytes } from "crypto";
import type { SpenderRecord } from "@/lib/budget/store";

const SECRET = "rap_budget_" + "m".repeat(40);
const ID = "abcdefabcdefabcdefabcdefabcdefab";
const KEY = `${SECRET}.${ID}`;
const ORIGIN = "https://devnet.example";
const PAYEE = "Payee11111111111111111111111111111111111111";
const relayed: { key: string | null; bodyText: string }[] = [];
const logs: string[] = [];

jest.mock("@/lib/budget/runtime", () => {
  const { PublicKey } = jest.requireActual("@solana/web3.js");
  return {
    BUDGET_NETWORK: "solana-devnet",
    BUDGET_PROGRAM_ID: new PublicKey("11111111111111111111111111111111"),
    budgetStore: () => ({ byId: async (id: string) => (id === ID ? spender() : undefined) }),
    budgetChain: () => ({}),
    budgetGate: async () => undefined,
  };
});
jest.mock("@/lib/budget/relay-runtime", () => ({ appRelayDeps: () => ({}) }));
jest.mock("@/lib/budget/judge/store", () => ({ judgeStore: () => undefined }));
jest.mock("@/lib/budget/page", () => ({ budgetStatus: async () => undefined }));
jest.mock("@/lib/budget/providers", () => ({
  budgetProviderDirectory: () => [{ id: "h", name: "RAP Humaniser", tagline: "t", model: "rap-humaniser", payee: PAYEE, token: "USDC", pricing: { inputPerMillionUsd: "1", outputPerMillionUsd: "1" }, endpoint: { kind: "url", url: "https://p" } }],
}));
jest.mock("@/lib/budget/relay", () => ({
  ...jest.requireActual("@/lib/budget/relay"),
  relayBudgetCall: async (input: { key: string | null; bodyText: string }) => {
    relayed.push(input);
    return { status: 200, headers: { "x-rap-budget-charged": "true" }, bodyText: JSON.stringify({ choices: [{ message: { content: "Done." } }], usage: { prompt_tokens: 10, completion_tokens: 10 } }) };
  },
}));
jest.mock("@/lib/mcp-connector/store", () => {
  const actual = jest.requireActual("@/lib/mcp-connector/store");
  const store = new actual.MemoryConnectorStore();
  return { ...actual, connectorStore: () => store, __store: store };
});

function spender(): SpenderRecord {
  const { BUDGET_USDC_MINT } = jest.requireActual("@/lib/budget/network");
  return {
    id: ID, spender: "S", spenderKey: "02", payer: "P", network: "solana-devnet", status: "open", budget: "Bud9et1111111111111111111111111111111111111", createdSlot: "1",
    mint: BUDGET_USDC_MINT["solana-devnet"].toBase58(), contact: {}, expectedPayees: [PAYEE],
    terms: { site: "x", programId: "p", mint: null, tokenName: "USDC", total: "4000000", judge: null, openSlots: "1", disputeSlots: "1", judgeSlots: "1", spenderMayWaive: true },
    agentSecretSha256: createHash("sha256").update(SECRET).digest("hex"), seen: {}, version: 1, createdAt: "x",
  };
}

const rpc = (method: string, params: Record<string, unknown> = {}) => JSON.stringify({ jsonrpc: "2.0", id: 7, method, params });
const post = (body: string, auth?: string) => new Request(`${ORIGIN}/api/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(auth ? { authorization: auth } : {}) }, body });

beforeAll(() => {
  process.env.MCP_WRAP_SECRET = randomBytes(32).toString("base64");
  for (const level of ["log", "error", "warn", "info"] as const) jest.spyOn(console, level).mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(" ")));
});

async function connectedToken(): Promise<string> {
  const { registerClient } = await import("@/lib/mcp-connector/clients");
  const { consent, readAuthorizeRequest, token } = await import("@/lib/mcp-connector/oauth");
  const { readServerSecret } = await import("@/lib/mcp-connector/config");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { __store: store } = require("@/lib/mcp-connector/store");
  const serverSecret = readServerSecret(process.env)!;
  const reg = registerClient({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] }, { serverSecret, env: {}, nowSeconds: 1 });
  if (!reg.ok) throw new Error();
  const verifier = randomBytes(32).toString("base64url");
  const read = readAuthorizeRequest({ client_id: reg.clientId, response_type: "code", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" }, { serverSecret, resource: `${ORIGIN}/api/mcp` });
  if (!read.ok) throw new Error();
  const deps = { store, custody: { byId: async () => spender() }, serverSecret, network: "solana-devnet" as const, issuer: ORIGIN };
  const c = await consent({ request: read.request, key: KEY }, deps);
  if (!c.ok) throw new Error(c.code);
  const t = await token({ grant_type: "authorization_code", client_id: reg.clientId, code: new URL(c.redirect).searchParams.get("code")!, code_verifier: verifier }, deps);
  if (!t.ok) throw new Error();
  return t.body.access_token;
}

describe("/api/mcp", () => {
  it("answers 401 with a pointer to its metadata when no token is sent", async () => {
    const { POST } = await import("@/app/api/mcp/route");
    const res = await POST(post(rpc("initialize")));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/api/mcp", scope="budget"`);
    const bad = await POST(post(rpc("initialize"), "Bearer rapc_at_" + "x".repeat(43)));
    expect(bad.status).toBe(401);
    expect(bad.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  it("serves a connected chat app: initialize, list, call; the key reaches only the relay", async () => {
    const { POST } = await import("@/app/api/mcp/route");
    const access = await connectedToken();
    const init = await POST(post(rpc("initialize", { protocolVersion: "2025-11-25" }), `Bearer ${access}`));
    expect(init.status).toBe(200);
    const list = await (await POST(post(rpc("tools/list"), `Bearer ${access}`))).json();
    expect(list.result.tools).toHaveLength(3);
    const call = await POST(post(rpc("tools/call", { name: "rap_call", arguments: { provider: "rap-humaniser", messages: [{ role: "user", content: "hi" }] } }), `Bearer ${access}`));
    const text = await call.text();
    expect(JSON.parse(text).result.structuredContent).toMatchObject({ answer: "Done.", charged: true });
    expect(relayed.at(-1)?.key).toBe(KEY);
    for (const out of [text, ...logs]) {
      expect(out).not.toContain(SECRET);
      expect(out).not.toContain(access);
    }
  });

  it("takes a Budget key directly from a command-line agent, and refuses a wrong one", async () => {
    const { POST } = await import("@/app/api/mcp/route");
    const ok = await (await POST(post(rpc("tools/call", { name: "rap_list_providers" }), `Bearer ${KEY}`))).json();
    expect(ok.result.structuredContent.providers[0].model).toBe("rap-humaniser");
    const wrong = await (await POST(post(rpc("tools/call", { name: "rap_list_providers" }), `Bearer rap_budget_${"z".repeat(40)}.${ID}`))).json();
    expect(wrong.result.structuredContent.error.code).toBe("budget_key_invalid");
  });

  it("answers POST only", async () => {
    const { GET } = await import("@/app/api/mcp/route");
    expect(GET().status).toBe(405);
  });
});
