/**
 * The provider's HTTP surface.
 *
 *   GET  /healthz                       liveness
 *   GET  /v1/models                     the declared model
 *   GET  /.well-known/reddi-agent.json  name, wallet, network and per-token price
 *   GET  /.well-known/adl.yaml          the provider's ADL v0.3 document
 *   GET  /.well-known/agent-registration.json  its Solana Agent Registry (ERC-8004) file
 *   POST /v1/chat/completions          OpenAI-compatible, paid per token
 *   POST /v1/session/close              settle a session now (payment header only)
 *   GET  /v1/session/<escrow>           a session's totals, and its closing receipt once settled
 *
 * A paid call goes: no payment, so 402 with the price, the estimate and the
 * maximum to lock; then the same request with the lock named in `x402-payment`;
 * the lock is checked on chain; the model answers; the provider settles the
 * actual cost; the answer returns with a signed receipt.
 *
 * Order matters for money. A lock is accepted only when every account its
 * payout needs can receive. The buyer is charged only after the model has
 * answered, and the answer is sent only after the settle has confirmed. If the
 * model fails the lock is declined, which refunds the buyer in full. The
 * receipt states what the confirmed settle moved, read back from the chain;
 * when that cannot be read, no receipt is issued. A buyer is told nothing was
 * charged only when its escrow is read back as still locked.
 *
 * Sessions (`x402-session-sequence: n` with the same lock on every call): one
 * lock pays for many calls. Each call is checked against the session's
 * ledger, answered with a receipt that carries the running totals and the
 * previous receipt's hash, and recorded before the answer is sent. Nothing is
 * charged per call. The session settles once, for the ledger's total, when the
 * buyer closes it, after it has been idle, or before its refund window opens,
 * and that settle has a closing receipt of its own.
 */
import { createHash, randomUUID } from "node:crypto";
import { hashReddiReceiptV2, signReddiReceiptV2, type ReddiReceiptV2, type ReddiReceiptV2Session } from "@redditech/agent-protocol/receipt-v2";
import { PublicKey } from "@solana/web3.js";
import {
  baseUnitsToDecimal,
  checkMeteredPayout,
  checkProviderCluster,
  DEFAULT_MAX_CHARGE_MULTIPLE,
  confirmMeteredSettlement,
  decodeTokenEscrowAccount,
  directPaymentCurrency,
  ESCROW_PROTOCOL_TREASURY,
  estimateInputTokens,
  inputTokenBound,
  meteredDecline,
  meteredOffer,
  meteredSettlement,
  minimumLockBaseUnits,
  outputLimit,
  quoteMeteredCall,
  readMeteredPaymentHeader,
  lockMatchesSession,
  readSessionHeaders,
  recordedInstruction,
  sessionCallAction,
  sessionPaymentHeader,
  sessionSettlement,
  SOLANA_GENESIS_HASHES,
  tokenCostBaseUnits,
  tokenEscrowAddresses,
  treasuryTokenAccount,
  usageFrom,
  verifyMeteredLock,
  verifySessionRequestWithTransactions,
  type ConfirmedTransactionFacts,
  type SessionAction,
  type MeteredOffer,
  type MeteredPaymentHeader,
  type MeteredSessionLedger,
  type MeteredTerms,
  type NonceReplayStore,
  type PayoutAccounts,
  type PendingSettle,
  type SessionState,
  type TokenCounts,
  type VerifiedLock,
} from "@redditech/x402-solana";
import type { ProviderChain } from "./chain.js";
import { MemoryPendingSettleStore, type PendingCallSettle, type PendingSettleStore } from "./pending.js";
import { isSolTerms, MAX_BODY_BYTES, type ProviderConfig, type ProviderTerms } from "./config.js";
import { ADL_PATH, AGENT_REGISTRATION_PATH, budgetTerms, providerAdlText, providerAgentRegistration } from "./adl.js";
import { UpstreamError, UpstreamRefusal, type Upstream, type UpstreamMessage, type UpstreamRequest } from "./upstream.js";
import { BUSY_MESSAGES, Capacity, CONCURRENT_RETRY_SECONDS, ConcurrencyGate, GPU_BUSY_RETRY_SECONDS, type CapacityCheck } from "./capacity.js";
import { createBusyProbe, type BusyProbe } from "./busy.js";
import { MemoryHeldAnswerStore, MemoryLockLease, type HeldAnswerStore, type HeldCall, type LockLease } from "./state.js";
import { MEDIA_PATH_PREFIX, mediaMetadata } from "./media.js";
import { DECISION_TOKENS_PER_UNIT, DecisionInvalidError, decisionInputChars, decisionMessages, decisionMetadata, decisionResponseFormat, readDecision } from "./decision.js";
import { BUDGET_PAYMENT_HEADER, budgetLeaseKey, budgetSweepKey, createBudgetDesk, MemoryBudgetSliceStore, type BudgetSliceStore } from "./budgets.js";
import { reservationAddress } from "@redditech/x402-solana/budget";
import { decodePauseState, PAUSE_STATE_LEN, PAUSED_MESSAGE, pauseAddress } from "@redditech/x402-solana/pause";
import { readBudgetPaymentHeader } from "@redditech/x402-solana/budget-provider";

export const PROVIDER_RECEIPT_HEADER = "x-reddi-provider-receipt";

/**
 * Reads a request body as text, stopping as soon as it passes MAX_BODY_BYTES:
 * a chunked body states no length, so the count is kept while reading and the
 * rest is never buffered.
 */
export async function readBodyText(request: Request, limit: number = MAX_BODY_BYTES): Promise<{ ok: true; text: string } | { ok: false; reason: "too_large" | "unreadable" }> {
  const stated = Number(request.headers.get("content-length") ?? "0");
  if (stated > limit) {
    await request.body?.cancel().catch(() => undefined);
    return { ok: false, reason: "too_large" };
  }
  if (!request.body) return { ok: true, text: "" };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, reason: "too_large" };
      }
      chunks.push(value);
    }
  } catch {
    // A body that broke off is never treated as an empty request.
    return { ok: false, reason: "unreadable" };
  }
  return { ok: true, text: Buffer.concat(chunks).toString("utf8") };
}

/** The closing receipt of a session, on the answer that settled it. */
export const SESSION_RECEIPT_HEADER = "x-reddi-session-receipt";
/** On an answer that asked to close the session: settled, declined, or pending (tried again shortly). */
export const SESSION_STATE_HEADER = "x-reddi-session-state";
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };
/** What a listed browser page may send and read (`cors.allowOrigins`): the payment headers and the receipts. */
const CORS_PREFLIGHT_HEADERS = {
  "access-control-allow-methods": "GET, HEAD, POST, OPTIONS",
  // `range` is for a media provider's result files, which a page may fetch in parts.
  "access-control-allow-headers": "content-type, range, x402-payment, x-payment, x402-session-sequence, x402-budget, x402-budget-signature, x402-budget-reserve",
  "access-control-max-age": "600",
};
const CORS_EXPOSE_HEADERS = "x-reddi-provider-receipt, x-reddi-session-receipt, x-reddi-session-state, x402-request, retry-after, content-length, content-range, accept-ranges";
const corsHeaders = (origin: string) => ({ "access-control-allow-origin": origin, "access-control-expose-headers": CORS_EXPOSE_HEADERS, vary: "Origin" });
const MAX_RECEIPT_HEADER_CHARS = 4096;
/** How long the answer of a call whose settle outcome is not known is held for the buyer to collect. */
const HELD_ANSWER_MS = 10 * 60_000;
/**
 * How long one request may hold a lock's lease while it settles or collects.
 * Longer than a request may run on a serverless host (300 s), so a live
 * request never loses it; short enough that a lease left by a crashed instance
 * clears on its own.
 */
const LOCK_LEASE_MS = 330_000;
/** How long one read of the program's pause account is reused. */
const PAUSE_CHECK_MS = 30_000;

/** What `budgetCallPricing` is told about a budget-paid call. */
export interface BudgetCallPricingInput {
  budget: string;
  payer: string;
  mint: string | null;
  total: bigint;
  /** The budget's `created_slot`; its block time is when the budget opened. */
  createdSlot: bigint;
  provider: string;
  requestId: string;
  /** This call's cost at the provider's price, in base units. */
  cost: bigint;
}

export interface ProviderDeps {
  chain: ProviderChain;
  upstream: Upstream;
  replayStore: NonceReplayStore;
  /** The session ledger. Without it, session calls are refused. */
  sessions?: MeteredSessionLedger;
  /** Where single-call settles are recorded before they are sent. In memory when not given. */
  pendingSettles?: PendingSettleStore;
  /** How many calls the model takes. In memory, from the config's limits, when not given. */
  capacity?: Capacity;
  /** Whether the GPU is free, asked before every quote. Built from `config.busyCheck` when not given. */
  busyProbe?: BusyProbe;
  /** One request at a time per lock. In memory when not given; shared by every instance when several serve one provider. */
  lease?: LockLease;
  /** Answers waiting for their settle. In memory when not given; shared by every instance when several serve one provider. */
  heldAnswers?: HeldAnswerStore;
  /** Pooled budget slices. With `budgets.enabled` in the config, in memory when not given. */
  budgetSlices?: BudgetSliceStore;
  /**
   * Optional, per budget-paid call, after the model answers: what the buyer's
   * budget pays for this call (`paid`, at most `cost`) and an optional
   * `bonus` block for the receipt. The facts come from the budget account the
   * kit read and checked on chain. If it throws or returns something out of
   * range, the call is refused and nothing is recorded or charged.
   */
  budgetCallPricing?: (input: BudgetCallPricingInput) => Promise<{ paid: bigint; bonus?: Record<string, unknown> }>;
  /**
   * Called when a budget-paid call that `budgetCallPricing` priced is then
   * refused (its receipt could not be signed or its slice not recorded), so
   * whatever the pricing set aside can be given back. Errors are logged.
   */
  budgetCallPricingVoided?: (voided: { budget: string; createdSlot: string; requestId: string }) => Promise<void>;
  /** Called by the sweep once a budget slice is settled and gone; see `BudgetDeskDeps.onBudgetDone`. */
  onBudgetDone?: (done: { budget: string; createdSlot: string }) => Promise<void>;
  /** For a media provider: serves result files to holders of a signed link (`./media`). Without it, `/v1/media/` is not a route. */
  media?: { serveFile(request: Request): Promise<Response> };
  /** Ed25519 signature by the provider wallet, for receipts. */
  signMessage: (message: Uint8Array) => Uint8Array | Promise<Uint8Array>;
  now?: () => Date;
  log?: (event: Record<string, unknown>) => void;
}

const sha256Hex = (text: string) => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");

function json(status: number, body: Record<string, unknown>, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...headers } });
}

function refuse(status: number, code: string, message: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}): Response {
  return json(status, { error: { code, message }, ...extra }, headers);
}

function readMessages(value: unknown): UpstreamMessage[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const messages: UpstreamMessage[] = [];
  for (const item of value) {
    const role = (item as { role?: unknown } | null)?.role;
    const content = (item as { content?: unknown } | null)?.content;
    if (typeof role !== "string" || typeof content !== "string") return undefined;
    messages.push({ role, content });
  }
  return messages;
}

/**
 * The terms the per-call paths (locks, settles, sessions) work with. A SOL
 * provider never reaches them: it refuses a call that is not paid from a
 * Budget before any of them runs. Should one run anyway, reading its mint or
 * token program throws, so nothing is checked or settled against a mint it
 * does not have.
 */
function perCallTerms(terms: ProviderTerms): MeteredTerms {
  if (!isSolTerms(terms)) return terms;
  const refuse = (): never => {
    throw new Error("a SOL provider is paid from Budgets only: the per-call path has no terms");
  };
  return Object.defineProperties({ ...terms }, { mint: { get: refuse }, tokenProgram: { get: refuse } }) as unknown as MeteredTerms;
}

/** What the listing and buyers read about this provider. No secrets. */
export function providerMetadata(config: ProviderConfig): Record<string, unknown> {
  const { terms } = config;
  const budget = budgetTerms(config);
  const sol = isSolTerms(terms);
  return {
    protocol: "reddi-agent-protocol",
    adl: `${config.publicUrl}${ADL_PATH}`,
    name: config.name,
    description: config.description,
    walletAddress: config.wallet,
    network: config.network,
    endpoint: `${config.publicUrl}/v1/chat/completions`,
    model: config.model,
    acceptingPayments: !config.paused,
    pricing: {
      // A SOL provider and a decision provider are paid only from Budgets.
      settlement: sol || config.decision ? "budget" : "metered-escrow",
      currency: terms.price.currency,
      mint: sol ? null : terms.mint.toBase58(),
      inputPerMillion: terms.price.inputPerMillion,
      outputPerMillion: terms.price.outputPerMillion,
      maxOutputTokens: terms.maxOutputTokens,
      escrowProgramId: terms.programId.toBase58(),
      ...(config.outputUnit ? { outputUnit: config.outputUnit } : {}),
    },
    // Pooled Budget terms, as the ADL states them. Absent: this provider takes no Budgets.
    ...(budget ? { budgets: budget } : {}),
    // How to run a media job here, for a provider that sells speech, images or video.
    ...(config.media ? { media: mediaMetadata(config.media) } : {}),
    // Decision mode: the answers this provider gives and the price of one.
    ...(config.decision ? { decision: decisionMetadata(config.decision, pricePerDecision(config), config.terms.price.currency, config.capacity.requestsPerMinute) } : {}),
  };
}

/** The price of one decision, as a decimal in the price currency. */
export function pricePerDecision(config: ProviderConfig): string {
  const units = tokenCostBaseUnits(config.terms.price, { inputTokens: 0, outputTokens: DECISION_TOKENS_PER_UNIT });
  return baseUnitsToDecimal(units, directPaymentCurrency(config.terms.price.currency)!.decimals);
}

export type ProviderHandler = ((request: Request) => Promise<Response>) & {
  /** Settles sessions that are closing, idle, or near their refund window. */
  settleDueSessions(): Promise<{ status: string }[]>;
  /** Posts, closes and pays out budget slices that are due. Empty when budgets are off. */
  settleDueBudgets(): Promise<{ budget: string; status: string }[]>;
  /** Loads the model with one tiny unpaid request (`upstream.warmUp`). Skipped while a call runs or the GPU is busy. */
  warmUp(): Promise<{ warmed: boolean; ms?: number; reason?: string }>;
};

export function createProviderHandler(config: ProviderConfig, deps: ProviderDeps): ProviderHandler {
  // SOL: paid from Budgets only (`perCallTerms`). Its price and output limit work the same as a token's.
  const solProvider = isSolTerms(config.terms);
  const terms = perCallTerms(config.terms);
  // A provider that searches the web reads each search's results as input: the quote and the least a lock may hold count them.
  const webSearch = config.upstream.webSearch;
  const searchInputTokens = webSearch ? webSearch.maxUses * webSearch.inputTokensPerSearch : 0;
  const lockMinimum = (messages: readonly UpstreamMessage[], requestedMax?: number): bigint =>
    searchInputTokens === 0 ? minimumLockBaseUnits(terms, messages, requestedMax) : tokenCostBaseUnits(terms.price, { inputTokens: inputTokenBound(messages) + searchInputTokens, outputTokens: outputLimit(terms, requestedMax) });
  const withSearchInput = (offer: MeteredOffer, messages: readonly UpstreamMessage[], requestedMax?: number): MeteredOffer => {
    if (searchInputTokens === 0) return offer;
    const estimate = { inputTokens: offer.estimate.inputTokens + searchInputTokens, outputTokens: offer.estimate.outputTokens };
    const decimals = directPaymentCurrency(terms.price.currency)!.decimals;
    const minimum = lockMinimum(messages, requestedMax);
    const twice = tokenCostBaseUnits(terms.price, estimate) * BigInt(DEFAULT_MAX_CHARGE_MULTIPLE);
    const suggested = twice > minimum ? twice : minimum;
    const quote = quoteMeteredCall(terms.price, estimate, baseUnitsToDecimal(suggested, decimals));
    return { ...offer, estimate, estimatedCost: quote.estimatedCost, suggestedMaxCharge: quote.maxCharge, suggestedMaxChargeBaseUnits: suggested.toString(), estimatedFee: quote.estimatedFee, minimumLockBaseUnits: minimum.toString(), webSearch: { maxSearches: webSearch!.maxUses, inputTokensPerSearch: webSearch!.inputTokensPerSearch, outputTokensPerSearch: webSearch!.outputTokensPerSearch } };
  };
  if (solProvider && deps.sessions) throw new Error("a SOL provider is paid from Budgets only: build the handler without a session ledger");
  // Decision mode: one price an answer, paid from Budgets only, like SOL.
  const decision = config.decision;
  if (decision && deps.sessions) throw new Error("a decision provider is paid from Budgets only: build the handler without a session ledger");
  const budgetOnly = solProvider || decision !== undefined;
  const budgetOnlyWhy = decision ? "sells decisions and is paid from Budgets only" : "is paid in SOL from Budgets only";
  const budgetOnlyHow = decision ? `a Budget in ${config.terms.price.currency}` : "a Budget locked in SOL";
  // Same rule as parseProviderConfig, for callers that build the handler themselves.
  if (deps.sessions && config.network === "solana-mainnet-beta") throw new Error("sessions are not offered on mainnet yet: build the handler without a session ledger");
  // The provider's ADL, made once from the config it runs on.
  const adlText = providerAdlText(config).text;
  // The Solana Agent Registry file this provider's registry asset points at. Made once, from the same ADL.
  const agentRegistration = providerAgentRegistration(config);
  const log = deps.log ?? (() => undefined);
  // Payers sign for one network, named by its genesis hash: the one this provider checks its RPC is on.
  const signingGenesisHash = config.genesisHash ?? SOLANA_GENESIS_HASHES[config.network];
  // The cluster is checked before the first lock is trusted, and again after any failure.
  let clusterConfirmed = false;
  // Buyer token accounts this provider paid to create today (UTC), against the operator's daily bound.
  const subsidy = { day: "", used: 0 };
  const today = () => (deps.now?.() ?? new Date()).toISOString().slice(0, 10);
  const pendingSettles: PendingSettleStore = deps.pendingSettles ?? new MemoryPendingSettleStore();
  // Answers of single calls whose settle was sent but not yet known to land, by escrow.
  const heldAnswers: HeldAnswerStore = deps.heldAnswers ?? new MemoryHeldAnswerStore();
  /** Single-call locks whose settle is being sent or looked at right now. */
  const lease: LockLease = deps.lease ?? new MemoryLockLease();
  const subsidyLeft = () => {
    if (subsidy.day !== today()) Object.assign(subsidy, { day: today(), used: 0 });
    return config.refundAccountsPerDay - subsidy.used > 0;
  };


  type Settled = ReturnType<typeof meteredSettlement>;
  type SettleOutcome =
    | { ok: true; settled?: Settled; settleSignature: string; confirmed: ReturnType<typeof confirmMeteredSettlement>; payout?: PayoutAccounts }
    | { ok: false }
    | { ok: "closed" }
    | { ok: "pending"; signature: string };
  type Lock = Extract<VerifiedLock, { ok: true }>;
  type PaidCall = HeldCall;

  // "locked": the buyer's maximum is still in escrow. "closed": a settle landed. "unknown": the chain could not say.
  const escrowState = async (address: PublicKey): Promise<"locked" | "closed" | "unknown"> => {
    try {
      const account = await deps.chain.readAccount(address);
      if (!account) return "closed";
      if (!account.owner.equals(terms.programId)) return "unknown";
      return decodeTokenEscrowAccount(Buffer.from(account.data)).status === 0 ? "locked" : "closed";
    } catch {
      return "unknown";
    }
  };

  /**
   * Sends the settle `build` makes and reads back what it moved. The settle is signed first and recorded through
   * `record` before it is sent, so after a failure, a timeout or a restart the
   * only transaction that can count as this settle is that signature. The
   * outcome is:
   *
   * - `ok: true`: this settle landed (confirmed on chain under its own
   *   signature). `confirmed` says whether what it moved could be read back and
   *   adds up, with the settle instruction matched exactly.
   * - `ok: false`: nothing was charged by this provider: no settle could be
   *   built or recorded, or every one sent is known not to have landed while
   *   the escrow stays locked.
   * - `closed`: the escrow was closed by something else (the buyer's refund)
   *   and no settle of this provider landed.
   * - `pending`: a settle was sent and its outcome is not known. It stays
   *   recorded and is looked up again later; nothing else counts as settled.
   *
   * `resume` picks up a settle recorded earlier instead of building a new one.
   */
  async function settleLock(
    lock: Lock,
    escrowAddress: PublicKey,
    requestId: string,
    build: (payout: PayoutAccounts) => Settled,
    record: (pending: PendingSettle | undefined) => Promise<void>,
    resume?: PendingSettle,
  ): Promise<SettleOutcome> {
    const escrow = escrowAddress.toBase58();

    // Signs one settle and records it before it is sent. Undefined when it could not be built, signed or recorded: then nothing was sent.
    const prepare = async (payout: PayoutAccounts): Promise<{ settled: Settled; payout: PayoutAccounts; pending: PendingSettle } | undefined> => {
      try {
        const settled = build(payout);
        const signed = await deps.chain.signInstructions(settled.instructions);
        const pending: PendingSettle = {
          signature: signed.signature,
          transaction: signed.transaction,
          lastValidBlockHeight: signed.lastValidBlockHeight,
          instruction: recordedInstruction(settled.instruction),
          destination: (payout.payTo ?? lock.terms.recipient).toBase58(),
          treasuryToken: payout.treasuryToken.toBase58(),
          refundTo: payout.refundTo.toBase58(),
          requestId,
        };
        await record(pending);
        return { settled, payout, pending };
      } catch {
        return undefined;
      }
    };

    // Sends (or sends again) a recorded settle and says where it stands.
    const sendAndResolve = async (pending: PendingSettle): Promise<"landed" | "failed" | "expired" | "unknown"> => {
      try {
        const signature = await deps.chain.sendSigned({ signature: pending.signature, transaction: pending.transaction, lastValidBlockHeight: pending.lastValidBlockHeight });
        if (signature === pending.signature) return "landed";
      } catch {
        // Sending can fail and the transaction still land: look it up by its own signature.
      }
      return deps.chain.signatureState(pending.signature, pending.lastValidBlockHeight);
    };

    const confirm = async (pending: PendingSettle, settled: Settled | undefined, payout: PayoutAccounts | undefined): Promise<SettleOutcome> => {
      let confirmed: ReturnType<typeof confirmMeteredSettlement> = { ok: false, reason: "not_found" };
      try {
        confirmed = confirmMeteredSettlement(await deps.chain.readSettlement(pending.signature), {
          programId: terms.programId,
          escrow: escrowAddress,
          mint: terms.mint,
          destination: new PublicKey(pending.destination),
          treasuryToken: new PublicKey(pending.treasuryToken),
          refundTo: new PublicKey(pending.refundTo),
          maxBaseUnits: lock.maxBaseUnits,
          instruction: pending.instruction,
        });
      } catch {
        confirmed = { ok: false, reason: "not_found" };
      }
      return { ok: true, settleSignature: pending.signature, confirmed, ...(settled ? { settled } : {}), ...(payout ? { payout } : {}) };
    };

    let current: { settled?: Settled; payout?: PayoutAccounts; pending: PendingSettle } | undefined;
    if (resume) current = { pending: resume };
    else current = await prepare(lock.payout);
    if (!current) {
      log({ event: "settle_failed", requestId, escrow, reason: "not_sent" });
      return { ok: false };
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const state = await sendAndResolve(current.pending);
      if (state === "landed") return confirm(current.pending, current.settled, current.payout);
      if (state === "unknown") {
        log({ event: "settle_pending", requestId, escrow, signature: current.pending.signature, alert: true });
        return { ok: "pending", signature: current.pending.signature };
      }
      // It moved nothing and never will. Forget it, then look at the escrow.
      await record(undefined).catch(() => undefined);
      const escrowNow = await escrowState(escrowAddress);
      if (escrowNow === "closed") {
        log({ event: "settle_lost_to_close", requestId, escrow, signature: current.pending.signature });
        return { ok: "closed" };
      }
      if (escrowNow !== "locked" || attempt === 1) break;
      // Still locked: an account may have gone since the lock was checked. The
      // buyer's associated token account will do for the unused part; the
      // provider pays to create it within the operator's daily bound.
      const reserved = subsidyLeft();
      if (reserved) subsidy.used += 1;
      let next: typeof current | undefined;
      try {
        const again = await checkMeteredPayout({ terms, escrow: lock.terms, readAccount: (address) => deps.chain.readAccount(address), allowPayerAssociatedAccount: true, createRefundAccount: reserved || lock.payout.createRefundAccount === true, instance: { escrow: escrowAddress, createdSlot: lock.createdSlot } });
        if (again.ok) next = await prepare(again.payout);
        if (next?.payout?.createRefundAccount) log({ event: "refund_account_created", requestId, escrow, account: next.payout.refundTo.toBase58() });
      } catch {
        next = undefined;
      }
      if (reserved && !next?.payout?.createRefundAccount) subsidy.used = Math.max(0, subsidy.used - 1);
      if (!next) break;
      current = next;
    }
    log({ event: "settle_failed", requestId, escrow });
    return { ok: false };
  }


  const nowMs = () => (deps.now?.() ?? new Date()).getTime();

  /**
   * The program's emergency pause (docs/EMERGENCY-PAUSE-RUNBOOK.md). While it is on, a payout to this
   * provider is refused and the payer's refund windows keep running, so work served now may never be
   * paid: new paid calls are turned away before the model runs. Read at most every 30 seconds. A pause
   * account that is missing (a program build without the pause, or before it is set up) or cannot be
   * read counts as not paused: the program itself refuses what a pause refuses.
   */
  let pauseSeen: { atMs: number; paused: boolean } | null = null;
  let pauseAlerted = false;
  const protocolPaused = async (): Promise<boolean> => {
    const at = nowMs();
    if (pauseSeen && at - pauseSeen.atMs < PAUSE_CHECK_MS) return pauseSeen.paused;
    let paused = false;
    try {
      const account = await deps.chain.readAccount(pauseAddress(terms.programId));
      if (account && account.owner.equals(terms.programId) && account.data.length >= PAUSE_STATE_LEN) {
        paused = (await deps.chain.readSlot()) < decodePauseState(account.data).pausedUntilSlot;
      }
    } catch {
      paused = pauseSeen?.paused ?? false;
    }
    pauseSeen = { atMs: at, paused };
    if (paused && !pauseAlerted) log({ event: "protocol_paused", alert: true, detail: "the program's emergency pause is on: new paid calls are refused until it ends" });
    pauseAlerted = paused;
    return paused;
  };
  const refusePaused = () => refuse(503, "protocol_paused", `${PAUSED_MESSAGE} Nothing was accepted or charged.`, { charged: false }, { "retry-after": "300" });
  // Pooled budgets: only with `budgets.enabled`, and only for the token this provider is priced in.
  const budgetDesk = config.budgets?.enabled
    ? createBudgetDesk(config, { chain: deps.chain, store: deps.budgetSlices ?? new MemoryBudgetSliceStore(), genesisHash: signingGenesisHash, nowMs, log, lease, leaseMs: LOCK_LEASE_MS, ...(deps.onBudgetDone ? { onBudgetDone: deps.onBudgetDone } : {}) })
    : undefined;
  const limits = deps.capacity ?? new Capacity(config.capacity);
  // A capacity store that cannot be read counts as busy for a moment: fail closed, nothing is taken.
  const unknownCapacity: CapacityCheck = { ok: false, reason: "cooling_down", retryAfterSeconds: 10 };
  // Calls on the model now. A slot is taken with the rate limits and given back when the model answers.
  const gate = new ConcurrencyGate(config.capacity.maxConcurrent);
  const concurrentBusy: CapacityCheck = { ok: false, reason: "concurrent_limit", retryAfterSeconds: CONCURRENT_RETRY_SECONDS };
  const probe = deps.busyProbe ?? (config.busyCheck ? createBusyProbe(config.busyCheck) : undefined);
  const gpuFree = async (at: number): Promise<CapacityCheck> => {
    if (!probe) return { ok: true };
    // A check that throws counts as busy: nothing is offered on a GPU that cannot be seen.
    const answer = await probe.check(at).catch(() => ({ busy: true as const, detail: "the busy check failed" }));
    return answer.busy ? { ok: false, reason: "gpu_busy", retryAfterSeconds: GPU_BUSY_RETRY_SECONDS } : { ok: true };
  };
  const capacity = {
    /** Before a quote or a lock: a free slot, a free GPU, and room in the rate limits. Takes nothing. */
    check: async (at: number, light = false): Promise<CapacityCheck> => {
      if (gate.full) return concurrentBusy;
      // A call that does no model work (`Upstream.light`) does not need the GPU.
      const gpu = light ? ({ ok: true } as const) : await gpuFree(at);
      if (!gpu.ok) return gpu;
      return limits.check(at).catch(() => unknownCapacity);
    },
    /** Right before the model runs. A slot taken here is given back by `callModel`. */
    take: async (at: number): Promise<CapacityCheck> => {
      if (!gate.enter()) return concurrentBusy;
      const taken = await limits.take(at).catch(() => unknownCapacity);
      if (!taken.ok) gate.leave();
      return taken;
    },
    coolDown: (at: number) => limits.coolDown(at),
  };
  /** Runs the model for a call that took a slot with `capacity.take`, and gives the slot back. */
  const callModel = async (request: UpstreamRequest): Promise<Record<string, unknown>> => {
    try {
      return await deps.upstream.createChatCompletion(request);
    } finally {
      gate.leave();
    }
  };
  /**
   * One decision, for a call that took a slot with `capacity.take`: the model
   * is asked for the declared shape, and once more when its answer does not
   * fit. The answer returned is the checked one, as JSON text; the usage is
   * dropped, since a decision is one price. Throws `DecisionInvalidError`
   * when neither answer fits. The slot is given back either way.
   */
  const decide = async (messages: UpstreamMessage[]): Promise<{ upstream: Record<string, unknown>; answer: unknown; attempts: number; ms: number }> => {
    const d = decision!;
    const started = nowMs();
    try {
      for (let attempt = 1; attempt <= 2; attempt++) {
        const answered = await deps.upstream.createChatCompletion({
          model: config.upstream.model,
          messages: decisionMessages(d, messages, attempt === 2),
          temperature: 0,
          max_tokens: d.maxModelTokens,
          ...(d.constrained ? { response_format: decisionResponseFormat(d) } : {}),
        });
        const content = (answered.choices as { message?: { content?: unknown } }[] | undefined)?.[0]?.message?.content;
        const read = readDecision(d, typeof content === "string" ? content : "");
        if (read.ok) {
          return {
            upstream: { id: answered.id, object: "chat.completion", model: answered.model, choices: [{ index: 0, message: { role: "assistant", content: read.text }, finish_reason: "stop" }] },
            answer: read.answer,
            attempts: attempt,
            ms: nowMs() - started,
          };
        }
      }
      throw new DecisionInvalidError();
    } finally {
      gate.leave();
    }
  };
  /**
   * One tiny unpaid request that loads the model, for `upstream.warmUp`.
   * Skipped while a call runs or the GPU is busy; holds a slot while it runs,
   * so a buyer arriving during a cold load hears "busy" rather than waiting.
   */
  const warmUp = async (): Promise<{ warmed: boolean; ms?: number; reason?: string }> => {
    if (config.upstream.mock) return { warmed: false, reason: "mock" };
    if (gate.inFlight > 0) return { warmed: false, reason: "call_in_flight" };
    const gpu = await gpuFree(nowMs());
    if (!gpu.ok) return { warmed: false, reason: "gpu_busy" };
    if (!gate.enter()) return { warmed: false, reason: "call_in_flight" };
    const started = Date.now();
    try {
      await callModel({ model: config.upstream.model, messages: [{ role: "user", content: "Hi" }], max_tokens: 1 });
      const ms = Date.now() - started;
      log({ event: "model_warmed", ms });
      return { warmed: true, ms };
    } catch (error) {
      log({ event: "warm_up_failed", detail: error instanceof Error ? error.message : "unknown" });
      return { warmed: false, reason: "upstream_failed" };
    }
  };
  const busy = (v: Exclude<CapacityCheck, { ok: true }>, message: string, extra: Record<string, unknown> = {}) =>
    refuse(503, "provider_busy", `${BUSY_MESSAGES[v.reason]} ${message}`, { charged: false, busy: { reason: v.reason, retryAfterSeconds: v.retryAfterSeconds }, ...extra }, { "retry-after": String(v.retryAfterSeconds) });
  /** A 429 from the model means it is rate limited: stop offering calls for the cooldown. */
  const noteUpstreamFailure = async (error: unknown) => {
    // The provider's own refusal is not the model failing: it never cools the provider down.
    if (error instanceof UpstreamRefusal) return;
    if (error instanceof UpstreamError && error.status === 429) await capacity.coolDown(nowMs()).catch(() => undefined);
  };
  /** The provider's own "no" to a request (`UpstreamRefusal`): its code and words go to the buyer, and nothing is charged. */
  const refused = (error: UpstreamRefusal, charge: string, extra: Record<string, unknown> = {}): Response =>
    refuse(error.status ?? 409, error.code, `${error.message} ${charge}`, { charged: false, ...extra }, error.retryAfterSeconds === undefined ? {} : { "retry-after": String(error.retryAfterSeconds) });
  const issuedAt = () => (deps.now?.() ?? new Date()).toISOString();
  const decimals = directPaymentCurrency(terms.price.currency)!.decimals;
  const readAccount = (address: PublicKey) => deps.chain.readAccount(address);
  const readSlot = () => deps.chain.readSlot();
  const encodeReceipt = (signed: unknown): string | undefined => {
    const encoded = Buffer.from(JSON.stringify(signed), "utf8").toString("base64url");
    return encoded.length <= MAX_RECEIPT_HEADER_CHARS ? encoded : undefined;
  };

  /** The receipt's session block for `state`, the totals after this call. */
  function receiptSession(state: SessionState, call: TokenCounts, previousReceiptHash: string | undefined, closed: boolean): ReddiReceiptV2Session {
    return {
      escrow: state.escrow,
      payer: state.payer,
      network: config.network,
      currency: terms.price.currency as ReddiReceiptV2Session["currency"],
      mint: terms.mint.toBase58(),
      maxAmount: state.maxBaseUnits,
      sequence: String(state.sequence),
      inputTokens: String(call.inputTokens),
      outputTokens: String(call.outputTokens),
      cumulativeInputTokens: String(state.inputTokens),
      cumulativeOutputTokens: String(state.outputTokens),
      cumulativeCost: state.costBaseUnits,
      ...(previousReceiptHash ? { previousReceiptHash } : {}),
      closed,
    };
  }

  /** What a buyer is told about a session. */
  function sessionSummary(state: SessionState): Record<string, unknown> {
    return {
      escrow: state.escrow,
      sequence: state.sequence,
      cumulativeInputTokens: state.inputTokens,
      cumulativeOutputTokens: state.outputTokens,
      cumulativeCost: baseUnitsToDecimal(BigInt(state.costBaseUnits), decimals),
      cumulativeCostBaseUnits: state.costBaseUnits,
      maxCharge: baseUnitsToDecimal(BigInt(state.maxBaseUnits), decimals),
      maxChargeBaseUnits: state.maxBaseUnits,
      currency: terms.price.currency,
      status: state.status,
      settled: state.status === "settled",
      ...(state.settleSignature ? { settleSignature: state.settleSignature } : {}),
    };
  }

  // Delegations proved by a memo in the lock transaction are read from the chain only when the operator opted in.
  // A confirmed transaction never changes, so its facts are kept (bounded); a transaction not found yet is remembered briefly,
  // so repeated requests naming the same signature cost one read.
  const factsCache = new Map<string, { facts: ConfirmedTransactionFacts | null; until: number }>();
  const FACTS_CACHE_SIZE = 1_000;
  const NOT_FOUND_MS = 5_000;
  const readTransaction = config.lockBoundDelegations && deps.chain.readTransactionFacts
    ? async (signature: string): Promise<ConfirmedTransactionFacts | null> => {
        const kept = factsCache.get(signature);
        if (kept && kept.until > Date.now()) {
          factsCache.delete(signature);
          factsCache.set(signature, kept);
          return kept.facts;
        }
        const facts = await deps.chain.readTransactionFacts!(signature);
        // The lock's slot is what ties the memo to this escrow's lock and no earlier one at the same address: no slot, no answer.
        if (facts && facts.slot === undefined) throw new Error("the transaction's slot was not reported");
        factsCache.delete(signature);
        factsCache.set(signature, { facts, until: facts ? Number.POSITIVE_INFINITY : Date.now() + NOT_FOUND_MS });
        while (factsCache.size > FACTS_CACHE_SIZE) factsCache.delete(factsCache.keys().next().value!);
        return facts;
      }
    : undefined;

  /**
   * Checks that a paid request (a session request or a single call) is signed by a key the escrow's payer delegated to (security review S-1, #866).
   * With `lockBoundDelegations`, the payer's consent may instead be a memo it signed in the lock transaction (#925).
   */
  /** A delegation proved by a lock transaction counts only for the lock that transaction made: a lock made again at the same address is another lock. */
  const otherLockRefusal = () => refuse(401, "session_auth_invalid", "The delegation was given in the transaction of another lock at this address. Delegate for this lock.", { charged: false });
  function lockSlotMismatch(auth: { lockSlot?: bigint }, createdSlot: bigint): Response | undefined {
    if (auth.lockSlot === undefined || auth.lockSlot === createdSlot) return undefined;
    return otherLockRefusal();
  }

  async function sessionAuth(request: { headers: Headers }, action: SessionAction, escrow: PublicKey, payer: PublicKey, sequence: number, body: string): Promise<{ ok: true; sessionKey: string; lockSlot?: bigint } | { ok: false; response: Response }> {
    const auth = await verifySessionRequestWithTransactions({ headers: request.headers, genesisHash: signingGenesisHash, action, escrow, payer, provider: terms.payee, sequence, body, nowMs: nowMs(), ...(readTransaction ? { readTransaction } : {}) });
    if (auth.ok) return { ok: true, sessionKey: auth.sessionKey, ...(auth.lockSlot !== undefined ? { lockSlot: auth.lockSlot } : {}) };
    if (auth.reason === "payment_check_unavailable") return { ok: false, response: refuse(503, auth.reason, auth.message, { charged: false }) };
    return { ok: false, response: refuse(401, auth.reason, auth.message, { charged: false }) };
  }

  /** A session request signed by another key than the one the session started with. */
  function keyMismatch(escrow: string, sessionKey: string): Response | undefined {
    const state = deps.sessions?.get(escrow);
    return state && state.sessionKey !== sessionKey ? refuse(409, "session_key_mismatch", "This session was started with another session key. Sign with the key it was started with.", { charged: false }) : undefined;
  }

  async function sessionCall(c: { header: MeteredPaymentHeader; sequence: number; close: boolean; requestText: string; headers: Headers; upstreamMessages: UpstreamMessage[]; temperature?: number; worstCase: TokenCounts; minimum: bigint }): Promise<Response> {
    const ledger = deps.sessions!;
    const escrow = c.header.escrow.toBase58();
    // Before the lock is read: the escrow, payer and nonce are public, so only a signature shows the payer is calling.
    // A call that asks to close the session is signed as such, so the close cannot be added or removed in transit.
    const auth = await sessionAuth(c, sessionCallAction(c.close), c.header.escrow, c.header.payer, c.sequence, c.requestText);
    if (!auth.ok) return auth.response;
    const mismatch = keyMismatch(escrow, auth.sessionKey);
    if (mismatch) return mismatch;
    let lock: VerifiedLock;
    try {
      lock = await verifyMeteredLock({ header: c.header, terms, minimum: c.minimum, readAccount, readSlot, replayStore: deps.replayStore, purpose: "session-call", ...(auth.lockSlot !== undefined ? { lockSlot: auth.lockSlot } : {}) });
    } catch {
      return refuse(503, "payment_check_unavailable", "The lock could not be checked. Nothing was charged for this call; send it again.", { charged: false });
    }
    if (!lock.ok) {
      if (lock.reason === "lock_instance_mismatch") return otherLockRefusal();
      if (lock.reason === "payment_check_unavailable") clusterConfirmed = false;
      // No more calls fit before the refund window opens: settle what was served while there is time.
      if (lock.reason === "session_window_closing" && ledger.get(escrow)) void settleSession(escrow).catch(() => undefined);
      const status = lock.reason === "payment_check_unavailable" || lock.reason === "provider_not_ready" ? 503 : lock.reason === "duplicate_nonce" || lock.reason === "session_window_closing" ? 409 : 402;
      return refuse(status, lock.reason, lock.message, { charged: false });
    }
    const otherLock = lockSlotMismatch(auth, lock.createdSlot);
    if (otherLock) return otherLock;
    let begun: Awaited<ReturnType<MeteredSessionLedger["begin"]>>;
    try {
      begun = await ledger.begin({ lock, escrow: c.header.escrow, sequence: c.sequence, sessionKey: auth.sessionKey, worstCase: c.worstCase, replayStore: deps.replayStore, nowMs: nowMs() });
    } catch {
      return refuse(503, "payment_check_unavailable", "The session could not be recorded. Nothing was charged for this call; send it again.", { charged: false });
    }
    if (!begun.ok) {
      const current = ledger.get(escrow);
      return refuse(begun.reason === "session_max_reached" ? 402 : 409, begun.reason, begun.message, { charged: false, ...(current ? { session: sessionSummary(current) } : {}) });
    }
    const reservation = begun.reservation;
    const requestId = randomUUID();
    const slot = await capacity.take(nowMs());
    if (!slot.ok) {
      ledger.release(reservation);
      return busy(slot, `Nothing was charged for this call; the session stays open and call ${c.sequence} can be sent again in ${slot.retryAfterSeconds} seconds.`, { escrow });
    }
    let upstream: Record<string, unknown>;
    try {
      upstream = await callModel({ model: config.upstream.model, messages: c.upstreamMessages, ...(c.temperature === undefined ? {} : { temperature: c.temperature }), max_tokens: c.worstCase.outputTokens, caller: { payment: "session", account: escrow, createdSlot: lock.createdSlot.toString(), payer: lock.payer.toBase58() } });
    } catch (error) {
      await noteUpstreamFailure(error);
      ledger.release(reservation);
      if (error instanceof UpstreamRefusal) return refused(error, `Nothing was charged for this call; the session stays open and call ${c.sequence} can be sent again.`, { escrow });
      log({ event: "upstream_failed", requestId, escrow, sequence: c.sequence, detail: error instanceof Error ? error.message : "unknown" });
      return refuse(502, "model_unavailable", `The model did not answer. Nothing was charged for this call; the session stays open and call ${c.sequence} can be sent again.`, { charged: false, escrow });
    }

    const usage = usageFrom(upstream, estimateInputTokens(c.upstreamMessages));
    const next = ledger.preview(reservation, usage);
    const reddi = {
      requestId,
      provider: config.wallet,
      model: config.model,
      metered: {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        currency: terms.price.currency,
        session: { ...sessionSummary({ ...next, status: "open" }), ...(reservation.before.lastReceiptHash ? { previousReceiptHash: reservation.before.lastReceiptHash } : {}), closeRequested: c.close },
      },
    };
    const responseText = JSON.stringify({ ...upstream, reddi });
    let encoded: string | undefined;
    let receiptHash: string | undefined;
    try {
      const signed = await signReddiReceiptV2({
        schemaVersion: "reddi.receipt.v2",
        providerId: config.wallet,
        declaredModel: config.model,
        requestHash: sha256Hex(c.requestText),
        responseHash: sha256Hex(responseText),
        session: receiptSession(next, usage, reservation.before.lastReceiptHash, false),
        issuedAt: issuedAt(),
      } as ReddiReceiptV2, deps.signMessage);
      encoded = encodeReceipt(signed);
      receiptHash = hashReddiReceiptV2(signed.receipt);
    } catch {
      encoded = undefined;
    }
    if (!encoded || !receiptHash) {
      // A session call is billed through its receipt chain, so a call without a receipt is not billed or answered.
      ledger.release(reservation);
      log({ event: "receipt_failed", requestId, escrow, sequence: c.sequence });
      return refuse(500, "receipt_failed", `This call's receipt could not be signed, so its answer is withheld. Nothing was charged for it; call ${c.sequence} can be sent again.`, { charged: false, escrow });
    }
    let recorded: Awaited<ReturnType<MeteredSessionLedger["record"]>>;
    try {
      recorded = await ledger.record(reservation, usage, receiptHash, nowMs());
    } catch {
      log({ event: "session_record_failed", requestId, escrow, sequence: c.sequence });
      return refuse(503, "session_record_failed", `This call could not be recorded, so its answer is withheld. Nothing was charged for it; call ${c.sequence} can be sent again.`, { charged: false, escrow });
    }
    log({ event: "session_call", requestId, escrow, sequence: c.sequence, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cumulativeCost: recorded.state.costBaseUnits, full: recorded.full });
    const headers: Record<string, string> = { ...JSON_HEADERS, [PROVIDER_RECEIPT_HEADER]: encoded };
    if (c.close || recorded.full) {
      const closing = await settleSession(escrow, requestId);
      headers[SESSION_STATE_HEADER] = closing.status;
      if (closing.receipt) headers[SESSION_RECEIPT_HEADER] = closing.receipt;
    }
    return new Response(responseText, { status: 200, headers });
  }


  /**
   * A call paid from the provider's slice of a pooled budget (`./budgets`).
   * The slice is checked (and reserved or raised when the call carries a
   * reserve) before the model runs; the call is recorded with its receipt
   * before the answer is sent. Nothing moves on chain per call.
   */
  async function budgetPaidCall(c: { request: Request; requestText: string; upstreamMessages: UpstreamMessage[]; temperature?: number; worstCase: TokenCounts; minimum: bigint }): Promise<Response> {
    const desk = budgetDesk!;
    const free = await capacity.check(nowMs(), deps.upstream.light?.(c.upstreamMessages) === true);
    if (!free.ok) return busy(free, `Nothing was charged; send the same call again in ${free.retryAfterSeconds} seconds.`);
    // One lease per budget, whatever the call number or however the header is encoded, so two calls of one budget never run at once.
    const named = readBudgetPaymentHeader(c.request.headers.get(BUDGET_PAYMENT_HEADER) ?? undefined);
    if (!named || "error" in named) return refuse(400, "budget_invalid", named ? named.error : "Name a budget in x402-budget.", { charged: false });
    // Who is calling is checked before the lease is taken, so only the spender's signed calls can hold it.
    let caller: Awaited<ReturnType<typeof desk.authenticate>>;
    try {
      caller = await desk.authenticate({ headers: c.request.headers, body: c.requestText });
    } catch {
      return refuse(503, "payment_check_unavailable", "The budget could not be checked. Nothing was charged; send the call again.", { charged: false });
    }
    if (!caller.ok) {
      if (caller.code === "payment_check_unavailable") clusterConfirmed = false;
      return refuse(caller.status, caller.code, caller.message, { charged: false });
    }
    const leaseKey = budgetLeaseKey(named.budget.toBase58());
    let claimed: string | false;
    try {
      // The sweep is waiting for this budget: it goes first, so repeated calls cannot keep it from posting.
      claimed = !(await lease.held(budgetSweepKey(named.budget.toBase58()), nowMs())) && (await lease.claim(leaseKey, LOCK_LEASE_MS, nowMs()));
    } catch {
      return refuse(503, "payment_check_unavailable", "The budget could not be checked. Nothing was charged; send the call again.", { charged: false });
    }
    // One call of a budget at a time: the call numbers keep them in order.
    if (!claimed) return refuse(409, "budget_call_in_progress", "Another call from this budget is being served. Send this one once it has answered.", { charged: false }, { "retry-after": "2" });
    try {
      const admitted = await desk.admit({ headers: c.request.headers, body: c.requestText, maxCall: c.minimum });
      if (!admitted.ok) {
        if (admitted.code === "payment_check_unavailable") clusterConfirmed = false;
        return refuse(admitted.status, admitted.code, admitted.message, { charged: false, ...(admitted.offer ? { budget: admitted.offer } : {}) });
      }
      const { slice, budget } = admitted;
      const reservation = reservationAddress(admitted.budgetKey, terms.payee, terms.programId).toBase58();
      const sequence = slice.sequence + 1;
      // The receipt chain counts served calls, so it has no gap where call numbers skip.
      const receiptSequence = (slice.served ?? slice.sequence) + 1;
      const requestId = randomUUID();
      const taken = await capacity.take(nowMs());
      if (!taken.ok) return busy(taken, `Nothing was charged; call ${sequence} can be sent again in ${taken.retryAfterSeconds} seconds.`);
      let upstream: Record<string, unknown>;
      let decided: { answer: unknown; attempts: number; ms: number } | undefined;
      try {
        if (decision) {
          const made = await decide(c.upstreamMessages);
          upstream = made.upstream;
          decided = made;
        } else upstream = await callModel({ model: config.upstream.model, messages: c.upstreamMessages, ...(c.temperature === undefined ? {} : { temperature: c.temperature }), max_tokens: c.worstCase.outputTokens, caller: { payment: "budget", account: slice.budget, createdSlot: budget.createdSlot.toString(), payer: budget.payer.toBase58() } });
      } catch (error) {
        if (error instanceof DecisionInvalidError) {
          log({ event: "decision_invalid", requestId, budget: slice.budget, sequence });
          return refuse(502, "decision_invalid", `The model's answer was not one of this provider's declared answers, twice. Nothing was charged; call ${sequence} can be sent again.`, { charged: false });
        }
        await noteUpstreamFailure(error);
        if (error instanceof UpstreamRefusal) return refused(error, `Nothing was charged; call ${sequence} can be sent again.`);
        log({ event: "upstream_failed", requestId, budget: slice.budget, sequence, detail: error instanceof Error ? error.message : "unknown" });
        return refuse(502, "model_unavailable", `The model did not answer. Nothing was charged; call ${sequence} can be sent again.`, { charged: false });
      }
      // A decision is one price: a fixed count of output tokens, input free, whatever the model used.
      const usage = decision ? { inputTokens: 0, outputTokens: DECISION_TOKENS_PER_UNIT } : usageFrom(upstream, estimateInputTokens(c.upstreamMessages));
      const fullCost = tokenCostBaseUnits(terms.price, usage);
      let cost = fullCost;
      let bonus: Record<string, unknown> | undefined;
      if (deps.budgetCallPricing) {
        try {
          const priced = await deps.budgetCallPricing({ budget: slice.budget, payer: budget.payer.toBase58(), mint: budget.mint ? budget.mint.toBase58() : null, total: budget.total, createdSlot: budget.createdSlot, provider: config.wallet, requestId, cost: fullCost });
          if (typeof priced.paid !== "bigint" || priced.paid < 0n || priced.paid > fullCost) throw new Error("paid out of range");
          cost = priced.paid;
          bonus = priced.bonus;
        } catch (error) {
          log({ event: "budget_pricing_failed", requestId, budget: slice.budget, sequence, detail: error instanceof Error ? error.message : "unknown" });
          return refuse(503, "budget_pricing_failed", `This call could not be priced, so its answer is withheld. Nothing was charged; call ${sequence} can be sent again.`, { charged: false });
        }
      }
      const priced = deps.budgetCallPricing !== undefined;
      const voidPricing = async () => {
        if (!priced || !deps.budgetCallPricingVoided) return;
        await deps.budgetCallPricingVoided({ budget: slice.budget, createdSlot: slice.createdSlot, requestId }).catch((error: unknown) => log({ event: "budget_pricing_void_failed", alert: true, requestId, budget: slice.budget, detail: error instanceof Error ? error.message : "unknown" }));
      };
      const left = BigInt(slice.reserved) - BigInt(slice.spent);
      const charged = cost > left ? left : cost;
      const total = BigInt(slice.spent) + charged;
      const reddi = {
        requestId,
        provider: config.wallet,
        model: config.model,
        ...(decided ? { decision: { answer: decided.answer, unit: "decision", decisions: 1, attempts: decided.attempts, latencyMs: decided.ms } } : {}),
        metered: {
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          currency: terms.price.currency,
          budget: { budget: slice.budget, reservation, sequence, cost: baseUnitsToDecimal(charged, decimals), cumulativeCost: baseUnitsToDecimal(total, decimals), reserved: baseUnitsToDecimal(BigInt(slice.reserved), decimals) },
        },
      };
      const responseText = JSON.stringify({ ...upstream, reddi });
      let encoded: string | undefined;
      let receiptHash: string | undefined;
      try {
        // A budget call is metered as a session of the provider's slice (escrow = the reservation), and its budget block names the Budget and which opening of it.
        const signed = await signReddiReceiptV2({
          schemaVersion: "reddi.receipt.v2",
          providerId: config.wallet,
          declaredModel: config.model,
          requestHash: sha256Hex(c.requestText),
          responseHash: sha256Hex(responseText),
          session: {
            escrow: reservation,
            payer: budget.payer.toBase58(),
            network: config.network,
            currency: terms.price.currency as ReddiReceiptV2Session["currency"],
            // A SOL Budget's receipt names no mint.
            ...(solProvider ? {} : { mint: terms.mint.toBase58() }),
            maxAmount: slice.reserved,
            sequence: String(receiptSequence),
            inputTokens: String(usage.inputTokens),
            outputTokens: String(usage.outputTokens),
            cumulativeInputTokens: String(slice.inputTokens + usage.inputTokens),
            cumulativeOutputTokens: String(slice.outputTokens + usage.outputTokens),
            cumulativeCost: total.toString(),
            ...(slice.lastReceiptHash ? { previousReceiptHash: slice.lastReceiptHash } : {}),
            closed: false,
          },
          budget: { address: slice.budget, createdSlot: String(slice.createdSlot), reservation },
          ...(bonus ? { bonus } : {}),
          issuedAt: issuedAt(),
        } as ReddiReceiptV2, deps.signMessage);
        encoded = encodeReceipt(signed);
        receiptHash = hashReddiReceiptV2(signed.receipt);
      } catch {
        encoded = undefined;
      }
      if (!encoded || !receiptHash) {
        log({ event: "receipt_failed", requestId, budget: slice.budget, sequence });
        await voidPricing();
        return refuse(500, "receipt_failed", `This call's receipt could not be signed, so its answer is withheld. Nothing was charged; call ${sequence} can be sent again.`, { charged: false });
      }
      try {
        await desk.record(slice, cost, usage, receiptHash);
      } catch {
        log({ event: "budget_record_failed", requestId, budget: slice.budget, sequence });
        await voidPricing();
        return refuse(503, "budget_record_failed", `This call could not be recorded, so its answer is withheld. Nothing was charged; call ${sequence} can be sent again.`, { charged: false });
      }
      log({ event: "budget_call", requestId, budget: slice.budget, sequence, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cumulativeCost: total.toString() });
      return new Response(responseText, { status: 200, headers: { ...JSON_HEADERS, [PROVIDER_RECEIPT_HEADER]: encoded } });
    } finally {
      await lease.release(leaseKey, claimed).catch(() => undefined);
    }
  }

  type SessionEnd = { status: "settled" | "declined" | "refunded_unpaid" | "pending" | "none"; receipt?: string; state?: SessionState };

  const settling = new Set<string>();

  /** The signed closing receipt of a settled session and the summary its response hash covers. */
  async function closingReceipt(state: SessionState, outcome: Extract<SettleOutcome, { ok: true }>): Promise<{ receipt: string; summary: string } | undefined> {
    if (!outcome.confirmed.ok || !outcome.settleSignature) return undefined;
    const confirmed = outcome.confirmed;
    const closingState: SessionState = { ...state, sequence: state.sequence + 1 };
    const summary = JSON.stringify({
      escrow: state.escrow,
      settleSignature: outcome.settleSignature,
      charged: baseUnitsToDecimal(confirmed.paidBaseUnits, decimals),
      fee: baseUnitsToDecimal(confirmed.feeBaseUnits, decimals),
      provider: baseUnitsToDecimal(confirmed.providerBaseUnits, decimals),
      refund: baseUnitsToDecimal(confirmed.refundedBaseUnits, decimals),
      currency: terms.price.currency,
      cumulativeInputTokens: state.inputTokens,
      cumulativeOutputTokens: state.outputTokens,
      calls: state.sequence,
    });
    try {
      const signed = await signReddiReceiptV2({
        schemaVersion: "reddi.receipt.v2",
        providerId: config.wallet,
        declaredModel: config.model,
        requestHash: sha256Hex(`session-close:${state.escrow}:${closingState.sequence}`),
        responseHash: sha256Hex(summary),
        payment: {
          network: config.network,
          txSignature: outcome.settleSignature,
          currency: terms.price.currency,
          mint: terms.mint.toBase58(),
          amount: confirmed.paidBaseUnits.toString(),
          fee: confirmed.feeBaseUnits > 0n ? { amount: confirmed.feeBaseUnits.toString(), treasury: ESCROW_PROTOCOL_TREASURY.toBase58() } : { amount: "0" },
          payer: state.payer,
          settlement: "metered-escrow",
          metered: { inputTokens: String(state.inputTokens), outputTokens: String(state.outputTokens), maxAmount: state.maxBaseUnits, refunded: confirmed.refundedBaseUnits.toString() },
        },
        session: receiptSession(closingState, { inputTokens: 0, outputTokens: 0 }, state.lastReceiptHash, true),
        issuedAt: issuedAt(),
      } as ReddiReceiptV2, deps.signMessage);
      const receipt = encodeReceipt(signed);
      return receipt ? { receipt, summary } : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Ends a session: stops new calls, then settles the ledger's total (or, when
   * no call was recorded, declines the lock so the buyer gets it all back).
   * `pending` means it is not finished and will be tried again: a call is
   * running, the chain could not be read, or a settle was sent and its outcome
   * is not known yet. A session counts as settled only when its own recorded
   * settle signature has landed.
   */
  async function settleSession(escrow: string, requestId: string = randomUUID()): Promise<SessionEnd> {
    const ledger = deps.sessions;
    if (!ledger) return { status: "none" };
    if (settling.has(escrow)) return { status: "pending" };
    settling.add(escrow);
    try {
      const state = await ledger.close(escrow).catch(() => undefined);
      if (!state) return { status: ledger.get(escrow) ? "pending" : "none" };
      const kept = state.closingReceipt as { receipt?: string } | undefined;
      if (state.status === "settled" || state.status === "declined" || state.status === "refunded_unpaid") return { status: state.status, state, ...(kept?.receipt ? { receipt: kept.receipt } : {}) };
      if (!clusterConfirmed) {
        const cluster = await checkProviderCluster(() => deps.chain.readGenesisHash(), config.network, config.genesisHash);
        if (!cluster.ok) return { status: "pending", state };
        clusterConfirmed = true;
      }
      const header = sessionPaymentHeader(state);
      const record = (pending: PendingSettle | undefined) => ledger.markSettling(escrow, pending);
      const waiting = (reason: string): SessionEnd => {
        // The operator should know: a session that cannot settle is revenue at risk once the refund window opens.
        log({ event: "session_settle_waiting", escrow, reason, cumulativeCost: state.costBaseUnits, alert: true });
        return { status: "pending", state };
      };

      // A settle sent earlier whose outcome was not known: it alone can count as this session's settle.
      if (state.pendingSettle) {
        const pending = state.pendingSettle;
        const where = await deps.chain.signatureState(pending.signature, pending.lastValidBlockHeight);
        if (where === "unknown") {
          // Send the same signed transaction again; it lands at most once.
          await deps.chain.sendSigned({ signature: pending.signature, transaction: pending.transaction, lastValidBlockHeight: pending.lastValidBlockHeight }).catch(() => undefined);
          const again = await deps.chain.signatureState(pending.signature, pending.lastValidBlockHeight);
          if (again === "unknown") return waiting("settle_outcome_unknown");
          if (again === "landed") return finishSettled(state, await confirmPending(state, pending), requestId);
          await record(undefined).catch(() => undefined);
        } else if (where === "landed") {
          return finishSettled(state, await confirmPending(state, pending), requestId);
        } else {
          await record(undefined).catch(() => undefined);
        }
      }

      let lock: VerifiedLock;
      // Creating the buyer's account for the unused part is paid by the provider, within the operator's daily bound.
      const reserved = subsidyLeft();
      if (reserved) subsidy.used += 1;
      try {
        lock = await verifyMeteredLock({ header, terms, minimum: 0n, readAccount, readSlot, replayStore: deps.replayStore, purpose: "session-settle", createRefundAccount: reserved });
      } catch {
        if (reserved) subsidy.used = Math.max(0, subsidy.used - 1);
        return waiting("payment_check_unavailable");
      }
      if (reserved && !(lock.ok && lock.payout.createRefundAccount)) subsidy.used = Math.max(0, subsidy.used - 1);
      if (lock.ok && lock.payout.createRefundAccount) log({ event: "refund_account_created", requestId, escrow, account: lock.payout.refundTo.toBase58() });
      if (!lock.ok && lock.reason === "refund_account_unusable" && !reserved) log({ event: "refund_account_subsidy_spent", escrow, alert: true });
      if (!lock.ok) {
        // The escrow is no longer locked. No settle of this session landed (that was checked above), so the buyer refunded it.
        if ((await escrowState(header.escrow)) === "closed") {
          const ended = BigInt(state.costBaseUnits) > 0n ? "refunded_unpaid" : "declined";
          log({ event: ended === "refunded_unpaid" ? "session_refunded_unpaid" : "session_lock_gone", escrow, cumulativeCost: state.costBaseUnits, ...(ended === "refunded_unpaid" ? { alert: true } : {}) });
          await ledger.finish(escrow, { status: ended }).catch(() => undefined);
          return { status: ended, state };
        }
        if (lock.reason === "payment_check_unavailable") clusterConfirmed = false;
        return waiting(lock.reason);
      }
      // The lock at this address must be the one the session was opened on, not a later one made with the same nonce.
      if (!lockMatchesSession(lock, state)) {
        log({ event: "session_lock_replaced", escrow, alert: true });
        const ended = BigInt(state.costBaseUnits) > 0n ? "refunded_unpaid" : "declined";
        await ledger.finish(escrow, { status: ended }).catch(() => undefined);
        return { status: ended, state };
      }
      if (BigInt(state.costBaseUnits) === 0n) {
        try {
          const signature = await deps.chain.sendInstructions([meteredDecline(terms, lock)]);
          await ledger.finish(escrow, { status: "declined", signature });
          log({ event: "session_declined", escrow, signature });
          return { status: "declined", state };
        } catch {
          return { status: "pending", state };
        }
      }
      const outcome = await settleLock(lock, header.escrow, requestId, (payout) => sessionSettlement(terms, lock as Lock, state, payout), record);
      if (outcome.ok === "pending") return waiting("settle_outcome_unknown");
      if (outcome.ok === "closed") {
        const ended = BigInt(state.costBaseUnits) > 0n ? "refunded_unpaid" : "declined";
        log({ event: "session_refunded_unpaid", escrow, cumulativeCost: state.costBaseUnits, alert: true });
        await ledger.finish(escrow, { status: ended }).catch(() => undefined);
        return { status: ended, state };
      }
      if (!outcome.ok) {
        log({ event: "session_settle_failed", escrow, alert: true });
        return { status: "pending", state };
      }
      return finishSettled(state, outcome, requestId);
    } finally {
      settling.delete(escrow);
    }
  }

  /** Reads back a session's recorded settle once it is known to have landed. */
  async function confirmPending(state: SessionState, pending: PendingSettle): Promise<Extract<SettleOutcome, { ok: true }>> {
    let confirmed: ReturnType<typeof confirmMeteredSettlement> = { ok: false, reason: "not_found" };
    try {
      confirmed = confirmMeteredSettlement(await deps.chain.readSettlement(pending.signature), {
        programId: terms.programId,
        escrow: new PublicKey(state.escrow),
        mint: terms.mint,
        destination: new PublicKey(pending.destination),
        treasuryToken: new PublicKey(pending.treasuryToken),
        refundTo: new PublicKey(pending.refundTo),
        maxBaseUnits: BigInt(state.maxBaseUnits),
        instruction: pending.instruction,
      });
    } catch {
      confirmed = { ok: false, reason: "not_found" };
    }
    return { ok: true, settleSignature: pending.signature, confirmed };
  }

  async function finishSettled(state: SessionState, outcome: Extract<SettleOutcome, { ok: true }>, requestId: string): Promise<SessionEnd> {
    const ledger = deps.sessions!;
    const closing = await closingReceipt(state, outcome);
    if (!closing) log({ event: "receipt_withheld", requestId, escrow: state.escrow, settleSignature: outcome.settleSignature, reason: outcome.confirmed.ok ? "not_signed" : outcome.confirmed.reason });
    await ledger.finish(state.escrow, { status: "settled", signature: outcome.settleSignature, ...(closing ? { closingReceipt: closing } : {}) }).catch(() => undefined);
    log({ event: "session_settled", requestId, escrow: state.escrow, calls: state.sequence, charged: state.costBaseUnits, settleSignature: outcome.settleSignature, confirmed: outcome.confirmed.ok, receipt: closing !== undefined });
    return { status: "settled", state, ...(closing ? { receipt: closing.receipt } : {}) };
  }

  /** Settles every session that is closing, idle, or near its refund window. The server calls this on a timer. */
  async function settleDueSessions(): Promise<SessionEnd[]> {
    await reconcilePendingCalls().catch(() => undefined);
    const ledger = deps.sessions;
    if (!ledger) return [];
    let slot = 0n;
    try {
      slot = BigInt(await deps.chain.readSlot());
    } catch {
      // Without the slot, only closing and idle sessions are found; a near window is caught next time.
    }
    const ended: SessionEnd[] = [];
    for (const state of ledger.due(nowMs(), slot, config.sessions.idleMs)) ended.push(await settleSession(state.escrow));
    return ended;
  }

  async function closeRequest(request: Request): Promise<Response> {
    const header = readMeteredPaymentHeader(request.headers);
    if (!header || "error" in header) return refuse(400, "invalid_receipt", "Name the session's lock in x402-payment.");
    if (!deps.sessions) return refuse(400, "sessions_not_offered", "This provider settles each call on its own.");
    if (!tokenEscrowAddresses({ programId: terms.programId, payer: header.payer, nonce: header.nonce }).escrow.equals(header.escrow)) {
      return refuse(400, "invalid_receipt", "The escrow address is not the one this payer and nonce give.");
    }
    const escrow = header.escrow.toBase58();
    const read = await readBodyText(request);
    if (!read.ok) return read.reason === "too_large" ? refuse(413, "request_too_large", "The request body is too large.") : refuse(400, "invalid_request", "The request body could not be read.");
    const auth = await sessionAuth(request, "close", header.escrow, header.payer, 0, read.text);
    if (!auth.ok) return auth.response;
    if (!deps.sessions.get(escrow)) return refuse(404, "session_not_found", "No session is open on this lock.");
    const mismatch = keyMismatch(escrow, auth.sessionKey);
    if (mismatch) return mismatch;
    const end = await settleSession(escrow);
    if (end.status === "none") return refuse(404, "session_not_found", "No session is open on this lock.");
    const state = deps.sessions.get(escrow);
    return json(end.status === "pending" ? 202 : 200, { ok: end.status !== "pending", status: end.status, session: state ? sessionSummary(state) : undefined }, end.receipt ? { [SESSION_RECEIPT_HEADER]: end.receipt } : {});
  }

  async function sessionRead(request: Request, escrowText: string): Promise<Response> {
    if (!deps.sessions) return refuse(404, "session_not_found", "This provider has no sessions.");
    let escrow: string;
    try {
      escrow = new PublicKey(escrowText).toBase58();
    } catch {
      return refuse(400, "invalid_request", "Name the escrow by its address.");
    }
    const state = deps.sessions.get(escrow);
    if (!state) return refuse(404, "session_not_found", "No session on that escrow.");
    // Only the payer's session key may read the totals.
    const auth = await sessionAuth(request, "read", new PublicKey(escrow), new PublicKey(state.payer), 0, "");
    if (!auth.ok) return auth.response;
    const mismatch = keyMismatch(escrow, auth.sessionKey);
    if (mismatch) return mismatch;
    const kept = state.closingReceipt as { receipt?: string; summary?: string } | undefined;
    return json(200, { session: sessionSummary(state), ...(kept?.receipt ? { closing: { summary: kept.summary, receipt: kept.receipt } } : {}) });
  }

  async function paidChat(request: Request): Promise<Response> {
    if (config.paused) {
      return refuse(503, "currency_paused", `This provider is not taking new payments in ${terms.price.currency} for now. Nothing was accepted; a lock you already made can be refunded once its refund window opens.`, { charged: false });
    }
    const read = await readBodyText(request);
    if (!read.ok) return read.reason === "too_large" ? refuse(413, "request_too_large", "The request body is too large.") : refuse(400, "invalid_request", "The request body could not be read.");
    const requestText = read.text;
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(requestText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("shape");
      body = parsed as Record<string, unknown>;
    } catch {
      return refuse(400, "invalid_request", "Send the request as a JSON object.");
    }
    // A decision provider also takes the input on its own: { "input": "..." }.
    const messages = decision && body.messages === undefined && typeof body.input === "string" && body.input.length > 0 ? [{ role: "user", content: body.input }] : readMessages(body.messages);
    if (!messages) return refuse(400, "invalid_request", decision ? 'Send { "input": "<text>" }, or messages as a list of { role, content } with text content.' : "messages must be a list of { role, content } with text content.");
    if (body.stream === true) return refuse(400, "streaming_not_supported", "This provider does not stream. Send the request without stream.");
    // Input is free at a price per decision, so its length is bounded, and refused before anything is asked or charged.
    if (decision && decisionInputChars(messages) > decision.maxInputChars) {
      return refuse(413, "input_too_long", `This provider decides on at most ${decision.maxInputChars} characters of input; this request has ${decisionInputChars(messages)}. Nothing was charged.`, { charged: false, maxInputChars: decision.maxInputChars });
    }
    // A decision costs the same whatever output limit the buyer names.
    const requestedMax = decision ? undefined : typeof body.max_tokens === "number" ? body.max_tokens : typeof body.max_completion_tokens === "number" ? body.max_completion_tokens : undefined;
    const temperature = typeof body.temperature === "number" && Number.isFinite(body.temperature) ? body.temperature : undefined;

    // What the model will actually be sent. The quote and the minimum lock are
    // worked out on this, so a system prompt's tokens are priced in up front.
    const upstreamMessages = config.systemPrompt ? [{ role: "system", content: config.systemPrompt }, ...messages.filter((m) => m.role !== "system")] : messages;
    const header = readMeteredPaymentHeader(request.headers);
    const budgetCall = budgetDesk !== undefined && request.headers.has(BUDGET_PAYMENT_HEADER);
    if (budgetOnly && !budgetCall) {
      // A SOL provider and a decision provider are paid only from a Budget: they offer no lock and take none.
      if (!budgetDesk) return refuse(503, "budgets_off", `This provider ${budgetOnlyWhy}, and it is not taking Budgets now. Nothing was accepted.`, { charged: false });
      const budgetOffer = { budget: budgetDesk.offer(lockMinimum(upstreamMessages, requestedMax)), ...(decision ? { decision: decisionMetadata(decision, pricePerDecision(config), config.terms.price.currency, config.capacity.requestsPerMinute) } : {}) };
      if (header !== undefined || request.headers.has("x402-payment") || request.headers.has("x-payment")) return refuse(402, "budget_required", `This provider ${budgetOnlyWhy} and takes no lock. Nothing was accepted or locked; pay the call from ${budgetOnlyHow}.`, { charged: false, ...budgetOffer });
      const free = await capacity.check(nowMs());
      if (!free.ok) return busy(free, `Nothing was asked of you; try again in ${free.retryAfterSeconds} seconds.`);
      return refuse(402, "payment_required", `This provider ${budgetOnlyWhy}. Reserve a slice of ${budgetOnlyHow}, then repeat the request with the budget in x402-budget.`, budgetOffer);
    }
    // Made only for a call a lock can pay: a SOL provider never gets here without a Budget.
    let lockOffer: ReturnType<typeof meteredOffer> | undefined;
    const offer = () => (lockOffer ??= withSearchInput(meteredOffer(terms, upstreamMessages, requestedMax, config.network), upstreamMessages, requestedMax));
    if (header === undefined && !budgetCall) {
      // A busy provider says so before the buyer locks anything.
      const free = await capacity.check(nowMs());
      if (!free.ok) return busy(free, `Nothing was asked of you; try again in ${free.retryAfterSeconds} seconds.`);
      const budgetOffer = budgetDesk ? { budget: budgetDesk.offer(lockMinimum(upstreamMessages, requestedMax)) } : {};
      return refuse(402, "payment_required", "Lock at least the minimum in a metered escrow payable to this provider, then repeat the request with the lock in x402-payment.", { metered: offer(), ...budgetOffer }, { "x402-request": JSON.stringify(offer()) });
    }
    if (header !== undefined && budgetCall) return refuse(400, "invalid_request", "Pay a call with a lock or a budget, not both.", { charged: false });
    if (header !== undefined && "error" in header) return refuse(402, "invalid_receipt", header.error, { metered: offer() });

    if (!clusterConfirmed) {
      const cluster = await checkProviderCluster(() => deps.chain.readGenesisHash(), config.network, config.genesisHash);
      if (!cluster.ok) {
        log({ event: "cluster_check_failed", reason: cluster.reason });
        return refuse(503, cluster.reason, cluster.reason === "wrong_cluster" ? "This provider's chain connection is misconfigured. Nothing was accepted." : cluster.message, { charged: false });
      }
      clusterConfirmed = true;
    }
    // After the cluster check, so the pause account read is from the cluster this provider is paid on.
    if (await protocolPaused()) return refusePaused();

    // The floor on payment counts one token a UTF-8 byte, so dense text cannot buy a call below list price.
    const outputTokens = outputLimit(terms, requestedMax);
    const inputBound = inputTokenBound(upstreamMessages) + searchInputTokens;
    const minimum = lockMinimum(upstreamMessages, requestedMax);
    if (budgetCall || header === undefined) return budgetPaidCall({ request, requestText, upstreamMessages, temperature, worstCase: { inputTokens: inputBound, outputTokens }, minimum });
    const sessionHeaders = readSessionHeaders(request.headers);
    if (sessionHeaders !== undefined) {
      if ("error" in sessionHeaders) return refuse(400, "session_invalid", sessionHeaders.error, { charged: false });
      if (!deps.sessions) return refuse(400, "sessions_not_offered", "This provider settles each call on its own. Send the call without x402-session-sequence.", { charged: false });
      return sessionCall({ header, sequence: sessionHeaders.sequence, close: sessionHeaders.close, requestText, headers: request.headers, upstreamMessages, temperature, worstCase: { inputTokens: inputBound, outputTokens }, minimum });
    }
    // The escrow must be the one this payer and nonce lock, so a payer's signature speaks only for its own escrow.
    if (!tokenEscrowAddresses({ programId: terms.programId, payer: header.payer, nonce: header.nonce }).escrow.equals(header.escrow)) {
      return refuse(402, "invalid_receipt", "The escrow is not the one this payer and nonce lock.", { charged: false });
    }
    // The lock's escrow, payer and nonce are public: only the payer's signature shows who is calling (#866).
    const auth = await sessionAuth(request, "single", header.escrow, header.payer, 0, requestText);
    if (!auth.ok) return auth.response;
    // A call whose settle was sent but not yet known to land: the same request collects its answer.
    // One look at a held settle per lock at a time; a second retry waits for it.
    const checking = refuse(503, "settle_pending", "This lock's settle is already being checked. Try again shortly.", { charged: "unknown" }, { "retry-after": "10" });
    let claimed: string | false;
    try {
      claimed = await lease.claim(header.escrow.toBase58(), LOCK_LEASE_MS, nowMs());
    } catch {
      return refuse(503, "payment_check_unavailable", "The payment could not be checked. Nothing was accepted; present the same lock again.", { charged: false });
    }
    if (!claimed) return checking;
    try {
      const held = await collectHeld(header.escrow.toBase58(), requestText, { payer: header.payer, ...(auth.lockSlot !== undefined ? { lockSlot: auth.lockSlot } : {}) });
      if (held) return held;
    } finally {
      await lease.release(header.escrow.toBase58(), claimed).catch(() => undefined);
    }
    // Busy: the lock is not read or used, so the same request works once the provider has room.
    const free = await capacity.check(nowMs());
    if (!free.ok) return busy(free, `Nothing was accepted and your lock is untouched; send the same request again in ${free.retryAfterSeconds} seconds.`);
    let lock: Awaited<ReturnType<typeof verifyMeteredLock>>;
    try {
      // A proof for another lock at this address is refused before this lock is remembered.
      lock = await verifyMeteredLock({ header, terms, minimum, readAccount: (address) => deps.chain.readAccount(address), readSlot: () => deps.chain.readSlot(), replayStore: deps.replayStore, ...(auth.lockSlot !== undefined ? { lockSlot: auth.lockSlot } : {}) });
    } catch {
      // The replay store could not record the escrow, so it cannot be accepted.
      return refuse(503, "payment_check_unavailable", "The payment could not be recorded. Nothing was accepted; present the same lock again.", { charged: false });
    }
    if (!lock.ok) {
      if (lock.reason === "lock_instance_mismatch") return otherLockRefusal();
      if (lock.reason === "payment_check_unavailable") clusterConfirmed = false;
      const status = lock.reason === "payment_check_unavailable" || lock.reason === "provider_not_ready" ? 503 : lock.reason === "duplicate_nonce" ? 409 : 402;
      if (lock.reason === "provider_not_ready") log({ event: "payout_not_ready", escrow: header.escrow.toBase58() });
      return refuse(status, lock.reason, lock.message, { metered: offer(), charged: false });
    }
    const otherLock = lockSlotMismatch(auth, lock.createdSlot);
    if (otherLock) return otherLock;
    const escrow = header.escrow.toBase58();
    const requestId = randomUUID();
    const giveBack = async (): Promise<string | undefined> => {
      try {
        return await deps.chain.sendInstructions([meteredDecline(terms, lock)]);
      } catch {
        return undefined;
      }
    };

    // Counted only once the lock is good, so requests without a valid lock cannot use up the limits.
    const slot = await capacity.take(nowMs());
    if (!slot.ok) {
      // Filled up between the check and now: the lock is given back whole.
      const declineSignature = await giveBack();
      log({ event: "provider_busy", requestId, escrow, reason: slot.reason, declined: declineSignature !== undefined });
      return busy(slot, declineSignature ? "Nothing was charged and your lock was refunded in full." : `Nothing was charged; your maximum stays locked in escrow ${escrow} and you can refund it once its refund window opens.`, { escrow, ...(declineSignature ? { refundSignature: declineSignature } : {}) });
    }

    let upstream: Record<string, unknown>;
    try {
      upstream = await callModel({ model: config.upstream.model, messages: upstreamMessages, ...(temperature === undefined ? {} : { temperature }), max_tokens: outputTokens, caller: { payment: "lock", account: escrow, createdSlot: lock.createdSlot.toString(), payer: lock.payer.toBase58() } });
    } catch (error) {
      await noteUpstreamFailure(error);
      // No work was delivered, so the provider gives the whole lock back.
      const declineSignature = await giveBack();
      if (error instanceof UpstreamRefusal) {
        log({ event: "request_refused", requestId, escrow, code: error.code, declined: declineSignature !== undefined });
        return refused(error, declineSignature ? "Nothing was charged and your lock was refunded in full." : `Nothing was charged; your maximum stays locked in escrow ${escrow} and you can refund it once its refund window opens.`, { escrow, ...(declineSignature ? { refundSignature: declineSignature } : {}) });
      }
      log({ event: "upstream_failed", requestId, escrow, declined: declineSignature !== undefined, detail: error instanceof Error ? error.message : "unknown" });
      return refuse(502, "model_unavailable", declineSignature
        ? "The model did not answer. Nothing was charged and your lock was refunded in full."
        : `The model did not answer. Nothing was charged; your maximum stays locked in escrow ${escrow} and you can refund it once its refund window opens.`,
        { charged: false, escrow, ...(declineSignature ? { refundSignature: declineSignature } : {}) });
    }

    const usage = usageFrom(upstream, estimateInputTokens(upstreamMessages));
    // This request alone accepted the lock (the replay store saw to that), so the lease only keeps a retry from looking at it mid-settle.
    // Not getting it is no reason to stop: the settle goes ahead.
    const leased = await lease.claim(escrow, LOCK_LEASE_MS, nowMs()).catch(() => false as const);
    try {
      return await settleAndAnswer({ escrow, lock, requestId, requestHash: sha256Hex(requestText), upstream, usage, createdMs: nowMs() });
    } finally {
      if (leased) await lease.release(escrow, leased).catch(() => undefined);
    }
  }

  /**
   * A lock whose settle was sent earlier and not known to have landed: the
   * same request collects its held answer, and a settle whose answer was lost
   * is looked up. Undefined when the lock has neither.
   */
  async function findPending(escrow: string): Promise<PendingCallSettle | undefined> {
    if (pendingSettles.findPending) return pendingSettles.findPending(escrow);
    return (await Promise.resolve(pendingSettles.load())).find((r) => r.escrow === escrow && r.status === "pending");
  }

  async function collectHeld(escrow: string, requestText: string, caller: { payer: PublicKey; lockSlot?: bigint }): Promise<Response | undefined> {
    const waiting = await heldAnswers.get(escrow);
    // Only the payer of the lock that paid may collect its answer or learn of its settle. To anyone else
    // there is nothing held here, and the lock check that follows refuses them.
    if (waiting && (!waiting.lock.payer.equals(caller.payer) || (caller.lockSlot !== undefined && caller.lockSlot !== waiting.lock.createdSlot))) return undefined;
    if (waiting) {
      if (waiting.requestHash !== sha256Hex(requestText)) return refuse(409, "settle_pending", "This lock's settle for an earlier request is still being confirmed. Send that same request again to collect its answer.", { charged: "unknown" });
      const recorded = await findPending(waiting.escrow);
      return settleAndAnswer(waiting, recorded);
    }
    const orphan = await findPending(escrow);
    // A record from before the payer was kept names no payer: nobody collects through it, and the sweep still settles it.
    if (orphan && (orphan.payer !== caller.payer.toBase58() || (caller.lockSlot !== undefined && orphan.createdSlot !== caller.lockSlot.toString()))) return undefined;
    if (orphan) {
      const where = await reconcileOrphan(orphan);
      if (where === "landed") return refuse(410, "answer_unavailable", "This lock was settled, but the answer it paid for was lost when the provider restarted. The provider's operator has been alerted.", { charged: true, settleSignature: orphan.signature });
      if (where === "pending") return refuse(503, "settle_pending", "This lock's settle is still being confirmed. Try again shortly.", { charged: "unknown" }, { "retry-after": "10" });
      return refuse(409, "duplicate_nonce", "This lock's earlier settle did not land; nothing was charged, and the lock was given back if it was still there.", { charged: false });
    }
    return undefined;
  }

  /**
   * Settles a served single call and returns its answer, or withholds the
   * answer when the settle did not land. A settle whose outcome is not known
   * leaves the answer waiting here: the buyer sends the same signed request
   * again, and gets it once that settle is known to have landed. It is never
   * counted as paid by another transaction on the escrow.
   */
  async function settleAndAnswer(call: PaidCall, resume?: PendingCallSettle): Promise<Response> {
    const { escrow, lock, requestId, usage, upstream, requestHash } = call;
    const escrowAddress = new PublicKey(escrow);
    let last: PendingCallSettle | undefined = resume;
    const record = async (pending: PendingSettle | undefined) => {
      if (pending) {
        last = { ...pending, escrow, requestHash, payer: lock.payer.toBase58(), createdSlot: lock.createdSlot.toString(), status: "pending" };
        await pendingSettles.save(last);
      } else if (last) {
        last = { ...last, status: "dropped" };
        await pendingSettles.save(last);
      }
    };
    const outcome = await settleLock(lock, escrowAddress, requestId, (payout) => meteredSettlement(terms, lock, usage, payout), record, resume);
    if (outcome.ok === "pending") {
      // Held for the same request to collect. If it cannot be held, the sweep still finds the recorded settle.
      await heldAnswers.hold(call).catch(() => log({ event: "answer_not_held", requestId, escrow, alert: true }));
      return refuse(503, "settle_pending", "The payment's settle was sent but whether it landed is not known yet, so the answer is held. Send the same request again shortly to get it; you are not charged twice.", { charged: "unknown", escrow, settleSignature: outcome.signature }, { "retry-after": "10" });
    }
    await heldAnswers.drop(escrow).catch(() => undefined);
    if (outcome.ok === "closed") {
      return refuse(402, "escrow_closed", `The escrow ${escrow} was closed before the settle landed, so nothing was charged and the answer is withheld.`, { charged: false, escrow });
    }
    if (!outcome.ok) return refuse(502, "settle_failed", `The payment could not be settled, so the answer is withheld. Nothing was charged; your maximum stays locked in escrow ${escrow} and you can refund it once its refund window opens.`, { charged: false, escrow });
    if (last) await Promise.resolve(pendingSettles.save({ ...last, status: "landed" })).catch(() => undefined);
    const { settleSignature, confirmed } = outcome;
    // The amounts the settle asked for; it was built from these.
    const s = (outcome.settled ?? meteredSettlement(terms, lock, usage)).settlement;
    const decimals = directPaymentCurrency(s.currency)!.decimals;
    const amounts = confirmed.ok
      ? {
          charged: baseUnitsToDecimal(confirmed.paidBaseUnits, decimals),
          fee: baseUnitsToDecimal(confirmed.feeBaseUnits, decimals),
          provider: baseUnitsToDecimal(confirmed.providerBaseUnits, decimals),
          refund: baseUnitsToDecimal(confirmed.refundedBaseUnits, decimals),
        }
      : { charged: s.charged, fee: s.fee, provider: s.provider, refund: s.refund };
    const reddi = {
      requestId,
      provider: config.wallet,
      model: config.model,
      // Token counts are the model's report. The amounts are the confirmed settle's when `confirmed` is true, and otherwise what the settle asked for.
      metered: { inputTokens: s.inputTokens, outputTokens: s.outputTokens, currency: s.currency, ...amounts, capped: s.capped, settleSignature, confirmed: confirmed.ok },
    };
    const responseText = JSON.stringify({ ...upstream, reddi });

    let receiptHeader: string | undefined;
    if (confirmed.ok) {
      try {
        const statement = {
          schemaVersion: "reddi.receipt.v2",
          providerId: config.wallet,
          declaredModel: config.model,
          requestHash,
          responseHash: sha256Hex(responseText),
          payment: {
            network: config.network,
            txSignature: settleSignature,
            currency: s.currency,
            mint: terms.mint.toBase58(),
            amount: confirmed.paidBaseUnits.toString(),
            fee: confirmed.feeBaseUnits > 0n ? { amount: confirmed.feeBaseUnits.toString(), treasury: ESCROW_PROTOCOL_TREASURY.toBase58() } : { amount: "0" },
            payer: lock.payer.toBase58(),
            settlement: "metered-escrow",
            metered: { inputTokens: String(s.inputTokens), outputTokens: String(s.outputTokens), maxAmount: lock.maxBaseUnits.toString(), refunded: confirmed.refundedBaseUnits.toString() },
          },
          issuedAt: (deps.now?.() ?? new Date()).toISOString(),
        } as ReddiReceiptV2;
        const signed = await signReddiReceiptV2(statement, deps.signMessage);
        const encoded = Buffer.from(JSON.stringify(signed), "utf8").toString("base64url");
        if (encoded.length <= MAX_RECEIPT_HEADER_CHARS) receiptHeader = encoded;
      } catch {
        // The buyer still gets the answer the settle paid for.
        log({ event: "receipt_failed", requestId, escrow });
      }
    } else {
      // The settle landed, but what it moved could not be read back. No financial statement is signed on a guess.
      log({ event: "receipt_withheld", requestId, escrow, settleSignature, reason: confirmed.reason });
    }
    log({ event: "paid_call", requestId, escrow, settleSignature, charged: amounts.charged, fee: amounts.fee, confirmed: confirmed.ok, currency: s.currency, inputTokens: s.inputTokens, outputTokens: s.outputTokens, receipt: receiptHeader !== undefined });
    return new Response(responseText, { status: 200, headers: receiptHeader ? { ...JSON_HEADERS, [PROVIDER_RECEIPT_HEADER]: receiptHeader } : JSON_HEADERS });
  }

  /**
   * A single call's settle recorded as pending whose answer is no longer held
   * (after a restart, or held too long). Finds out where it stands: if it
   * landed the buyer paid and the operator is alerted to make it right; if it
   * cannot land and the escrow is still locked, the lock is declined so the
   * buyer gets it all back.
   */
  async function reconcileOrphan(record: PendingCallSettle): Promise<"landed" | "dropped" | "pending"> {
    const where = await deps.chain.signatureState(record.signature, record.lastValidBlockHeight);
    if (where === "unknown") {
      await deps.chain.sendSigned({ signature: record.signature, transaction: record.transaction, lastValidBlockHeight: record.lastValidBlockHeight }).catch(() => undefined);
      return "pending";
    }
    if (where === "landed") {
      await Promise.resolve(pendingSettles.save({ ...record, status: "landed" })).catch(() => undefined);
      log({ event: "paid_answer_lost", escrow: record.escrow, settleSignature: record.signature, alert: true });
      return "landed";
    }
    await Promise.resolve(pendingSettles.save({ ...record, status: "dropped" })).catch(() => undefined);
    // Nothing was charged by it. Give the lock back if it is still there, and only that lock: another lock now
    // at the same address (a later job) is not this settle's to decline.
    const header = { escrow: new PublicKey(record.escrow) };
    if (record.payer === undefined || record.createdSlot === undefined) {
      log({ event: "pending_settle_unbound", escrow: record.escrow, alert: true });
      return "dropped";
    }
    if ((await escrowState(header.escrow)) === "locked") {
      try {
        const account = await deps.chain.readAccount(header.escrow);
        const decoded = account ? decodeTokenEscrowAccount(Buffer.from(account.data)) : undefined;
        if (decoded && decoded.payer.toBase58() === record.payer && decoded.createdSlot.toString() === record.createdSlot) {
          const lock = await verifyMeteredLock({ header: { escrow: header.escrow, payer: decoded.payer, nonce: Uint8Array.from(decoded.nonce) }, terms, minimum: 0n, readAccount, readSlot, replayStore: deps.replayStore, purpose: "session-settle", acceptRatedEscrows: true, lockSlot: BigInt(record.createdSlot) });
          if (lock.ok) {
            const signature = await deps.chain.sendInstructions([meteredDecline(terms, lock)]);
            log({ event: "pending_settle_declined", escrow: record.escrow, signature });
          }
        }
      } catch {
        log({ event: "pending_settle_decline_failed", escrow: record.escrow, alert: true });
      }
    }
    return "dropped";
  }

  /** Looks again at single-call settles whose outcome was not known and whose answer is no longer held. */
  async function reconcilePendingCalls(): Promise<void> {
    const now = nowMs();
    await heldAnswers.expire(now - HELD_ANSWER_MS);
    let records: PendingCallSettle[];
    try {
      records = await Promise.resolve(pendingSettles.load());
    } catch {
      return;
    }
    for (const record of records) {
      if (record.status !== "pending" || (await heldAnswers.get(record.escrow))) continue;
      const token = await lease.claim(record.escrow, LOCK_LEASE_MS, nowMs());
      if (!token) continue;
      await reconcileOrphan(record).catch(() => undefined).finally(() => lease.release(record.escrow, token).catch(() => undefined));
    }
  }

  async function handle(request: Request): Promise<Response> {
    const origin = request.headers.get("origin");
    const allowed = origin !== null && config.cors.allowOrigins.includes(origin);
    if (request.method === "OPTIONS") {
      // A browser's preflight. Only a listed origin gets the go-ahead; the rest get none, and the browser stops.
      return new Response(null, { status: 204, headers: allowed ? { ...corsHeaders(origin), ...CORS_PREFLIGHT_HEADERS } : { vary: "Origin" } });
    }
    const response = await route(request);
    if (!allowed) return response;
    const headers = new Headers(response.headers);
    for (const [name, value] of Object.entries(corsHeaders(origin))) headers.set(name, value);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }

  async function route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/v1/session/close") {
      try {
        return await closeRequest(request);
      } catch {
        log({ event: "unexpected_error" });
        return refuse(500, "internal_error", "The provider hit an unexpected error.");
      }
    }
    if (request.method === "GET" && url.pathname.startsWith("/v1/session/")) return sessionRead(request, decodeURIComponent(url.pathname.slice("/v1/session/".length)));
    if (request.method === "GET" && url.pathname === "/healthz") {
      const free = await capacity.check(nowMs());
      return json(200, { ok: true, name: config.name, network: config.network, acceptingPayments: !config.paused, available: free.ok, ...(free.ok ? {} : { busy: { reason: free.reason, retryAfterSeconds: free.retryAfterSeconds } }) });
    }
    if (request.method === "GET" && url.pathname === "/v1/models") return json(200, { object: "list", data: [{ id: config.model, object: "model", owned_by: config.wallet }] });
    if (request.method === "GET" && url.pathname === "/.well-known/reddi-agent.json") return json(200, providerMetadata(config));
    if (request.method === "GET" && url.pathname === ADL_PATH) return new Response(adlText, { status: 200, headers: { "content-type": "application/yaml; charset=utf-8", "cache-control": "public, max-age=300" } });
    if (request.method === "GET" && url.pathname === AGENT_REGISTRATION_PATH) {
      if (!agentRegistration.ok) return refuse(404, "no_agent_registration", `This provider has no Solana Agent Registry file: ${agentRegistration.problems.join("; ")}`);
      return new Response(`${JSON.stringify(agentRegistration.file, null, 2)}\n`, { status: 200, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=300", "access-control-allow-origin": "*" } });
    }
    if (deps.media && (request.method === "GET" || request.method === "HEAD") && url.pathname.startsWith(MEDIA_PATH_PREFIX)) {
      try {
        return await deps.media.serveFile(request);
      } catch {
        log({ event: "unexpected_error" });
        return refuse(500, "internal_error", "The provider hit an unexpected error.");
      }
    }
    if (request.method === "POST" && url.pathname === "/v1/chat/completions") {
      try {
        return await paidChat(request);
      } catch {
        log({ event: "unexpected_error" });
        return refuse(500, "internal_error", "The provider hit an unexpected error.");
      }
    }
    return refuse(404, "not_found", "No such route.");
  }
  const settleDueBudgets = async () => (budgetDesk ? budgetDesk.settleDue() : []);
  return Object.assign(handle, { settleDueSessions, settleDueBudgets, warmUp });
}
