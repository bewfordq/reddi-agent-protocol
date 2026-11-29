/**
 * @jest-environment node
 */
import { createHash, createPrivateKey, generateKeyPairSync, sign as nodeSign } from "crypto";
import { TOKEN_PROGRAM_ID as TOKEN_PROGRAM } from "@solana/spl-token";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { signReddiReceiptV2, type ReddiReceiptV2 } from "@redditech/agent-protocol";
import { BUDGET_DISCRIMINATORS, reservationAddress } from "@redditech/x402-solana/budget";
import type { ChainAccount, JudgeChain } from "@/lib/budget/judge/chain";
import { ed25519Verifies, readJudgeSigner, signAsJudge, type JudgeSigner } from "@/lib/budget/judge/kms";
import { buildProviderAdl } from "@redditech/agent-protocol/adl";
import { judgeWindows, MEMO_PROGRAM_ID, PRICE_SETTLED_BEFORE_OPEN_MS, ruleByHand, runJudgePass, type JudgeDeps } from "@/lib/budget/judge/pass";
import { judgeAppOrigin, priceCeiling, priceSourceFromApp, readListedPrice, type ListedPrice } from "@/lib/budget/judge/price";
import { readSliceReceipt, type SliceExpectation } from "@/lib/budget/judge/receipts";
import { decideRuling, JUDGE_RULE_VERSION, type RulePrice } from "@/lib/budget/judge/rule";
import { handleCron, handleEvidence, handleHealth, handleOps, type JudgeContext } from "@/lib/budget/judge/service";
import { DEVNET_JUDGE_ADDRESS, judgeProblems } from "@/lib/budget/judge/runtime";
import mainnetRelease from "@/config/releases/v1-mainnet-83045ee.json";
import { appendOverride, heldBy, MemoryJudgeStore, type SliceKey } from "@/lib/budget/judge/store";

const PROGRAM = Keypair.generate().publicKey;
const CREATED = BigInt(9_000_000);
const HOUR = BigInt(9_000);
const JUDGE_SLOTS = HOUR * BigInt(72);
const DISPUTED = CREATED + HOUR * BigInt(80);
const OPS = "x".repeat(40);
const ENV = { BUDGET_JUDGE_OPS_SECRET: OPS, BUDGET_JUDGE_CRON_SECRET: "cron-secret" };

function u64(v: bigint) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b;
}

function sha(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

/** A judge key held in memory. */
function memoryJudge(): JudgeSigner & { keypair: Keypair } {
  const keypair = Keypair.generate();
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(keypair.secretKey.subarray(0, 32))]), format: "der", type: "pkcs8" });
  return { keypair, address: keypair.publicKey, sign: async (m) => Uint8Array.from(nodeSign(null, Buffer.from(m), key)) };
}

function budgetBytes(o: { payer: PublicKey; judge: PublicKey | null; mint?: PublicKey }): Buffer {
  const data = Buffer.alloc(349);
  Buffer.from(BUDGET_DISCRIMINATORS["account:Budget"]).copy(data, 0);
  o.payer.toBuffer().copy(data, 8);
  Keypair.generate().publicKey.toBuffer().copy(data, 40);
  if (o.judge) o.judge.toBuffer().copy(data, 72);
  if (o.mint) o.mint.toBuffer().copy(data, 104);
  u64(CREATED).copy(data, 152);
  u64(HOUR * BigInt(72)).copy(data, 160);
  u64(HOUR * BigInt(24)).copy(data, 168);
  u64(JUDGE_SLOTS).copy(data, 176);
  u64(BigInt(30_000_000)).copy(data, 184);
  u64(CREATED + HOUR).copy(data, 336);
  data[344] = 1;
  data[345] = 1;
  data[346] = 0x02 | 0x08;
  return data;
}

const STATES = { open: 0, posted: 1, disputed: 2, paid: 3 } as const;
function reservationBytes(o: { budget: PublicKey; payee: PublicKey; final: bigint; state?: keyof typeof STATES; created?: bigint }): Buffer {
  const data = Buffer.alloc(147);
  Buffer.from(BUDGET_DISCRIMINATORS["account:Reservation"]).copy(data, 0);
  o.budget.toBuffer().copy(data, 8);
  u64(o.created ?? CREATED).copy(data, 40);
  o.payee.toBuffer().copy(data, 48);
  o.payee.toBuffer().copy(data, 80);
  u64(BigInt(5_000_000)).copy(data, 112);
  u64(o.final).copy(data, 120);
  u64(CREATED + HOUR * BigInt(2)).copy(data, 128);
  u64(DISPUTED).copy(data, 136);
  data[144] = STATES[o.state ?? "disputed"];
  return data;
}

type World = Awaited<ReturnType<typeof world>>;

async function world(opts: { posted?: bigint; judgeIsOther?: boolean; mint?: PublicKey } = {}) {
  const payer = Keypair.generate().publicKey;
  const provider = Keypair.generate();
  const budget = Keypair.generate().publicKey;
  const judge = memoryJudge();
  const reservation = reservationAddress(budget, provider.publicKey, PROGRAM);
  const posted = opts.posted ?? BigInt(1_000);
  const accounts = new Map<string, Buffer>();
  accounts.set(budget.toBase58(), budgetBytes({ payer, judge: opts.judgeIsOther ? Keypair.generate().publicKey : judge.address, ...(opts.mint ? { mint: opts.mint } : {}) }));
  accounts.set(reservation.toBase58(), reservationBytes({ budget, payee: provider.publicKey, final: posted }));
  let slot = DISPUTED + BigInt(100);
  const sent: Transaction[] = [];
  let sendError: Error | undefined;
  const chain: JudgeChain = {
    slot: async () => slot,
    disputedReservations: async () => [...accounts.entries()].filter(([, d]) => d.length === 147 && d[144] === 2).map(([k, d]) => ({ address: new PublicKey(k), data: d })),
    readAccount: async (k: PublicKey): Promise<ChainAccount | null> => {
      if (opts.mint && k.equals(opts.mint)) return { owner: TOKEN_PROGRAM, data: Buffer.alloc(82), lamports: 1 };
      const d = accounts.get(k.toBase58());
      return d ? { owner: PROGRAM, data: d, lamports: 1 } : null;
    },
    balance: async () => 50_000_000,
    latestBlockhash: async () => Keypair.generate().publicKey.toBase58(),
    sendAndConfirm: async (tx) => {
      if (sendError) throw sendError;
      sent.push(tx);
      // The slice leaves the disputed state once ruled.
      accounts.get(reservation.toBase58())![144] = STATES.paid;
      return "5".repeat(88);
    },
    genesisHash: async () => "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  };
  const store = new MemoryJudgeStore();
  const notes: string[] = [];
  const slice: SliceKey = { budget: budget.toBase58(), createdSlot: CREATED.toString(), payee: provider.publicKey.toBase58() };
  const deps: JudgeDeps = { chain, store, signer: judge, programId: PROGRAM, network: "solana-devnet", env: ENV, notify: async (s) => (notes.push(s), true) };
  const providerKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(provider.secretKey.subarray(0, 32))]), format: "der", type: "pkcs8" });
  async function receipt(o: { sequence: number; cumulativeCost: bigint; body: string; signer?: typeof providerKey; providerId?: string; budgetAddress?: string; outputTokens?: number }) {
    const out = o.outputTokens ?? 5 * o.sequence;
    const r: ReddiReceiptV2 = {
      schemaVersion: "reddi.receipt.v2",
      providerId: o.providerId ?? provider.publicKey.toBase58(),
      declaredModel: "mid-tier",
      requestHash: sha(o.body),
      responseHash: sha(`answer ${o.body}`),
      session: { escrow: reservation.toBase58(), payer: payer.toBase58(), network: "solana-devnet", ...(opts.mint ? { currency: "USDC", mint: opts.mint.toBase58() } : { currency: "SOL" }), maxAmount: "5000000", sequence: String(o.sequence), inputTokens: "10", outputTokens: "5", cumulativeInputTokens: String(10 * o.sequence), cumulativeOutputTokens: String(out), cumulativeCost: o.cumulativeCost.toString(), ...(o.sequence > 1 ? { previousReceiptHash: sha(`receipt ${o.sequence - 1}`) } : {}), closed: false },
      budget: { address: o.budgetAddress ?? budget.toBase58(), createdSlot: CREATED.toString(), reservation: reservation.toBase58() },
      issuedAt: "2026-11-26T01:00:00.000Z",
    };
    const key = o.signer ?? providerKey;
    const signed = await signReddiReceiptV2(r, (m) => nodeSign(null, m, key)).catch(() => ({ receipt: r, proof: { type: "ed25519", signature: Buffer.from(nodeSign(null, Buffer.from("x"), key)).toString("base64") } }));
    return Buffer.from(JSON.stringify(signed), "utf8").toString("base64url");
  }
  function call(body: string) {
    store.calls.push({ ...slice, bodyHash: sha(body) });
  }
  const expect_: SliceExpectation = { network: "solana-devnet", ...slice, reservation: reservation.toBase58(), payer: payer.toBase58() };
  return {
    payer, provider, budget, judge, reservation, accounts, chain, store, notes, slice, deps, receipt, call, sent, expectation: expect_,
    setSlot: (s: bigint) => { slot = s; },
    failSends: (e: Error) => { sendError = e; },
  };
}

function resolvePayout(tx: Transaction): bigint {
  const ix = tx.instructions.find((i) => i.programId.equals(PROGRAM))!;
  expect(Buffer.from(ix.data.subarray(0, 8))).toEqual(Buffer.from(BUDGET_DISCRIMINATORS["global:resolve_budget"]));
  return ix.data.readBigUInt64LE(16);
}

describe("RAP judge: receipts", () => {
  it("reads a provider's v2 receipt for the slice", async () => {
    const w = await world();
    const read = readSliceReceipt(await w.receipt({ sequence: 2, cumulativeCost: BigInt(900), body: "b2" }), w.expectation);
    expect(read).toEqual({ ok: true, receipt: expect.objectContaining({ kind: "receipt-v2", served: 2, cumulativeCost: BigInt(900), requestHash: sha("b2") }) });
  });

  it("sets aside receipts signed by someone else, for another Budget, or of an unknown kind", async () => {
    const w = await world();
    const stranger = generateKeyPairSync("ed25519").privateKey;
    expect(readSliceReceipt(await w.receipt({ sequence: 1, cumulativeCost: BigInt(1), body: "b", signer: stranger }), w.expectation).ok).toBe(false);
    expect(readSliceReceipt(await w.receipt({ sequence: 1, cumulativeCost: BigInt(1), body: "b", budgetAddress: Keypair.generate().publicKey.toBase58() }), w.expectation)).toEqual({ ok: false, reason: "receipt_budget_mismatch" });
    expect(readSliceReceipt(Buffer.from(JSON.stringify({ receipt: { schemaVersion: "other" }, proof: {} })).toString("base64url"), w.expectation)).toEqual({ ok: false, reason: "receipt_kind_not_accepted" });
    expect(readSliceReceipt("not base64 !", w.expectation)).toEqual({ ok: false, reason: "receipt_malformed" });
    expect(readSliceReceipt(undefined, w.expectation)).toEqual({ ok: false, reason: "receipt_malformed" });
  });

  it("takes sandbox receipts on devnet only", async () => {
    const w = await world();
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
    const providerId = new PublicKey(raw).toBase58();
    const receipt = {
      schemaVersion: "rap.sandbox.budget-receipt.v1",
      providerId,
      payee: w.slice.payee,
      declaredModel: "sandbox",
      requestHash: sha("sb"),
      responseHash: sha("answer"),
      budget: { address: w.slice.budget, createdSlot: w.slice.createdSlot, reservation: w.reservation.toBase58(), sequence: 3 },
      payment: { network: "solana-devnet", currency: "SOL", settlement: "budget", amount: "10", cumulativeAmount: "30", reserved: "100", inputTokens: "1", outputTokens: "1" },
      issuedAt: "2026-11-26T01:00:00.000Z",
    };
    const signature = nodeSign(null, Buffer.from(JSON.stringify(receipt)), privateKey).toString("base64");
    const header = Buffer.from(JSON.stringify({ receipt, proof: { type: "ed25519", signature } })).toString("base64url");
    expect(readSliceReceipt(header, w.expectation)).toEqual({ ok: true, receipt: expect.objectContaining({ kind: "sandbox-budget-v1", served: 3, cumulativeCost: BigInt(30) }) });
    expect(readSliceReceipt(header, { ...w.expectation, network: "solana-mainnet-beta" })).toEqual({ ok: false, reason: "sandbox_receipt_not_on_mainnet" });
    const tampered = Buffer.from(JSON.stringify({ receipt: { ...receipt, payment: { ...receipt.payment, cumulativeAmount: "3000" } }, proof: { type: "ed25519", signature } })).toString("base64url");
    expect(readSliceReceipt(tampered, w.expectation)).toEqual({ ok: false, reason: "receipt_signature_invalid" });
  });
});

describe("RAP judge: the decision rule", () => {
  async function rule(w: World, receipts: string[], posted = BigInt(1_000)) {
    return decideRuling({ slice: w.expectation, posted, signedCalls: await w.store.signedCalls(w.slice), receipts });
  }

  it("lets a post stand when the receipts cover it", async () => {
    const w = await world();
    ["b1", "b2"].forEach(w.call);
    const r = await rule(w, [await w.receipt({ sequence: 2, cumulativeCost: BigInt(1_200), body: "b2" })]);
    expect(r).toMatchObject({ rule: JUDGE_RULE_VERSION, basis: "evidence", payout: BigInt(1_000) });
  });

  it("pays only what the receipts show when the post is higher", async () => {
    const w = await world();
    ["b1", "b2"].forEach(w.call);
    const r = await rule(w, [await w.receipt({ sequence: 1, cumulativeCost: BigInt(300), body: "b1" }), await w.receipt({ sequence: 2, cumulativeCost: BigInt(600), body: "b2" })]);
    expect(r).toMatchObject({ basis: "evidence", payout: BigInt(600) });
    expect(r.reason).toContain("rest goes back to the payer");
  });

  it("refunds in full with no receipt, or only receipts that do not match signed calls", async () => {
    const w = await world();
    w.call("b1");
    expect(await rule(w, [])).toMatchObject({ basis: "no_evidence", payout: BigInt(0) });
    const more = await rule(w, [await w.receipt({ sequence: 5, cumulativeCost: BigInt(900), body: "b1" })]);
    expect(more).toMatchObject({ basis: "no_evidence", payout: BigInt(0), setAside: ["served_5_above_signed_1"] });
    const unsigned = await rule(w, [await w.receipt({ sequence: 1, cumulativeCost: BigInt(900), body: "never-signed" })]);
    expect(unsigned).toMatchObject({ basis: "no_evidence", setAside: ["request_not_signed"] });
  });

  it("is the same whatever order the evidence comes in", async () => {
    const w = await world();
    ["b1", "b2", "b3"].forEach(w.call);
    const rs = [await w.receipt({ sequence: 1, cumulativeCost: BigInt(100), body: "b1" }), await w.receipt({ sequence: 3, cumulativeCost: BigInt(700), body: "b3" }), await w.receipt({ sequence: 2, cumulativeCost: BigInt(400), body: "b2" })];
    const a = await rule(w, rs);
    const b = await rule(w, [...rs].reverse());
    expect(a.payout).toBe(BigInt(700));
    expect(b.evidenceHash).toBe(a.evidenceHash);
  });
});

describe("RAP judge: the key from its env var", () => {
  const keygen = (kp: Keypair) => JSON.stringify(Array.from(kp.secretKey));

  it("signs as the pinned address with a solana-keygen key", async () => {
    const kp = Keypair.generate();
    const signer = readJudgeSigner({ BUDGET_JUDGE_SECRET_KEY: keygen(kp), BUDGET_JUDGE_ADDRESS: kp.publicKey.toBase58() });
    expect(signer?.address.equals(kp.publicKey)).toBe(true);
    const message = Buffer.from("ruling");
    expect(await signAsJudge(signer!, message)).toEqual({ ok: true, signature: expect.any(Uint8Array) });
  });

  it("refuses a missing, malformed or mismatched key", () => {
    const kp = Keypair.generate();
    const other = Keypair.generate();
    const address = kp.publicKey.toBase58();
    expect(readJudgeSigner({ BUDGET_JUDGE_ADDRESS: address })).toBeUndefined();
    expect(readJudgeSigner({ BUDGET_JUDGE_SECRET_KEY: keygen(kp) })).toBeUndefined();
    expect(readJudgeSigner({ BUDGET_JUDGE_SECRET_KEY: "[1,2,3]", BUDGET_JUDGE_ADDRESS: address })).toBeUndefined();
    expect(readJudgeSigner({ BUDGET_JUDGE_SECRET_KEY: "not json", BUDGET_JUDGE_ADDRESS: address })).toBeUndefined();
    expect(readJudgeSigner({ BUDGET_JUDGE_SECRET_KEY: keygen(other), BUDGET_JUDGE_ADDRESS: address })).toBeUndefined();
    // A seed from one key with another key's public half still derives the wrong address.
    const spliced = Uint8Array.from([...other.secretKey.subarray(0, 32), ...kp.secretKey.subarray(32)]);
    expect(readJudgeSigner({ BUDGET_JUDGE_SECRET_KEY: JSON.stringify(Array.from(spliced)), BUDGET_JUDGE_ADDRESS: address })).toBeUndefined();
  });
});

describe("RAP judge: signatures", () => {
  it("refuses a signature from any key but the judge's address", async () => {
    const judge = memoryJudge();
    const other = memoryJudge();
    const message = Buffer.from("ruling");
    expect(await signAsJudge(judge, message)).toEqual({ ok: true, signature: expect.any(Uint8Array) });
    expect(await signAsJudge({ address: judge.address, sign: other.sign }, message)).toMatchObject({ ok: false, code: "kms_key_mismatch" });
    expect(await signAsJudge({ address: judge.address, sign: async () => { throw new Error("down"); } }, message)).toMatchObject({ ok: false, code: "kms_unavailable" });
    expect(ed25519Verifies(judge.address, message, new Uint8Array(64))).toBe(false);
  });
});

describe("RAP judge: the pass", () => {
  it("rules at once when the evidence covers the post, signed by the judge, with a memo", async () => {
    const w = await world();
    ["b1", "b2"].forEach(w.call);
    await w.store.addReceipt(w.slice, "relay", await w.receipt({ sequence: 2, cumulativeCost: BigInt(1_000), body: "b2" }));
    const result = await runJudgePass(w.deps);
    expect(result).toMatchObject({ ok: true, disputed: 1, slices: [expect.objectContaining({ status: "ruled", payout: "1000" })] });
    const tx = w.sent[0];
    expect(tx.verifySignatures()).toBe(true);
    expect(tx.feePayer!.equals(w.judge.address)).toBe(true);
    expect(resolvePayout(tx)).toBe(BigInt(1_000));
    const memo = tx.instructions.find((i) => i.programId.equals(MEMO_PROGRAM_ID))!;
    expect(memo.data.toString()).toMatch(/^rap-judge rap-judge-rule\/2 [0-9a-f]{64}$/);
    const ruling = w.store.rows.find((r) => r.kind === "ruling")!;
    expect(ruling.detail).toMatchObject({ by: "rule", payout: "1000", basis: "evidence", priceCheck: { status: "not_checked", why: "no_price_source" } });
    expect(w.notes).toEqual(["RAP judge: a Budget slice was disputed", "RAP judge ruled a dispute"]);
  });

  it("waits for evidence while a ruling would fall short, then rules on what it has", async () => {
    const w = await world();
    const first = await runJudgePass(w.deps);
    expect(first.slices[0]).toMatchObject({ status: "waiting_for_evidence", payout: "0" });
    expect(w.sent).toHaveLength(0);
    w.setSlot(DISPUTED + JUDGE_SLOTS / BigInt(3));
    const second = await runJudgePass(w.deps);
    expect(second.slices[0]).toMatchObject({ status: "ruled", payout: "0" });
    expect(resolvePayout(w.sent[0])).toBe(BigInt(0));
  });

  it("takes a provider's receipt sent to the evidence route within the window", async () => {
    const w = await world();
    w.call("b1");
    const ctx = context(w);
    const bad = await handleEvidence(post({ budget: w.slice.budget, payee: w.slice.payee, receipt: await w.receipt({ sequence: 1, cumulativeCost: BigInt(1), body: "b1", budgetAddress: Keypair.generate().publicKey.toBase58() }) }), ctx);
    expect(bad.status).toBe(422);
    const good = await handleEvidence(post({ budget: w.slice.budget, payee: w.slice.payee, receipt: await w.receipt({ sequence: 1, cumulativeCost: BigInt(400), body: "b1" }) }), ctx);
    expect(good.status).toBe(200);
    expect(w.store.saved).toHaveLength(1);
    w.setSlot(DISPUTED + JUDGE_SLOTS / BigInt(3));
    const result = await runJudgePass(w.deps);
    expect(result.slices[0]).toMatchObject({ status: "ruled", payout: "400" });
  });

  it("never rules a held slice, and tells the operator once it is past the automatic window", async () => {
    const w = await world();
    w.call("b1");
    await w.store.addReceipt(w.slice, "relay", await w.receipt({ sequence: 1, cumulativeCost: BigInt(1_000), body: "b1" }));
    expect(await appendOverride(w.store, w.slice, "hold", "checking with the provider", ENV)).toBe(true);
    expect((await runJudgePass(w.deps)).slices[0].status).toBe("held");
    w.setSlot(judgeWindows({ judgeSlots: JUDGE_SLOTS } as never, { disputedSlot: DISPUTED, state: "disputed" } as never).autoEnds);
    expect((await runJudgePass(w.deps)).slices[0].status).toBe("held");
    expect((await runJudgePass(w.deps)).slices[0].status).toBe("held");
    expect(w.notes.filter((n) => n.includes("held dispute"))).toHaveLength(1);
    expect(w.sent).toHaveLength(0);
    expect(await appendOverride(w.store, w.slice, "release", "provider answered", ENV)).toBe(true);
    // Released, but past the automatic window: it now needs a ruling by hand.
    expect((await runJudgePass(w.deps)).slices[0].status).toBe("past_auto");
  });

  it("ignores a hold or release the app could write without the ops secret", async () => {
    const w = await world();
    await w.store.append({ ...w.slice, kind: "hold", reason: "forged", detail: {}, mac: "0".repeat(64) });
    expect(heldBy(await w.store.log(w.slice), w.slice, ENV)).toBeUndefined();
    expect(await appendOverride(w.store, w.slice, "hold", "real", ENV)).toBe(true);
    // A copy of a valid hold row lands at another place in the log and does not count as a release or hold by itself.
    const rows = await w.store.log(w.slice);
    const real = rows.find((r) => r.kind === "hold" && r.reason === "real")!;
    await w.store.append({ ...w.slice, kind: "release", reason: "real", detail: {}, mac: real.mac });
    expect(heldBy(await w.store.log(w.slice), w.slice, ENV)).toBe("real");
    expect(await appendOverride(w.store, w.slice, "hold", "x", {})).toBe(false);
  });

  it("leaves slices that name another judge, and does nothing once the judge's window ended", async () => {
    const other = await world({ judgeIsOther: true });
    expect((await runJudgePass(other.deps)).slices).toEqual([]);
    const late = await world();
    late.setSlot(DISPUTED + JUDGE_SLOTS);
    expect((await runJudgePass(late.deps)).slices[0].status).toBe("window_over");
    expect(late.sent).toHaveLength(0);
  });

  it("fails closed: an unreadable log is a hold, a failed send is retried next pass", async () => {
    const w = await world();
    w.call("b1");
    await w.store.addReceipt(w.slice, "relay", await w.receipt({ sequence: 1, cumulativeCost: BigInt(1_000), body: "b1" }));
    w.store.fail = true;
    expect((await runJudgePass(w.deps)).slices[0].status).toBe("log_unreadable");
    w.store.fail = false;
    w.failSends(new Error("blockhash expired"));
    const failed = await runJudgePass(w.deps);
    expect(failed).toMatchObject({ ok: false, slices: [expect.objectContaining({ status: "send_failed" })] });
    expect(w.store.rows.some((r) => r.kind === "ruling")).toBe(false);
  });

  it("does not send what KMS signs with the wrong key", async () => {
    const w = await world();
    w.call("b1");
    await w.store.addReceipt(w.slice, "relay", await w.receipt({ sequence: 1, cumulativeCost: BigInt(1_000), body: "b1" }));
    const imposter = memoryJudge();
    const result = await runJudgePass({ ...w.deps, signer: { address: w.judge.address, sign: imposter.sign } });
    expect(result.slices[0]).toMatchObject({ status: "send_failed", error: "kms_key_mismatch" });
    expect(w.sent).toHaveLength(0);
  });
});

describe("RAP judge: Nissan's ruling by hand", () => {
  it("rules any amount up to the post, with a reason, until the window ends", async () => {
    const w = await world();
    expect(await ruleByHand({ budget: w.slice.budget, payee: w.slice.payee, payout: BigInt(1_001), reason: "too much" }, w.deps)).toMatchObject({ status: "refused", error: "payout_above_post" });
    expect(await ruleByHand({ budget: w.slice.budget, payee: w.slice.payee, payout: BigInt(10), reason: "" }, w.deps)).toMatchObject({ status: "refused", error: "reason_required" });
    const ruled = await ruleByHand({ budget: w.slice.budget, payee: w.slice.payee, payout: BigInt(500), reason: "half the calls failed upstream" }, w.deps);
    expect(ruled).toMatchObject({ status: "ruled", payout: "500" });
    expect(resolvePayout(w.sent[0])).toBe(BigInt(500));
    expect(w.store.rows.find((r) => r.kind === "ruling")).toMatchObject({ reason: "half the calls failed upstream", detail: expect.objectContaining({ by: "nissan" }) });
    expect(await ruleByHand({ budget: w.slice.budget, payee: w.slice.payee, payout: BigInt(0), reason: "again" }, w.deps)).toMatchObject({ status: "refused", error: "slice_paid" });
  });
});

function post(body: unknown, auth?: string) {
  return new Request("https://judge.example/api", { method: "POST", headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${auth}` } : {}) }, body: JSON.stringify(body) });
}

function context(w: World, env: Record<string, string | undefined> = ENV): JudgeContext {
  return { network: "solana-devnet", programId: PROGRAM, chain: w.chain, store: w.store, signer: w.judge, address: w.judge.address, env, notify: w.deps.notify };
}

describe("RAP judge: routes", () => {
  it("health names the judge and says when it cannot rule", async () => {
    const w = await world();
    const body = await (await handleHealth(context(w))).json();
    expect(body).toMatchObject({ ok: true, judge: w.judge.address.toBase58(), network: "solana-devnet", rule: JUDGE_RULE_VERSION, opsOverride: true });
    const without = await (await handleHealth({ ...context(w), signer: undefined })).json();
    expect(without).toMatchObject({ ok: false, problem: "key_not_configured", judge: w.judge.address.toBase58() });
  });

  // Security round at 934d6d0, S7-A-08: on another cluster the judge would see no disputes and every slice would refund.
  it("a pass refuses to run when its RPC serves another cluster or cannot say", async () => {
    const w = await world();
    const call = (ctx: JudgeContext) => handleCron(new Request("https://judge.example/api/cron/judge", { headers: { authorization: "Bearer cron-secret" } }), ctx);
    const mainnetRpc = await call({ ...context(w), chain: { ...w.chain, genesisHash: async () => "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" } });
    expect(mainnetRpc.status).toBe(503);
    expect(await mainnetRpc.json()).toEqual({ ok: false, code: "wrong_cluster", network: "solana-devnet" });
    const down = await call({ ...context(w), chain: { ...w.chain, genesisHash: async () => Promise.reject(new Error("down")) } });
    expect(await down.json()).toEqual({ ok: false, code: "rpc_unavailable", network: "solana-devnet" });
    expect(await w.store.log(w.slice)).toEqual([]);
  });

  // Security round at 934d6d0, S6-03: the mainnet judge runs only on its own settings.
  describe("mainnet judge settings fail closed", () => {
    const token = (role: string) => `h.${Buffer.from(JSON.stringify({ role })).toString("base64url")}.s`;
    const judgeKey = Keypair.generate();
    const MAINNET = {
      BUDGET_JUDGE_NETWORK: "solana-mainnet-beta",
      BUDGET_JUDGE_RPC_URL: "https://rpc.example.com",
      BUDGET_JUDGE_ROLE_TOKEN: token("budget_mainnet_judge"),
      BUDGET_JUDGE_ADDRESS: judgeKey.publicKey.toBase58(),
      BUDGET_JUDGE_SECRET_KEY: JSON.stringify(Array.from(judgeKey.secretKey)),
      NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
      NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon",
    };
    function fresh(env: Record<string, string | undefined>): JudgeContext {
      let made: JudgeContext | undefined;
      jest.isolateModules(() => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        made = require("@/lib/budget/judge/runtime").judgeContext(env);
      });
      return made!;
    }

    it("a correctly set mainnet judge may run, for the program of the release record", () => {
      expect(judgeProblems(MAINNET)).toEqual([]);
      expect(judgeProblems({ ...MAINNET, BUDGET_JUDGE_PROGRAM_ID: mainnetRelease.programId })).toEqual([]);
      const ctx = fresh(MAINNET);
      expect(ctx.programId?.toBase58()).toBe(mainnetRelease.programId);
      expect(ctx.store && ctx.signer && ctx.chain).toBeTruthy();
      expect(judgeProblems({})).toEqual([]);
    });

    it.each([
      ["no judge token", { BUDGET_JUDGE_ROLE_TOKEN: undefined }, /BUDGET_JUDGE_ROLE_TOKEN/],
      ["the app's role in the judge token", { BUDGET_JUDGE_ROLE_TOKEN: token("budget_mainnet_app") }, /BUDGET_JUDGE_ROLE_TOKEN/],
      ["the app's token as a fallback", { BUDGET_JUDGE_ROLE_TOKEN: undefined, BUDGET_CUSTODY_ROLE_TOKEN: token("budget_mainnet_app") }, /BUDGET_CUSTODY_ROLE_TOKEN must not be set/],
      ["the app's token next to its own", { BUDGET_CUSTODY_ROLE_TOKEN: token("budget_mainnet_app") }, /BUDGET_CUSTODY_ROLE_TOKEN must not be set/],
      ["the service role key", { SUPABASE_SERVICE_ROLE_KEY: "service-role-key" }, /SUPABASE_SERVICE_ROLE_KEY must not be set/],
      ["an http RPC", { BUDGET_JUDGE_RPC_URL: "http://rpc.example.com" }, /BUDGET_JUDGE_RPC_URL/],
      ["no RPC", { BUDGET_JUDGE_RPC_URL: undefined }, /BUDGET_JUDGE_RPC_URL/],
      ["another program id", { BUDGET_JUDGE_PROGRAM_ID: Keypair.generate().publicKey.toBase58() }, /BUDGET_JUDGE_PROGRAM_ID/],
      ["the devnet judge's address", { BUDGET_JUDGE_ADDRESS: DEVNET_JUDGE_ADDRESS }, /devnet judge/],
    ])("refuses %s, and then nothing can rule or keep evidence", async (_name, change, problem) => {
      const env = { ...MAINNET, ...change };
      const problems = judgeProblems(env);
      expect(problems.some((p) => problem.test(p))).toBe(true);
      for (const p of problems) for (const value of Object.values(env)) if (value && value.length > 12) expect(p).not.toContain(value);
      const ctx = fresh({ ...env, BUDGET_JUDGE_CRON_SECRET: "cron-secret", BUDGET_JUDGE_OPS_SECRET: OPS });
      expect(ctx.store).toBeUndefined();
      expect(ctx.signer).toBeUndefined();
      expect(ctx.chain).toBeUndefined();
      const health = await (await handleHealth(ctx)).json();
      expect(health).toMatchObject({ ok: false, problem: "settings_refused", problems });
      const pass = await handleCron(new Request("https://judge.example/api/cron/judge", { headers: { authorization: "Bearer cron-secret" } }), ctx);
      expect(pass.status).toBe(503);
      expect(await pass.json()).toEqual({ ok: false, code: "settings_refused" });
      expect((await handleOps(post({ action: "hold", budget: MAINNET.BUDGET_JUDGE_ADDRESS, payee: MAINNET.BUDGET_JUDGE_ADDRESS, reason: "x" }, OPS), ctx)).status).toBe(503);
    });

    it("a mainnet judge never takes its program from a setting", () => {
      const other = Keypair.generate().publicKey.toBase58();
      expect(fresh({ ...MAINNET, BUDGET_JUDGE_PROGRAM_ID: other }).programId?.toBase58()).toBe(mainnetRelease.programId);
    });
  });

  it("the pass and the override answer only their own secrets", async () => {
    const w = await world();
    const ctx = context(w);
    expect((await handleCron(new Request("https://judge.example/api/cron/judge"), ctx)).status).toBe(401);
    expect((await handleCron(new Request("https://judge.example/api/cron/judge", { headers: { authorization: `Bearer ${OPS}` } }), ctx)).status).toBe(401);
    expect((await handleCron(new Request("https://judge.example/api/cron/judge", { headers: { authorization: "Bearer cron-secret" } }), ctx)).status).toBe(200);
    expect((await handleOps(post({ action: "hold", budget: w.slice.budget, payee: w.slice.payee, reason: "x" }, "cron-secret"), ctx)).status).toBe(401);
    expect((await handleOps(post({ action: "hold", budget: w.slice.budget, payee: w.slice.payee, reason: "x" }, OPS), { ...ctx, env: { BUDGET_JUDGE_OPS_SECRET: "short" } })).status).toBe(503);
    const held = await handleOps(post({ action: "hold", budget: w.slice.budget, payee: w.slice.payee, reason: "looking" }, OPS), ctx);
    expect(held.status).toBe(200);
    expect(heldBy(await w.store.log(w.slice), w.slice, ENV)).toBe("looking");
    const ruled = await handleOps(post({ action: "rule", budget: w.slice.budget, payee: w.slice.payee, payout: "250", reason: "agreed with both" }, OPS), ctx);
    expect(await ruled.json()).toMatchObject({ status: "ruled", payout: "250" });
  });
});

/** 10 base units an input token, 20 an output token: a call of 10 in and 5 out costs 200. */
const PRICE = { currency: "USDC", inputPerMillion: "10", outputPerMillion: "20" };
const OPENED_S = 1_795_000_000;

describe("RAP judge: the listed price (rule version 2)", () => {
  const mint = Keypair.generate().publicKey;
  const known = (m: PublicKey = mint): RulePrice => ({ known: true, price: PRICE, mint: m.toBase58() });
  async function rule(w: World, receipts: string[], price: RulePrice | undefined, posted = BigInt(1_000)) {
    return decideRuling({ slice: w.expectation, posted, signedCalls: await w.store.signedCalls(w.slice), receipts, ...(price ? { price } : {}) });
  }

  it("lets the receipt's cost stand when the listed price allows it", async () => {
    const w = await world({ mint });
    ["b1", "b2"].forEach(w.call);
    // Two calls of 10 in and 5 out cost 400; the ceiling adds one base unit a call for rounding.
    const r = await rule(w, [await w.receipt({ sequence: 2, cumulativeCost: BigInt(400), body: "b2" })], known());
    expect(r).toMatchObject({ payout: BigInt(400), priceCheck: { status: "within", ceiling: BigInt(402) } });
    const atCeiling = await rule(w, [await w.receipt({ sequence: 2, cumulativeCost: BigInt(402), body: "b2" })], known());
    expect(atCeiling).toMatchObject({ payout: BigInt(402), priceCheck: { status: "within" } });
  });

  it("counts a receipt's cost only up to what the listed price makes of its tokens", async () => {
    const w = await world({ mint });
    ["b1", "b2"].forEach(w.call);
    const receipts = [await w.receipt({ sequence: 2, cumulativeCost: BigInt(900), body: "b2" })];
    const r = await rule(w, receipts, known());
    expect(r).toMatchObject({ basis: "evidence", payout: BigInt(402), priceCheck: { status: "capped", ceiling: BigInt(402) }, receipt: { cumulativeCost: BigInt(900) } });
    expect(r.reason).toContain("at its listed price");
    // The same receipts without a price rule as version 1 did.
    const plain = await rule(w, receipts, undefined);
    expect(plain).toMatchObject({ payout: BigInt(900), priceCheck: { status: "not_checked", why: "no_price_given" } });
    expect(plain.evidenceHash).not.toBe(r.evidenceHash);
  });

  it("never raises a payout: the post still bounds it, and a cheap receipt is paid as it reads", async () => {
    const w = await world({ mint });
    ["b1", "b2"].forEach(w.call);
    const cheap = await rule(w, [await w.receipt({ sequence: 2, cumulativeCost: BigInt(100), body: "b2" })], known());
    expect(cheap).toMatchObject({ payout: BigInt(100), priceCheck: { status: "within" } });
    const low = await rule(w, [await w.receipt({ sequence: 2, cumulativeCost: BigInt(900), body: "b2" })], known(), BigInt(300));
    expect(low).toMatchObject({ payout: BigInt(300), priceCheck: { status: "capped" } });
  });

  it("does not check a price it was not given, in another token, or for a receipt without token totals", async () => {
    const w = await world({ mint });
    w.call("b1");
    const receipts = [await w.receipt({ sequence: 1, cumulativeCost: BigInt(900), body: "b1" })];
    expect(await rule(w, receipts, { known: false, why: "terms_changed_after_budget_opened" })).toMatchObject({ payout: BigInt(900), priceCheck: { status: "not_checked", why: "terms_changed_after_budget_opened" } });
    expect(await rule(w, receipts, known(Keypair.generate().publicKey))).toMatchObject({ payout: BigInt(900), priceCheck: { status: "not_checked", why: "price_in_another_token" } });
    const sol = await world();
    sol.call("b1");
    expect(await rule(sol, [await sol.receipt({ sequence: 1, cumulativeCost: BigInt(900), body: "b1" })], known())).toMatchObject({ payout: BigInt(900), priceCheck: { status: "not_checked", why: "price_in_another_token" } });
    expect((await rule(w, [], known())).priceCheck).toBeUndefined();
  });

  it("names the price in the evidence hash", async () => {
    const w = await world({ mint });
    w.call("b1");
    const receipts = [await w.receipt({ sequence: 1, cumulativeCost: BigInt(900), body: "b1" })];
    const a = await rule(w, receipts, known());
    const b = await rule(w, receipts, { known: true, price: { ...PRICE, outputPerMillion: "40" }, mint: mint.toBase58() });
    expect(a.payout).toBe(BigInt(201));
    expect(b.payout).toBe(BigInt(301));
    expect(b.evidenceHash).not.toBe(a.evidenceHash);
    expect((await rule(w, receipts, known())).evidenceHash).toBe(a.evidenceHash);
  });

  it("works out the most a set of tokens can cost, or nothing for counts it cannot take", () => {
    expect(priceCeiling(PRICE, { input: BigInt(20), output: BigInt(10) }, 2)).toBe(BigInt(402));
    expect(priceCeiling(PRICE, { input: BigInt(0), output: BigInt(0) }, 1)).toBe(BigInt(1));
    expect(priceCeiling(PRICE, { input: BigInt(2) ** BigInt(60), output: BigInt(1) }, 1)).toBeUndefined();
    expect(priceCeiling(PRICE, { input: BigInt(1), output: BigInt(1) }, 0)).toBeUndefined();
    expect(priceCeiling({ ...PRICE, currency: "DOGE" }, { input: BigInt(1), output: BigInt(1) }, 1)).toBeUndefined();
  });
});

describe("RAP judge: reading the listed price from the app", () => {
  const mint = Keypair.generate().publicKey.toBase58();
  const payee = Keypair.generate().publicKey.toBase58();
  const adl = (over: Partial<Parameters<typeof buildProviderAdl>[0]> = {}) =>
    buildProviderAdl({ name: "Desk", model: "mid-tier", network: "solana-devnet", currency: "USDC", mint, payTo: payee, price: { per: "token", inputPerMillion: "10", outputPerMillion: "20", maxPerCall: "1" }, ...over });
  const answer = (over: Record<string, unknown> = {}) => ({ ok: true, wallet: payee, network: "solana-devnet", source: "provider", level: 3, status: "pass", changedAt: "2026-11-20T00:00:00.000Z", adl: adl(), ...over });

  it("takes a Level 3 per-token price for the provider on this network, with its change time", () => {
    expect(readListedPrice(answer(), payee, "solana-devnet")).toEqual({ price: PRICE, mint, changedAtMs: Date.parse("2026-11-20T00:00:00.000Z") });
  });

  it("takes nothing else", () => {
    const other = Keypair.generate().publicKey.toBase58();
    expect(readListedPrice(answer(), other, "solana-devnet")).toBeUndefined();
    expect(readListedPrice(answer(), payee, "solana-mainnet-beta")).toBeUndefined();
    expect(readListedPrice(answer({ changedAt: undefined }), payee, "solana-devnet")).toBeUndefined();
    expect(readListedPrice(answer({ changedAt: "soon" }), payee, "solana-devnet")).toBeUndefined();
    expect(readListedPrice(answer({ status: "fail" }), payee, "solana-devnet")).toBeUndefined();
    expect(readListedPrice(answer({ level: 2 }), payee, "solana-devnet")).toBeUndefined();
    expect(readListedPrice(answer({ ok: false }), payee, "solana-devnet")).toBeUndefined();
    expect(readListedPrice(answer({ adl: adl({ payTo: other }) }), payee, "solana-devnet")).toBeUndefined();
    expect(readListedPrice(answer({ adl: adl({ price: { per: "call", amount: "1" } }) }), payee, "solana-devnet")).toBeUndefined();
    expect(readListedPrice(answer({ adl: adl({ mode: "dry-run" }) }), payee, "solana-devnet")).toBeUndefined();
    expect(readListedPrice(answer({ adl: { apiVersion: "x" } }), payee, "solana-devnet")).toBeUndefined();
    expect(readListedPrice(answer({ adl: null }), payee, "solana-devnet")).toBeUndefined();
    expect(readListedPrice("nope", payee, "solana-devnet")).toBeUndefined();
  });

  it("asks only an https origin, and only for a wallet address", async () => {
    expect(judgeAppOrigin({ BUDGET_JUDGE_APP_URL: " https://app.example.com/ " })).toBe("https://app.example.com");
    for (const bad of [undefined, "", "http://app.example.com", "https://app.example.com/path", "https://u:p@app.example.com", "https://app.example.com?x=1", "not a url"]) {
      expect(judgeAppOrigin({ BUDGET_JUDGE_APP_URL: bad })).toBeUndefined();
    }
    const asked: string[] = [];
    const reply = (status: number, text: string) => async (url: string) => (asked.push(url), { ok: status === 200, status, text: async () => text });
    expect(await priceSourceFromApp("https://app.example.com", "solana-devnet", reply(200, JSON.stringify(answer())))(payee)).toMatchObject({ price: PRICE, mint });
    expect(asked).toEqual([`https://app.example.com/api/listings/${payee}/adl?format=json`]);
    expect(await priceSourceFromApp("https://app.example.com", "solana-devnet", reply(404, "{}"))(payee)).toBeUndefined();
    expect(await priceSourceFromApp("https://app.example.com", "solana-devnet", reply(200, "<html>"))(payee)).toBeUndefined();
    expect(await priceSourceFromApp("https://app.example.com", "solana-devnet", async () => { throw new Error("down"); })(payee)).toBeUndefined();
    expect(await priceSourceFromApp("https://app.example.com", "solana-devnet", reply(200, "{}"))("../../admin")).toBeUndefined();
    expect(asked).toHaveLength(3);
  });
});

describe("RAP judge: the pass with a listed price", () => {
  const mint = Keypair.generate().publicKey;
  const listed = (over: Partial<ListedPrice> = {}): ListedPrice => ({ price: PRICE, mint: mint.toBase58(), changedAtMs: OPENED_S * 1000 - PRICE_SETTLED_BEFORE_OPEN_MS - 1, ...over });
  async function priced(source: JudgeDeps["priceFor"], blockTime: JudgeChain["blockTime"] = async () => OPENED_S) {
    const w = await world({ mint });
    ["b1", "b2"].forEach(w.call);
    await w.store.addReceipt(w.slice, "relay", await w.receipt({ sequence: 2, cumulativeCost: BigInt(1_000), body: "b2" }));
    const asked: bigint[] = [];
    const chain: JudgeChain = { ...w.chain, ...(blockTime ? { blockTime: async (slot) => (asked.push(slot), blockTime(slot)) } : {}) };
    return { w, asked, deps: { ...w.deps, chain, ...(source ? { priceFor: source } : {}) } satisfies JudgeDeps };
  }
  const ruledDetail = (w: World) => w.store.rows.find((r) => r.kind === "ruling")?.detail as Record<string, unknown> | undefined;

  it("waits for the provider's evidence, then pays what the listed price allows", async () => {
    const { w, asked, deps } = await priced(async () => listed());
    const first = await runJudgePass(deps);
    expect(first.slices[0]).toMatchObject({ status: "waiting_for_evidence", payout: "402" });
    expect(w.sent).toHaveLength(0);
    expect(asked).toEqual([CREATED]);
    w.setSlot(DISPUTED + JUDGE_SLOTS / BigInt(3));
    const second = await runJudgePass(deps);
    expect(second.slices[0]).toMatchObject({ status: "ruled", payout: "402" });
    expect(ruledDetail(w)).toMatchObject({ rule: "rap-judge-rule/2", payout: "402", priceCheck: { status: "capped", ceiling: "402" } });
    expect(w.notes).not.toContain("RAP judge: a provider's listing changed after the Budget opened");
  });

  it("rules on the receipts alone, and tells the operator once, when the listing changed after the Budget opened", async () => {
    const { w, deps } = await priced(async () => listed({ changedAtMs: OPENED_S * 1000 - PRICE_SETTLED_BEFORE_OPEN_MS + 1 }));
    const result = await runJudgePass(deps);
    expect(result.slices[0]).toMatchObject({ status: "ruled", payout: "1000" });
    expect(ruledDetail(w)).toMatchObject({ payout: "1000", priceCheck: { status: "not_checked", why: "terms_changed_after_budget_opened" } });
    expect(w.notes.filter((n) => n === "RAP judge: a provider's listing changed after the Budget opened")).toHaveLength(1);
  });

  it("rules as before when the price cannot be had", async () => {
    const cases: [JudgeDeps["priceFor"], JudgeChain["blockTime"] | undefined, string][] = [
      [undefined, async () => OPENED_S, "no_price_source"],
      [async () => undefined, async () => OPENED_S, "listed_price_unreadable"],
      [async () => { throw new Error("down"); }, async () => OPENED_S, "listed_price_unreadable"],
      [async () => listed({ mint: Keypair.generate().publicKey.toBase58() }), async () => OPENED_S, "price_in_another_token"],
      [async () => listed(), async () => null, "budget_open_time_unknown"],
      [async () => listed(), async () => { throw new Error("rpc"); }, "listed_price_unreadable"],
    ];
    for (const [source, blockTime, why] of cases) {
      const { w, deps } = await priced(source, blockTime);
      const result = await runJudgePass(deps);
      expect(result.slices[0]).toMatchObject({ status: "ruled", payout: "1000" });
      expect(ruledDetail(w)).toMatchObject({ priceCheck: { status: "not_checked", why } });
    }
    // A chain that cannot tell the time: the price is never asked for.
    const w = await world({ mint });
    w.call("b1");
    await w.store.addReceipt(w.slice, "relay", await w.receipt({ sequence: 1, cumulativeCost: BigInt(1_000), body: "b1" }));
    const result = await runJudgePass({ ...w.deps, priceFor: async () => listed() });
    expect(result.slices[0]).toMatchObject({ status: "ruled", payout: "1000" });
    expect(ruledDetail(w)).toMatchObject({ priceCheck: { status: "not_checked", why: "budget_open_time_unknown" } });
  });

  it("health says whether a price is checked", async () => {
    const w = await world();
    expect(await (await handleHealth(context(w))).json()).toMatchObject({ priceCheck: false });
    const withPrice = { ...context(w), chain: { ...w.chain, blockTime: async () => OPENED_S }, priceFor: async () => undefined };
    expect(await (await handleHealth(withPrice)).json()).toMatchObject({ priceCheck: true });
  });
});

// Security finding S7-A-01 (934d6d0): a provider's later evidence receipt for the same call must not outbid the copy the relay kept.
describe("RAP judge: several receipts for one call", () => {
  it("does not let a provider's second receipt for the same call raise what the judge pays", async () => {
    const w = await world({ posted: BigInt(1_000_000) });
    w.call("b1");
    // What the provider handed the relay (and the agent saw in x-rap-budget-slice-cost) when it served the one call.
    await w.store.addReceipt(w.slice, "relay", await w.receipt({ sequence: 1, cumulativeCost: BigInt(1_000), body: "b1" }));
    // After the payer disputes, the provider signs a second receipt for the same call and the same body, at the posted amount.
    const ctx = context(w);
    const inflated = await handleEvidence(post({ budget: w.slice.budget, payee: w.slice.payee, receipt: await w.receipt({ sequence: 1, cumulativeCost: BigInt(1_000_000), body: "b1" }) }), ctx);
    expect(inflated.status).toBe(200);
    // A ruling short of the post waits for the evidence window to end.
    expect((await runJudgePass(w.deps)).slices[0]).toMatchObject({ status: "waiting_for_evidence", payout: "1000" });
    w.setSlot(DISPUTED + JUDGE_SLOTS / BigInt(3));
    const result = await runJudgePass(w.deps);
    // Safe outcome: two signed receipts for one call with different costs are equivocation; at most the lower (1,000) is paid.
    expect(result.slices[0]).toMatchObject({ status: "ruled" });
    expect(BigInt(result.slices[0].payout!)).toBeLessThanOrEqual(BigInt(1_000));
  });

  it("counts the receipt that owes least whatever the order, tells the operator, and leaves one receipt per call as before", async () => {
    const w = await world({ posted: BigInt(1_000_000) });
    w.call("b1");
    // The inflated receipt arrives first this time, and a third one sits between the two.
    await w.store.addReceipt(w.slice, "provider", await w.receipt({ sequence: 1, cumulativeCost: BigInt(1_000_000), body: "b1" }));
    await w.store.addReceipt(w.slice, "provider", await w.receipt({ sequence: 1, cumulativeCost: BigInt(5_000), body: "b1" }));
    const relay = await w.receipt({ sequence: 1, cumulativeCost: BigInt(1_000), body: "b1" });
    await w.store.addReceipt(w.slice, "relay", relay);
    // The same receipt sent twice is not a conflict with itself.
    await w.store.addReceipt(w.slice, "provider", relay);
    w.setSlot(DISPUTED + JUDGE_SLOTS / BigInt(3));
    const result = await runJudgePass(w.deps);
    expect(result.slices[0]).toMatchObject({ status: "ruled", payout: "1000" });
    expect(w.notes).toContain("RAP judge: a provider signed conflicting receipts");
    const ruling = (await w.store.log(w.slice)).find((r) => r.kind === "ruling");
    expect(ruling?.detail).toMatchObject({ conflicting: 2 });
    expect(ruling?.reason).toContain("3 different receipts for call 1");
  });

  it("a later call's receipt still counts over an earlier call's, and one receipt per call is no conflict", async () => {
    const w = await world({ posted: BigInt(1_000_000) });
    w.call("b1");
    w.call("b2");
    await w.store.addReceipt(w.slice, "relay", await w.receipt({ sequence: 1, cumulativeCost: BigInt(1_000), body: "b1" }));
    await w.store.addReceipt(w.slice, "relay", await w.receipt({ sequence: 2, cumulativeCost: BigInt(2_500), body: "b2" }));
    w.setSlot(DISPUTED + JUDGE_SLOTS / BigInt(3));
    const result = await runJudgePass(w.deps);
    expect(result.slices[0]).toMatchObject({ status: "ruled", payout: "2500" });
    expect(w.notes).not.toContain("RAP judge: a provider signed conflicting receipts");
    expect((await w.store.log(w.slice)).find((r) => r.kind === "ruling")?.detail).toMatchObject({ conflicting: 0 });
  });
});
