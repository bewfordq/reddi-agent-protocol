/**
 * The buyer's side of a pooled Budget, for the starter test page, with no
 * Node built-ins: what `examples/budget-call.mjs` does, in a browser.
 *
 * The provider's `402` names a Budget offer; the wallet opens a Budget that
 * only this provider may join, with a spender key that lives in this tab; the
 * first call carries a spender-signed reserve; every call is numbered and
 * signed by the spender; each answer's receipt is checked; the wallet closes
 * the Budget. Devnet only.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { Keypair, PublicKey, Transaction, type TransactionInstruction } from "@solana/web3.js";
import budgetModule from "@redditech/x402-solana/budget";
import { canonicalizeReddiReceiptV2, validateReddiReceiptV2 } from "@redditech/agent-protocol/receipt-v2";

const { budgetAddress, closeBudgetInstruction, decodeBudget, openBudgetInstruction, reserveInstruction } = budgetModule;

export const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
export const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
export const DEVNET_RPC = "https://api.devnet.solana.com";
export const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const TOKEN_PROGRAMS = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"];
/** The shortest dispute window the program takes, about an hour. */
export const DISPUTE_SLOTS = 9_000n;
export const BUDGET_HEADER = "x402-budget";
export const BUDGET_SIGNATURE_HEADER = "x402-budget-signature";
export const BUDGET_RESERVE_HEADER = "x402-budget-reserve";
export const RECEIPT_HEADER = "x-reddi-provider-receipt";

export interface BudgetOffer {
  scheme: "budget";
  network: string;
  programId: string;
  payee: string;
  payoutAccount: string;
  mint: string | null;
  reservation: string;
  minReservation: string;
  acceptedJudges: string[];
  minOpenSlotsLeft: string;
}

export interface ProviderQuote {
  offer: BudgetOffer;
  currency: string;
  /** The most one call may cost, in base units, when the provider says. */
  maxCall?: string;
  /** Present for a provider that sells decisions: one price for each answer from a fixed set. */
  decision?: DecisionTerms;
}

/** What a decision provider says about its answers in its unpaid `402` (and its public metadata). */
export interface DecisionTerms {
  pricePerDecision: string;
  currency: string;
  /** The allowed answers, in words. */
  answers: string;
  /** The labels, when the answers are labels. */
  labels: string[];
  maxInputChars: number;
  typicalLatencyMs?: number;
  decisionsPerMinute?: number;
}

/** Reads the `decision` block of a provider's offer. Undefined when there is none or it is malformed. */
export function readDecisionTerms(value: unknown): DecisionTerms | undefined {
  const record = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
  const d = record(value);
  const a = record(d?.answers);
  if (!d || !a || d.unit !== "decision" || typeof d.pricePerDecision !== "string" || !/^\d{1,12}(\.\d{1,12})?$/.test(d.pricePerDecision) || typeof d.currency !== "string" || !/^[A-Z]{2,8}$/.test(d.currency)) return undefined;
  const maxInputChars = typeof d.maxInputChars === "number" && Number.isSafeInteger(d.maxInputChars) && d.maxInputChars > 0 ? d.maxInputChars : undefined;
  if (maxInputChars === undefined) return undefined;
  const labels = a.type === "labels" && Array.isArray(a.labels) ? a.labels.filter((l): l is string => typeof l === "string").slice(0, 32).map((l) => l.slice(0, 64)) : [];
  const answers =
    a.type === "labels" && labels.length > 0 ? labels.join(", ")
    : a.type === "boolean" ? "true or false"
    : a.type === "number" && typeof a.min === "number" && typeof a.max === "number" ? `a number from ${a.min} to ${a.max}`
    : a.type === "schema" ? "a fixed JSON shape"
    : undefined;
  if (!answers) return undefined;
  const whole = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined);
  const typicalLatencyMs = whole(d.typicalLatencyMs);
  const decisionsPerMinute = whole(d.decisionsPerMinute);
  return { pricePerDecision: d.pricePerDecision, currency: d.currency, answers, labels, maxInputChars, ...(typicalLatencyMs ? { typicalLatencyMs } : {}), ...(decisionsPerMinute ? { decisionsPerMinute } : {}) };
}

/** The decision in a paid answer: the checked answer as text, and how many times the model was asked. */
export function readDecisionAnswer(answer: unknown): { answer: string; attempts: number; latencyMs?: number } | undefined {
  const record = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
  const d = record(record(answer).reddi).decision;
  if (!d || typeof d !== "object" || !("answer" in d)) return undefined;
  const value = (d as Record<string, unknown>).answer;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (typeof text !== "string") return undefined;
  const attempts = record(d).attempts;
  const latencyMs = record(d).latencyMs;
  return { answer: text.slice(0, 2_000), attempts: typeof attempts === "number" ? attempts : 1, ...(typeof latencyMs === "number" && latencyMs >= 0 ? { latencyMs: Math.round(latencyMs) } : {}) };
}

/** Reads a provider's unpaid `402` and says, in plain words, why it cannot be used here. */
export function readQuote(status: number, body: unknown): { ok: true; quote: ProviderQuote } | { ok: false; reason: string } {
  if (status !== 402) return { ok: false, reason: `The provider answered ${status} to an unpaid call; a paid provider answers 402 with its price. Check the address points at the provider itself.` };
  const record = (value: unknown): Record<string, unknown> | undefined => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);
  const quote = record(body);
  const offer = record(quote?.budget);
  if (!offer || offer.scheme !== "budget") return { ok: false, reason: 'This provider takes no Budgets. Set "budgets": { "enabled": true } in provider.json and restart it.' };
  if (offer.network === MAINNET_GENESIS) return { ok: false, reason: "This provider is on mainnet. The test page pays on devnet only, so nothing was signed. Point it at your devnet provider." };
  if (offer.network !== DEVNET_GENESIS) return { ok: false, reason: "This provider's offer is not for devnet. The test page pays on devnet only, so nothing was signed." };
  if (typeof offer.mint !== "string") return { ok: false, reason: "This provider is priced in SOL. The test page opens token Budgets (such as devnet USDC) only." };
  for (const field of ["programId", "payee", "payoutAccount", "mint", "reservation", "minReservation", "minOpenSlotsLeft"]) {
    if (typeof offer[field] !== "string") return { ok: false, reason: `The provider's Budget offer has no ${field}.` };
  }
  for (const field of ["programId", "payee", "payoutAccount", "mint"]) {
    if (!isAddress(offer[field] as string)) return { ok: false, reason: `The provider's Budget offer has a ${field} that is not an address.` };
  }
  for (const field of ["reservation", "minReservation", "minOpenSlotsLeft"]) {
    if (!/^\d{1,20}$/.test(offer[field] as string)) return { ok: false, reason: `The provider's Budget offer has a ${field} that is not a whole number.` };
  }
  const metered = record(quote?.metered);
  // A decision provider offers no lock, so its currency is in its decision terms.
  const decision = readDecisionTerms(offer.decision ?? quote?.decision);
  const currency = typeof metered?.currency === "string" ? metered.currency : decision ? decision.currency : "tokens";
  const maxCall = typeof metered?.maxAmount === "string" ? metered.maxAmount : undefined;
  return { ok: true, quote: { offer: offer as unknown as BudgetOffer, currency, ...(maxCall ? { maxCall } : {}), ...(decision ? { decision } : {}) } };
}

function isAddress(value: string): boolean {
  try {
    return new PublicKey(value).toBase58() === value;
  } catch {
    return false;
  }
}

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const base64 = (bytes: Uint8Array) => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));
const base64UrlDecode = (text: string) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(text.length / 4) * 4, "=")), (c) => c.charCodeAt(0));

/** SHA-256 of a UTF-8 text, lowercase hex: the request and response hashes a receipt names. */
export async function sha256Hex(text: string): Promise<string> {
  return hex(new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));
}

/** The spender: a fresh key that lives only in this tab. */
export interface Spender {
  publicKey: PublicKey;
  sign(message: Uint8Array): Uint8Array;
  keypair: Keypair;
}

export function newSpender(): Spender {
  const keypair = Keypair.generate();
  const seed = keypair.secretKey.slice(0, 32);
  return { publicKey: keypair.publicKey, keypair, sign: (message) => ed25519.sign(message, seed) };
}

export interface OpenBudget {
  budget: PublicKey;
  createdSlot: bigint;
  programId: PublicKey;
  payee: PublicKey;
  mint: PublicKey;
  tokenProgram: PublicKey;
}

/** The two headers of a Budget-paid call (`reddi-budget/1`, signed by the spender). */
export async function budgetCallHeaders(open: Pick<OpenBudget, "budget" | "createdSlot" | "payee">, sequence: number, body: string, spender: Spender): Promise<Record<string, string>> {
  const message = `reddi-budget/1 ${DEVNET_GENESIS} call ${open.budget.toBase58()}@${open.createdSlot} ${open.payee.toBase58()} ${sequence} ${await sha256Hex(body)}`;
  const header = JSON.stringify({ budget: open.budget.toBase58(), createdSlot: open.createdSlot.toString(), sequence });
  return { [BUDGET_HEADER]: base64(new TextEncoder().encode(header)), [BUDGET_SIGNATURE_HEADER]: base64(spender.sign(new TextEncoder().encode(message))) };
}

/** A reserve for the provider to check, co-sign and send: it is the fee payer, the spender signs here. */
export function spenderSignedReserve(offer: BudgetOffer, open: Pick<OpenBudget, "budget" | "createdSlot">, amount: bigint, recentBlockhash: string, spender: Spender): string {
  const payee = new PublicKey(offer.payee);
  const tx = new Transaction({ feePayer: payee, recentBlockhash });
  tx.add(reserveInstruction({ programId: new PublicKey(offer.programId), budget: open.budget, createdSlot: open.createdSlot, spender: spender.publicKey, payee, amount, payoutAccount: new PublicKey(offer.payoutAccount) }));
  tx.partialSign(spender.keypair);
  return base64(tx.serialize({ requireAllSignatures: false, verifySignatures: false }));
}

/** The wallet's associated token account of a mint. */
export function tokenAccountOf(owner: PublicKey, mint: PublicKey, tokenProgram: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([owner.toBuffer(), tokenProgram.toBuffer(), mint.toBuffer()], ATA_PROGRAM)[0];
}

/** The open of a Budget only this provider may join, with no judge, and the address it will have. */
export function openForProvider(input: { offer: BudgetOffer; payer: PublicKey; spender: PublicKey; total: bigint; tokenProgram: PublicKey; nonce: Uint8Array }): { instruction: TransactionInstruction; budget: PublicKey } {
  const programId = new PublicKey(input.offer.programId);
  const mint = new PublicKey(input.offer.mint as string);
  const minOpen = BigInt(input.offer.minOpenSlotsLeft);
  const instruction = openBudgetInstruction({
    programId,
    payer: input.payer,
    nonce: input.nonce,
    spender: input.spender,
    judge: null,
    allowlist: [new PublicKey(input.offer.payee)],
    openSlots: minOpen * 2n > 18_000n ? minOpen * 2n : 18_000n, // about two hours
    disputeSlots: DISPUTE_SLOTS,
    judgeSlots: 1_500n,
    total: input.total,
    token: { mint, source: tokenAccountOf(input.payer, mint, input.tokenProgram), tokenProgram: input.tokenProgram },
  });
  return { instruction, budget: budgetAddress(input.payer, input.nonce, programId) };
}

export function createdSlotOf(accountData: Uint8Array): bigint {
  return decodeBudget(accountData).createdSlot;
}

/** The close that returns what the provider did not reserve, signed by the payer's wallet. */
export function closeForPayer(open: OpenBudget, payer: PublicKey): TransactionInstruction {
  return closeBudgetInstruction({ programId: open.programId, budget: open.budget, createdSlot: open.createdSlot, signer: payer, payer, token: { mint: open.mint, refund: tokenAccountOf(payer, open.mint, open.tokenProgram), tokenProgram: open.tokenProgram } });
}

export type ReceiptCheck = { ok: true; receipt: Record<string, unknown> } | { ok: false; reason: string };

/**
 * Checks an answer's signed receipt as `verifyReddiReceiptV2` does: signed by
 * the provider paid, over this request and this response, naming this Budget.
 */
export async function checkReceipt(headerValue: string | null, expected: { provider: string; requestBody: string; responseText: string; budget: string }): Promise<ReceiptCheck> {
  if (!headerValue) return { ok: false, reason: `The answer carried no receipt (${RECEIPT_HEADER}). If the provider lists this page's origin, it may need the 0.7.0 kit, which exposes the receipt to pages.` };
  let signed: unknown;
  try {
    signed = JSON.parse(new TextDecoder().decode(base64UrlDecode(headerValue)));
  } catch {
    return { ok: false, reason: "The receipt could not be read." };
  }
  const shape = signed as { receipt?: unknown; proof?: { type?: unknown; signature?: unknown } };
  const valid = validateReddiReceiptV2(shape?.receipt);
  if (!valid.ok) return { ok: false, reason: `The receipt is malformed: ${valid.errors.map((e) => e.message).join("; ")}` };
  const receipt = valid.receipt;
  if (shape.proof?.type !== "ed25519" || typeof shape.proof.signature !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(shape.proof.signature)) return { ok: false, reason: "The receipt has no ed25519 signature." };
  const signature = Uint8Array.from(atob(shape.proof.signature), (c) => c.charCodeAt(0));
  let verified = false;
  try {
    verified = ed25519.verify(signature, new TextEncoder().encode(canonicalizeReddiReceiptV2(receipt)), new PublicKey(receipt.providerId).toBytes());
  } catch {
    verified = false;
  }
  if (!verified) return { ok: false, reason: "The receipt's signature does not verify against the provider's key." };
  if (receipt.providerId !== expected.provider) return { ok: false, reason: "The receipt is signed by another provider than the one you paid." };
  if (receipt.requestHash !== (await sha256Hex(expected.requestBody))) return { ok: false, reason: "The receipt names another request than the one sent." };
  if (receipt.responseHash !== (await sha256Hex(expected.responseText))) return { ok: false, reason: "The receipt names another answer than the one received." };
  if (receipt.budget?.address !== expected.budget) return { ok: false, reason: "The receipt names another Budget." };
  return { ok: true, receipt: receipt as unknown as Record<string, unknown> };
}

/** Base units to a decimal amount for people. */
export function formatUnits(value: bigint | string, decimals: number): string {
  const units = BigInt(value);
  const scale = 10n ** BigInt(decimals);
  const fraction = (units % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${units / scale}${fraction ? `.${fraction}` : ""}`;
}

/** A decimal amount to base units, or undefined when it does not fit the decimals. */
export function parseUnits(text: string, decimals: number): bigint | undefined {
  const match = /^(\d{1,12})(?:\.(\d+))?$/.exec(text.trim());
  if (!match || (match[2] ?? "").length > decimals) return undefined;
  return BigInt(match[1]) * 10n ** BigInt(decimals) + BigInt((match[2] ?? "").padEnd(decimals, "0") || "0");
}

/** The most output tokens the page asks for in one call, for the price probe and for every prompt alike. */
export const PAGE_MAX_TOKENS = 800;

/**
 * What to show for an answer: its text, and the model's thinking when the
 * provider passes it along (Ollama and others put it in `reasoning` or
 * `reasoning_content`). A thinking model can spend every output token
 * thinking and leave the answer empty; the page says so instead of showing nothing.
 */
export function readAnswer(answer: unknown): { text: string; thinking: string; finish: string } {
  const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" ? (value as Record<string, unknown>) : {});
  const choice = record((record(answer).choices as unknown[] | undefined)?.[0]);
  const message = record(choice.message);
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  return { text: text(message.content), thinking: text(message.reasoning) || text(message.reasoning_content), finish: text(choice.finish_reason) };
}
