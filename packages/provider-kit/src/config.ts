/**
 * A provider's configuration: one JSON file, plus a few environment variables
 * for things that should not sit in a file (the upstream API key) or that
 * differ per machine (the RPC endpoint, the key file path).
 *
 * Parsing fails closed: anything missing or malformed is an error that names
 * the field, and the provider does not start.
 */
import { ADL_V03_OUTPUT_UNITS, type AdlOutputUnit } from "@redditech/agent-protocol/adl";
import { PublicKey } from "@solana/web3.js";
import { baseUnitsToDecimal, DEFAULT_MAX_OUTPUT_TOKENS, directPaymentCurrency, ESCROW_DEVNET_MINTS, ESCROW_MAINNET_MINTS, providerMeteredTerms, tokenCostBaseUnits, type MeteredTerms } from "@redditech/x402-solana";
import { MIN_ANSWER_TOKENS, type ClaudeEffort, type ClaudeThinking, type WebSearchConfig } from "./upstream.js";
import type { CapacityLimits } from "./capacity.js";
import { mediaPrice, parseMediaConfig, type MediaConfig } from "./media-config.js";
import { DEFAULT_BUSY_CACHE_MS, DEFAULT_BUSY_TIMEOUT_MS, type BusyCheckConfig } from "./busy.js";
import { DECISION_TOKENS_PER_UNIT, parseDecisionConfig, perDecisionToOutputPerMillion, type DecisionConfig } from "./decision.js";

/** Input tokens a web search's results are counted as, for the quote, unless the config says otherwise. */
const DEFAULT_INPUT_TOKENS_PER_SEARCH = 8_000;

const CLAUDE_EFFORTS: readonly ClaudeEffort[] = ["low", "medium", "high", "xhigh", "max"];

export type ProviderNetwork = "solana-devnet" | "solana-mainnet-beta";

/**
 * A provider priced in SOL. The escrow has no metered SOL path for a
 * provider, so a SOL provider is paid only from pooled Budgets locked in SOL:
 * no per-call locks and no sessions. Its slices are paid out to its wallet.
 */
export type SolBudgetTerms = Omit<MeteredTerms, "mint" | "tokenProgram" | "payoutAccount"> & { mint: null; tokenProgram: null; payoutAccount?: undefined };

/** A provider's terms: a token currency (`MeteredTerms`), or SOL for Budgets only. */
export type ProviderTerms = MeteredTerms | SolBudgetTerms;

/** True for a provider priced in SOL, which is paid from Budgets only. */
export function isSolTerms(terms: ProviderTerms): terms is SolBudgetTerms {
  return terms.mint === null;
}

/** The terms of a token provider. Throws for a SOL provider: callers on the per-call path check `isSolTerms` first. */
export function tokenTerms(terms: ProviderTerms): MeteredTerms {
  if (isSolTerms(terms)) throw new Error("a SOL provider has no per-call terms: it is paid from Budgets only");
  return terms;
}

/** The provider's price in words, for the CLI: per decision for a decision provider, per million tokens otherwise. */
export function priceSummary(config: Pick<ProviderConfig, "terms" | "decision">): string {
  const { price } = config.terms;
  if (!config.decision) return `${price.inputPerMillion} in / ${price.outputPerMillion} out ${price.currency} per million tokens`;
  const one = tokenCostBaseUnits(price, { inputTokens: 0, outputTokens: DECISION_TOKENS_PER_UNIT });
  return `${baseUnitsToDecimal(one, directPaymentCurrency(price.currency)!.decimals)} ${price.currency} a decision, from Budgets only`;
}

/** The V1 escrow and registry program. The same id on devnet and mainnet. */
export const DEFAULT_ESCROW_PROGRAM_ID = "DcfW3CxtZ6GnDU9xgA3sB7X4iFSvKRneYJ2Kvgdj5Ucu";
export const DEFAULT_DEVNET_RPC_URL = "https://api.devnet.solana.com";
export const DEFAULT_CONFIG_FILE = "provider.json";
export const DEFAULT_REPLAY_FILE = ".rap-provider/accepted-escrows.log";
export const DEFAULT_SESSION_FILE = ".rap-provider/sessions.jsonl";
export const DEFAULT_BUDGET_FILE = ".rap-provider/budgets.jsonl";
/** Slots in a minute at 400 ms a slot. */
const SLOTS_PER_MINUTE = 150n;
export const DEFAULT_PORT = 8787;
export const DEFAULT_APP_URL = "https://app.agent-protocol.reddi.tech";
/** The largest request body the provider reads. It bounds the input tokens one call can be priced on. */
export const MAX_BODY_BYTES = 1_000_000;

export interface ProviderConfigFile {
  name: string;
  description?: string;
  network: ProviderNetwork;
  /** The provider wallet's address. Payments settle to its token account. */
  wallet: string;
  /** Where buyers reach this provider. Must be https unless it is localhost. */
  publicUrl: string;
  /** The model this provider declares it serves. Receipts name it. */
  model: string;
  /** The chat model behind the provider. A media provider (`media`) leaves it out: its model is named in `media.adapter`. */
  upstream?: {
    /** "openai-compatible" (the default) calls `baseUrl`; "anthropic" calls Claude through the Anthropic API. */
    provider?: string;
    /** An OpenAI-compatible base URL, for example https://openrouter.ai/api/v1 or http://localhost:11434/v1. */
    baseUrl?: string;
    /** Claude only: how much effort the model puts into an answer (low, medium, high, xhigh, max). */
    effort?: string;
    /** Claude only: "off" turns thinking off where the model allows it; "adaptive" (the default) leaves it on. */
    thinking?: string;
    /** The model name to send upstream when it differs from `model`. */
    model?: string;
    /** Name of the environment variable holding the upstream API key. Defaults to UPSTREAM_API_KEY. */
    apiKeyEnv?: string;
    /** Answer with a canned reply instead of calling a model. For trying the payment flow. */
    mock?: boolean;
    timeoutMs?: number;
    /**
     * Off unless set. Loads the model before buyers arrive with one tiny,
     * unpaid request: at start (`onStart`) and every `keepWarmMinutes`. It is
     * skipped while a call runs or the GPU is busy. A warm model holds GPU
     * memory your other work may want.
     */
    warmUp?: { onStart?: boolean; keepWarmMinutes?: number };
    /**
     * Claude only, off unless set: lets the model search the web (Anthropic's
     * web search tool) up to `maxUses` times a call, and cite what it found.
     * Each search is billed to the buyer as `outputTokensPerSearch` output
     * tokens (set it so it covers what Anthropic charges you for a search),
     * reserved out of the call's output limit so the bill never passes the
     * buyer's maximum. Search results are input the model reads: the quote
     * and the least a lock may hold count `inputTokensPerSearch` (default
     * 8000) more input tokens for each search the call may make.
     */
    webSearch?: { maxUses?: number; outputTokensPerSearch?: number; inputTokensPerSearch?: number };
  };
  price: {
    currency: string;
    /** Decimal price per million input and output tokens, in `currency`. A media provider gives `perSecond` or `perImage` instead; left out for a decision provider. */
    inputPerMillion?: string;
    outputPerMillion?: string;
    maxOutputTokens?: number;
    /** A speech or video provider (`media`): the price of one second of what it makes, such as "0.02". */
    perSecond?: string;
    /** An image provider (`media`): the price of one image, such as "0.015". */
    perImage?: string;
    /**
     * With `decision`: the price of one valid answer, as a decimal in
     * `currency` (for example "0.0002"), whatever the input's length. It
     * replaces `inputPerMillion`, `outputPerMillion`, `maxOutputTokens` and
     * `outputUnit`: the kit counts a decision as 1000 output tokens with
     * input free, so calls are metered and receipted as usual.
     */
    perDecision?: string;
    /**
     * For a provider that sells what it makes rather than model tokens: the
     * unit (`second`, `image`, `character` or `page`) and how many output
     * tokens it counts for one, for example `{ "unit": "second",
     * "tokensPerUnit": 1000 }` for a millisecond a token. It goes into the
     * provider's ADL and its public metadata, so buyers can read a price per
     * unit; it does not change how calls are metered or settled.
     */
    outputUnit?: { unit: string; tokensPerUnit: number };
  };
  /**
   * Sells speech, images or video instead of chat (see `./media`): `kind`
   * ("speech", "image" or "video"), the `adapter` that makes it
   * (`openai-speech`, `openai-images` or, on devnet, `mock`), `limits` on a
   * job, where `results` are kept and for how long, and a `refuse` list of
   * words the provider will not take. Priced with `price.perSecond` or
   * `price.perImage`. Jobs take text only.
   */
  media?: {
    kind: string;
    adapter: Record<string, unknown>;
    limits?: { maxSeconds?: number; maxCount?: number; maxPromptChars?: number; maxFileMb?: number; jobTimeoutSeconds?: number; jobsPerBudget?: number; uncollectedPerBudget?: number; maxQueued?: number; minCharsPerSecond?: number };
    results?: { dir?: string; keepHours?: number; linkHours?: number; maxStorageMb?: number };
    refuse?: string[];
  };
  /**
   * Decision mode, off unless set: the model answers from a fixed set and each
   * valid answer is sold at `price.perDecision`. `answers` is a list of labels
   * (`["spam", "not_spam"]`), `"boolean"`, a number range (`{ "min": 0,
   * "max": 1 }`) or `{ "schema": <JSON Schema of an object> }`. The kit asks
   * the model for exactly that shape (`constrained`, on by default, uses the
   * model server's `response_format`), checks every answer, asks once more
   * when one does not fit, and charges nothing for a call that still does
   * not. Input longer than `maxInputChars` (default 2000) is refused before
   * anything is charged. A decision provider is paid from Budgets only, so
   * `budgets.enabled` must be on. `maxModelTokens` (default 64) is the output
   * limit sent to the model; `typicalLatencyMs` is what you tell buyers a
   * decision usually takes.
   */
  decision?: { answers?: unknown; maxInputChars?: number; maxModelTokens?: number; typicalLatencyMs?: number; constrained?: boolean };
  /** A system prompt placed before every request. Optional. */
  systemPrompt?: string;
  /**
   * A text file holding the system prompt, relative to the config file. Use it
   * for long or private instructions you do not want in the config. It
   * replaces `systemPrompt`.
   */
  systemPromptFile?: string;
  rpcUrl?: string;
  /** Override only for a local validator or a test deployment. */
  programId?: string;
  /** The mint for `price.currency`. Needed on devnet for anything but USDC; fixed on mainnet. */
  mint?: string;
  /**
   * Currencies this provider has stopped taking new locks in, for example
   * ["PYUSD"] after its issuer changes how transfers work. While the price
   * currency is listed, paid calls are refused before any lock is read and the
   * provider's metadata says it is not accepting payments. Locks already
   * accepted still settle. `RAP_PROVIDER_PAUSED_CURRENCIES` (comma-separated)
   * adds to this list without editing the file.
   */
  pausedCurrencies?: string[];
  /**
   * Recovery only: another token account of the mint that the provider wallet
   * owns. Payouts go here when the wallet's usual token account is closed or
   * frozen.
   */
  payoutAccount?: string;
  /**
   * Off unless set. Lets the provider pay the rent (about 0.002 SOL, not
   * returned) to create a buyer's token account when the buyer closed its own
   * after the lock was accepted, so the settle can still land. `maxPerDay`
   * bounds how many it pays for in a UTC day.
   */
  refundAccountSubsidy?: { maxPerDay: number };
  /** How many calls the model takes. While full, the provider answers busy before any lock is taken. */
  capacity?: {
    requestsPerMinute?: number;
    requestsPerDay?: number;
    cooldownSeconds?: number;
    /** Calls the model runs at once. 1 suits one consumer GPU. Off unless set. */
    maxConcurrent?: number;
    /**
     * Off unless set. Asked before every quote: `"ollama"` reads Ollama's
     * `/api/ps` at `upstream.baseUrl` and is busy while another model is
     * loaded on the GPU; `{ "url": "http://..." }` is busy unless the URL
     * answers 2xx. A check that fails or is slow counts as busy.
     */
    busyCheck?: "ollama" | { url: string; timeoutMs?: number };
    /** How long a busy-check answer is reused. Default 5. */
    busyCheckCacheSeconds?: number;
  };
  /** For `rap-provider register`: the app to list in (default: the Reddi Agent Protocol app) and what the listing says this provider can do. */
  listing?: { appUrl?: string; capabilities?: Record<string, unknown> };
  /** For a local validator only: the genesis hash to expect instead of the public devnet one. */
  genesisHash?: string;
  /**
   * Off unless true. Also accept a payer's delegation proved by a memo in its
   * lock transaction (Solana Pay transaction requests, where the wallet signs a
   * transaction but no separate message). Each such request costs one
   * transaction read from your RPC before the lock is checked.
   */
  lockBoundDelegations?: boolean;
  /**
   * Sessions: one lock pays for many calls and is settled once. Off unless
   * `enabled` is true. A session is settled after `idleSeconds` without a call
   * (default 600), when the buyer closes it, or before its refund window opens.
   * `file` keeps the sessions across restarts.
   */
  sessions?: { enabled?: boolean; idleSeconds?: number; file?: string };
  /**
   * Pooled budgets: a buyer's agent reserves a slice of one budget for this
   * provider and pays many calls from it. Off unless `enabled` is true. Only a
   * budget locked in this provider's price currency can pay it.
   * `minReservation` is the least slice it joins for, in the price currency
   * (decimal, default "0.10"); `reserveCalls` sizes the slice it asks for, in
   * calls at the request's maximum (default 10); `acceptedJudges` are the
   * judges it accepts on a budget (empty: only budgets with no judge);
   * `minOpenMinutes` is how long a budget must still be open for it to join
   * (default 60). `file` keeps the slices across restarts.
   *
   * What a budget may cost the provider before it is paid is capped:
   * `maxReservesPerHour` is how many reserves and raises it co-signs (and
   * pays the network fee of) for one budget in an hour (default 6);
   * `maxPriorityFeeLamports` is the most priority fee one of them may carry
   * (default 600); `maxFrontedRent` is the most rent, in SOL, it holds in
   * reservations at once, each returned when its slice is paid out (default
   * "0.05", about 25 budgets); `maxPayerAccountsPerDay` is how many payers'
   * token accounts it creates in a day, at about 0.002 SOL each and not
   * returned, when a payer closed its own before a payout (default 3).
   */
  budgets?: { enabled?: boolean; minReservation?: string; reserveCalls?: number; acceptedJudges?: string[]; minOpenMinutes?: number; file?: string; maxReservesPerHour?: number; maxPriorityFeeLamports?: number; maxFrontedRent?: string; maxPayerAccountsPerDay?: number };
  /**
   * The Solana Agent Registry (ERC-8004 on Solana). `asset` is this provider's
   * registry asset, written by `rap-provider agent-registry register`; once
   * set, the provider's ADL names it and the registration file it serves at
   * /.well-known/agent-registration.json lists it. `image` is an optional
   * https image URL for the registration file. `RAP_SOLANA_AGENT_ASSET` sets
   * the asset without editing the file.
   */
  solanaAgentRegistry?: { asset?: string; image?: string };
  /**
   * Browser pages allowed to call this provider (CORS). Off by default: no
   * origin is allowed, so only servers and agents can call it. List exact
   * origins, such as "https://my-page.example" or, on devnet only,
   * "http://localhost:5173" for the starter test page. No wildcards, no paths;
   * up to 16. An allowed page can read the price, pay and read the receipts.
   */
  cors?: { allowOrigins?: string[] };
  keypairPath?: string;
  replayFile?: string;
  port?: number;
}

export interface ProviderConfig {
  name: string;
  description: string;
  network: ProviderNetwork;
  wallet: string;
  publicUrl: string;
  model: string;
  upstream: { provider: "openai-compatible" | "anthropic"; baseUrl?: string; model: string; apiKey?: string; apiKeyEnv: string; mock: boolean; timeoutMs: number; effort?: ClaudeEffort; thinking?: ClaudeThinking; warmUp?: { onStart: boolean; keepWarmMinutes?: number }; webSearch?: WebSearchConfig };
  terms: ProviderTerms;
  /** What one output unit is, when the provider counts output in units of what it makes. */
  outputUnit?: AdlOutputUnit;
  /** Set for a provider that sells speech, images or video. */
  media?: MediaConfig;
  /** Decision mode: the answers this provider can give, each sold at one price. Paid from Budgets only. */
  decision?: DecisionConfig;
  /** True while the price currency is in the paused list: no new locks are taken. */
  paused: boolean;
  pausedCurrencies: string[];
  /** Buyer token accounts the provider will pay to create in a UTC day. 0: never. */
  refundAccountsPerDay: number;
  capacity: CapacityLimits;
  /** Asked before every quote, when set: is the GPU free? */
  busyCheck?: BusyCheckConfig;
  /** The app `register` lists in. An https origin. */
  appUrl: string;
  listingCapabilities: Record<string, unknown>;
  /** This provider's Solana Agent Registry asset and image, when set. */
  solanaAgentRegistry: { asset?: string; image?: string };
  systemPrompt?: string;
  rpcUrl: string;
  genesisHash?: string;
  /** Accept delegations proved by a memo in the lock transaction. */
  lockBoundDelegations: boolean;
  keypairPath?: string;
  replayFile: string;
  sessions: { enabled: boolean; idleMs: number; file: string };
  budgets: { enabled: boolean; minReservationBaseUnits: bigint; reserveCalls: number; acceptedJudges: PublicKey[]; minOpenSlots: bigint; file: string; maxReservesPerHour: number; maxPriorityFeeLamports: bigint; maxFrontedRentLamports: bigint; maxPayerAccountsPerDay: number };
  /** Exact browser origins allowed to call the provider. Empty: none. */
  cors: { allowOrigins: string[] };
  port: number;
}

export type ConfigResult = { ok: true; config: ProviderConfig } | { ok: false; errors: string[] };

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

function isAddress(value: string): boolean {
  try {
    return new PublicKey(value).toBase58() === value;
  } catch {
    return false;
  }
}

/** An http(s) URL with no credentials, query or fragment, or undefined. Plain http is for localhost only. */
export function serviceUrl(value: string, options: { allowHttpAnywhere?: boolean } = {}): URL | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.username || url.password || url.search || url.hash) return undefined;
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && (local || options.allowHttpAnywhere)) return url;
  return undefined;
}

/**
 * One `cors.allowOrigins` entry as the browser sends it in `Origin`
 * (scheme, host and port only), or why it is refused. https anywhere; plain
 * http only for localhost, and only on devnet.
 */
export function corsOrigin(value: unknown, network: string): string | { error: string } {
  const shown = typeof value === "string" ? value : String(value);
  if (typeof value !== "string" || !value.trim()) return { error: `${shown} is not an origin` };
  if (value.includes("*")) return { error: `${shown}: wildcards are not allowed; list each page's origin` };
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return { error: `${shown} is not an origin, such as https://my-page.example` };
  }
  if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) return { error: `${shown}: give only the origin (scheme, host and port), with no path` };
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol === "https:") return url.origin;
  if (url.protocol === "http:" && local) return network === "solana-devnet" ? url.origin : { error: `${shown}: localhost pages may call a devnet provider only` };
  return { error: `${shown}: must be https (plain http only for localhost on devnet)` };
}

/** The mint the escrow program accepts for a currency on a network, when it is fixed. */
export function knownMint(network: ProviderNetwork, currency: string): string | undefined {
  if (network === "solana-mainnet-beta") return ESCROW_MAINNET_MINTS.find((m) => m.symbol === currency)?.mint.toBase58();
  return currency === "USDC" ? ESCROW_DEVNET_MINTS[0]?.mint.toBase58() : undefined;
}

/**
 * Turns the config file's contents and the environment into a checked
 * configuration. `RAP_PROVIDER_KEYPAIR_PATH`, `SOLANA_RPC_URL` and `PORT`
 * override the file; the upstream API key is read only from the environment.
 */
export function parseProviderConfig(file: unknown, env: Record<string, string | undefined> = {}): ConfigResult {
  const errors: string[] = [];
  if (!isRecord(file)) return { ok: false, errors: ["the config must be a JSON object"] };

  const name = text(file.name);
  if (!name || name.length > 80) errors.push("name: give the provider a name of at most 80 characters");
  const description = text(file.description);

  const network = text(file.network) as ProviderNetwork;
  if (network !== "solana-devnet" && network !== "solana-mainnet-beta") errors.push('network: must be "solana-devnet" or "solana-mainnet-beta"');

  const wallet = text(file.wallet);
  if (!isAddress(wallet)) errors.push("wallet: must be the provider wallet's Solana address");

  const publicUrl = text(file.publicUrl).replace(/\/+$/, "");
  if (!serviceUrl(publicUrl)) errors.push("publicUrl: must be an https address (http is accepted for localhost only), with no query or credentials");

  const model = text(file.model);
  if (!model || model.length > 200) errors.push("model: name the model this provider serves");

  // A media provider's model is named in media.adapter: it has no chat model, system prompt or sessions.
  const hasMedia = file.media !== undefined;
  if (hasMedia) {
    if (file.upstream !== undefined) errors.push("upstream: a media provider has no chat model; name its model server in media.adapter");
    if (file.systemPrompt !== undefined || file.systemPromptFile !== undefined) errors.push("systemPrompt: a media provider has no system prompt");
    if (isRecord(file.sessions) && file.sessions.enabled === true) errors.push("sessions.enabled: a media provider is paid from Budgets, or one lock a job; it has no sessions");
  }
  const media = hasMedia ? parseMediaConfig(file.media, { network, model, env, isServiceUrl: (value) => serviceUrl(value, { allowHttpAnywhere: true }) !== undefined }, errors) : undefined;
  const upstreamRaw = !hasMedia && isRecord(file.upstream) ? file.upstream : {};
  const mock = upstreamRaw.mock === true;
  const upstreamProvider = text(upstreamRaw.provider) || "openai-compatible";
  if (upstreamProvider !== "openai-compatible" && upstreamProvider !== "anthropic") errors.push('upstream.provider: must be "openai-compatible" or "anthropic"');
  const claude = upstreamProvider === "anthropic";
  const baseUrl = claude ? "" : text(upstreamRaw.baseUrl).replace(/\/+$/, "");
  const effort = text(upstreamRaw.effort);
  if (effort && (!claude || !CLAUDE_EFFORTS.includes(effort as ClaudeEffort))) errors.push(`upstream.effort: only for the anthropic provider, one of ${CLAUDE_EFFORTS.join(", ")}`);
  const thinking = text(upstreamRaw.thinking);
  if (thinking && (!claude || (thinking !== "adaptive" && thinking !== "off"))) errors.push('upstream.thinking: only for the anthropic provider, "adaptive" or "off"');
  // A model on the operator's own network may be plain http; the key is then the operator's concern.
  if (!hasMedia && !mock && !claude && !serviceUrl(baseUrl, { allowHttpAnywhere: true })) errors.push('upstream.baseUrl: must be an OpenAI-compatible base URL such as "https://openrouter.ai/api/v1", or set upstream.mock to true');
  const apiKeyEnv = text(upstreamRaw.apiKeyEnv) || "UPSTREAM_API_KEY";
  if (!/^[A-Z_][A-Z0-9_]*$/.test(apiKeyEnv)) errors.push("upstream.apiKeyEnv: must be the name of an environment variable");
  const timeoutMs = upstreamRaw.timeoutMs === undefined ? 120_000 : Number(upstreamRaw.timeoutMs);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 600_000) errors.push("upstream.timeoutMs: must be between 1000 and 600000");
  let warmUp: { onStart: boolean; keepWarmMinutes?: number } | undefined;
  if (upstreamRaw.warmUp !== undefined) {
    const raw = upstreamRaw.warmUp;
    if (!isRecord(raw)) errors.push("upstream.warmUp: must be an object such as { \"onStart\": true, \"keepWarmMinutes\": 10 }");
    else {
      const onStart = raw.onStart === true;
      if (raw.onStart !== undefined && typeof raw.onStart !== "boolean") errors.push("upstream.warmUp.onStart: must be true or false");
      const minutes = raw.keepWarmMinutes === undefined ? undefined : Number(raw.keepWarmMinutes);
      if (minutes !== undefined && (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 1_440)) errors.push("upstream.warmUp.keepWarmMinutes: must be a whole number from 1 to 1440");
      if (mock || claude) errors.push("upstream.warmUp: only for a model you run (an OpenAI-compatible baseUrl, not mock or anthropic)");
      else if (onStart || minutes !== undefined) warmUp = { onStart, ...(minutes !== undefined ? { keepWarmMinutes: minutes } : {}) };
    }
  }

  let webSearch: WebSearchConfig | undefined;
  if (upstreamRaw.webSearch !== undefined) {
    const raw = upstreamRaw.webSearch;
    if (!isRecord(raw)) errors.push('upstream.webSearch: must be an object such as { "maxUses": 3, "outputTokensPerSearch": 1000 }');
    else {
      const whole = (value: unknown, fallback: number | undefined) => (value === undefined ? fallback : Number(value));
      const maxUses = whole(raw.maxUses, undefined);
      const outputTokensPerSearch = whole(raw.outputTokensPerSearch, undefined);
      const inputTokensPerSearch = whole(raw.inputTokensPerSearch, DEFAULT_INPUT_TOKENS_PER_SEARCH);
      if (!claude) errors.push("upstream.webSearch: only for the anthropic provider");
      if (maxUses === undefined || !Number.isSafeInteger(maxUses) || maxUses < 1 || maxUses > 10) errors.push("upstream.webSearch.maxUses: must be a whole number from 1 to 10");
      if (outputTokensPerSearch === undefined || !Number.isSafeInteger(outputTokensPerSearch) || outputTokensPerSearch < 0 || outputTokensPerSearch > 100_000) errors.push("upstream.webSearch.outputTokensPerSearch: must be a whole number from 0 to 100000 (what one search costs you, in output tokens at your price)");
      if (inputTokensPerSearch === undefined || !Number.isSafeInteger(inputTokensPerSearch) || inputTokensPerSearch < 0 || inputTokensPerSearch > 100_000) errors.push("upstream.webSearch.inputTokensPerSearch: must be a whole number from 0 to 100000");
      if (claude && maxUses !== undefined && outputTokensPerSearch !== undefined && inputTokensPerSearch !== undefined && Number.isSafeInteger(maxUses) && Number.isSafeInteger(outputTokensPerSearch) && Number.isSafeInteger(inputTokensPerSearch)) webSearch = { maxUses, outputTokensPerSearch, inputTokensPerSearch };
    }
  }

  const priceGiven: Record<string, unknown> = isRecord(file.price) ? file.price : {};
  // A media provider's plain price becomes the per-token price everything below works with.
  let priceRaw = priceGiven;
  if (hasMedia) {
    const plain = media ? mediaPrice(media.kind, priceGiven, errors) : undefined;
    priceRaw = { currency: priceGiven.currency, inputPerMillion: "0", outputPerMillion: plain?.outputPerMillion ?? "1", ...(plain ? { outputUnit: plain.outputUnit } : {}), maxOutputTokens: media?.maxUnits ?? 1 };
  } else {
    if (priceGiven.perSecond !== undefined) errors.push("price.perSecond: only for a speech or video provider (media)");
    if (priceGiven.perImage !== undefined) errors.push("price.perImage: only for an image provider (media)");
  }
  const currency = text(priceRaw.currency);
  const programId = text(file.programId) || DEFAULT_ESCROW_PROGRAM_ID;
  if (!isAddress(programId)) errors.push("programId: must be a Solana address");
  if (network === "solana-mainnet-beta" && programId !== DEFAULT_ESCROW_PROGRAM_ID) errors.push("programId: cannot be changed on mainnet");

  let mint = text(file.mint);
  const sol = currency === "SOL";
  if (!directPaymentCurrency(currency)) {
    errors.push("price.currency: must be SOL, USDC, AUDD, PYUSD or USDG");
  } else if (sol) {
    // A SOL provider is paid from Budgets only: nothing it is paid through takes a mint, a payout account or a session.
    if (text(file.mint)) errors.push("mint: a SOL provider has no mint");
    if (text(file.payoutAccount)) errors.push("payoutAccount: a SOL provider is paid to its wallet");
    if (isRecord(file.sessions) && file.sessions.enabled === true) errors.push("sessions.enabled: a SOL provider is paid from Budgets only, so it has no sessions");
    if (file.refundAccountSubsidy !== undefined) errors.push("refundAccountSubsidy: a SOL provider makes no token accounts");
    if (file.lockBoundDelegations === true) errors.push("lockBoundDelegations: a SOL provider takes no locks");
  } else if (network === "solana-devnet" || network === "solana-mainnet-beta") {
    const known = knownMint(network, currency);
    if (network === "solana-mainnet-beta") {
      if (!known) errors.push(`price.currency: ${currency} is not accepted by the escrow program on mainnet`);
      else if (mint && mint !== known) errors.push(`mint: on mainnet ${currency} is ${known} and cannot be changed`);
      else mint = known;
    } else {
      mint = mint || known || "";
      if (!mint) errors.push(`mint: on devnet, name the mint to accept for ${currency}`);
      else if (!isAddress(mint)) errors.push("mint: must be a Solana address");
    }
  }

  const pausedRaw = [...(Array.isArray(file.pausedCurrencies) ? file.pausedCurrencies : file.pausedCurrencies === undefined ? [] : [file.pausedCurrencies]), ...text(env.RAP_PROVIDER_PAUSED_CURRENCIES).split(",")];
  const pausedCurrencies: string[] = [];
  for (const entry of pausedRaw) {
    const symbol = text(entry).toUpperCase();
    if (!symbol && typeof entry === "string") continue;
    if (!directPaymentCurrency(symbol)?.tokenProgram) errors.push("pausedCurrencies: list currency symbols such as PYUSD or USDG");
    else if (!pausedCurrencies.includes(symbol)) pausedCurrencies.push(symbol);
  }

  const payoutAccount = text(file.payoutAccount);
  if (payoutAccount && !isAddress(payoutAccount)) errors.push("payoutAccount: must be the address of a token account the provider wallet owns");

  const capacityRaw = isRecord(file.capacity) ? file.capacity : {};
  if (file.capacity !== undefined && !isRecord(file.capacity)) errors.push("capacity: must be an object");
  const limit = (name: string, value: unknown, max: number): number | undefined => {
    if (value === undefined) return undefined;
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n < 1 || n > max) {
      errors.push(`capacity.${name}: must be a whole number from 1 to ${max}`);
      return undefined;
    }
    return n;
  };
  const requestsPerMinute = limit("requestsPerMinute", capacityRaw.requestsPerMinute, 100_000);
  const requestsPerDay = limit("requestsPerDay", capacityRaw.requestsPerDay, 10_000_000);
  const cooldownSeconds = limit("cooldownSeconds", capacityRaw.cooldownSeconds, 86_400) ?? 60;
  const maxConcurrent = limit("maxConcurrent", capacityRaw.maxConcurrent, 1_000);
  const capacity: CapacityLimits = { ...(requestsPerMinute ? { requestsPerMinute } : {}), ...(requestsPerDay ? { requestsPerDay } : {}), cooldownSeconds, ...(maxConcurrent ? { maxConcurrent } : {}) };
  const busyCacheSeconds = limit("busyCheckCacheSeconds", capacityRaw.busyCheckCacheSeconds, 300);
  const cacheMs = (busyCacheSeconds ?? DEFAULT_BUSY_CACHE_MS / 1_000) * 1_000;
  let busyCheck: BusyCheckConfig | undefined;
  const busyRaw = capacityRaw.busyCheck;
  if (busyRaw === "ollama") {
    if (mock || claude || !baseUrl) errors.push('capacity.busyCheck: "ollama" needs upstream.baseUrl to be your Ollama server (for example http://localhost:11434/v1)');
    else busyCheck = { kind: "ollama", baseUrl, model: text(upstreamRaw.model) || text(file.model), cacheMs, timeoutMs: DEFAULT_BUSY_TIMEOUT_MS };
  } else if (isRecord(busyRaw)) {
    const url = text(busyRaw.url);
    const checkTimeout = busyRaw.timeoutMs === undefined ? DEFAULT_BUSY_TIMEOUT_MS : Number(busyRaw.timeoutMs);
    if (!serviceUrl(url, { allowHttpAnywhere: true })) errors.push("capacity.busyCheck.url: must be an http(s) URL with no query, for example http://localhost:7860/healthz");
    else if (!Number.isSafeInteger(checkTimeout) || checkTimeout < 100 || checkTimeout > 10_000) errors.push("capacity.busyCheck.timeoutMs: must be between 100 and 10000");
    else busyCheck = { kind: "url", url, cacheMs, timeoutMs: checkTimeout };
  } else if (busyRaw !== undefined) {
    errors.push('capacity.busyCheck: must be "ollama" or { "url": "http://..." }');
  }

  let refundAccountsPerDay = 0;
  if (file.refundAccountSubsidy !== undefined) {
    const maxPerDay = isRecord(file.refundAccountSubsidy) ? Number(file.refundAccountSubsidy.maxPerDay) : NaN;
    if (!Number.isSafeInteger(maxPerDay) || maxPerDay < 0 || maxPerDay > 1_000) errors.push("refundAccountSubsidy.maxPerDay: must be a whole number from 0 to 1000");
    else refundAccountsPerDay = maxPerDay;
  }

  const listingRaw = isRecord(file.listing) ? file.listing : {};
  const appUrlRaw = text(env.RAP_APP_URL) || text(listingRaw.appUrl) || DEFAULT_APP_URL;
  const appUrl = serviceUrl(appUrlRaw)?.origin;
  if (!appUrl || new URL(appUrlRaw).pathname.replace(/\/+$/, "") !== "") errors.push("listing.appUrl: must be the app's address, such as https://app.agent-protocol.reddi.tech");
  if (listingRaw.capabilities !== undefined && !isRecord(listingRaw.capabilities)) errors.push("listing.capabilities: must be an object");
  const listingCapabilities = isRecord(listingRaw.capabilities) ? listingRaw.capabilities : {};

  const agentRegistryRaw = file.solanaAgentRegistry === undefined ? {} : isRecord(file.solanaAgentRegistry) ? file.solanaAgentRegistry : undefined;
  if (!agentRegistryRaw) errors.push("solanaAgentRegistry: must be an object");
  const agentAsset = text(env.RAP_SOLANA_AGENT_ASSET) || text(agentRegistryRaw?.asset);
  if (agentAsset && !isAddress(agentAsset)) errors.push("solanaAgentRegistry.asset: must be a Solana address");
  const agentImage = text(agentRegistryRaw?.image);
  if (agentImage && serviceUrl(agentImage)?.protocol !== "https:") errors.push("solanaAgentRegistry.image: must be an https URL");
  const solanaAgentRegistry = { ...(agentAsset && isAddress(agentAsset) ? { asset: agentAsset } : {}), ...(agentImage ? { image: agentImage } : {}) };

  const sessionsRaw = file.sessions === undefined ? {} : isRecord(file.sessions) ? file.sessions : undefined;
  if (!sessionsRaw) errors.push("sessions: must be an object");
  // Off by default: turn on only for a provider that watches its session alerts.
  const sessionsEnabled = sessionsRaw?.enabled === true;
  if (sessionsRaw?.enabled !== undefined && typeof sessionsRaw.enabled !== "boolean") errors.push("sessions.enabled: must be true or false");
  // A buyer can leave a session unpaid by making its refund accounts unusable after it has been served
  // (closing them, re-owning them, or requiring memos), so sessions are not offered on mainnet yet.
  if (sessionsEnabled && network === "solana-mainnet-beta") errors.push("sessions.enabled: sessions are not offered on mainnet yet; leave this off");
  const idleSeconds = sessionsRaw?.idleSeconds === undefined ? 600 : Number(sessionsRaw.idleSeconds);
  if (!Number.isSafeInteger(idleSeconds) || idleSeconds < 30 || idleSeconds > 3_600) errors.push("sessions.idleSeconds: must be a whole number from 30 to 3600");

  const genesisHash = text(file.genesisHash) || undefined;
  if (file.lockBoundDelegations !== undefined && typeof file.lockBoundDelegations !== "boolean") errors.push("lockBoundDelegations: must be true or false");
  if (genesisHash && network === "solana-mainnet-beta") errors.push("genesisHash: cannot be set on mainnet");

  const rpcUrl = text(env.SOLANA_RPC_URL) || text(file.rpcUrl) || (network === "solana-devnet" ? DEFAULT_DEVNET_RPC_URL : "");
  if (!rpcUrl) errors.push("rpcUrl: on mainnet, set SOLANA_RPC_URL (or rpcUrl) to your RPC provider's endpoint");
  else {
    try {
      const url = new URL(rpcUrl);
      if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("protocol");
    } catch {
      errors.push("rpcUrl: must be an http(s) address");
    }
  }

  const portRaw = text(env.PORT) || (file.port === undefined ? "" : String(file.port));
  const port = portRaw ? Number(portRaw) : DEFAULT_PORT;
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) errors.push("port: must be between 1 and 65535");

  // Decision mode: one price an answer, counted as a fixed number of output tokens with input free.
  let decision: DecisionConfig | undefined;
  let price = { inputPerMillion: text(priceRaw.inputPerMillion), outputPerMillion: text(priceRaw.outputPerMillion), maxOutputTokens: priceRaw.maxOutputTokens };
  if (file.decision !== undefined) {
    if (file.media !== undefined) errors.push("decision: a provider sells media jobs or decisions, not both; run two providers");
    decision = parseDecisionConfig(file.decision, errors);
    const perDecision = text(priceRaw.perDecision);
    const decimals = directPaymentCurrency(currency)?.decimals ?? 6;
    const perMillion = perDecisionToOutputPerMillion(perDecision);
    if (!perMillion || (perDecision.split(".")[1] ?? "").length > decimals || !/[1-9]/.test(perDecision)) errors.push(`price.perDecision: a decision provider needs the price of one answer, a positive decimal with at most ${decimals} decimal places (for example "0.0002")`);
    else price = { inputPerMillion: "0", outputPerMillion: perMillion, maxOutputTokens: DECISION_TOKENS_PER_UNIT };
    for (const key of ["inputPerMillion", "outputPerMillion", "maxOutputTokens", "outputUnit"]) if (priceRaw[key] !== undefined) errors.push(`price.${key}: a decision provider is priced by price.perDecision alone`);
    if (!isRecord(file.budgets) || file.budgets.enabled !== true) errors.push("budgets.enabled: a decision provider is paid from Budgets only; turn budgets on");
    if (sessionsEnabled) errors.push("sessions.enabled: a decision provider is paid from Budgets only; leave sessions off");
    if (webSearch) errors.push("upstream.webSearch: a decision provider does not search the web");
  } else if (priceRaw.perDecision !== undefined) errors.push("price.perDecision: needs a decision block saying which answers the provider gives");

  let outputUnit: AdlOutputUnit | undefined = decision ? { unit: "decision", tokensPerUnit: String(DECISION_TOKENS_PER_UNIT) } : undefined;
  if (priceRaw.outputUnit !== undefined && file.decision === undefined) {
    const unitRaw = isRecord(priceRaw.outputUnit) ? priceRaw.outputUnit : {};
    const tokensPerUnit = Number(unitRaw.tokensPerUnit);
    if (!(ADL_V03_OUTPUT_UNITS as readonly unknown[]).includes(unitRaw.unit)) errors.push(`price.outputUnit.unit: must be one of ${ADL_V03_OUTPUT_UNITS.join(", ")}`);
    else if (!Number.isSafeInteger(tokensPerUnit) || tokensPerUnit < 1 || tokensPerUnit > 999_999_999) errors.push("price.outputUnit.tokensPerUnit: must be a whole number from 1 to 999999999");
    else outputUnit = { unit: unitRaw.unit as AdlOutputUnit["unit"], tokensPerUnit: String(tokensPerUnit) };
  }

  let terms: ProviderTerms | undefined;
  if (errors.length === 0 && sol) {
    const solPrice = { currency, inputPerMillion: price.inputPerMillion, outputPerMillion: price.outputPerMillion };
    const maxOutputTokens = price.maxOutputTokens === undefined ? DEFAULT_MAX_OUTPUT_TOKENS : Number(price.maxOutputTokens);
    try {
      if (tokenCostBaseUnits(solPrice, { inputTokens: 1_000_000, outputTokens: 1_000_000 }) <= 0n) throw new Error("a metered price must be above zero");
      if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens <= 0) throw new Error("maxOutputTokens must be a positive whole number");
      terms = { price: solPrice, programId: new PublicKey(programId), mint: null, tokenProgram: null, payee: new PublicKey(wallet), maxOutputTokens };
    } catch (error) {
      errors.push(`price: ${error instanceof Error ? error.message : "could not be read"}`);
    }
  } else if (errors.length === 0) {
    try {
      terms = providerMeteredTerms({
        currency,
        inputPerMillion: price.inputPerMillion,
        outputPerMillion: price.outputPerMillion,
        ...(price.maxOutputTokens === undefined ? {} : { maxOutputTokens: Number(price.maxOutputTokens) }),
        programId,
        mint,
        payee: wallet,
        ...(payoutAccount ? { payoutAccount } : {}),
      });
    } catch (error) {
      errors.push(`price: ${error instanceof Error ? error.message : "could not be read"}`);
    }
  }
  // Every search's tokens come out of the output limit, and an answer needs room after them.
  if (webSearch && terms && terms.maxOutputTokens < webSearch.maxUses * webSearch.outputTokensPerSearch + MIN_ANSWER_TOKENS) errors.push(`upstream.webSearch: price.maxOutputTokens must be at least maxUses x outputTokensPerSearch + ${MIN_ANSWER_TOKENS} (${webSearch.maxUses * webSearch.outputTokensPerSearch + MIN_ANSWER_TOKENS})`);
  const budgetsRaw = file.budgets === undefined ? {} : isRecord(file.budgets) ? file.budgets : undefined;
  if (!budgetsRaw) errors.push("budgets: must be an object");
  if (budgetsRaw?.enabled !== undefined && typeof budgetsRaw.enabled !== "boolean") errors.push("budgets.enabled: must be true or false");
  const maxReservesPerHour = budgetsRaw?.maxReservesPerHour === undefined ? 6 : Number(budgetsRaw.maxReservesPerHour);
  if (!Number.isSafeInteger(maxReservesPerHour) || maxReservesPerHour < 1 || maxReservesPerHour > 60) errors.push("budgets.maxReservesPerHour: must be a whole number from 1 to 60");
  const maxPriorityFeeLamports = budgetsRaw?.maxPriorityFeeLamports === undefined ? 600 : Number(budgetsRaw.maxPriorityFeeLamports);
  if (!Number.isSafeInteger(maxPriorityFeeLamports) || maxPriorityFeeLamports < 0 || maxPriorityFeeLamports > 100_000) errors.push("budgets.maxPriorityFeeLamports: must be a whole number from 0 to 100000");
  const maxFrontedRentText = budgetsRaw?.maxFrontedRent === undefined ? "0.05" : text(budgetsRaw.maxFrontedRent);
  const frontedRentOk = /^\d{1,3}(\.\d{1,9})?$/.test(maxFrontedRentText);
  const [rentWhole, rentFraction = ""] = maxFrontedRentText.split(".");
  const maxFrontedRentLamports = frontedRentOk ? BigInt(rentWhole) * 1_000_000_000n + BigInt((rentFraction + "0".repeat(9)).slice(0, 9)) : 0n;
  if (!frontedRentOk || maxFrontedRentLamports < 2_000_000n || maxFrontedRentLamports > 10_000_000_000n) errors.push("budgets.maxFrontedRent: must be an amount of SOL from 0.002 to 10");
  const maxPayerAccountsPerDay = budgetsRaw?.maxPayerAccountsPerDay === undefined ? 3 : Number(budgetsRaw.maxPayerAccountsPerDay);
  if (!Number.isSafeInteger(maxPayerAccountsPerDay) || maxPayerAccountsPerDay < 0 || maxPayerAccountsPerDay > 1_000) errors.push("budgets.maxPayerAccountsPerDay: must be a whole number from 0 to 1000");
  const minReservationText = budgetsRaw?.minReservation === undefined ? "0.10" : text(budgetsRaw.minReservation);
  if (!/^\d{1,9}(\.\d{1,9})?$/.test(minReservationText) || Number(minReservationText) <= 0) errors.push("budgets.minReservation: must be a positive decimal amount in the price currency");
  // A media job's calls each allow the whole job's worst case, so ten of them would ask a buyer for a large slice: two cover a job.
  const reserveCalls = budgetsRaw?.reserveCalls === undefined ? (file.media !== undefined ? 2 : 10) : Number(budgetsRaw.reserveCalls);
  if (!Number.isSafeInteger(reserveCalls) || reserveCalls < 1 || reserveCalls > 1_000) errors.push("budgets.reserveCalls: must be a whole number from 1 to 1000");
  const minOpenMinutes = budgetsRaw?.minOpenMinutes === undefined ? 60 : Number(budgetsRaw.minOpenMinutes);
  if (!Number.isSafeInteger(minOpenMinutes) || minOpenMinutes < 10 || minOpenMinutes > 10_080) errors.push("budgets.minOpenMinutes: must be a whole number from 10 to 10080");
  const judgesRaw = budgetsRaw?.acceptedJudges === undefined ? [] : budgetsRaw.acceptedJudges;
  const acceptedJudges: PublicKey[] = [];
  if (!Array.isArray(judgesRaw) || judgesRaw.length > 16) errors.push("budgets.acceptedJudges: must be a list of up to 16 addresses");
  else for (const judge of judgesRaw) {
    if (typeof judge === "string" && isAddress(judge.trim())) acceptedJudges.push(new PublicKey(judge.trim()));
    else errors.push(`budgets.acceptedJudges: ${String(judge)} is not an address`);
  }
  const corsRaw = file.cors === undefined ? {} : isRecord(file.cors) ? file.cors : undefined;
  if (!corsRaw) errors.push("cors: must be an object");
  const originsRaw = corsRaw?.allowOrigins === undefined ? [] : corsRaw.allowOrigins;
  const allowOrigins: string[] = [];
  if (!Array.isArray(originsRaw) || originsRaw.length > 16) errors.push("cors.allowOrigins: must be a list of up to 16 origins");
  else for (const raw of originsRaw) {
    const checked = corsOrigin(raw, network);
    if (typeof checked === "string") {
      if (!allowOrigins.includes(checked)) allowOrigins.push(checked);
    } else errors.push(`cors.allowOrigins: ${checked.error}`);
  }
  if (errors.length > 0 || !terms) return { ok: false, errors };
  const [whole, fraction = ""] = minReservationText.split(".");
  const budgetDecimals = directPaymentCurrency(terms.price.currency)?.decimals ?? 6;
  if (fraction.length > budgetDecimals) return { ok: false, errors: [`budgets.minReservation: ${terms.price.currency} has ${budgetDecimals} decimal places`] };
  const minReservationBaseUnits = BigInt(whole) * 10n ** BigInt(budgetDecimals) + BigInt((fraction + "0".repeat(budgetDecimals)).slice(0, budgetDecimals) || "0");

  const systemPrompt = text(file.systemPrompt) || undefined;
  const apiKey = text(env[apiKeyEnv]) || undefined;
  return {
    ok: true,
    config: {
      name,
      description,
      network,
      wallet,
      publicUrl,
      model,
      upstream: {
        provider: claude ? "anthropic" : "openai-compatible",
        ...(baseUrl ? { baseUrl } : {}),
        model: text(upstreamRaw.model) || model,
        ...(apiKey ? { apiKey } : {}),
        apiKeyEnv,
        mock,
        timeoutMs,
        ...(warmUp ? { warmUp } : {}),
        ...(effort ? { effort: effort as ClaudeEffort } : {}),
        ...(thinking ? { thinking: thinking as ClaudeThinking } : {}),
        ...(webSearch ? { webSearch } : {}),
      },
      terms,
      ...(outputUnit ? { outputUnit } : {}),
      ...(media ? { media } : {}),
      ...(decision ? { decision } : {}),
      paused: pausedCurrencies.includes(currency),
      pausedCurrencies,
      refundAccountsPerDay,
      capacity,
      ...(busyCheck ? { busyCheck } : {}),
      appUrl: appUrl ?? DEFAULT_APP_URL,
      listingCapabilities,
      solanaAgentRegistry,
      ...(systemPrompt ? { systemPrompt } : {}),
      rpcUrl,
      ...(genesisHash ? { genesisHash } : {}),
      lockBoundDelegations: file.lockBoundDelegations === true,
      ...(text(env.RAP_PROVIDER_KEYPAIR_PATH) || text(file.keypairPath) ? { keypairPath: text(env.RAP_PROVIDER_KEYPAIR_PATH) || text(file.keypairPath) } : {}),
      replayFile: text(file.replayFile) || DEFAULT_REPLAY_FILE,
      sessions: { enabled: sessionsEnabled, idleMs: idleSeconds * 1_000, file: text(sessionsRaw?.file) || DEFAULT_SESSION_FILE },
      budgets: { enabled: budgetsRaw?.enabled === true, minReservationBaseUnits, reserveCalls, acceptedJudges, minOpenSlots: BigInt(minOpenMinutes) * SLOTS_PER_MINUTE, file: text(budgetsRaw?.file) || DEFAULT_BUDGET_FILE, maxReservesPerHour, maxPriorityFeeLamports: BigInt(maxPriorityFeeLamports), maxFrontedRentLamports, maxPayerAccountsPerDay },
      cors: { allowOrigins },
      port,
    },
  };
}

/** A starting config for `rap-provider init`. Mock upstream, devnet, USDC. */
/** The Solana CLI's default keypair, which `init` points at until the operator names a dedicated provider key. */
export const SOLANA_CLI_DEFAULT_KEY = "~/.config/solana/id.json";

/** A starting config for `rap-provider init --media <kind>`: the mock adapter, devnet, USDC, Budgets on. */
export function exampleMediaConfig(wallet: string, kind: "speech" | "image" | "video"): ProviderConfigFile {
  const what = { speech: "Reads a script aloud.", image: "Makes images from a text prompt.", video: "Makes short video clips from a text prompt." }[kind];
  return {
    name: `My ${kind} provider`,
    description: `${what} Describe the model and what it is good at.`,
    network: "solana-devnet",
    wallet,
    publicUrl: `http://localhost:${DEFAULT_PORT}`,
    model: `my-${kind}-model`,
    price: { currency: "USDC", ...(kind === "image" ? { perImage: "0.015" } : { perSecond: kind === "speech" ? "0.02" : "0.10" }) },
    media: { kind, adapter: { type: "mock" }, limits: kind === "image" ? { maxCount: 4 } : { maxSeconds: kind === "speech" ? 60 : 5 }, results: { keepHours: 24 } },
    budgets: { enabled: true },
    keypairPath: SOLANA_CLI_DEFAULT_KEY,
  };
}

export function exampleConfig(wallet: string): ProviderConfigFile {
  return {
    name: "My provider",
    description: "Describe what this provider is good at.",
    network: "solana-devnet",
    wallet,
    publicUrl: `http://localhost:${DEFAULT_PORT}`,
    model: "openai/gpt-4o-mini",
    upstream: { baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "UPSTREAM_API_KEY", mock: true },
    price: { currency: "USDC", inputPerMillion: "0.15", outputPerMillion: "0.60", maxOutputTokens: 1000 },
    keypairPath: SOLANA_CLI_DEFAULT_KEY,
  };
}
