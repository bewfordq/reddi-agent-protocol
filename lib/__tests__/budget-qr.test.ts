/**
 * @jest-environment node
 *
 * Buying a Budget by scanning a Solana Pay QR (#1375): the Budget's address
 * commits to the record's terms, one wallet per QR, and the signer refuses a
 * record whose terms were changed.
 */
import { createHash, generateKeyPairSync, sign as nodeSign } from "crypto";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { BUDGET_DISCRIMINATORS, BUDGET_FLAG_P256_SPENDER, budgetAddress, compressP256PublicKey, p256SpenderAddress } from "@redditech/x402-solana/budget";
import { activateSpender, budgetCommitmentMessage, budgetCommitmentNonce, recordAuthorizationProblem, recordIdFor } from "@/lib/budget/custody";
import type { SpenderSigner } from "@/lib/budget/kms";
import { openBudgetLimits, openBudgetRoom } from "@/lib/budget/open-limits";
import { BUDGET_DISPUTE_SLOTS, BUDGET_OPEN_SLOTS, budgetProviders } from "@/lib/budget/page";
import {
  BUDGET_QR_FIND_GRACE_SECONDS,
  BUDGET_QR_TICKET_SECONDS,
  budgetQrAgentSecret,
  budgetQrEnabled,
  buildBudgetQrTransaction,
  findBudgetQr,
  MEMO_PROGRAM_ID,
  openBudgetQrTicket,
  prepareBudgetQr,
  type BudgetQrChain,
} from "@/lib/budget/qr";
import type { DurableCounter } from "@/lib/budget/rate-limit";
import { budgetProgramIdFor } from "@/lib/budget/network";
import { GENESIS_HASH, MemoryBudgetCustodyStore, type SpenderRecord } from "@/lib/budget/store";

const PROGRAM = budgetProgramIdFor("solana-devnet");
const NOW_MS = Date.UTC(2026, 11, 11, 0, 0, 0);
const CREATED = BigInt(9_000_000);
const BLOCKHASH = Keypair.generate().publicKey.toBase58();
const SECRET = Buffer.from("a-test-secret-that-is-long-enough-for-the-qr-path", "utf8");
const ENV = { BUDGET_OPS_EMAIL: "ops@example.com", RESEND_API_KEY: "re_test", BUDGET_ALERT_FROM: "alerts@example.com" };
const ORIGIN = "https://devnet.example.test";

const providers = budgetProviders();
const [A, B] = providers;
const body = { token: "SOL", total: "30000000", providerIds: [A.id, B.id], email: "me@example.com" };

function kms(): SpenderSigner {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return { publicKey: compressP256PublicKey(publicKey.export({ format: "der", type: "spki" }).subarray(-65)), sign: async (m) => Uint8Array.from(nodeSign("sha256", m, privateKey)) };
}

function deps() {
  return { store: new MemoryBudgetCustodyStore(), signer: kms(), sender: { email: async () => "sent" as const, webhook: async () => "sent" as const }, env: ENV, nowMs: NOW_MS };
}

/** A durable counter in memory: the database's `budget_rate_hit`. */
function counter(): DurableCounter {
  const hits = new Map<string, number>();
  return async (bucket, _window, limit) => {
    const n = (hits.get(bucket) ?? 0) + 1;
    hits.set(bucket, n);
    return n > limit ? 60 : 0;
  };
}

function u64(v: bigint) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b;
}

function budgetBytes(o: { payer: PublicKey; spender: PublicKey; total: bigint; allowlist: PublicKey[] }): Uint8Array {
  const data = Buffer.alloc(349);
  Buffer.from(BUDGET_DISCRIMINATORS["account:Budget"]).copy(data, 0);
  o.payer.toBuffer().copy(data, 8);
  o.spender.toBuffer().copy(data, 40);
  u64(CREATED).copy(data, 152);
  u64(BUDGET_OPEN_SLOTS).copy(data, 160);
  u64(BUDGET_DISPUTE_SLOTS).copy(data, 168);
  u64(BUDGET_OPEN_SLOTS).copy(data, 176);
  u64(o.total).copy(data, 184);
  u64(o.total).copy(data, 192);
  u64(o.total / BigInt(2)).copy(data, 200);
  o.allowlist.forEach((k, i) => k.toBuffer().copy(data, 208 + 32 * i));
  data[346] = BUDGET_FLAG_P256_SPENDER;
  return data;
}

function prepare(nowMs = NOW_MS) {
  const prepared = prepareBudgetQr({ body, programId: PROGRAM, secret: SECRET, origin: ORIGIN, nowMs, env: ENV });
  if (!prepared.ok) throw new Error(prepared.message);
  return prepared;
}

async function scan(ticket: string, wallet: PublicKey, d = deps(), c: DurableCounter | "none" = counter(), nowMs = NOW_MS) {
  return buildBudgetQrTransaction({ token: ticket, account: wallet.toBase58(), programId: PROGRAM, secret: SECRET, blockhash: async () => BLOCKHASH, counter: c === "none" ? undefined : c, nowMs, env: ENV }, d);
}

describe("Budget QR: switch", () => {
  it("is on only with BUDGET_QR=on, and never on mainnet", () => {
    expect(budgetQrEnabled("solana-devnet", {})).toBe(false);
    expect(budgetQrEnabled("solana-devnet", { BUDGET_QR: "on" })).toBe(true);
    expect(budgetQrEnabled("solana-mainnet-beta", { BUDGET_QR: "on" })).toBe(false);
  });
});

describe("Budget QR: prepare", () => {
  it("answers a solana: link to this app and the agent secret, and the link holds neither the secret nor the email", () => {
    const prepared = prepare();
    expect(prepared.agentSecret).toMatch(/^rap_budget_[A-Za-z0-9_-]{43}$/);
    const url = decodeURIComponent(prepared.solanaPayUrl.replace(/^solana:/, ""));
    expect(url.startsWith(`${ORIGIN}/api/budget/v1/qr/pay?t=`)).toBe(true);
    expect(url).not.toContain(prepared.agentSecret);
    expect(url).not.toContain("me@example.com");
    expect(url).not.toContain(Buffer.from("me@example.com").toString("base64url"));
    expect(prepared.expiresAt).toBe(Math.floor(NOW_MS / 1000) + BUDGET_QR_TICKET_SECONDS);
  });

  it("refuses bad terms before any QR is made", () => {
    expect(prepareBudgetQr({ body: { ...body, providerIds: [] }, programId: PROGRAM, secret: SECRET, origin: ORIGIN, nowMs: NOW_MS, env: ENV })).toMatchObject({ ok: false, code: "providers_required" });
  });

  it("refuses where the alert email must be confirmed, because that proof is per wallet (RAP-TUT-PAY S1 on mainnet waits for the review)", () => {
    const refused = prepareBudgetQr({ body, programId: PROGRAM, secret: SECRET, origin: ORIGIN, nowMs: NOW_MS, env: { ...ENV, BUDGET_REQUIRE_CONFIRMED_EMAIL: "true" } });
    expect(refused).toMatchObject({ ok: false, code: "qr_needs_wallet" });
  });

  it("opens only tickets it sealed, and not after they end", () => {
    const { ticket } = prepare();
    expect(openBudgetQrTicket(ticket, SECRET, NOW_MS)).toBeDefined();
    expect(openBudgetQrTicket(ticket, Buffer.from("another-secret-another-secret-another"), NOW_MS)).toBeUndefined();
    const raw = Buffer.from(ticket, "base64url");
    raw[20] ^= 1;
    expect(openBudgetQrTicket(raw.toString("base64url"), SECRET, NOW_MS)).toBeUndefined();
    expect(openBudgetQrTicket(ticket, SECRET, NOW_MS + BUDGET_QR_TICKET_SECONDS * 1000)).toBeUndefined();
  });
});

describe("Budget QR: the wallet's transaction (RAP-TUT-PAY-S1)", () => {
  it("builds the open at the address that commits to the terms, with the reference and a memo, and stores a commitment record", async () => {
    const prepared = prepare();
    const wallet = Keypair.generate().publicKey;
    const d = deps();
    const built = await scan(prepared.ticket, wallet, d);
    if (!built.ok) throw new Error(built.message);
    const tx = Transaction.from(Buffer.from(built.transaction, "base64"));
    expect(tx.feePayer?.equals(wallet)).toBe(true);
    const open = tx.instructions.find((ix) => ix.programId.equals(PROGRAM))!;
    expect(open.keys[0].pubkey.toBase58()).toBe(built.budget);
    const ticket = openBudgetQrTicket(prepared.ticket, SECRET, NOW_MS)!;
    const last = open.keys[open.keys.length - 1];
    expect(last).toMatchObject({ isSigner: false, isWritable: false });
    expect(last.pubkey.toBase58()).toBe(ticket.reference);
    const memo = tx.instructions.find((ix) => ix.programId.equals(MEMO_PROGRAM_ID))!;
    expect(memo.keys).toHaveLength(1);
    expect(memo.keys[0].pubkey.equals(wallet) && memo.keys[0].isSigner).toBe(true);
    expect(memo.data.toString("utf8")).not.toContain("me@example.com");

    const record = (await d.store.byId(built.id))!;
    expect(record).toMatchObject({ status: "pending", payer: wallet.toBase58(), budget: built.budget, authorization: { kind: "commitment" } });
    expect(record.authorization?.signature).toBeUndefined();
    expect(recordAuthorizationProblem(record)).toBeUndefined();
    // The page's key is the one the record holds the hash of.
    expect(record.agentSecretSha256).toBe(createHash("sha256").update(prepared.agentSecret).digest("hex"));
  });

  it("keeps the open period the page picked (7 days) through the QR, in the record and the transaction", async () => {
    const prepared = prepareBudgetQr({ body: { ...body, openHours: 168 }, programId: PROGRAM, secret: SECRET, origin: ORIGIN, nowMs: NOW_MS, env: ENV });
    if (!prepared.ok) throw new Error(prepared.message);
    const d = deps();
    const built = await scan(prepared.ticket, Keypair.generate().publicKey, d);
    if (!built.ok) throw new Error(built.message);
    const record = (await d.store.byId(built.id))!;
    expect(record.terms?.openSlots).toBe((BigInt(168) * BigInt(9_000)).toString());
    expect(recordAuthorizationProblem(record)).toBeUndefined();
    const memo = Transaction.from(Buffer.from(built.transaction, "base64")).instructions.find((ix) => ix.programId.equals(MEMO_PROGRAM_ID))!;
    expect(memo.data.toString("utf8")).toContain("open 168 h");
    expect(prepareBudgetQr({ body: { ...body, openHours: 5 }, programId: PROGRAM, secret: SECRET, origin: ORIGIN, nowMs: NOW_MS, env: ENV })).toMatchObject({ ok: false, code: "invalid_open_period" });
  });

  it("gives the same wallet the same Budget when it asks again, and refuses a second wallet (RAP-TUT-PAY-S5)", async () => {
    const prepared = prepare();
    const wallet = Keypair.generate().publicKey;
    const d = deps();
    const c = counter();
    const first = await scan(prepared.ticket, wallet, d, c);
    const again = await scan(prepared.ticket, wallet, d, c);
    if (!first.ok || !again.ok) throw new Error("expected both to build");
    expect(again.budget).toBe(first.budget);
    const other = await scan(prepared.ticket, Keypair.generate().publicKey, d, c);
    expect(other).toMatchObject({ ok: false, code: "qr_used" });
  });

  it("refuses once the Budget is open, even to the same wallet", async () => {
    const prepared = prepare();
    const wallet = Keypair.generate().publicKey;
    const d = deps();
    const c = counter();
    const first = await scan(prepared.ticket, wallet, d, c);
    if (!first.ok) throw new Error(first.message);
    const record = (await d.store.byId(first.id))!;
    await d.store.update({ ...record, status: "open", version: record.version + 1 });
    expect(await scan(prepared.ticket, wallet, d, c)).toMatchObject({ ok: false, code: "qr_used" });
  });

  it("makes nothing from an ended QR (RAP-TUT-PAY-S4)", async () => {
    const prepared = prepare();
    const d = deps();
    const late = await scan(prepared.ticket, Keypair.generate().publicKey, d, counter(), NOW_MS + BUDGET_QR_TICKET_SECONDS * 1000 + 1);
    expect(late).toMatchObject({ ok: false, code: "qr_expired" });
    expect(await d.store.withStatus(["pending", "open"])).toHaveLength(0);
  });

  it("fails closed when the one-wallet claim cannot be counted", async () => {
    const prepared = prepare();
    const d = deps();
    expect(await scan(prepared.ticket, Keypair.generate().publicKey, d, "none")).toMatchObject({ ok: false, code: "qr_unavailable" });
    expect(await scan(prepared.ticket, Keypair.generate().publicKey, d, async () => "unavailable")).toMatchObject({ ok: false, code: "qr_unavailable" });
    expect(await d.store.withStatus(["pending", "open"])).toHaveLength(0);
  });

  it("activates once the payer's open is on chain, as the connect-wallet path does", async () => {
    const prepared = prepare();
    const wallet = Keypair.generate().publicKey;
    const d = deps();
    const built = await scan(prepared.ticket, wallet, d);
    if (!built.ok) throw new Error(built.message);
    const spender = await p256SpenderAddress(d.signer.publicKey);
    const accounts = new Map([[built.budget, budgetBytes({ payer: wallet, spender, total: BigInt(30_000_000), allowlist: [new PublicKey(A.payee), new PublicKey(B.payee)] })]]);
    const chain = {
      async readAccount(address: PublicKey) {
        const data = accounts.get(address.toBase58());
        return data ? { owner: PROGRAM, data } : null;
      },
      async reservations() {
        return [];
      },
      async slot() {
        return CREATED + BigInt(10);
      },
      async genesisHash() {
        return GENESIS_HASH["solana-devnet"];
      },
    };
    const activated = await activateSpender({ id: built.id, programId: PROGRAM }, { ...d, chain } as Parameters<typeof activateSpender>[1]);
    expect(activated.ok ? "ok" : activated.code).toBe("ok");
  });
});

describe("Budget QR: the signer holds the record to the address (RAP-TUT-PAY-S3, S6)", () => {
  async function record(): Promise<SpenderRecord> {
    const prepared = prepare();
    const d = deps();
    const built = await scan(prepared.ticket, Keypair.generate().publicKey, d);
    if (!built.ok) throw new Error(built.message);
    return (await d.store.byId(built.id))!;
  }

  const other = () => Keypair.generate().publicKey.toBase58();
  const cases: [string, (r: SpenderRecord) => SpenderRecord][] = [
    ["agent key hash", (r) => ({ ...r, agentSecretSha256: "0".repeat(64) })],
    ["alert email", (r) => ({ ...r, contact: { email: "attacker@example.com" } })],
    ["max reserve", (r) => ({ ...r, maxReserve: (BigInt(r.maxReserve!) * BigInt(2)).toString() })],
    ["providers", (r) => ({ ...r, expectedPayees: [other(), ...r.expectedPayees.slice(1)] })],
    ["total", (r) => ({ ...r, terms: { ...r.terms!, total: "60000000" } })],
    ["judge", (r) => ({ ...r, terms: { ...r.terms!, judge: other() } })],
    ["waive flag", (r) => ({ ...r, terms: { ...r.terms!, spenderMayWaive: true } })],
    ["issued at", (r) => ({ ...r, authorization: { ...r.authorization!, issuedAt: r.authorization!.issuedAt + 1 } })],
    ["payer", (r) => ({ ...r, payer: other() })],
    ["budget", (r) => ({ ...r, budget: other() })],
    ["program", (r) => ({ ...r, terms: { ...r.terms!, programId: other() } })],
  ];
  it.each(cases)("refuses a record whose %s was rewritten", async (_name, rewrite) => {
    const r = await record();
    expect(recordAuthorizationProblem(r)).toBeUndefined();
    expect(recordAuthorizationProblem(rewrite(r))).toBeDefined();
  });

  it("is refused on mainnet whatever the record says, until the review passes", async () => {
    const r = await record();
    expect(recordAuthorizationProblem({ ...r, network: "solana-mainnet-beta", id: recordIdFor("solana-mainnet-beta", r.budget!) })).toMatch(/not served on this network/);
  });

  it("refuses a signed record relabelled as a commitment, and a commitment relabelled as signed", async () => {
    const r = await record();
    expect(recordAuthorizationProblem({ ...r, authorization: { issuedAt: r.authorization!.issuedAt, signature: Buffer.alloc(64, 1).toString("base64") } })).toBeDefined();
    // A record at a random-nonce address (the connect-wallet path) is not a commitment to its terms.
    const random = budgetAddress(new PublicKey(r.payer), Buffer.alloc(16, 9), PROGRAM).toBase58();
    expect(recordAuthorizationProblem({ ...r, budget: random })).toBeDefined();
  });

  it("commits to every line of the payer's authorization but the Budget itself", () => {
    const a = {
      network: "solana-devnet" as const,
      payer: other(),
      providers: [A.payee],
      maxReserve: BigInt(5),
      contact: { email: "me@example.com" },
      issuedAt: 1,
      agentKeySha256: "a".repeat(64),
      terms: { site: "x", programId: PROGRAM.toBase58(), mint: null, tokenName: "SOL", total: BigInt(10), judge: null, openSlots: BigInt(1), disputeSlots: BigInt(2), judgeSlots: BigInt(3), spenderMayWaive: false },
    };
    const text = Buffer.from(budgetCommitmentMessage(a)).toString("utf8");
    expect(text.split("\n")[0]).toBe("Reddi Agent Protocol: Budget terms committed by address v1");
    expect(text).not.toMatch(/^budget: /m);
    expect(text).toContain(`agent key hash: ${"a".repeat(64)}`);
    expect(budgetCommitmentNonce(a)).toHaveLength(16);
    expect(budgetCommitmentNonce({ ...a, contact: { email: "other@example.com" } }).equals(budgetCommitmentNonce(a))).toBe(false);
  });
});

describe("Budget QR: the page finds its Budget (RAP-TUT-PAY-S1)", () => {
  function chainWith(txs: { signature: string; err?: unknown; payer: string | null }[]): BudgetQrChain {
    return {
      async getSignaturesForAddress() {
        return txs.map((t) => ({ signature: t.signature, err: t.err ?? null }));
      },
      async feePayerOf(signature) {
        return txs.find((t) => t.signature === signature)?.payer ?? null;
      },
    };
  }

  it("waits until a transaction names the reference, then answers the record the wallet's scan made", async () => {
    const prepared = prepare();
    const wallet = Keypair.generate().publicKey;
    const d = deps();
    const built = await scan(prepared.ticket, wallet, d);
    if (!built.ok) throw new Error(built.message);
    expect(await findBudgetQr({ token: prepared.ticket, programId: PROGRAM, secret: SECRET, chain: chainWith([]), nowMs: NOW_MS, env: ENV })).toEqual({ ok: true, state: "waiting" });
    const found = await findBudgetQr({ token: prepared.ticket, programId: PROGRAM, secret: SECRET, chain: chainWith([{ signature: "failed", err: { x: 1 }, payer: wallet.toBase58() }, { signature: "s1", payer: wallet.toBase58() }]), nowMs: NOW_MS + 60_000, env: ENV });
    expect(found).toEqual({ ok: true, state: "found", id: built.id, budget: built.budget, payer: wallet.toBase58() });
    // Still found a little after the QR ends; not long after.
    const late = NOW_MS + (BUDGET_QR_TICKET_SECONDS + BUDGET_QR_FIND_GRACE_SECONDS) * 1000 + 1;
    expect(await findBudgetQr({ token: prepared.ticket, programId: PROGRAM, secret: SECRET, chain: chainWith([{ signature: "s1", payer: wallet.toBase58() }]), nowMs: late, env: ENV })).toMatchObject({ ok: false, code: "qr_expired" });
  });

  it("derives the same agent secret the page was given", () => {
    const prepared = prepare();
    const ticket = openBudgetQrTicket(prepared.ticket, SECRET, NOW_MS)!;
    expect(budgetQrAgentSecret(ticket.id, SECRET)).toBe(prepared.agentSecret);
  });
});

describe("Budget QR: open limits", () => {
  it("counts a pending QR record in the total but not in the wallet's own slots, so a stranger cannot fill them", async () => {
    const wallet = Keypair.generate().publicKey;
    const d = deps();
    const env = { BUDGET_MAX_OPEN_PER_PAYER: "1" };
    expect(openBudgetLimits("solana-devnet", env).perPayer).toBe(1);
    const built = await scan(prepare().ticket, wallet, d);
    if (!built.ok) throw new Error(built.message);
    expect(await openBudgetRoom({ store: d.store, network: "solana-devnet", payer: wallet.toBase58(), env })).toBeUndefined();
    const record = (await d.store.byId(built.id))!;
    await d.store.update({ ...record, status: "open", version: record.version + 1 });
    expect(await openBudgetRoom({ store: d.store, network: "solana-devnet", payer: wallet.toBase58(), env })).toMatchObject({ code: "payer_budgets_full" });
    expect(await openBudgetRoom({ store: d.store, network: "solana-devnet", payer: wallet.toBase58(), env: { BUDGET_MAX_OPEN_RELAY: "1" } })).toMatchObject({ code: "budgets_full" });
  });
});
