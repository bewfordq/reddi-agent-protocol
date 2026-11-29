/**
 * Server only. The price the RAP judge holds a provider's receipts to: the
 * per-token price in the provider's listed ADL document (rule version 2).
 *
 * The judge reads it from the app's public ADL route
 * (`GET /api/listings/{wallet}/adl?format=json`), the same document any buyer
 * reads, so the judge needs no access to the listings table. The document
 * must pass ADL Level 3, be for this judge's network and name the provider as
 * the wallet that is paid, and the answer must say when the listing's terms
 * last changed (`changedAt`, migration 20261129120000).
 *
 * Everything here fails to "not known": no app URL, an answer that cannot be
 * read, a document that is not a per-token price. The judge then rules as it
 * did before it had a price (`./rule`), and never guesses one.
 */

import { providerTermsFromAdl } from "@redditech/agent-protocol/adl";
import { tokenCostBaseUnits, type PerTokenPrice } from "@redditech/x402-solana";
import type { JudgeNetwork } from "./receipts";

export type ListedPrice = {
  /** Per million tokens, in whole units of `currency`, as the ADL states them. */
  price: PerTokenPrice;
  /** The mint the price is in; undefined for SOL. */
  mint?: string;
  /** When the listing's terms last changed, in milliseconds. */
  changedAtMs: number;
};

export type PriceSource = (payee: string) => Promise<ListedPrice | undefined>;

type FetchLike = (input: string, init: { method: string; headers: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
/** An ADL document is at most 64 KB; the JSON around it is small. */
const MAX_ANSWER_CHARS = 256 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The app origin from `BUDGET_JUDGE_APP_URL`: https, a host, nothing else. Undefined when unset or not that. */
export function judgeAppOrigin(env: Record<string, string | undefined>): string | undefined {
  const value = env.BUDGET_JUDGE_APP_URL?.trim();
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

/** Reads one answer of the app's ADL route. Undefined unless it is a Level 3 per-token price for `payee` on `network` with a change time. */
export function readListedPrice(answer: unknown, payee: string, network: JudgeNetwork): ListedPrice | undefined {
  if (!isRecord(answer) || answer.ok !== true || answer.wallet !== payee || answer.status !== "pass" || answer.level !== 3) return undefined;
  if (typeof answer.changedAt !== "string") return undefined;
  const changedAtMs = Date.parse(answer.changedAt);
  if (!Number.isFinite(changedAtMs)) return undefined;
  let read: ReturnType<typeof providerTermsFromAdl>;
  try {
    read = providerTermsFromAdl(answer.adl as Parameters<typeof providerTermsFromAdl>[0]);
  } catch {
    return undefined;
  }
  if (!read.ok) return undefined;
  const terms = read.terms;
  if (terms.network !== network || terms.payTo !== payee || terms.mode !== "live" || terms.price.per !== "token") return undefined;
  const price: PerTokenPrice = { currency: terms.currency, inputPerMillion: terms.price.inputPerMillion, outputPerMillion: terms.price.outputPerMillion };
  try {
    // The price must be one the cost function takes (a known currency, plain decimals).
    tokenCostBaseUnits(price, { inputTokens: 1, outputTokens: 1 });
  } catch {
    return undefined;
  }
  const sol = terms.currency === "SOL";
  if (!sol && (typeof terms.mint !== "string" || !BASE58.test(terms.mint))) return undefined;
  return { price, ...(sol ? {} : { mint: terms.mint }), changedAtMs };
}

/** A price source that asks the app at `origin`. Never throws: undefined when the price is not known. */
export function priceSourceFromApp(origin: string, network: JudgeNetwork, fetchImpl?: FetchLike): PriceSource {
  const doFetch = fetchImpl ?? (fetch as unknown as FetchLike);
  return async (payee) => {
    if (!BASE58.test(payee)) return undefined;
    try {
      const response = await doFetch(`${origin}/api/listings/${payee}/adl?format=json`, { method: "GET", headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) });
      if (!response.ok) return undefined;
      const text = await response.text();
      if (text.length > MAX_ANSWER_CHARS) return undefined;
      return readListedPrice(JSON.parse(text), payee, network);
    } catch {
      return undefined;
    }
  };
}

/**
 * The most `served` calls with these token totals can cost at `price`, in
 * base units. Each call's cost is rounded up to the next base unit, so the
 * total may be above the cost of the totals by up to one base unit a call.
 * Undefined when the counts are not ones the cost function takes.
 */
export function priceCeiling(price: PerTokenPrice, tokens: { input: bigint; output: bigint }, served: number): bigint | undefined {
  const max = BigInt(Number.MAX_SAFE_INTEGER);
  if (tokens.input < BigInt(0) || tokens.output < BigInt(0) || tokens.input > max || tokens.output > max || !Number.isSafeInteger(served) || served < 1) return undefined;
  try {
    return tokenCostBaseUnits(price, { inputTokens: Number(tokens.input), outputTokens: Number(tokens.output) }) + BigInt(served);
  } catch {
    return undefined;
  }
}
