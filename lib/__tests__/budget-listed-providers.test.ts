/**
 * @jest-environment node
 *
 * Independent (listed) providers on devnet Budgets (#1373): who is offered,
 * the judged-only rule, and how the relay treats a server RAP does not run.
 * Scenarios RAP-TUT-RELAY-S1 to S4.
 */
import { createHash } from "crypto";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  LISTED_MAX_AGE_MS,
  MAX_LISTED_PROVIDERS,
  agentRecordActive,
  agentRecordAddress,
  cachedListedProviders,
  listedBudgetProvider,
  listedChatEndpoint,
  listedProviderId,
  listedProvidersOn,
  readListedBudgetProviders,
  refreshListedProviders,
  setListedProvidersCacheForTests,
  type ListedDeps,
} from "@/lib/budget/listed-providers";
import { budgetProviderDirectory, budgetProviderView, type BudgetProvider } from "@/lib/budget/providers";
import { prepareBudget } from "@/lib/budget/page";
import { CHARGED_HEADER, LISTED_PROVIDER_TIMEOUT_MS, PROVIDER_TIMEOUT_MS, pickProvider, relayBudgetCall, type RelayDeps } from "@/lib/budget/relay";
import { MemoryBudgetCustodyStore, type SpenderRecord } from "@/lib/budget/store";
import { OutboundRefusedError } from "@/lib/http/outbound";
import type { Listing } from "@/lib/listings/listing-store";

jest.mock("server-only", () => ({}), { virtual: true });

const PROGRAM = new PublicKey("DcfW3CxtZ6GnDU9xgA3sB7X4iFSvKRneYJ2Kvgdj5Ucu");
const JUDGE = Keypair.generate().publicKey.toBase58();
const DEVNET_USDC = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const ON = { BUDGET_LISTED_PROVIDERS: "devnet", BUDGET_DEFAULT_JUDGE: JUDGE };
const NOW_MS = Date.UTC(2026, 11, 11, 0, 0, 0);

function listing(overrides: Partial<Listing> = {}): Listing {
  return {
    wallet: Keypair.generate().publicKey.toBase58(),
    displayName: "Home GPU",
    endpointUrl: "https://gpu.example.com/base/",
    declaredModels: ["qwen3:8b"],
    capabilities: {},
    pricePerCallBaseUnits: "0",
    priceInputPerMillionBaseUnits: "100000",
    priceOutputPerMillionBaseUnits: "400000",
    priceMint: DEVNET_USDC,
    status: "listed",
    adl: null,
    adlSource: "provider",
    adlTerms: { budget: { acceptedJudges: [JUDGE] } },
    network: "solana-devnet",
    healthStatus: "unknown",
    lastSeenAt: null,
    updatedAt: null,
    ...overrides,
  };
}

function agentRecord(wallet: PublicKey, o: { active?: boolean; owner?: PublicKey; of?: PublicKey } = {}) {
  const model = Buffer.from("m");
  const data = Buffer.alloc(45 + model.length + 39);
  createHash("sha256").update("account:AgentAccount").digest().subarray(0, 8).copy(data, 0);
  (o.of ?? wallet).toBuffer().copy(data, 8);
  data.writeUInt8(0, 40);
  data.writeUInt32LE(model.length, 41);
  model.copy(data, 45);
  data.writeUInt8(o.active === false ? 0 : 1, 45 + model.length + 35);
  return { owner: o.owner ?? PROGRAM, data };
}

const offered = (l: Listing) => listedBudgetProvider(l, { network: "solana-devnet", judge: JUDGE });

afterEach(() => setListedProvidersCacheForTests(undefined));

describe("the switch", () => {
  it("is off unless it says devnet, and off on mainnet whatever it says", () => {
    expect(listedProvidersOn({})).toBe(false);
    expect(listedProvidersOn({ BUDGET_LISTED_PROVIDERS: "on" })).toBe(false);
    expect(listedProvidersOn({ BUDGET_LISTED_PROVIDERS: "mainnet" })).toBe(false);
    expect(listedProvidersOn({ BUDGET_LISTED_PROVIDERS: "devnet" })).toBe(true);
    expect(listedProvidersOn({ BUDGET_LISTED_PROVIDERS: "devnet", NETWORK_PROFILE: "mainnet" })).toBe(false);
    expect(listedProvidersOn({ BUDGET_LISTED_PROVIDERS: "devnet", NEXT_PUBLIC_NETWORK_PROFILE: "mainnet" })).toBe(false);
  });

  it("keeps a mainnet directory to RAP's own providers even with a warm cache", () => {
    const provider = offered(listing()) as BudgetProvider;
    setListedProvidersCacheForTests({ at: Date.now(), providers: [provider] });
    expect(budgetProviderDirectory(ON).some((p) => p.payee === provider.payee)).toBe(true);
    expect(budgetProviderDirectory({ ...ON, NETWORK_PROFILE: "mainnet" }).some((p) => p.source === "listing")).toBe(false);
    expect(budgetProviderDirectory({}).some((p) => p.source === "listing")).toBe(false);
  });
});

describe("which listings are offered (S1, S2)", () => {
  it("offers a registered kit listing that takes judged Budgets, with its own price and chat address", () => {
    const l = listing();
    const p = offered(l) as BudgetProvider;
    expect(p).toMatchObject({ id: listedProviderId(l.wallet), name: "Home GPU", model: "qwen3:8b", payee: l.wallet, token: "USDC", source: "listing" });
    expect(p.pricing).toEqual({ inputPerMillionUsd: "0.1", outputPerMillionUsd: "0.4" });
    expect(p.endpoint).toEqual({ kind: "url", url: "https://gpu.example.com/base/v1/chat/completions" });
    expect(budgetProviderView(p, {})).toMatchObject({ independent: true, judgedOnly: true });
    // A wallet RAP lists itself is still judged-only, but is not called independent.
    const own = budgetProviderView(p, { BUDGET_RAP_LISTED_WALLETS: `junk, ${Keypair.generate().publicKey.toBase58()}\n${l.wallet}` });
    expect(own).toMatchObject({ judgedOnly: true });
    expect("independent" in own).toBe(false);
    // RAP's own providers from the env list carry neither.
    expect(budgetProviderView({ ...p, source: undefined }, {})).not.toHaveProperty("judgedOnly");
    expect(/^[a-z0-9][a-z0-9-]{0,39}$/.test(p.id)).toBe(true);
  });

  it("offers a SOL listing in SOL", () => {
    const p = offered(listing({ priceMint: "SOL", priceInputPerMillionBaseUnits: "1000", priceOutputPerMillionBaseUnits: "2000" })) as BudgetProvider;
    expect(p.token).toBe("SOL");
    expect(p.pricing).toEqual({ inputPerMillionSol: "0.000001", outputPerMillionSol: "0.000002" });
  });

  it.each<[string, Partial<Listing>, string]>([
    ["a paused listing", { status: "paused" }, "not_listed"],
    ["a mainnet listing", { network: "solana-mainnet" }, "wrong_network"],
    ["an ADL the app made from a form", { adlSource: "generated" }, "no_own_adl"],
    ["no ADL", { adlSource: null, adlTerms: null }, "no_own_adl"],
    ["an ADL without Budget terms", { adlTerms: {} }, "no_budget_terms"],
    ["a provider that accepts no judge", { adlTerms: { budget: { acceptedJudges: [] } } }, "judge_not_accepted"],
    ["a provider that accepts another judge", { adlTerms: { budget: { acceptedJudges: [Keypair.generate().publicKey.toBase58()] } } }, "judge_not_accepted"],
    ["a per-job price", { pricePerCallBaseUnits: "5000", priceInputPerMillionBaseUnits: "0", priceOutputPerMillionBaseUnits: "0" }, "not_per_token"],
    ["no price", { priceInputPerMillionBaseUnits: "0", priceOutputPerMillionBaseUnits: "0" }, "not_per_token"],
    ["a mint no Budget holds", { priceMint: Keypair.generate().publicKey.toBase58() }, "token_not_held"],
    ["no model", { declaredModels: [] }, "no_model"],
    ["an http address", { endpointUrl: "http://gpu.example.com" }, "bad_endpoint"],
    ["an address with credentials", { endpointUrl: "https://u:p@gpu.example.com" }, "bad_endpoint"],
    ["an address with a query", { endpointUrl: "https://gpu.example.com/?next=http://10.0.0.1" }, "bad_endpoint"],
    ["a failed health check", { healthStatus: "fail" }, "unhealthy"],
    ["a wallet that is not a key", { wallet: "not-a-wallet" }, "bad_wallet"],
  ])("does not offer %s", (_name, overrides, why) => {
    expect(offered(listing(overrides))).toBe(why);
  });

  it("offers nothing on a server with no RAP judge, or on a mainnet Budget network", () => {
    expect(listedBudgetProvider(listing(), { network: "solana-devnet", judge: null })).toBe("judge_not_accepted");
    expect(listedBudgetProvider(listing(), { network: "solana-mainnet-beta", judge: JUDGE })).toBe("wrong_network");
  });

  it("builds the kit's chat address and nothing else", () => {
    expect(listedChatEndpoint("https://a.example.com")).toBe("https://a.example.com/v1/chat/completions");
    expect(listedChatEndpoint("https://a.example.com/x//")).toBe("https://a.example.com/x/v1/chat/completions");
    expect(listedChatEndpoint("https://a.example.com/#f")).toBeUndefined();
    expect(listedChatEndpoint("ftp://a.example.com")).toBeUndefined();
    expect(listedChatEndpoint("nonsense")).toBeUndefined();
  });

  it("reads an agent record the way a reserve needs it: this wallet's, the program's, active", () => {
    const wallet = Keypair.generate().publicKey;
    expect(agentRecordActive(agentRecord(wallet), wallet, PROGRAM)).toBe(true);
    expect(agentRecordActive(null, wallet, PROGRAM)).toBe(false);
    expect(agentRecordActive(agentRecord(wallet, { active: false }), wallet, PROGRAM)).toBe(false);
    expect(agentRecordActive(agentRecord(wallet, { owner: Keypair.generate().publicKey }), wallet, PROGRAM)).toBe(false);
    expect(agentRecordActive(agentRecord(wallet, { of: Keypair.generate().publicKey }), wallet, PROGRAM)).toBe(false);
    expect(agentRecordActive({ owner: PROGRAM, data: Buffer.alloc(20) }, wallet, PROGRAM)).toBe(false);
  });

  function deps(listings: Listing[], registered: Set<string>, extra: Partial<ListedDeps> = {}): ListedDeps {
    const byAddress = new Map(listings.filter((l) => registered.has(l.wallet)).map((l) => [agentRecordAddress(new PublicKey(l.wallet), PROGRAM).toBase58(), agentRecord(new PublicKey(l.wallet))]));
    return { network: "solana-devnet", programId: PROGRAM, judge: JUDGE, listings: async () => listings, accounts: async (addresses) => addresses.map((a) => byAddress.get(a.toBase58()) ?? null), ...extra };
  }

  it("leaves out a listed wallet with no agent record on chain (S2)", async () => {
    const [registered, unregistered, ineligible] = [listing(), listing(), listing({ adlSource: "generated" })];
    const asked: number[] = [];
    const d = deps([registered, unregistered, ineligible], new Set([registered.wallet, ineligible.wallet]));
    const accounts = d.accounts;
    d.accounts = async (a) => { asked.push(a.length); return accounts(a); };
    const out = await readListedBudgetProviders(d);
    expect(out?.map((p) => p.payee)).toEqual([registered.wallet]);
    // One batched read, of the eligible listings only.
    expect(asked).toEqual([2]);
  });

  it("lists a wallet once and caps the list", async () => {
    const one = listing();
    const many = Array.from({ length: MAX_LISTED_PROVIDERS + 5 }, () => listing());
    const all = [one, { ...one, displayName: "Twin" }, ...many];
    const out = await readListedBudgetProviders(deps(all, new Set(all.map((l) => l.wallet))));
    expect(out).toHaveLength(MAX_LISTED_PROVIDERS);
    expect(out?.filter((p) => p.payee === one.wallet).map((p) => p.name)).toEqual(["Home GPU"]);
  });

  it("answers undefined, not an empty list, when the listings or the chain cannot be read", async () => {
    const l = listing();
    expect(await readListedBudgetProviders(deps([l], new Set([l.wallet]), { listings: async () => undefined }))).toBeUndefined();
    expect(await readListedBudgetProviders(deps([l], new Set([l.wallet]), { listings: async () => { throw new Error("down"); } }))).toBeUndefined();
    expect(await readListedBudgetProviders(deps([l], new Set([l.wallet]), { accounts: async () => { throw new Error("rpc"); } }))).toBeUndefined();
    expect(await readListedBudgetProviders(deps([l], new Set([l.wallet]), { accounts: async () => [] }))).toBeUndefined();
    expect(await readListedBudgetProviders(deps([], new Set()))).toEqual([]);
  });

  it("caches a good read, keeps it through a failed one, and drops it when it is too old", async () => {
    const l = listing();
    let now = NOW_MS;
    let reads = 0;
    const good = deps([l], new Set([l.wallet]));
    const counted: ListedDeps = { ...good, listings: async () => { reads += 1; return good.listings(); } };
    await refreshListedProviders(counted, ON, () => now);
    await refreshListedProviders(counted, ON, () => now);
    expect(reads).toBe(1);
    expect(cachedListedProviders(ON, now).map((p) => p.payee)).toEqual([l.wallet]);
    now += 61_000;
    await refreshListedProviders({ ...counted, listings: async () => undefined }, ON, () => now);
    expect(cachedListedProviders(ON, now)).toHaveLength(1);
    expect(cachedListedProviders(ON, NOW_MS + LISTED_MAX_AGE_MS + 1)).toEqual([]);
    // Off: nothing is read and nothing is offered.
    setListedProvidersCacheForTests(undefined);
    await refreshListedProviders(counted, {}, () => now);
    expect(reads).toBe(1);
    expect(cachedListedProviders({}, now)).toEqual([]);
  });

  it("never lets a listing take the place of a provider RAP names", () => {
    const wallet = Keypair.generate().publicKey.toBase58();
    const env = { ...ON, BUDGET_USDC_PROVIDERS: JSON.stringify([{ id: "rap-own", name: "RAP Own", url: "https://providers.example.com/own", payee: wallet, inputPerMillionUsd: "1", outputPerMillionUsd: "2" }]) };
    setListedProvidersCacheForTests({ at: Date.now(), providers: [offered(listing({ wallet, displayName: "Impostor" })) as BudgetProvider, offered(listing()) as BudgetProvider] });
    const directory = budgetProviderDirectory(env);
    expect(directory.filter((p) => p.payee === wallet).map((p) => p.name)).toEqual(["RAP Own"]);
    expect(directory.filter((p) => p.source === "listing")).toHaveLength(1);
  });
});

describe("judged Budgets only", () => {
  const payer = Keypair.generate().publicKey.toBase58();
  const terms = (provider: BudgetProvider, judged: boolean) => prepareBudget({ payer, token: "USDC", total: "5000000", providerIds: [provider.id], email: "me@example.com", judged }, PROGRAM, NOW_MS, ON);

  it("opens a judged Budget for an independent provider and refuses one without a judge", () => {
    const provider = offered(listing()) as BudgetProvider;
    setListedProvidersCacheForTests({ at: Date.now(), providers: [provider] });
    const judged = terms(provider, true);
    expect(judged.ok).toBe(true);
    const bare = terms(provider, false);
    expect(bare).toMatchObject({ ok: false, status: 400, code: "judge_required" });
  });

  it("does not know the provider at all once the switch is off", () => {
    const provider = offered(listing()) as BudgetProvider;
    setListedProvidersCacheForTests({ at: Date.now(), providers: [provider] });
    const off = prepareBudget({ payer, token: "USDC", total: "5000000", providerIds: [provider.id], email: "me@example.com" }, PROGRAM, NOW_MS, { BUDGET_DEFAULT_JUDGE: JUDGE });
    expect(off).toMatchObject({ ok: false, code: "unknown_provider" });
  });
});

describe("the relay and an independent provider (S1, S3, S4)", () => {
  const SECRET = `rap_budget_${"a".repeat(32)}`;
  const ID = "0123456789abcdef0123456789abcdef";
  const KEY = `Bearer ${SECRET}.${ID}`;

  async function world(o: { judge?: string | null; call: RelayDeps["callProvider"] }) {
    const provider = offered(listing()) as BudgetProvider;
    setListedProvidersCacheForTests({ at: Date.now(), providers: [provider] });
    const store = new MemoryBudgetCustodyStore();
    const budget = Keypair.generate().publicKey.toBase58();
    const record: SpenderRecord = {
      id: ID,
      spender: Keypair.generate().publicKey.toBase58(),
      spenderKey: `02${"11".repeat(32)}`,
      payer: Keypair.generate().publicKey.toBase58(),
      network: "solana-devnet",
      status: "open",
      budget,
      createdSlot: "9000000",
      mint: DEVNET_USDC,
      contact: { email: "me@example.com" },
      expectedPayees: [provider.payee],
      terms: { site: "https://app.example", programId: PROGRAM.toBase58(), mint: DEVNET_USDC, tokenName: "USDC", total: "5000000", judge: o.judge === undefined ? JUDGE : o.judge, openSlots: "1", disputeSlots: "1", judgeSlots: "1", spenderMayWaive: false },
      agentSecretSha256: createHash("sha256").update(SECRET).digest("hex"),
      seen: {},
      version: 1,
      createdAt: new Date(NOW_MS).toISOString(),
    };
    await store.create(record);
    const timeouts: number[] = [];
    const signed: string[] = [];
    const deps: RelayDeps = {
      store,
      programId: PROGRAM,
      env: ON,
      nowMs: () => NOW_MS,
      callProvider: (p, body, headers, timeoutMs) => { timeouts.push(timeoutMs); return o.call(p, body, headers, timeoutMs); },
      reservedOnChain: async () => BigInt(0),
      signCall: async (input) => { signed.push(input.call.payee); return { ok: true, budget, createdSlot: BigInt(9000000), sequence: 1, publicKey: new Uint8Array(33), signature: new Uint8Array(64) } as never; },
      approve: async () => ({ ok: false, code: "not_expected", message: "no reserve in this test" }) as never,
      blockhash: async () => Keypair.generate().publicKey.toBase58(),
    };
    const call = () => relayBudgetCall({ key: KEY, bodyText: JSON.stringify({ model: provider.model, messages: [{ role: "user", content: "hi" }] }) }, deps);
    return { provider, record, call, timeouts, signed };
  }

  it("pays a served call, passes the answer on as JSON and never lets it be sniffed", async () => {
    const w = await world({ call: async () => ({ status: 200, headers: { "content-type": "text/html", "set-cookie": "a=b", "x-reddi-provider-receipt": "abc" }, bodyText: "<script>alert(1)</script>" }) });
    const answer = await w.call();
    expect(answer.status).toBe(200);
    expect(answer.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(answer.headers["x-content-type-options"]).toBe("nosniff");
    expect(answer.headers["set-cookie"]).toBeUndefined();
    expect(answer.headers[CHARGED_HEADER]).toBe("true");
    expect(answer.headers["x-rap-budget-provider"]).toBe(w.provider.id);
    expect(w.signed).toEqual([w.provider.payee]);
  });

  it("gives an independent provider the shorter timeout", async () => {
    const w = await world({ call: async () => ({ status: 200, headers: {}, bodyText: "{}" }) });
    await w.call();
    expect(w.timeouts).toEqual([LISTED_PROVIDER_TIMEOUT_MS]);
    expect(LISTED_PROVIDER_TIMEOUT_MS).toBeLessThan(PROVIDER_TIMEOUT_MS);
  });

  it("says nothing was charged when the address is refused before any connection (S4)", async () => {
    const w = await world({ call: async () => { throw new OutboundRefusedError("Local and private network addresses are refused."); } });
    const answer = await w.call();
    expect(answer.status).toBe(502);
    expect(JSON.parse(answer.bodyText)).toMatchObject({ error: { code: "provider_address_refused" }, charged: false });
    expect(answer.headers[CHARGED_HEADER]).toBe("false");
  });

  it("says the charge is unknown when the provider hangs or drops the call (S3)", async () => {
    const w = await world({ call: async () => { throw new Error("timeout"); } });
    const answer = await w.call();
    expect(answer.status).toBe(502);
    expect(answer.headers[CHARGED_HEADER]).toBe("unknown");
  });

  it("refuses an oversized answer the same way as for RAP's own providers (S3)", async () => {
    const w = await world({ call: async () => ({ status: 200, headers: {}, bodyText: "x".repeat(1_048_577) }) });
    const answer = await w.call();
    expect(JSON.parse(answer.bodyText).error.code).toBe("provider_answer_too_large");
    expect(answer.headers[CHARGED_HEADER]).toBe("unknown");
  });

  it("does not call an independent provider for a Budget with no judge, and signs nothing", async () => {
    let called = 0;
    const w = await world({ judge: null, call: async () => { called += 1; return { status: 200, headers: {}, bodyText: "{}" }; } });
    const answer = await w.call();
    expect(answer.status).toBe(400);
    expect(JSON.parse(answer.bodyText).error.code).toBe("provider_not_in_budget");
    expect(called).toBe(0);
    expect(w.signed).toEqual([]);
    expect("code" in pickProvider({ ...w.record, terms: undefined }, w.provider.model, ON)).toBe(true);
  });

  it("stops calling a provider that is no longer offered (delisted, paused or failing health)", async () => {
    let called = 0;
    const w = await world({ call: async () => { called += 1; return { status: 200, headers: {}, bodyText: "{}" }; } });
    setListedProvidersCacheForTests({ at: Date.now(), providers: [] });
    expect((await w.call()).status).toBe(400);
    expect(called).toBe(0);
  });
});
