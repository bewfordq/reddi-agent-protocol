/**
 * Server only. The providers a Budget can pay, by token (Nissan chose
 * "Both", 25 Nov 2026):
 *
 * - SOL: the devnet sandbox providers that take real devnet payments for
 *   text. The app's own sandbox gateway serves them, so the relay calls them
 *   in process.
 * - Kit providers: RAP's own providers (the provider kit on `apps/providers`),
 *   listed in `BUDGET_USDC_PROVIDERS` as a JSON array of
 *   `{ id, name, tagline?, model?, url, payee, token?, inputPerMillionUsd, outputPerMillionUsd }`,
 *   for a provider paid in AUDD `{ ..., token: "AUDD", inputPerMillionAudd, outputPerMillionAudd }`,
 *   and for one paid in SOL `{ ..., token: "SOL", inputPerMillionSol, outputPerMillionSol }`.
 *   `url` is the provider's https chat endpoint, `payee` its wallet and
 *   `token` the one it is paid in: "USDC" (the default), "AUDD" or "SOL". A
 *   SOL kit provider is paid from Budgets only, to its wallet. (The name
 *   predates AUDD and SOL; it lists every kit provider.) The prices are what the page
 *   shows, in the provider's own currency: its listed price. Each payee is
 *   listed once: a provider paid in two tokens uses a wallet for each, so each
 *   has its own registry listing and price.
 *
 * A Budget holds one token, so a provider only shows for the token it is paid in.
 */

import { PublicKey } from "@solana/web3.js";
import { SANDBOX_PROVIDERS } from "@/lib/sandbox/catalog";
import { isMainnetEnv } from "@/lib/config/mainnet-provider-guard";

import { cachedListedProviders, rapListedWallets } from "./listed-providers";
import type { BudgetTokenName } from "./network";

export type { BudgetTokenName };

/** Per million tokens, as the provider lists it: US dollars, or AUDD or SOL for a kit provider paid in it. */
export type BudgetProviderPricing =
  | { inputPerMillionUsd: string; outputPerMillionUsd: string }
  | { inputPerMillionAudd: string; outputPerMillionAudd: string }
  | { inputPerMillionSol: string; outputPerMillionSol: string };

export type BudgetProvider = {
  id: string;
  name: string;
  tagline: string;
  /** The model a call names. */
  model: string;
  /** The provider's wallet: the Budget's allowlist entry and the reservation's payee. */
  payee: string;
  token: BudgetTokenName;
  pricing: BudgetProviderPricing;
  /** `sandbox`: the app's own gateway. `url`: a provider kit endpoint. */
  endpoint: { kind: "sandbox" } | { kind: "url"; url: string };
  /**
   * `listing`: an independent provider read from the app's listings
   * (`./listed-providers`, devnet). RAP does not run it: the relay calls it
   * through the outbound guard, and only a judged Budget may name it.
   */
  source?: "listing";
};

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const PRICE = /^\d{1,6}(\.\d{1,6})?$/;
/** SOL has 9 decimals, and a price per million tokens in SOL is small. */
const SOL_PRICE = /^\d{1,3}(\.\d{1,9})?$/;
const MAX_KIT_PROVIDERS = 16;
/** The tokens a kit provider may be listed in. */
const KIT_TOKENS: readonly BudgetTokenName[] = ["USDC", "AUDD", "SOL"];
/** Each kit token's price fields, in the provider's own currency. */
const PRICE_KEYS: Record<BudgetTokenName, readonly [string, string]> = {
  USDC: ["inputPerMillionUsd", "outputPerMillionUsd"],
  AUDD: ["inputPerMillionAudd", "outputPerMillionAudd"],
  SOL: ["inputPerMillionSol", "outputPerMillionSol"],
};

function sandboxProviders(): BudgetProvider[] {
  return SANDBOX_PROVIDERS.filter((p) => p.behaviour !== "offline" && !p.simulatedOnly && !p.studio && !p.media).map((p) => ({
    id: p.id,
    name: p.name,
    tagline: p.tagline,
    model: p.model,
    payee: p.payTo,
    token: "SOL" as const,
    pricing: { inputPerMillionUsd: p.pricing.inputPerMillionUsd, outputPerMillionUsd: p.pricing.outputPerMillionUsd },
    endpoint: { kind: "sandbox" as const },
  }));
}

/** Parses `BUDGET_USDC_PROVIDERS`. An entry that is not exactly right is left out, never guessed at. */
export function parseUsdcProviders(raw: string | undefined, taken: Set<string> = new Set()): BudgetProvider[] {
  if (!raw?.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: BudgetProvider[] = [];
  const ids = new Set(taken);
  const payees = new Set<string>();
  for (const entry of parsed.slice(0, MAX_KIT_PROVIDERS)) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    if (typeof e.id !== "string" || !ID.test(e.id) || ids.has(e.id)) continue;
    if (typeof e.name !== "string" || !e.name.trim() || e.name.length > 60) continue;
    if (typeof e.payee !== "string" || !BASE58.test(e.payee) || payees.has(e.payee)) continue;
    try {
      new PublicKey(e.payee);
    } catch {
      continue;
    }
    if (typeof e.url !== "string") continue;
    let url: URL;
    try {
      url = new URL(e.url);
    } catch {
      continue;
    }
    if (url.protocol !== "https:" || url.username || url.password || url.hash) continue;
    const token = e.token === undefined ? "USDC" : e.token;
    if (typeof token !== "string" || !KIT_TOKENS.includes(token as BudgetTokenName)) continue;
    // Prices in the provider's own currency: an AUDD or SOL provider is never shown in dollars.
    const [inKey, outKey] = PRICE_KEYS[token as BudgetTokenName];
    const input = e[inKey];
    const output = e[outKey];
    const priceOk = (v: unknown): v is string => typeof v === "string" && (token === "SOL" ? SOL_PRICE : PRICE).test(v);
    if (!priceOk(input) || !priceOk(output)) continue;
    const pricing: BudgetProviderPricing =
      token === "AUDD" ? { inputPerMillionAudd: input, outputPerMillionAudd: output } : token === "SOL" ? { inputPerMillionSol: input, outputPerMillionSol: output } : { inputPerMillionUsd: input, outputPerMillionUsd: output };
    ids.add(e.id);
    payees.add(e.payee);
    out.push({
      id: e.id,
      name: e.name.trim(),
      tagline: typeof e.tagline === "string" ? e.tagline.slice(0, 120) : "",
      model: typeof e.model === "string" && e.model.trim() ? e.model.trim().slice(0, 100) : e.id,
      payee: e.payee,
      token: token as BudgetTokenName,
      pricing,
      endpoint: { kind: "url", url: url.toString() },
    });
  }
  return out;
}

/**
 * Every provider a Budget can name, SOL ones first. On a mainnet build only the kit providers in
 * `BUDGET_USDC_PROVIDERS`: the scripted sandbox providers are devnet only (#1203).
 *
 * On devnet with `BUDGET_LISTED_PROVIDERS=devnet`, the independent providers the routes last read
 * from the listings come last (`./listed-providers`, #1373). A wallet or id RAP already names stays RAP's.
 */
export function budgetProviderDirectory(env: Record<string, string | undefined> = process.env): BudgetProvider[] {
  const sol = isMainnetEnv(env) ? [] : sandboxProviders();
  const own = [...sol, ...parseUsdcProviders(env.BUDGET_USDC_PROVIDERS, new Set(sol.map((p) => p.id)))];
  const listed = cachedListedProviders(env);
  if (listed.length === 0) return own;
  const payees = new Set(own.map((p) => p.payee));
  const ids = new Set(own.map((p) => p.id));
  return [...own, ...listed.filter((p) => !payees.has(p.payee) && !ids.has(p.id))];
}

export function budgetProviderByPayee(payee: string, env: Record<string, string | undefined> = process.env): BudgetProvider | undefined {
  return budgetProviderDirectory(env).find((p) => p.payee === payee);
}

/** What the page shows of a provider: no endpoint. */
export function budgetProviderView(p: BudgetProvider, env: Record<string, string | undefined> = process.env) {
  // A listed provider is paid from judged Budgets only; it is "independent" unless its wallet is one RAP lists itself.
  const listed = p.source === "listing" ? { judgedOnly: true as const, ...(rapListedWallets(env).has(p.payee) ? {} : { independent: true as const }) } : {};
  return { id: p.id, name: p.name, model: p.model, tagline: p.tagline, payTo: p.payee, token: p.token, pricing: p.pricing, ...listed };
}
