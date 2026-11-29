/**
 * The RAP judge's decision rule, version 2. Version 1 (owner decision, 26
 * November 2026: "Evidence rule, you can override") with one addition (owner
 * decision, 29 November 2026: check cost against the ADL price).
 *
 * The question the judge answers for a disputed Budget slice: did the
 * provider serve the calls it charged for? Answer quality is not judged in V1.
 *
 * Take the provider's latest valid receipt for the slice (`./receipts`). It
 * counts only if the calls it says were served are no more than the calls the
 * Budget's spender signed for this provider, and the request it answered is
 * one of the bodies the spender signed. Then the provider gets the smaller of
 * what it posted and what the receipt says the slice owes; the payer gets the
 * rest back. With no receipt that counts, the provider gets 0: the same as
 * when nobody rules before the judge's window ends.
 *
 * Version 2: what the receipt says the slice owes counts only up to what the
 * provider's own listed price makes of the tokens that receipt states
 * (`./price`). The judge is given a price only when it stood, unchanged, since
 * before the Budget opened and is in the Budget's token; the receipt must
 * state its token totals. Without a price the ruling is version 1's, and the
 * ruling says why the price was not checked. A price never raises a payout.
 *
 * Also version 2 (security finding S7-A-01): a provider signs one receipt per
 * call. When it has signed several different receipts for its latest call, the
 * one that makes the slice owe least counts, so a receipt signed after the
 * dispute can never raise what the copy handed over at serve time allows. The
 * ruling says how many receipts disagreed.
 *
 * Pure: same evidence, same ruling, whoever disputed and however often.
 */

import { createHash } from "crypto";
import type { PerTokenPrice } from "@redditech/x402-solana";
import { priceCeiling } from "./price";
import { readSliceReceipt, type SliceExpectation, type SliceReceipt } from "./receipts";

export const JUDGE_RULE_VERSION = "rap-judge-rule/2";

/** The provider's listed per-token price, or why the judge has none to hold the receipts to. */
export type RulePrice = { known: true; price: PerTokenPrice; mint?: string } | { known: false; why: string };

/** What the price check did. `within`: the receipt's cost is no more than the price allows. `capped`: it was more, and counts up to `ceiling`. */
export type PriceCheck = { status: "within" | "capped"; ceiling: bigint } | { status: "not_checked"; why: string };

/** The calls the Budget's spender signed for this provider on this opening of the Budget. */
export type SignedCalls = { count: number; bodyHashes: ReadonlySet<string> };

export type RuleInput = {
  slice: SliceExpectation;
  /** What the provider posted (the slice's `final_amount`), in base units. */
  posted: bigint;
  signedCalls: SignedCalls;
  /** Receipts from every source (relay copies, provider evidence), in any order, any shape. */
  receipts: unknown[];
  /** The provider's listed price. Absent is the same as not known. */
  price?: RulePrice;
};

export type Ruling = {
  rule: typeof JUDGE_RULE_VERSION;
  /** To the provider, before the protocol fee. Never more than `posted`. */
  payout: bigint;
  /** `evidence`: a receipt counted. `no_evidence`: none did. */
  basis: "evidence" | "no_evidence";
  /** One line a payer or provider can read. */
  reason: string;
  /** The receipt the ruling rests on, when one counted. */
  receipt?: Pick<SliceReceipt, "kind" | "served" | "cumulativeCost" | "receiptHash">;
  /** The check of the counted receipt's cost against the listed price. Absent when no receipt counted. */
  priceCheck?: PriceCheck;
  /** Other receipts the provider signed for the same call with a different total. Absent when there were none. */
  conflicting?: number;
  /** Why each other receipt was set aside, at most 20, for the record. */
  setAside: string[];
  /** SHA-256 hex over the rule version, the slice, the posted amount, the call log and the counted receipt: what the ruling's memo names. */
  evidenceHash: string;
};

function priceParts(check: PriceCheck | undefined, price: RulePrice | undefined): string {
  if (!check) return "-";
  if (check.status === "not_checked") return `not_checked:${check.why}`;
  const p = price && price.known ? price : undefined;
  return [check.status, check.ceiling.toString(), p?.price.currency ?? "", p?.mint ?? "", p?.price.inputPerMillion ?? "", p?.price.outputPerMillion ?? ""].join(":");
}

function evidenceHash(input: RuleInput, counted: SliceReceipt | undefined, check?: PriceCheck, conflicting = 0): string {
  const hashes = [...input.signedCalls.bodyHashes].sort();
  const parts = [
    JUDGE_RULE_VERSION,
    input.slice.network,
    input.slice.budget,
    input.slice.createdSlot,
    input.slice.payee,
    input.posted.toString(),
    String(input.signedCalls.count),
    createHash("sha256").update(hashes.join("\n")).digest("hex"),
    counted ? counted.receiptHash : "-",
    priceParts(check, input.price),
    // Only when receipts disagreed, so a ruling without a conflict hashes as before.
    ...(conflicting > 0 ? [`conflicting:${conflicting}`] : []),
  ];
  return createHash("sha256").update(parts.join("|")).digest("hex");
}

/** Decides one disputed slice. */
export function decideRuling(input: RuleInput): Ruling {
  const setAside: string[] = [];
  // The receipts for the latest call served, one per distinct receipt.
  let latest = new Map<string, SliceReceipt>();
  let served = 0;
  for (const value of input.receipts) {
    const read = readSliceReceipt(value, input.slice);
    if (!read.ok) {
      setAside.push(read.reason);
      continue;
    }
    const r = read.receipt;
    if (r.served > input.signedCalls.count) {
      setAside.push(`served_${r.served}_above_signed_${input.signedCalls.count}`);
      continue;
    }
    if (!input.signedCalls.bodyHashes.has(r.requestHash)) {
      setAside.push("request_not_signed");
      continue;
    }
    // The latest counts: most calls served.
    if (r.served > served) {
      served = r.served;
      latest = new Map();
    }
    if (r.served === served) latest.set(r.receiptHash, r);
  }
  // Of several receipts for that one call, the one that makes the slice owe least counts (then the lower hash, so order never matters).
  let best: SliceReceipt | undefined;
  let bestCheck: PriceCheck | undefined;
  let bestOwed = BigInt(0);
  const totals = new Set<string>();
  for (const r of latest.values()) {
    totals.add(r.cumulativeCost.toString());
    const check = checkPrice(r, input.price);
    // What the slice owes on this receipt: its own total, up to what the listed price allows.
    const owed = check.status === "capped" ? check.ceiling : r.cumulativeCost;
    if (!best || owed < bestOwed || (owed === bestOwed && r.receiptHash < best.receiptHash)) {
      best = r;
      bestCheck = check;
      bestOwed = owed;
    }
  }
  const conflicting = totals.size > 1 ? latest.size - 1 : 0;
  if (conflicting > 0) setAside.unshift(`conflicting_receipts_for_call_${served}:${conflicting}`);
  const trimmed = setAside.slice(0, 20);
  if (!best || !bestCheck) {
    return {
      rule: JUDGE_RULE_VERSION,
      payout: BigInt(0),
      basis: "no_evidence",
      reason: "No receipt from the provider matched calls the Budget signed, so the whole slice goes back to the payer.",
      setAside: trimmed,
      evidenceHash: evidenceHash(input, undefined),
    };
  }
  const priceCheck = bestCheck;
  const payout = bestOwed < input.posted ? bestOwed : input.posted;
  const calls = `${best.served} served call${best.served === 1 ? "" : "s"}`;
  const conflict = conflicting > 0 ? ` The provider signed ${conflicting + 1} different receipts for call ${served}; the one that owes least counts.` : "";
  const reason =
    (payout === input.posted
      ? `The provider's receipts show ${calls} costing ${best.cumulativeCost}, at least the ${input.posted} it posted, so the post stands.`
      : priceCheck.status === "capped"
        ? `The provider posted ${input.posted} and its receipts show ${calls} costing ${best.cumulativeCost}, but at its listed price the tokens those receipts state cost at most ${priceCheck.ceiling}, so it is paid ${payout} and the rest goes back to the payer.`
        : `The provider posted ${input.posted} but its receipts show ${calls} costing ${best.cumulativeCost}, so it is paid ${payout} and the rest goes back to the payer.`) + conflict;
  return {
    rule: JUDGE_RULE_VERSION,
    payout,
    basis: "evidence",
    reason,
    receipt: { kind: best.kind, served: best.served, cumulativeCost: best.cumulativeCost, receiptHash: best.receiptHash },
    priceCheck,
    ...(conflicting > 0 ? { conflicting } : {}),
    setAside: trimmed,
    evidenceHash: evidenceHash(input, best, priceCheck, conflicting),
  };
}

/** Holds the counted receipt's cost to the listed price, when there is one for it. */
function checkPrice(best: SliceReceipt, price: RulePrice | undefined): PriceCheck {
  if (!price) return { status: "not_checked", why: "no_price_given" };
  if (!price.known) return { status: "not_checked", why: price.why };
  if (!best.tokens) return { status: "not_checked", why: "receipt_states_no_tokens" };
  if (best.mint !== price.mint) return { status: "not_checked", why: "price_in_another_token" };
  const ceiling = priceCeiling(price.price, best.tokens, best.served);
  if (ceiling === undefined) return { status: "not_checked", why: "price_not_computable" };
  return { status: best.cumulativeCost > ceiling ? "capped" : "within", ceiling };
}
