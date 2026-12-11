/**
 * Server only. Independent providers a devnet Budget can pay (#1373): any
 * provider that is registered on chain and listed in the app, not only the
 * ones RAP names in `BUDGET_USDC_PROVIDERS`.
 *
 * Off unless `BUDGET_LISTED_PROVIDERS=devnet`, and never on a mainnet build
 * or a mainnet Budget network, whatever the variable says (mainnet needs its
 * own review and the owner's go).
 *
 * Who may be paid does not change here. A Budget still pays only the wallets
 * its payer picked and signed for; the signer and the on-chain allowlist hold
 * it to them. This module only widens what the page offers and what the relay
 * will call, so its rules are about servers RAP does not run:
 *
 * - A listing is offered only when every check in `listedBudgetProvider`
 *   passes: its own ADL (Level 3 at save time) takes Budgets and accepts the
 *   RAP judge, it is priced per token in a token Budgets hold, its endpoint is
 *   an https address, its health is not `fail`, and its wallet has an active
 *   agent record on chain (a reserve for an unregistered payee fails, 3012).
 * - Independent providers are paid from judged Budgets only (owner decision,
 *   10 December 2026): a Budget without a judge releases on completion, and
 *   only the judge holds an independent provider's posts to its listed price.
 * - The relay calls them through `fetchOutbound` (`lib/http/outbound.ts`): no
 *   private, loopback, link-local or metadata address, the connection pinned
 *   to the checked addresses, no redirects (`./relay-runtime`).
 *
 * The directory (`./providers`) is read synchronously in many places, so the
 * listings are kept in a short cache here that the routes refresh first
 * (`./listed-runtime`). A cache that could not be refreshed is used for a few
 * minutes and then dropped: the page then offers RAP's own providers only.
 */

import { createHash } from "crypto";
import { PublicKey } from "@solana/web3.js";
import { baseUnitsToDecimal } from "@redditech/x402-solana/payment";
import { isMainnetEnv } from "@/lib/config/mainnet-provider-guard";
import type { Listing } from "@/lib/listings/listing-store";
import { budgetNetwork, budgetTokenForMint, type BudgetNetwork } from "./network";
import type { BudgetProvider } from "./providers";

type Env = Record<string, string | undefined>;

/** The most independent providers the directory carries. */
export const MAX_LISTED_PROVIDERS = 50;
/** A refresh is asked for once the cache is this old. */
export const LISTED_REFRESH_MS = 60_000;
/** A cache older than this is not used: better no independent providers than stale ones. */
export const LISTED_MAX_AGE_MS = 5 * 60_000;

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,99}$/;
const BASE_UNITS = /^(0|[1-9][0-9]{0,17})$/;

/** True when this server offers independent providers: the switch says devnet, and the build and Budget network are devnet. */
export function listedProvidersOn(env: Env = process.env): boolean {
  if (env.BUDGET_LISTED_PROVIDERS?.trim() !== "devnet") return false;
  if (isMainnetEnv(env)) return false;
  return budgetNetwork(env) === "solana-devnet";
}

/**
 * Listed wallets RAP runs itself (`BUDGET_RAP_LISTED_WALLETS`, comma or space separated): its own desks that
 * are listed in the app but not named in `BUDGET_USDC_PROVIDERS`. They are offered and called exactly like any
 * other listing (same checks, same judged-only rule); the page just does not call them independent. Wallets,
 * not addresses: anyone can type RAP's address into a listing, but only RAP can list from RAP's wallet.
 */
export function rapListedWallets(env: Env = process.env): Set<string> {
  return new Set((env.BUDGET_RAP_LISTED_WALLETS ?? "").split(/[\s,]+/).filter((w) => BASE58.test(w)).slice(0, 64));
}

/** The directory id of a listing: stable, and never one a RAP provider or sandbox desk uses (`l-` prefix). */
export function listedProviderId(wallet: string): string {
  return `l-${createHash("sha256").update(wallet).digest("hex").slice(0, 16)}`;
}

/** The chat endpoint of a provider-kit listing: its public address plus the kit's route. */
export function listedChatEndpoint(endpointUrl: string): string | undefined {
  let url: URL;
  try {
    url = new URL(endpointUrl);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.hash || url.search) return undefined;
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/v1/chat/completions`;
  return url.toString();
}

export type ListedRefusal =
  | "not_listed"
  | "wrong_network"
  | "no_own_adl"
  | "no_budget_terms"
  | "judge_not_accepted"
  | "not_per_token"
  | "token_not_held"
  | "no_model"
  | "bad_endpoint"
  | "unhealthy"
  | "bad_wallet";

/**
 * One listing as a Budget provider, or why it is not offered. `judge` is the
 * RAP judge of this server (`BUDGET_DEFAULT_JUDGE`): without one, no
 * independent provider is offered at all.
 */
export function listedBudgetProvider(listing: Listing, input: { network: BudgetNetwork; judge: string | null }): BudgetProvider | ListedRefusal {
  if (listing.status !== "listed") return "not_listed";
  if (input.network !== "solana-devnet" || listing.network !== "solana-devnet") return "wrong_network";
  if (!BASE58.test(listing.wallet)) return "bad_wallet";
  try {
    new PublicKey(listing.wallet);
  } catch {
    return "bad_wallet";
  }
  // Only a document the provider sent itself says it takes Budgets: one the app made from a form does not.
  if (listing.adlSource !== "provider") return "no_own_adl";
  const budget = listing.adlTerms?.budget;
  if (!budget) return "no_budget_terms";
  if (!input.judge || !budget.acceptedJudges.includes(input.judge)) return "judge_not_accepted";
  const prices = [listing.priceInputPerMillionBaseUnits, listing.priceOutputPerMillionBaseUnits];
  if (!prices.every((p) => BASE_UNITS.test(p)) || listing.pricePerCallBaseUnits !== "0" || prices.every((p) => p === "0")) return "not_per_token";
  const token = listing.priceMint === "SOL" ? "SOL" : BASE58.test(listing.priceMint) ? budgetTokenForMint(input.network, listing.priceMint) : undefined;
  // AUDD has no devnet mint a Budget holds, so a devnet listing is paid in SOL or USDC.
  if (token !== "SOL" && token !== "USDC") return "token_not_held";
  const model = listing.declaredModels[0];
  if (typeof model !== "string" || !MODEL.test(model)) return "no_model";
  const url = listedChatEndpoint(listing.endpointUrl);
  if (!url) return "bad_endpoint";
  if (listing.healthStatus === "fail") return "unhealthy";
  const decimals = token === "SOL" ? 9 : 6;
  const [input_, output] = prices.map((p) => baseUnitsToDecimal(BigInt(p), decimals));
  const name = listing.displayName.replace(/\s+/g, " ").trim().slice(0, 60);
  return {
    id: listedProviderId(listing.wallet),
    name: name || `Provider ${listing.wallet.slice(0, 4)}…${listing.wallet.slice(-4)}`,
    tagline: "",
    model,
    payee: listing.wallet,
    token,
    pricing: token === "SOL" ? { inputPerMillionSol: input_, outputPerMillionSol: output } : { inputPerMillionUsd: input_, outputPerMillionUsd: output },
    endpoint: { kind: "url", url },
    source: "listing",
  };
}

/** `["agent", wallet]`: the registry record a reserve loads for its payee. */
export function agentRecordAddress(wallet: PublicKey, programId: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("agent"), wallet.toBuffer()], programId)[0];
}

const AGENT_DISCRIMINATOR = createHash("sha256").update("account:AgentAccount").digest().subarray(0, 8);
/** `AgentHead`: discriminator, owner, agent_type, model length (see `./judge-registry`). */
const HEAD_LEN = 45;
const TERMS_LEN = 39;
const ACTIVE_OFFSET = 35;

/** True when `account` is this wallet's own agent record, owned by the program and active. */
export function agentRecordActive(account: { owner: PublicKey; data: Uint8Array } | null | undefined, wallet: PublicKey, programId: PublicKey): boolean {
  if (!account || !account.owner.equals(programId)) return false;
  const data = Buffer.from(account.data);
  if (data.length < HEAD_LEN + TERMS_LEN || !data.subarray(0, 8).equals(AGENT_DISCRIMINATOR)) return false;
  if (!data.subarray(8, 40).equals(wallet.toBuffer())) return false;
  const agentType = data.readUInt8(40);
  const modelLen = data.readUInt32LE(41);
  if (agentType > 2 || HEAD_LEN + modelLen + TERMS_LEN > data.length) return false;
  return data.readUInt8(HEAD_LEN + modelLen + ACTIVE_OFFSET) === 1;
}

export type ListedDeps = {
  /** The app's public listings of this network, newest first. Undefined when they cannot be read. */
  listings(): Promise<Listing[] | undefined>;
  /** The accounts at these addresses, in order (null for none). Throws when the chain cannot be read. */
  accounts(addresses: PublicKey[]): Promise<({ owner: PublicKey; data: Uint8Array } | null)[]>;
  programId: PublicKey;
  network: BudgetNetwork;
  /** The RAP judge of this server, base58, or null. */
  judge: string | null;
};

/**
 * The independent providers a Budget can name now: eligible listings whose
 * wallet has an active agent record. Undefined when the listings or the chain
 * could not be read (the caller keeps what it had).
 */
export async function readListedBudgetProviders(deps: ListedDeps): Promise<BudgetProvider[] | undefined> {
  const listings = await deps.listings().catch(() => undefined);
  if (!listings) return undefined;
  const eligible: BudgetProvider[] = [];
  const payees = new Set<string>();
  for (const listing of listings) {
    const provider = listedBudgetProvider(listing, { network: deps.network, judge: deps.judge });
    if (typeof provider === "string" || payees.has(provider.payee)) continue;
    payees.add(provider.payee);
    eligible.push(provider);
    if (eligible.length >= MAX_LISTED_PROVIDERS) break;
  }
  if (eligible.length === 0) return [];
  const wallets = eligible.map((p) => new PublicKey(p.payee));
  let records: ({ owner: PublicKey; data: Uint8Array } | null)[];
  try {
    records = await deps.accounts(wallets.map((w) => agentRecordAddress(w, deps.programId)));
  } catch {
    return undefined;
  }
  if (records.length !== wallets.length) return undefined;
  return eligible.filter((_, i) => agentRecordActive(records[i], wallets[i], deps.programId));
}

let cache: { at: number; providers: BudgetProvider[] } | undefined;
let refreshing: Promise<void> | undefined;

/** The cached independent providers, when the switch is on and the cache is fresh enough to use. */
export function cachedListedProviders(env: Env = process.env, nowMs: number = Date.now()): BudgetProvider[] {
  if (!listedProvidersOn(env) || !cache || nowMs - cache.at > LISTED_MAX_AGE_MS) return [];
  return cache.providers;
}

/**
 * Refreshes the cache when it is older than `LISTED_REFRESH_MS`. Routes that
 * read the directory await this first. Never throws; a failed read keeps the
 * old cache until it ages out. Concurrent callers share one read.
 */
export async function refreshListedProviders(deps: ListedDeps, env: Env = process.env, now: () => number = Date.now): Promise<void> {
  if (!listedProvidersOn(env)) return;
  if (cache && now() - cache.at < LISTED_REFRESH_MS) return;
  refreshing ??= (async () => {
    try {
      const providers = await readListedBudgetProviders(deps);
      if (providers) cache = { at: now(), providers };
    } catch {
      // Keep what we had.
    } finally {
      refreshing = undefined;
    }
  })();
  await refreshing;
}

/** Test seam: sets or clears the cache. */
export function setListedProvidersCacheForTests(value: { at: number; providers: BudgetProvider[] } | undefined): void {
  cache = value;
  refreshing = undefined;
}
