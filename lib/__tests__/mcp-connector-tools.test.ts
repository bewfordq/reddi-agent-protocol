import { createHash, randomBytes } from "crypto";
import { BUDGET_USDC_MINT } from "@/lib/budget/network";
import type { BudgetProvider } from "@/lib/budget/providers";
import type { RelayResult } from "@/lib/budget/relay";
import type { SpenderRecord } from "@/lib/budget/store";
import { handleMcp } from "@/lib/mcp-connector/mcp";
import { MemoryConnectorStore, type ConnectionRecord } from "@/lib/mcp-connector/store";
import { callCost, TOOLS, type ToolDeps } from "@/lib/mcp-connector/tools";

const SERVER = randomBytes(32);
const SECRET = "rap_budget_" + "k".repeat(40);
const ID = "00112233445566778899aabbccddeeff";
const KEY = `${SECRET}.${ID}`;
const ACCESS = "rapc_at_" + "A".repeat(43);
const PAYEE = "Payee11111111111111111111111111111111111111";

const provider: BudgetProvider = {
  id: "humaniser",
  name: "RAP Humaniser",
  tagline: "Rewrites text to sound human",
  model: "rap-humaniser",
  payee: PAYEE,
  token: "USDC",
  pricing: { inputPerMillionUsd: "1", outputPerMillionUsd: "2" },
  endpoint: { kind: "url", url: "https://p.example/v1/chat/completions" },
};

const spender: SpenderRecord = {
  id: ID, spender: "S", spenderKey: "02", payer: "P", network: "solana-devnet", status: "open", budget: "Bud9et1111111111111111111111111111111111111", createdSlot: "1",
  mint: BUDGET_USDC_MINT["solana-devnet"].toBase58(), contact: {}, expectedPayees: [PAYEE],
  terms: { site: "x", programId: "p", mint: null, tokenName: "USDC", total: "4000000", judge: null, openSlots: "1", disputeSlots: "1", judgeSlots: "1", spenderMayWaive: true },
  agentSecretSha256: createHash("sha256").update(SECRET).digest("hex"), seen: {}, version: 1, createdAt: "x",
};

function served(cost: string, calls: number, content = "Hello there."): RelayResult {
  return {
    status: 200,
    headers: { "x-rap-budget-charged": "true", "x-rap-budget-slice-cost": cost, "x-rap-budget-slice-calls": String(calls) },
    bodyText: JSON.stringify({ choices: [{ message: { role: "assistant", content } }], usage: { prompt_tokens: 100, completion_tokens: 50 } }),
  };
}

function setup(relayAnswers: RelayResult[], over: Partial<ConnectionRecord> = {}) {
  const store = new MemoryConnectorStore();
  let clock = Date.parse("2026-12-11T01:00:00Z");
  const record: ConnectionRecord = {
    id: "c".repeat(32), network: "solana-devnet", spenderId: ID, budget: spender.budget!, clientName: "Claude", clientIdHash: "h", redirectUri: "https://claude.ai/api/mcp/auth_callback",
    status: "active", capBase: "2000000", spentBase: "0", expiresAt: "2027-01-01T00:00:00Z", version: 1, createdAt: "x", ...over,
  };
  store.rows.set(record.id, structuredClone(record));
  const bodies: string[] = [];
  const deps = (): ToolDeps => ({
    connection: { record: structuredClone(store.rows.get(record.id)!), accessToken: ACCESS, store, serverSecret: SERVER },
    budgetKey: KEY,
    spender: async () => spender,
    providers: () => [provider],
    status: async () => ({ address: spender.budget!, payer: "P", token: "USDC", mint: null, decimals: 6, total: "4000000", unreserved: "3000000", perProviderCap: "2000000", judge: null, createdSlot: "1", openEndsSlot: "9", closedSlot: null, closed: false, reviewFromOpenEnd: false, slot: "2", providers: [], slices: [], canClose: true }),
    relay: async (bodyText) => {
      bodies.push(bodyText);
      const next = relayAnswers.shift();
      if (!next) throw new Error("no more answers");
      return next;
    },
    nowMs: () => clock,
  });
  const call = (args: unknown) => handleMcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "rap_call", arguments: args } }, deps);
  return { store, deps, call, bodies, row: () => store.rows.get(record.id)!, advance: (ms: number) => (clock += ms) };
}

const ask = { provider: "rap-humaniser", messages: [{ role: "user", content: "Make this friendlier." }] };
const res = (reply: { body?: unknown }) => (reply.body as { result: { structuredContent: Record<string, unknown>; isError?: boolean } }).result;

describe("MCP protocol", () => {
  it("negotiates a version and lists the three tools with the right hints", async () => {
    const init = await handleMcp({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18" } }, () => { throw new Error("no tools needed"); });
    expect((init.body as { result: { protocolVersion: string } }).result.protocolVersion).toBe("2025-06-18");
    const list = await handleMcp({ jsonrpc: "2.0", id: 1, method: "tools/list" }, () => { throw new Error("no tools needed"); });
    const tools = (list.body as { result: { tools: typeof TOOLS } }).result.tools;
    expect(tools.map((t) => t.name)).toEqual(["rap_list_providers", "rap_budget_status", "rap_call"]);
    expect(tools.find((t) => t.name === "rap_call")!.annotations.readOnlyHint).toBe(false);
    expect(tools.filter((t) => t.annotations.readOnlyHint).map((t) => t.name)).toEqual(["rap_list_providers", "rap_budget_status"]);
    expect((await handleMcp({ jsonrpc: "2.0", method: "notifications/initialized" }, () => { throw new Error(); })).status).toBe(202);
    expect((await handleMcp([], () => { throw new Error(); })).status).toBe(400);
  });
});

describe("rap_call", () => {
  it("pays once, shows the answer and charge, and counts the cost against the app's cap (S1)", async () => {
    const s = setup([served("150", 1)]);
    const out = res(await s.call(ask));
    expect(out.isError).toBeUndefined();
    expect(out.structuredContent).toMatchObject({ provider: "RAP Humaniser", answer: "Hello there.", charged: true, receiptVerified: true });
    expect(JSON.parse(s.bodies[0])).toEqual({ model: "rap-humaniser", messages: ask.messages });
    // 100 in at 1 USDC/M + 50 out at 2 USDC/M = 200 base units by usage; no earlier slice reading, so usage is used.
    expect(s.row().spentBase).toBe("200");
    expect(s.row().slices?.[PAYEE]).toEqual({ cost: "150", calls: 1 });
    expect(s.row().inFlight).toBeUndefined();
  });

  it("charges by the slice's growth once it has seen the slice, including others' calls in between", async () => {
    const s = setup([served("150", 1), served("600", 3, "Second")]);
    await s.call(ask);
    await s.call({ ...ask, messages: [{ role: "user", content: "again, differently" }] });
    expect(s.row().spentBase).toBe(String(200 + 450));
  });

  it("refuses once the cap is reached and charges nothing (S5)", async () => {
    const s = setup([], { spentBase: "2000000" });
    const out = res(await s.call(ask));
    expect(out.structuredContent).toMatchObject({ error: { code: "connection_cap_reached" }, charged: false });
    expect(s.bodies).toHaveLength(0);
  });

  it("answers the same request within 2 minutes from the first call (S6)", async () => {
    const s = setup([served("150", 1)]);
    await s.call(ask);
    const again = res(await s.call(ask));
    expect(again.structuredContent).toMatchObject({ answer: "Hello there.", repeated: true });
    expect(s.bodies).toHaveLength(1);
    expect(s.row().spentBase).toBe("200");
    s.advance(121_000);
    await s.call(ask);
    expect(s.bodies).toHaveLength(2);
  });

  it("refuses a second call while one is running", async () => {
    const s = setup([], { inFlight: { requestHash: "x", until: "2026-12-11T01:04:00Z" } });
    expect(res(await s.call(ask)).structuredContent).toMatchObject({ error: { code: "call_in_progress" }, charged: false });
    expect(s.bodies).toHaveLength(0);
  });

  it("passes the relay's refusal codes through and charges nothing (S3)", async () => {
    const s = setup([{ status: 409, headers: { "x-rap-budget-charged": "false" }, bodyText: JSON.stringify({ error: { code: "budget_not_open", message: "This Budget is closed: it pays no more calls." }, charged: false }) }]);
    const out = res(await s.call(ask));
    expect(out.isError).toBe(true);
    expect(out.structuredContent).toMatchObject({ error: { code: "budget_not_open" }, charged: false });
    expect(s.row().spentBase).toBe("0");
    expect(s.row().inFlight).toBeUndefined();
  });

  it("tells the model not to retry when the charge is unknown", async () => {
    const s = setup([{ status: 502, headers: { "x-rap-budget-charged": "unknown" }, bodyText: JSON.stringify({ error: { code: "provider_unreachable", message: "RAP Humaniser could not be reached." }, charged: "unknown" }) }]);
    const out = res(await s.call(ask));
    expect(out.structuredContent).toMatchObject({ error: { code: "provider_unreachable" }, charged: "unknown" });
    expect(JSON.stringify(out)).toMatch(/do not retry/);
    expect(s.row().lastResult).toBeUndefined();
  });

  it("refuses bad input before anything is sent", async () => {
    const s = setup([]);
    for (const args of [undefined, {}, { provider: "x", messages: [] }, { provider: "x", messages: [{ role: "tool", content: "y" }] }, { ...ask, max_tokens: 0 }]) {
      expect(res(await s.call(args)).structuredContent).toMatchObject({ error: { code: "invalid_request" } });
    }
    expect(s.bodies).toHaveLength(0);
  });

  it("never puts the Budget key, secret or token in a result or the stored row (S4)", async () => {
    const s = setup([served("150", 1)]);
    const reply = JSON.stringify(await s.call(ask));
    const status = JSON.stringify(await handleMcp({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "rap_budget_status" } }, s.deps));
    const list = JSON.stringify(await handleMcp({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "rap_list_providers" } }, s.deps));
    const row = JSON.stringify(s.row());
    for (const text of [reply, status, list, row]) for (const secret of [SECRET, ACCESS]) expect(text).not.toContain(secret);
  });
});

describe("read-only tools", () => {
  it("lists the Budget's providers with prices (S1)", async () => {
    const s = setup([]);
    const out = res(await handleMcp({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "rap_list_providers" } }, s.deps));
    expect(out.structuredContent).toEqual({ token: "USDC", providers: [{ model: "rap-humaniser", name: "RAP Humaniser", about: "Rewrites text to sound human", inputPrice: "1", outputPrice: "2", priceUnit: "US dollars per million tokens" }] });
  });

  it("shows the Budget, this app's cap and spend, and its last calls (S2)", async () => {
    const s = setup([served("150", 1)]);
    await s.call(ask);
    const out = res(await handleMcp({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "rap_budget_status" } }, s.deps));
    expect(out.structuredContent).toMatchObject({ state: "open", token: "USDC", total: "4", notYetReserved: "3", thisApp: { name: "Claude", cap: "2", spent: "0.0002", left: "1.9998" } });
    expect((out.structuredContent.lastCalls as unknown[]).length).toBe(1);
  });
});

describe("callCost", () => {
  it("never counts a refused call and never goes negative", () => {
    expect(callCost({ charged: "false", slice: { cost: BigInt(5), calls: 1 } })).toBe(BigInt(0));
    expect(callCost({ charged: "true", slice: { cost: BigInt(5), calls: 2 }, before: { cost: "9", calls: 1 } })).toBe(BigInt(0));
    expect(callCost({ charged: "true", slice: { cost: BigInt(70), calls: 4 } })).toBe(BigInt(70));
    expect(callCost({ charged: "true", usage: { input: 1, output: 0 }, price: { input: BigInt(1), output: BigInt(1) } })).toBe(BigInt(1));
  });
});
