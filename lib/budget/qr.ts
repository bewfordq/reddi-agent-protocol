/**
 * Server only. Buying an agent's Budget by scanning a Solana Pay QR with a
 * phone wallet (#1375).
 *
 * The connect-wallet path on `/budget` asks the wallet for two signatures: a
 * message (`relayAuthorizationMessage`, the payer's consent to the relay's
 * record) and the open transaction. A Solana Pay transaction request can ask
 * only for a transaction, so here the consent rides in the Budget's address:
 * its nonce is `budgetCommitmentNonce` of the record's terms (`./custody`),
 * and only the payer can sign an `open_budget` at that address.
 *
 * 1. `prepareBudgetQr` (the desktop page): checks the terms, seals them in an
 *    encrypted ticket and answers with the agent secret (for that page only)
 *    and the `solana:` link the QR shows. The ticket holds no secret: the
 *    agent secret is derived from the ticket id under the server's secret.
 * 2. `buildBudgetQrTransaction` (the wallet's POST): the payer is the wallet
 *    that asks. Builds the terms for that payer, claims the ticket for it (one
 *    wallet per QR; the same wallet asking again gets the same Budget), stores
 *    the pending record and answers with the open transaction, which names
 *    the ticket's reference key read-only after the program's own accounts
 *    (the program ignores extra accounts) and carries a display-only memo.
 * 3. `findBudgetQr` (the desktop page polls): finds the transaction by the
 *    reference and answers the record id. The page then activates it as on
 *    the connect-wallet path and shows the key once.
 *
 * Devnet only, behind `BUDGET_QR=on`, until the security review and Nissan's
 * go for mainnet.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "crypto";
import { Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { openBudgetInstruction, p256SpenderAddress } from "@redditech/x402-solana/budget";
import { budgetCommitmentNonce, createSpender, recordIdFor, type CustodyDeps } from "./custody";
import { emailConfirmRequired } from "./email-confirm";
import { budgetMintFor, budgetNetwork, type BudgetNetwork } from "./network";
import { associatedTokenAddress, authorizationOf, BUDGET_DISPUTE_SLOTS, BUDGET_JUDGE_SLOTS, checkTerms, formatBase, withPriority, type BudgetFailure, type BudgetTokenName, type CheckedTerms } from "./page";
import type { DurableCounter } from "./rate-limit";

/** How long a QR stays good. Under `AUTHORIZATION_MAX_AGE_SECONDS` (10 min), which the record's `issuedAt` must meet when the wallet asks. */
export const BUDGET_QR_TICKET_SECONDS = 8 * 60;
/** How long after the QR's end the page may still look for its Budget: a wallet can sign just before the end and land a little after. */
export const BUDGET_QR_FIND_GRACE_SECONDS = 30 * 60;
export const BUDGET_QR_PAY_PATH = "/api/budget/v1/qr/pay";
export const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");

type Env = Record<string, string | undefined>;
const fail = (status: number, code: string, message: string): BudgetFailure => ({ ok: false, status, code, message });

/**
 * Whether this server offers the QR path: `BUDGET_QR=on`, on devnet only. A
 * mainnet build refuses it whatever the switch says, until the security
 * review passes and the mainnet gate is added by its own change.
 */
export function budgetQrEnabled(network: BudgetNetwork, env: Env = process.env): boolean {
  return network === "solana-devnet" && env.BUDGET_QR?.trim() === "on";
}

export type BudgetQrTicket = {
  v: 1;
  /** Random, 32 hex characters. Names the agent secret and the one-wallet claim. */
  id: string;
  token: BudgetTokenName;
  total: string;
  providerIds: string[];
  email: string;
  judged: boolean;
  /** How long the Budget stays open, in hours (one of `BUDGET_OPEN_HOUR_CHOICES`). */
  openHours: number;
  issuedAt: number;
  /** Base58 Solana Pay reference key, named read-only by the open so the page can find it. */
  reference: string;
  /** Unix seconds. */
  exp: number;
};

function ticketKey(secret: Buffer): Buffer {
  return createHmac("sha256", secret).update("reddi-budget-qr-ticket-key/1").digest();
}

/**
 * Seals a ticket with AES-256-GCM. Encrypted, not only signed: the link goes
 * to the wallet's servers and to anyone who sees the screen, and it holds the
 * alert email.
 */
export function sealBudgetQrTicket(ticket: BudgetQrTicket, secret: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", ticketKey(secret), iv);
  cipher.setAAD(Buffer.from("reddi-budget-qr/1"));
  const body = Buffer.concat([cipher.update(JSON.stringify(ticket), "utf8"), cipher.final()]);
  return Buffer.concat([iv, body, cipher.getAuthTag()]).toString("base64url");
}

const HEX32 = /^[0-9a-f]{32}$/;
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** The ticket, when the token is one this server sealed and it has not ended `graceSeconds` ago. */
export function openBudgetQrTicket(token: unknown, secret: Buffer, nowMs: number = Date.now(), graceSeconds = 0): BudgetQrTicket | undefined {
  if (typeof token !== "string" || token.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(token)) return undefined;
  const raw = Buffer.from(token, "base64url");
  if (raw.length < 12 + 16 + 2) return undefined;
  let t: Partial<BudgetQrTicket>;
  try {
    const decipher = createDecipheriv("aes-256-gcm", ticketKey(secret), raw.subarray(0, 12));
    decipher.setAAD(Buffer.from("reddi-budget-qr/1"));
    decipher.setAuthTag(raw.subarray(raw.length - 16));
    t = JSON.parse(Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]).toString("utf8")) as Partial<BudgetQrTicket>;
  } catch {
    return undefined;
  }
  if (t.v !== 1 || typeof t.id !== "string" || !HEX32.test(t.id) || typeof t.reference !== "string" || !BASE58.test(t.reference)) return undefined;
  if (typeof t.exp !== "number" || !Number.isSafeInteger(t.exp) || (t.exp + graceSeconds) * 1000 <= nowMs) return undefined;
  if (typeof t.issuedAt !== "number" || !Number.isSafeInteger(t.issuedAt) || typeof t.openHours !== "number" || !Number.isSafeInteger(t.openHours)) return undefined;
  return t as BudgetQrTicket;
}

/**
 * The agent secret of a ticket: derived, never stored and never in the link.
 * Only the page that asked for the QR is told it, at prepare; the server
 * derives it again when the wallet asks, to make the record.
 */
export function budgetQrAgentSecret(ticketId: string, secret: Buffer): string {
  const bytes = createHmac("sha256", secret).update("reddi-budget-qr-agent/1|").update(ticketId, "utf8").digest();
  return `rap_budget_${bytes.toString("base64url")}`;
}

const sha256Hex = (value: string) => createHash("sha256").update(value).digest("hex");

/** Any valid address stands in for the payer while the terms are checked before anyone scans. */
const NO_PAYER_YET = "11111111111111111111111111111111";

/** Step 1, for the desktop page: the sealed ticket, the agent secret, and the link for the QR. */
export function prepareBudgetQr(
  input: { body: Record<string, unknown>; programId: PublicKey; secret: Buffer; origin: string; nowMs?: number; env?: Env },
): { ok: true; ticket: string; agentSecret: string; solanaPayUrl: string; reference: string; expiresAt: number } | BudgetFailure {
  const env = input.env ?? process.env;
  const nowMs = input.nowMs ?? Date.now();
  // A confirmed alert address is tied to the wallet, which nobody knows until the scan.
  if (emailConfirmRequired(budgetNetwork(env), env)) return fail(409, "qr_needs_wallet", "Here the alert email is confirmed for one wallet, so open the Budget with a connected wallet instead.");
  const checked = checkTerms({ ...input.body, payer: NO_PAYER_YET, nonce: undefined, emailProof: undefined }, input.programId, env);
  if ("ok" in checked) return checked;
  const ticket: BudgetQrTicket = {
    v: 1,
    id: randomBytes(16).toString("hex"),
    token: checked.token,
    total: checked.total.toString(),
    providerIds: checked.providers.map((p) => p.id),
    email: checked.email,
    judged: !checked.releaseOnCompletion,
    openHours: Number(checked.openSlots / BigInt(9_000)),
    issuedAt: Math.floor(nowMs / 1000),
    reference: Keypair.generate().publicKey.toBase58(),
    exp: Math.floor(nowMs / 1000) + BUDGET_QR_TICKET_SECONDS,
  };
  const sealed = sealBudgetQrTicket(ticket, input.secret);
  const payUrl = `${input.origin}${BUDGET_QR_PAY_PATH}?t=${sealed}`;
  return { ok: true, ticket: sealed, agentSecret: budgetQrAgentSecret(ticket.id, input.secret), solanaPayUrl: `solana:${encodeURIComponent(payUrl)}`, reference: ticket.reference, expiresAt: ticket.exp };
}

/** The terms of a ticket for one payer, with the nonce that commits to them. */
export function budgetQrTermsFor(
  ticket: BudgetQrTicket,
  payer: string,
  programId: PublicKey,
  agentKeySha256: string,
  env: Env,
): { t: CheckedTerms; authorization: ReturnType<typeof authorizationOf> } | BudgetFailure {
  const raw = { payer, token: ticket.token, total: ticket.total, providerIds: ticket.providerIds, email: ticket.email, judged: ticket.judged, openHours: ticket.openHours };
  const first = checkTerms({ ...raw, nonce: undefined }, programId, env);
  if ("ok" in first) return first;
  const nonce = budgetCommitmentNonce(authorizationOf(first, ticket.issuedAt, programId, env, agentKeySha256));
  const t = checkTerms({ ...raw, nonce: nonce.toString("hex") }, programId, env);
  if ("ok" in t) return t;
  return { t, authorization: authorizationOf(t, ticket.issuedAt, programId, env, agentKeySha256) };
}

/** What the wallet shows beside the transaction. Display only: nothing relies on it, and it is public on chain, so no email. */
export function budgetQrMemo(t: CheckedTerms, decimals: number): string {
  const hours = Number(t.openSlots / BigInt(9_000));
  return `Reddi Agent Protocol Budget: ${formatBase(t.total, decimals)} ${t.token} for your agent, open ${hours} h, ${t.providers.length} provider${t.providers.length === 1 ? "" : "s"}. The agent key goes to the page that showed this QR.`;
}

/**
 * Step 2, the wallet's POST: the open transaction for this wallet. The first
 * wallet to ask claims the QR (a durable counter, so it holds across server
 * instances); the same wallet asking again gets the same Budget, and any
 * other wallet is refused.
 */
export async function buildBudgetQrTransaction(
  input: {
    token: unknown;
    account: unknown;
    programId: PublicKey;
    secret: Buffer;
    blockhash: () => Promise<string>;
    counter: DurableCounter | undefined;
    nowMs?: number;
    env?: Env;
  },
  deps: CustodyDeps,
): Promise<{ ok: true; transaction: string; message: string; budget: string; id: string } | BudgetFailure> {
  const env = input.env ?? process.env;
  const nowMs = input.nowMs ?? Date.now();
  const ticket = openBudgetQrTicket(input.token, input.secret, nowMs);
  if (!ticket) return fail(410, "qr_expired", "This QR has ended or is not one of ours. Make a fresh one on the page.");
  if (typeof input.account !== "string" || !BASE58.test(input.account)) return fail(400, "invalid_payer", "Send the wallet's account.");
  try {
    new PublicKey(input.account);
  } catch {
    return fail(400, "invalid_payer", "Send the wallet's account.");
  }
  if (!deps.signer) return fail(503, "custody_not_configured", "Budgets are not switched on for this server yet.");
  const agentSecret = budgetQrAgentSecret(ticket.id, input.secret);
  const terms = budgetQrTermsFor(ticket, input.account, input.programId, sha256Hex(agentSecret), env);
  if ("ok" in terms) return terms;
  const { t, authorization } = terms;
  const id = recordIdFor(t.network, t.budget.toBase58());

  let existing;
  try {
    existing = await deps.store.byId(id);
  } catch {
    return fail(503, "store_unavailable", "The Budget could not be looked up. Nothing was signed; try again.");
  }
  if (existing) {
    // The same wallet asking again (wallets often fetch twice): the same Budget, while it is still to be opened.
    if (existing.status !== "pending" || existing.payer !== input.account) return fail(409, "qr_used", "This QR has already opened a Budget. Make a fresh one on the page.");
  } else {
    if (!input.counter) return fail(503, "qr_unavailable", "Phone purchases are paused for a moment. Nothing was signed; try again shortly.");
    const wait = await input.counter(`${t.network}:qr-claim:${ticket.id}`, BUDGET_QR_TICKET_SECONDS + BUDGET_QR_FIND_GRACE_SECONDS, 1);
    if (wait === "unavailable") return fail(503, "qr_unavailable", "Phone purchases are paused for a moment. Nothing was signed; try again shortly.");
    if (wait > 0) return fail(409, "qr_used", "Another wallet already scanned this QR. Make a fresh one on the page.");
    const created = await createSpender({ ...authorization, signature: { commitment: true }, nonce: t.nonce.toString("hex"), agentSecret, programId: input.programId }, { ...deps, nowMs });
    if (!created.ok) {
      const status = created.code === "store_unavailable" || created.code === "custody_not_configured" || created.code === "alerts_not_configured" ? 503 : 400;
      return fail(status, created.code, created.message);
    }
  }

  const mint = budgetMintFor(t.network, t.token) ?? null;
  const open = openBudgetInstruction({
    programId: input.programId,
    payer: t.payer,
    nonce: t.nonce,
    spender: await p256SpenderAddress(deps.signer.publicKey),
    judge: t.judge,
    spenderMayWaive: t.releaseOnCompletion,
    openSlots: t.openSlots,
    disputeSlots: BUDGET_DISPUTE_SLOTS,
    judgeSlots: BUDGET_JUDGE_SLOTS,
    total: t.total,
    perProviderCap: t.cap,
    allowlist: t.providers.map((p) => new PublicKey(p.payee)),
    p256Spender: true,
    ...(mint ? { token: { mint, source: associatedTokenAddress(t.payer, mint), tokenProgram: TOKEN_PROGRAM_ID } } : {}),
  });
  // Solana Pay: the reference, read-only, after every account the program reads (it ignores the rest).
  open.keys.push({ pubkey: new PublicKey(ticket.reference), isSigner: false, isWritable: false });
  const decimals = t.token === "SOL" ? 9 : 6;
  const memo = new TransactionInstruction({ programId: MEMO_PROGRAM_ID, keys: [{ pubkey: t.payer, isSigner: true, isWritable: false }], data: Buffer.from(budgetQrMemo(t, decimals), "utf8") });
  let transaction: string;
  try {
    transaction = withPriority(t.payer, await input.blockhash(), [open, memo]);
  } catch {
    return fail(503, "chain_unavailable", "The chain could not be read. Nothing was signed; try again.");
  }
  return { ok: true, transaction, message: `Open a ${formatBase(t.total, decimals)} ${t.token} Budget for your agent`, budget: t.budget.toBase58(), id };
}

export type BudgetQrChain = {
  getSignaturesForAddress(address: PublicKey, options: { limit: number }, commitment: "confirmed"): Promise<readonly { signature: string; err: unknown }[]>;
  /** The fee payer (the first signer) of a landed transaction, or null. */
  feePayerOf(signature: string): Promise<string | null>;
};

/**
 * Step 3, for the desktop page: the record of the Budget this QR opened, once
 * a transaction naming its reference has landed. The payer is read from that
 * transaction and the address rebuilt from the ticket's terms, so a
 * transaction someone else made with the reference finds nothing.
 */
export async function findBudgetQr(
  input: { token: unknown; programId: PublicKey; secret: Buffer; chain: BudgetQrChain; nowMs?: number; env?: Env },
): Promise<{ ok: true; state: "waiting" } | { ok: true; state: "found"; id: string; budget: string; payer: string } | BudgetFailure> {
  const env = input.env ?? process.env;
  const ticket = openBudgetQrTicket(input.token, input.secret, input.nowMs ?? Date.now(), BUDGET_QR_FIND_GRACE_SECONDS);
  if (!ticket) return fail(410, "qr_expired", "This QR has ended. Make a fresh one.");
  const agentKeySha256 = sha256Hex(budgetQrAgentSecret(ticket.id, input.secret));
  const signatures = await input.chain.getSignaturesForAddress(new PublicKey(ticket.reference), { limit: 10 }, "confirmed");
  for (const s of signatures) {
    if (s.err) continue;
    const payer = await input.chain.feePayerOf(s.signature);
    if (!payer) continue;
    const terms = budgetQrTermsFor(ticket, payer, input.programId, agentKeySha256, env);
    if ("ok" in terms) continue;
    const budget = terms.t.budget.toBase58();
    return { ok: true, state: "found", id: recordIdFor(terms.t.network, budget), budget, payer };
  }
  return { ok: true, state: "waiting" };
}
