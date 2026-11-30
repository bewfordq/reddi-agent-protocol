/**
 * @jest-environment node
 */
import { Keypair } from "@solana/web3.js";
import { budgetOpenProblem, checkBudgetCluster, type ClusterGateState } from "@/lib/budget/cluster-gate";
import { BUDGET_AUDD_MINT, BUDGET_NETWORK_TOKENS, BUDGET_USDC_MINT, budgetNetwork, budgetProgramIdFor, budgetTokenForMint, budgetTokensOn, MAINNET_BUDGET_CAPS } from "@/lib/budget/network";
import { budgetTermsProblem } from "@/lib/budget/custody";
import { pickProvider } from "@/lib/budget/relay";
import { parseUsdcProviders } from "@/lib/budget/providers";
import { openBudgetLimits, openBudgetRoom } from "@/lib/budget/open-limits";
import { emailProof } from "@/lib/budget/email-confirm";
import { budgetTokens, prepareBudget } from "@/lib/budget/page";
import { BUDGET_RATE_RULES, budgetRateLimited, supabaseCounter, type DurableCounter } from "@/lib/budget/rate-limit";
import { GENESIS_HASH, type BudgetCustodyStore, type SpenderRecord } from "@/lib/budget/store";
import devnetProfile from "@/config/networks/devnet.json";
import mainnetProfile from "@/config/networks/mainnet.json";

const MAINNET = { NETWORK_PROFILE: "mainnet" };
const PROGRAM = Keypair.generate().publicKey;
const JUDGE = Keypair.generate().publicKey.toBase58();
const usdc = [1, 2].map((n) => ({ id: `rap-usdc-${n}`, name: `RAP ${n}`, url: `https://providers.example/${n}`, payee: Keypair.generate().publicKey.toBase58(), inputPerMillionUsd: "1", outputPerMillionUsd: "2" }));
const audd = [1, 2].map((n) => ({ id: `rap-audd-${n}`, name: `RAP ${n} (AUDD)`, url: `https://providers.example/audd-${n}`, payee: Keypair.generate().publicKey.toBase58(), token: "AUDD", inputPerMillionAudd: "1.5", outputPerMillionAudd: "3" }));
const MAINNET_ENV = { ...MAINNET, BUDGET_DEFAULT_JUDGE: JUDGE, BUDGET_USDC_PROVIDERS: JSON.stringify([...usdc, ...audd]), BUDGET_EMAIL_CONFIRM_SECRET: "x".repeat(40) };
const payer = Keypair.generate().publicKey.toBase58();

describe("Budget network: one cluster per build", () => {
  it("picks the network from the build's profile, devnet by default and for local profiles", () => {
    expect(budgetNetwork({})).toBe("solana-devnet");
    expect(budgetNetwork({ NETWORK_PROFILE: "local-surfpool" })).toBe("solana-devnet");
    expect(budgetNetwork(MAINNET)).toBe("solana-mainnet-beta");
  });

  it("takes each network's program from its committed profile and Circle's USDC mint", () => {
    expect(budgetProgramIdFor("solana-devnet").toBase58()).toBe(devnetProfile.programs.escrowProgramId);
    expect(budgetProgramIdFor("solana-mainnet-beta").toBase58()).toBe(mainnetProfile.programs.escrowProgramId);
    expect(BUDGET_USDC_MINT["solana-mainnet-beta"].toBase58()).toBe("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
    expect(budgetTokens("solana-mainnet-beta").USDC.mint?.toBase58()).toBe("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
  });

  it("can offer USDC, AUDD and SOL on mainnet, and only USDC until each is switched on", () => {
    expect(BUDGET_NETWORK_TOKENS["solana-mainnet-beta"]).toEqual(["USDC", "AUDD", "SOL"]);
    const tokens = budgetTokens("solana-mainnet-beta", {});
    expect(tokens.SOL.offered).toBe(false);
    expect(tokens.AUDD.offered).toBe(false);
    expect(tokens.USDC).toMatchObject({ offered: true, min: MAINNET_BUDGET_CAPS.USDC.min, max: BigInt(100_000_000) });
    expect(budgetTokens("solana-devnet", {}).SOL.offered).toBe(true);
    expect(budgetTokens("solana-devnet", {}).AUDD.offered).toBe(false);
  });

  it("switches each mainnet token on by name, and refuses a list with a name it does not know as a whole", () => {
    expect(budgetTokensOn("solana-mainnet-beta", { BUDGET_MAINNET_TOKENS: "USDC,AUDD" })).toEqual(["USDC", "AUDD"]);
    expect(budgetTokensOn("solana-mainnet-beta", { BUDGET_MAINNET_TOKENS: " audd , usdc " })).toEqual(["USDC", "AUDD"]);
    // SOL is switched on by name like the others, and stays off when the list leaves it out.
    expect(budgetTokensOn("solana-mainnet-beta", { BUDGET_MAINNET_TOKENS: "USDC,AUDD,SOL" })).toEqual(["USDC", "AUDD", "SOL"]);
    expect(budgetTokensOn("solana-mainnet-beta", { BUDGET_MAINNET_TOKENS: "sol" })).toEqual(["SOL"]);
    expect(budgetTokens("solana-mainnet-beta", { BUDGET_MAINNET_TOKENS: "USDC,SOL" }).SOL.offered).toBe(true);
    expect(budgetTokens("solana-mainnet-beta", { BUDGET_MAINNET_TOKENS: "USDC,AUDD" }).SOL.offered).toBe(false);
    expect(budgetTokensOn("solana-mainnet-beta", { BUDGET_MAINNET_TOKENS: "USDC,SOLANA" })).toEqual(["USDC"]);
    expect(budgetTokensOn("solana-mainnet-beta", { BUDGET_MAINNET_TOKENS: "AUDD" })).toEqual(["AUDD"]);
    expect(budgetTokensOn("solana-mainnet-beta", { BUDGET_MAINNET_TOKENS: "USDC,AUD" })).toEqual(["USDC"]);
    expect(budgetTokensOn("solana-mainnet-beta", { BUDGET_MAINNET_TOKENS: "USDC,PYUSD" })).toEqual(["USDC"]);
    expect(budgetTokensOn("solana-mainnet-beta", { BUDGET_MAINNET_TOKENS: " , " })).toEqual(["USDC"]);
    // Devnet ignores the switch.
    expect(budgetTokensOn("solana-devnet", { BUDGET_MAINNET_TOKENS: "USDC" })).toEqual(["SOL", "USDC"]);
  });

  it("caps each mainnet Budget at 100 USDC, 150 AUDD or 1 SOL", () => {
    const tokens = budgetTokens("solana-mainnet-beta", { BUDGET_MAINNET_TOKENS: "USDC,AUDD,SOL" });
    expect(tokens.SOL).toMatchObject({ offered: true, mint: null, min: BigInt(10_000_000), max: BigInt(1_000_000_000), decimals: 9 });
    expect(tokens.SOL.defaultTotal >= tokens.SOL.min && tokens.SOL.defaultTotal <= tokens.SOL.max).toBe(true);
    expect(tokens.USDC).toMatchObject({ offered: true, min: BigInt(1_000_000), max: BigInt(100_000_000) });
    expect(tokens.AUDD).toMatchObject({ offered: true, min: BigInt(1_500_000), max: BigInt(150_000_000), decimals: 6 });
    expect(tokens.AUDD.mint?.toBase58()).toBe("AUDDttiEpCydTm7joUMbYddm72jAWXZnCpPZtDoxqBSw");
  });

  it("names a Budget's token by its mint, and no token for a mint the network does not offer", () => {
    expect(budgetTokenForMint("solana-mainnet-beta", null)).toBe("SOL");
    expect(budgetTokenForMint("solana-mainnet-beta", BUDGET_USDC_MINT["solana-mainnet-beta"])).toBe("USDC");
    expect(budgetTokenForMint("solana-mainnet-beta", BUDGET_AUDD_MINT["solana-mainnet-beta"]!.toBase58())).toBe("AUDD");
    expect(budgetTokenForMint("solana-devnet", BUDGET_AUDD_MINT["solana-mainnet-beta"]!)).toBeUndefined();
    expect(budgetTokenForMint("solana-mainnet-beta", "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo")).toBeUndefined();
  });
});

describe("Budget signer: signed terms stay inside the launch caps", () => {
  const AUDD = "AUDDttiEpCydTm7joUMbYddm72jAWXZnCpPZtDoxqBSw";
  const signed = (tokenName: string, mint: string | null, total: bigint, network: "solana-devnet" | "solana-mainnet-beta" = "solana-mainnet-beta") => ({
    network,
    terms: { site: "app.example", programId: PROGRAM.toBase58(), mint, tokenName, total, judge: null, openSlots: BigInt(1), disputeSlots: BigInt(1), judgeSlots: BigInt(1), spenderMayWaive: true },
  });

  it("takes each token at its cap and refuses one unit more", () => {
    expect(budgetTermsProblem(signed("AUDD", AUDD, BigInt(150_000_000)))).toBeUndefined();
    expect(budgetTermsProblem(signed("AUDD", AUDD, BigInt(150_000_001)))).toMatch(/launch caps/);
    expect(budgetTermsProblem(signed("AUDD", AUDD, BigInt(1_499_999)))).toMatch(/launch caps/);
    expect(budgetTermsProblem(signed("USDC", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", BigInt(100_000_000)))).toBeUndefined();
    expect(budgetTermsProblem(signed("SOL", null, BigInt(1_000_000_000)))).toBeUndefined();
    expect(budgetTermsProblem(signed("SOL", null, BigInt(1_000_000_001)))).toMatch(/launch caps/);
    expect(budgetTermsProblem(signed("SOL", null, BigInt(9_999_999)))).toMatch(/launch caps/);
    // SOL under a token's name, or a token under SOL's, is refused.
    expect(budgetTermsProblem(signed("USDC", null, BigInt(5_000_000)))).toMatch(/token/);
    expect(budgetTermsProblem(signed("SOL", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", BigInt(5_000_000)))).toMatch(/token/);
    expect(budgetTermsProblem(signed("USDC", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", BigInt(100_000_001)))).toMatch(/launch caps/);
  });

  it("refuses a token under another name, an unknown mint, and AUDD on devnet", () => {
    expect(budgetTermsProblem(signed("USDC", AUDD, BigInt(5_000_000)))).toMatch(/token/);
    expect(budgetTermsProblem(signed("PYUSD", "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo", BigInt(5_000_000)))).toMatch(/token/);
    expect(budgetTermsProblem(signed("AUDD", AUDD, BigInt(5_000_000), "solana-devnet"))).toMatch(/token/);
    // Devnet keeps the program's own ceilings.
    expect(budgetTermsProblem(signed("SOL", null, BigInt(5_000_000_000), "solana-devnet"))).toBeUndefined();
  });
});

describe("Budget terms on mainnet", () => {
  const proof = emailProof({ network: "solana-mainnet-beta", payer, email: "me@example.com", env: MAINNET_ENV });
  const terms = (token: string, total: string) => ({ payer, token, total, providerIds: usdc.map((p) => p.id), email: "me@example.com", emailProof: proof });

  it("asks for a confirmed alert email on mainnet", () => {
    expect(prepareBudget({ ...terms("USDC", "5000000"), emailProof: undefined }, PROGRAM, Date.now(), MAINNET_ENV)).toMatchObject({ ok: false, code: "email_unconfirmed" });
  });

  it("refuses SOL, too little and too much, and takes a USDC Budget inside the caps", () => {
    expect(prepareBudget(terms("SOL", "100000000"), PROGRAM, Date.now(), MAINNET_ENV)).toMatchObject({ ok: false, code: "token_not_offered" });
    expect(prepareBudget(terms("USDC", "999999"), PROGRAM, Date.now(), MAINNET_ENV)).toMatchObject({ ok: false, code: "amount_too_small" });
    expect(prepareBudget(terms("USDC", "100000001"), PROGRAM, Date.now(), MAINNET_ENV)).toMatchObject({ ok: false, code: "amount_too_large" });
    const prepared = prepareBudget(terms("USDC", "5000000"), PROGRAM, Date.now(), MAINNET_ENV);
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    const message = Buffer.from(prepared.message, "base64").toString("utf8");
    expect(message).toContain("solana-mainnet-beta");
    expect(message).toContain("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
  });

  it("takes an AUDD Budget only once AUDD is switched on, with AUDD providers, inside 1.5 to 150 AUDD", () => {
    const auddTerms = (total: string, ids = audd.map((p) => p.id)) => ({ ...terms("AUDD", total), providerIds: ids });
    expect(prepareBudget(auddTerms("10000000"), PROGRAM, Date.now(), MAINNET_ENV)).toMatchObject({ ok: false, code: "token_not_offered" });
    const on = { ...MAINNET_ENV, BUDGET_MAINNET_TOKENS: "USDC,AUDD" };
    expect(prepareBudget(auddTerms("150000001"), PROGRAM, Date.now(), on)).toMatchObject({ ok: false, code: "amount_too_large" });
    expect(prepareBudget(auddTerms("1499999"), PROGRAM, Date.now(), on)).toMatchObject({ ok: false, code: "amount_too_small" });
    expect(prepareBudget(auddTerms("10000000", usdc.map((p) => p.id)), PROGRAM, Date.now(), on)).toMatchObject({ ok: false, code: "provider_token_mismatch" });
    const prepared = prepareBudget(auddTerms("150000000"), PROGRAM, Date.now(), on);
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    const message = Buffer.from(prepared.message, "base64").toString("utf8");
    expect(message).toContain("token: AUDD (AUDDttiEpCydTm7joUMbYddm72jAWXZnCpPZtDoxqBSw)");
    // USDC still opens alone with AUDD switched off.
    expect(prepareBudget(terms("USDC", "5000000"), PROGRAM, Date.now(), MAINNET_ENV).ok).toBe(true);
  });

  it("opens a mainnet SOL Budget with a kit provider paid in SOL only once the switch names SOL", () => {
    const sol = { ...usdc[0], id: "rap-sol-1", payee: Keypair.generate().publicKey.toBase58(), token: "SOL", inputPerMillionUsd: undefined, outputPerMillionUsd: undefined, inputPerMillionSol: "0.005", outputPerMillionSol: "0.000000025" };
    const listed = { ...MAINNET_ENV, BUDGET_USDC_PROVIDERS: JSON.stringify([...usdc, sol]) };
    const parsed = parseUsdcProviders(listed.BUDGET_USDC_PROVIDERS);
    expect(parsed.map((p) => p.id)).toEqual(["rap-usdc-1", "rap-usdc-2", "rap-sol-1"]);
    expect(parsed[2]).toMatchObject({ token: "SOL", pricing: { inputPerMillionSol: "0.005", outputPerMillionSol: "0.000000025" } });
    // Off by default.
    expect(prepareBudget({ ...terms("SOL", "100000000"), providerIds: ["rap-sol-1"] }, PROGRAM, Date.now(), listed)).toMatchObject({ ok: false, code: "token_not_offered" });
    const on = { ...listed, BUDGET_MAINNET_TOKENS: "USDC,SOL" };
    const made = prepareBudget({ ...terms("SOL", "100000000"), providerIds: ["rap-sol-1"] }, PROGRAM, Date.now(), on);
    expect(made.ok).toBe(true);
    // Above the 1 SOL cap, and a USDC provider in a SOL Budget, are refused.
    expect(prepareBudget({ ...terms("SOL", "1000000001"), providerIds: ["rap-sol-1"] }, PROGRAM, Date.now(), on).ok).toBe(false);
    expect(prepareBudget({ ...terms("SOL", "100000000"), providerIds: ["rap-usdc-1"] }, PROGRAM, Date.now(), on).ok).toBe(false);
  });

  it("leaves out a SOL kit provider priced in dollars, or with more than 9 decimals", () => {
    const base = { ...usdc[0], id: "rap-sol-1", payee: Keypair.generate().publicKey.toBase58(), token: "SOL" };
    expect(parseUsdcProviders(JSON.stringify([base]))).toEqual([]);
    expect(parseUsdcProviders(JSON.stringify([{ ...base, inputPerMillionSol: "0.0000000001", outputPerMillionSol: "1" }]))).toEqual([]);
  });

  it("lists an AUDD provider at its AUDD price, and leaves out one priced only in dollars", () => {
    const listed = parseUsdcProviders(JSON.stringify(audd));
    expect(listed.map((p) => p.pricing)).toEqual([
      { inputPerMillionAudd: "1.5", outputPerMillionAudd: "3" },
      { inputPerMillionAudd: "1.5", outputPerMillionAudd: "3" },
    ]);
    const inDollars = { ...audd[0], inputPerMillionAudd: undefined, outputPerMillionAudd: undefined, inputPerMillionUsd: "1", outputPerMillionUsd: "2" };
    expect(parseUsdcProviders(JSON.stringify([inDollars]))).toEqual([]);
    expect(parseUsdcProviders(JSON.stringify(usdc))[0].pricing).toEqual({ inputPerMillionUsd: "1", outputPerMillionUsd: "2" });
  });

  it("lets the relay pick only providers paid in the Budget's own token", () => {
    const record = { network: "solana-mainnet-beta", mint: "AUDDttiEpCydTm7joUMbYddm72jAWXZnCpPZtDoxqBSw", expectedPayees: [...usdc, ...audd].map((p) => p.payee) } as unknown as SpenderRecord;
    expect(pickProvider(record, "rap-audd-1", MAINNET_ENV)).toMatchObject({ id: "rap-audd-1", token: "AUDD" });
    expect(pickProvider(record, "rap-usdc-1", MAINNET_ENV)).toMatchObject({ code: "provider_not_in_budget" });
    const unknown = { ...record, mint: "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo" } as SpenderRecord;
    expect(pickProvider(unknown, "rap-audd-1", MAINNET_ENV)).toMatchObject({ code: "provider_not_in_budget" });
  });

  it("refuses a mainnet Budget without the RAP judge", () => {
    const env = { ...MAINNET_ENV, BUDGET_DEFAULT_JUDGE: "" };
    expect(prepareBudget(terms("USDC", "5000000"), PROGRAM, Date.now(), env)).toMatchObject({ ok: false, code: "judge_not_configured" });
  });
});

describe("Budget cluster gate", () => {
  const fresh = (): ClusterGateState => ({ confirmed: new Set(), alerted: new Set() });

  it("passes the right genesis hash and reads it once per instance", async () => {
    const state = fresh();
    const genesisHash = jest.fn(async () => GENESIS_HASH["solana-mainnet-beta"]);
    expect(await checkBudgetCluster({ network: "solana-mainnet-beta", genesisHash }, state)).toEqual({ ok: true });
    expect(await checkBudgetCluster({ network: "solana-mainnet-beta", genesisHash }, state)).toEqual({ ok: true });
    expect(genesisHash).toHaveBeenCalledTimes(1);
  });

  it("refuses a mainnet build whose RPC is devnet, tells the operator once, and keeps asking", async () => {
    const state = fresh();
    const alertOperator = jest.fn(async () => true);
    const genesisHash = jest.fn(async () => GENESIS_HASH["solana-devnet"]);
    const errors = jest.spyOn(console, "error").mockImplementation(() => undefined);
    for (let i = 0; i < 3; i++) {
      expect(await checkBudgetCluster({ network: "solana-mainnet-beta", genesisHash, alertOperator }, state)).toMatchObject({ ok: false, code: "wrong_cluster" });
    }
    errors.mockRestore();
    expect(genesisHash).toHaveBeenCalledTimes(3);
    expect(alertOperator).toHaveBeenCalledTimes(1);
    expect(state.confirmed.size).toBe(0);
  });

  it("refuses when the chain cannot be read, and passes once it can", async () => {
    const state = fresh();
    expect(await checkBudgetCluster({ network: "solana-devnet", genesisHash: async () => Promise.reject(new Error("down")) }, state)).toMatchObject({ ok: false, code: "chain_unavailable" });
    expect(await checkBudgetCluster({ network: "solana-devnet", genesisHash: async () => GENESIS_HASH["solana-devnet"] }, state)).toEqual({ ok: true });
  });

  it("a failing alert does not break the refusal", async () => {
    const errors = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const result = await checkBudgetCluster({ network: "solana-devnet", genesisHash: async () => "other", alertOperator: async () => Promise.reject(new Error("no channel")) }, fresh());
    errors.mockRestore();
    expect(result).toMatchObject({ ok: false, code: "wrong_cluster" });
  });
});

describe("Mainnet Budgets are refused by config", () => {
  const OPEN = { BUDGETS_MAINNET: "open", SOLANA_RPC_URL: "https://rpc.example", BUDGET_MAX_OPEN_RELAY: "50" };
  const recorded = () => true;

  it("always opens on devnet", () => {
    expect(budgetOpenProblem("solana-devnet", {}, () => false)).toBeUndefined();
  });

  it("needs the switch, a recorded deployment, the server RPC and the ceiling", () => {
    expect(budgetOpenProblem("solana-mainnet-beta", OPEN, recorded)).toBeUndefined();
    expect(budgetOpenProblem("solana-mainnet-beta", { ...OPEN, BUDGETS_MAINNET: "yes" }, recorded)).toMatch(/BUDGETS_MAINNET/);
    expect(budgetOpenProblem("solana-mainnet-beta", OPEN, () => false)).toMatch(/deployment/);
    expect(budgetOpenProblem("solana-mainnet-beta", { ...OPEN, SOLANA_RPC_URL: " " }, recorded)).toMatch(/SOLANA_RPC_URL/);
    expect(budgetOpenProblem("solana-mainnet-beta", { ...OPEN, BUDGET_MAX_OPEN_RELAY: "lots" }, recorded)).toMatch(/BUDGET_MAX_OPEN_RELAY/);
  });

  it("is closed with the committed profile today", () => {
    expect(budgetOpenProblem("solana-mainnet-beta", {})).toBeDefined();
  });
});

describe("Open Budget ceilings", () => {
  const record = (who: string, network: SpenderRecord["network"] = "solana-mainnet-beta") => ({ payer: who, network }) as SpenderRecord;
  const store = (records: SpenderRecord[] | Error) =>
    ({
      withStatus: async () => {
        if (records instanceof Error) throw records;
        return records;
      },
    }) as unknown as BudgetCustodyStore;
  const env = { BUDGET_MAX_OPEN_RELAY: "3" };

  it("has no mainnet total until it is set, and three per payer", () => {
    expect(openBudgetLimits("solana-mainnet-beta", {})).toEqual({ total: 0, perPayer: 3 });
    expect(openBudgetLimits("solana-devnet", {})).toEqual({ total: 500, perPayer: 10 });
    expect(openBudgetLimits("solana-mainnet-beta", { BUDGET_MAX_OPEN_RELAY: "40", BUDGET_MAX_OPEN_PER_PAYER: "2" })).toEqual({ total: 40, perPayer: 2 });
    expect(openBudgetLimits("solana-mainnet-beta", { BUDGET_MAX_OPEN_RELAY: "-1" })).toEqual({ total: 0, perPayer: 3 });
  });

  it("refuses when unset, full, or the payer holds its share, and counts this network only", async () => {
    expect(await openBudgetRoom({ store: store([]), network: "solana-mainnet-beta", payer, env: {} })).toMatchObject({ code: "budgets_not_open" });
    const other = Keypair.generate().publicKey.toBase58();
    expect(await openBudgetRoom({ store: store([record(other), record(other), record(other)]), network: "solana-mainnet-beta", payer, env })).toMatchObject({ status: 503, code: "budgets_full" });
    expect(await openBudgetRoom({ store: store([record(other), record(other), record(other, "solana-devnet")]), network: "solana-mainnet-beta", payer, env })).toBeUndefined();
    const mine = [record(payer), record(payer)];
    expect(await openBudgetRoom({ store: store(mine), network: "solana-mainnet-beta", payer, env: { BUDGET_MAX_OPEN_RELAY: "10", BUDGET_MAX_OPEN_PER_PAYER: "2" } })).toMatchObject({ status: 429, code: "payer_budgets_full" });
    expect(await openBudgetRoom({ store: store(new Error("down")), network: "solana-mainnet-beta", payer, env })).toMatchObject({ code: "store_unavailable" });
  });
});

describe("Durable Budget rate limits", () => {
  const request = (ip = "203.0.113.9") => new Request("https://app.example/api/budget/v1/start", { method: "POST", headers: { "x-forwarded-for": ip } });

  it("counts per client, payer and overall, with hashed buckets", async () => {
    const buckets: string[] = [];
    const counter: DurableCounter = async (bucket) => {
      buckets.push(bucket);
      return 0;
    };
    expect(await budgetRateLimited(request(), "start", { network: "solana-mainnet-beta", counter, payer })).toBeUndefined();
    expect(buckets.map((b) => b.split(":").slice(0, 3).join(":"))).toEqual(BUDGET_RATE_RULES.start.map((r) => `solana-mainnet-beta:start:${r.scope}`));
    expect(buckets.join(" ")).not.toContain("203.0.113.9");
    expect(buckets.join(" ")).not.toContain(payer);
  });

  it("answers 429 with retry-after and names who is over", async () => {
    const counter: DurableCounter = async (bucket) => (bucket.includes(":payer:") ? 42 : 0);
    const refused = await budgetRateLimited(request(), "start", { network: "solana-devnet", counter, payer });
    expect(refused?.status).toBe(429);
    expect(refused?.headers.get("retry-after")).toBe("42");
    expect((await refused!.json()).error.message).toMatch(/This wallet/);
  });

  it("fails closed for mainnet opens only when the counters cannot be reached", async () => {
    const down: DurableCounter = async () => "unavailable";
    for (const route of ["prepare", "start"] as const) {
      expect((await budgetRateLimited(request(), route, { network: "solana-mainnet-beta", counter: down }))?.status).toBe(503);
      expect((await budgetRateLimited(request(), route, { network: "solana-mainnet-beta", counter: undefined }))?.status).toBe(503);
      expect(await budgetRateLimited(request(), route, { network: "solana-devnet", counter: down })).toBeUndefined();
    }
    for (const route of ["read", "chat"] as const) {
      expect(await budgetRateLimited(request(), route, { network: "solana-mainnet-beta", counter: down, key: "k" })).toBeUndefined();
      expect(await budgetRateLimited(request(), route, { network: "solana-mainnet-beta", counter: undefined })).toBeUndefined();
    }
  });

  it("reaches mainnet counters with the app role in the mainnet schema, never the service key", async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, headers: init.headers as Record<string, string> });
      return new Response("7", { status: 200 });
    }) as unknown as typeof fetch;
    const base = { NEXT_PUBLIC_SUPABASE_URL: "https://db.example/", SUPABASE_SERVICE_ROLE_KEY: "service" };
    expect(supabaseCounter("solana-mainnet-beta", base, fetchImpl)).toBeUndefined();
    const counter = supabaseCounter("solana-mainnet-beta", { ...base, NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon", BUDGET_CUSTODY_ROLE_TOKEN: "role", BUDGET_CUSTODY_SCHEMA: "budget_mainnet" }, fetchImpl);
    expect(await counter!("b", 60, 1)).toBe(7);
    expect(calls[0].url).toBe("https://db.example/rest/v1/rpc/budget_rate_hit");
    expect(calls[0].headers).toMatchObject({ apikey: "anon", authorization: "Bearer role", "content-profile": "budget_mainnet" });
    expect(JSON.stringify(calls[0].headers)).not.toContain("service");
    const devnet = supabaseCounter("solana-devnet", base, fetchImpl);
    expect(await devnet!("b", 60, 1)).toBe(7);
    expect(calls[1].headers).toMatchObject({ apikey: "service", authorization: "Bearer service" });
  });

  it("treats a bad answer or a failed call as unavailable", async () => {
    const env = { NEXT_PUBLIC_SUPABASE_URL: "https://db.example", SUPABASE_SERVICE_ROLE_KEY: "service" };
    const answer = (body: string, status = 200) => (async () => new Response(body, { status })) as unknown as typeof fetch;
    expect(await supabaseCounter("solana-devnet", env, answer("-1"))!("b", 60, 1)).toBe("unavailable");
    expect(await supabaseCounter("solana-devnet", env, answer("1", 500))!("b", 60, 1)).toBe("unavailable");
    expect(await supabaseCounter("solana-devnet", env, (async () => Promise.reject(new Error("x"))) as unknown as typeof fetch)!("b", 60, 1)).toBe("unavailable");
  });
});
