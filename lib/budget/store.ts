/**
 * Server only. Where the relay keeps what it holds for pooled Budgets
 * (audit round 4, R4-M3): one record per Budget it spends from,
 * the log of every approval, the alerts it sent, and the pause switch.
 * Mainnet records live in a schema of their own (`20261126150000_budget_mainnet_custody.sql`).
 * Devnet tables: `supabase/migrations/20261125090000_budget_custody.sql`, changed by
 * `20261125110000_budget_custody_kms.sql`, `20261125120000_budget_custody_round5.sql` and
 * `20261125130000_budget_custody_round5b.sql`.
 *
 * No key material is stored: the spender key is in Vercel KMS (`./kms`), and
 * a record holds only its public key.
 */

export type BudgetNetwork = "solana-devnet" | "solana-mainnet-beta";

/** The genesis hash of each network, to tell an RPC on the wrong cluster (audit round 5, S6-claude-06). */
export const GENESIS_HASH: Record<BudgetNetwork, string> = {
  "solana-devnet": "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  "solana-mainnet-beta": "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
};

/**
 * pending: the record exists and names its Budget, which the payer has not opened yet.
 * open: the Budget is open on chain; the relay may approve reserves.
 * frozen: something looked wrong; the relay approves nothing but the close.
 * closing: the relay closed it (or asked to); it approves nothing but the close.
 * closed: the Budget is closed on chain and every slice is settled.
 */
export type SpenderStatus = "pending" | "open" | "frozen" | "closing" | "closed";

/** What the watcher last saw of one slice, to tell a new reserve or post from an old one. */
export type SeenSlice = {
  payee: string;
  reserved: string;
  state: "open" | "posted" | "disputed" | "paid";
  finalAmount: string;
  postedSlot: string;
};

export type BudgetContact = {
  /** Where the payer wants alerts by email. */
  email?: string;
  /** An https URL that gets each alert as JSON. */
  webhook?: string;
  /**
   * The secret each webhook alert is signed with (HMAC-SHA256, header
   * `x-rap-signature: t=<unix seconds>,v1=<hex>` over `<t>.<body>`). Made when
   * the key is, and given to the payer once.
   */
  webhookSecret?: string;
};

export type SpenderRecord = {
  /** Random id, 32 hex characters. */
  id: string;
  /** The Budget's spender (base58): the SHA-256 of `spenderKey`, the same for every Budget opened under one KMS key. */
  spender: string;
  /** The KMS public key the Budget was opened with: 33-byte compressed P-256, hex. */
  spenderKey: string;
  /** The wallet that opens (and owns) the Budget. */
  payer: string;
  network: BudgetNetwork;
  status: SpenderStatus;
  /**
   * The Budget's address, named by the payer's signed authorization when the
   * record is made (audit round 5, R5-M1): one record per Budget. Absent only
   * on records made before round 5.
   */
  budget?: string;
  /** Once opened: the Budget's `created_slot`, as a decimal string. */
  createdSlot?: string;
  /** The Budget's mint, absent for SOL. */
  mint?: string;
  contact: BudgetContact;
  /**
   * Providers (base58 wallets) the payer expects this Budget to pay. Never
   * empty on a record made since round 5, and equal to the Budget's on-chain
   * allowlist: the relay signs no reserve for anyone else, the program refuses
   * anyone else, and the watcher tells the operator about a slice for anyone
   * else.
   */
  expectedPayees: string[];
  /** The most one reserve approval may name, in base units, as the payer signed it. */
  maxReserve?: string;
  /** The Budget's terms as the payer signed them (amounts and slots as decimal strings); activation holds the Budget on chain to them. */
  terms?: { site: string; programId: string; mint: string | null; tokenName: string; total: string; judge: string | null; openSlots: string; disputeSlots: string; judgeSlots: string; spenderMayWaive: boolean };
  /**
   * The payer's proof (audit round 5, R5-M1): an Ed25519 signature by the
   * payer's wallet over `relayAuthorizationMessage` of this record's network,
   * budget, providers, maximum and contact, made at `issuedAt` (unix seconds).
   */
  authorization?: { issuedAt: number; signature: string };
  /**
   * SHA-256 (hex) of the agent secret handed out once when the record was
   * made. Every reserve or waive approval must present the secret.
   */
  agentSecretSha256?: string;
  /**
   * The signer's call counter per provider (by payee wallet): the last call
   * number it signed for that provider. Each number is signed once.
   */
  calls?: Record<string, number>;
  /**
   * The relay's reserve bookkeeping per provider (by payee wallet): when it
   * last had a reserve approved, the slice on chain at that time, and how many
   * approvals in a row the provider left unused.
   */
  /**
   * The relay's reserve bookkeeping per provider (`./relay`). `handed` is
   * whether the last approval reached the provider as a reserve transaction;
   * only those count as strikes (audit 1079ce8 S7-claude-01). Missing on
   * records written before that rule: read as handed.
   */
  reserves?: Record<string, { approvedAt: number; reservedBefore: string; unlanded: number; handed?: boolean }>;
  /** When the operator was last told this record names a key KMS no longer signs with. */
  keyRotatedAlertAt?: string;
  /** The watcher's last view of the Budget's slices, by reservation address. */
  seen: Record<string, SeenSlice>;
  /** Why it was frozen, when it was. */
  frozenReason?: string;
  /** When the watcher last finished this record: the least recently watched go first. */
  watchedAt?: string;
  /** Payer alerts the watcher could not deliver: they are sent again every pass until one channel takes them. */
  undelivered?: { since: string; passes: number; operatorTold?: boolean };
  /** When the watcher first found the Budget account missing at the finalized commitment. */
  goneSince?: string;
  /** The last incident close tried on this Budget. */
  incident?: { reason: string; ok: boolean; at: string; signature?: string; error?: string };
  version: number;
  createdAt: string;
};

/**
 * One logged approval. `detail` says what it allowed (audit round 5,
 * S6-claude-05): the approval message itself (hex, public data), the amount
 * and payout account of a reserve or waive, its expiry and who asked.
 */
export type SpenderUse = {
  spenderId: string;
  /** `call`: one paid call's signature, counted apart from the approvals. */
  purpose: "reserve" | "waive" | "close" | "call";
  payee?: string;
  messageSha256: string;
  at: string;
  detail?: Record<string, string>;
  /** A close the incident step asked for: the only approval not counted, limited or paused (round 5b). */
  byOperator?: boolean;
};

/** An operator alert no channel took, kept to be sent again (round 5b). */
export type PendingOperatorAlert = { kind: string; subject: string; text: string; detail: Record<string, unknown>; spenderId?: string; firstAt: string; tries: number };

export type BudgetAlertRow = {
  spenderId?: string;
  audience: "payer" | "operator";
  kind: string;
  detail: Record<string, unknown>;
  delivered: Record<string, string>;
  at: string;
};

/** What `claimUse` decided. Only `ok` means the use was logged and may be signed. */
export type ClaimResult = "ok" | "unknown" | "closed" | "paused" | "not_open" | "overuse" | "payer_overuse" | "global_overuse" | "global_overuse_new" | "store_unavailable";

/**
 * How many approvals a claim may make in ten minutes: for one Budget, for all
 * of one payer's Budgets, and for every relay Budget on the network. Closes
 * the agent asks for count; the incident step's do not.
 */
export type UseLimits = { perBudget: number; perPayer: number; global: number };

/** The highest call number the signer gives one provider of one Budget. */
export const MAX_SIGNED_CALL_NUMBER = 1_000_000;

export type Write<T> = { ok: true; value: T } | { ok: false; code: "conflict" | "store_unavailable" };

/** The open-Budget caps (`./open-limits`): pending and open records on one network, in all and per payer. */
export type OpenBudgetCaps = { total: number; perPayer: number };

export type CreateRefusal = "store_unavailable" | "budget_taken" | "budgets_full" | "payer_budgets_full";

export interface BudgetCustodyStore {
  /**
   * Refuses (`budget_taken`) a record for a Budget another record already
   * names. With `caps`, counts the pending and open records on the record's
   * network and stores it in one atomic step (#1303 item 6), refusing
   * (`budgets_full`, `payer_budgets_full`) when it would pass a cap.
   */
  create(record: SpenderRecord, caps?: OpenBudgetCaps): Promise<{ ok: true } | { ok: false; code: CreateRefusal }>;
  byId(id: string): Promise<SpenderRecord | undefined>;
  byBudget(budget: string): Promise<SpenderRecord | undefined>;
  /** Every record in these statuses (no cap), oldest first. */
  withStatus(statuses: SpenderStatus[]): Promise<SpenderRecord[]>;
  /** Writes `next` only if the stored record is still at `next.version - 1`. */
  update(next: SpenderRecord): Promise<Write<SpenderRecord>>;
  /** Appends to the use log. A use that is not logged must not be signed. */
  logUse(use: SpenderUse): Promise<boolean>;
  /** How many uses of this key were logged at or after `since` (ISO time). */
  usesSince(spenderId: string, since: string): Promise<number>;
  /**
   * In one atomic step: checks the record exists and, unless the incident
   * step asks for a close, that nothing is paused, that a reserve or waive is
   * for an open record, and that the limits hold; then logs the use.
   */
  claimUse(use: SpenderUse, limits: UseLimits): Promise<ClaimResult>;
  /** Keeps an operator alert no channel took (the newest 50). */
  queueOperatorAlert(alert: PendingOperatorAlert): Promise<boolean>;
  /** Hands over every kept operator alert and empties the queue, in one step. */
  takeOperatorAlerts(): Promise<PendingOperatorAlert[]>;
  /**
   * When the watcher last finished a whole pass. With a network: that
   * network's own watcher (`apps/budget-watch`, one deployment per network),
   * kept apart so one network's passes cannot hide the other's stall.
   */
  watchedAt(network?: BudgetNetwork): Promise<string | undefined>;
  markWatched(at: string, network?: BudgetNetwork): Promise<boolean>;
  logAlert(alert: BudgetAlertRow): Promise<boolean>;
  paused(): Promise<{ paused: boolean; reason?: string }>;
  setPaused(paused: boolean, reason: string): Promise<boolean>;
  /**
   * Like `claimUse` for a paid call, and in the same step gives the call the
   * next number of this Budget record and provider, counted from the
   * append-only use log (RT-M2): a number is handed out once, and nothing the
   * app writes to the record can make it hand out one again.
   */
  claimCall(use: SpenderUse & { payee: string }, limits: UseLimits): Promise<{ result: ClaimResult | "exhausted"; sequence?: number }>;
  /** Appends to the hold log (`budget_signer_holds`), which nobody can edit or delete from. */
  addHold(hold: SignerHold): Promise<boolean>;
  /** Every hold row for all Budgets and for this record, oldest first. Throws when the log cannot be read, and `HoldLogOverflow` when it cannot be read whole. */
  holds(spenderId: string): Promise<SignerHold[]>;
}

/**
 * One row of the signer's hold log. Anyone with the store may add a `hold`
 * (a pause for all Budgets, or a freeze of one record); only a `release`
 * carrying the signer's MAC lifts one (`./holds`).
 */
/**
 * The most hold rows the signer reads for one record (all-Budget rows plus its
 * own), kept within the Supabase API's default row cap (1000) so one request
 * returns them all. The app may add rows, so past this the signer cannot know
 * it has seen every hold, and it treats the record as held (fail closed).
 */
export const HOLD_LOG_LIMIT = 1000;

/** Thrown by `holds()` when the log has more rows than it returned or than `HOLD_LOG_LIMIT`. */
export class HoldLogOverflow extends Error {
  constructor(readonly total: number | undefined, readonly read: number) {
    super(`budget_signer_holds: ${total ?? "unknown"} rows, ${read} read`);
  }
}

export type SignerHold = { scope: "all" | "spender"; spenderId?: string; kind: "hold" | "release"; reason: string; at: string; mac?: string };

/** For tests and local runs. One process only. */
export class MemoryBudgetCustodyStore implements BudgetCustodyStore {
  readonly records = new Map<string, SpenderRecord>();
  readonly uses: SpenderUse[] = [];
  readonly alerts: BudgetAlertRow[] = [];
  control: { paused: boolean; reason?: string; watchedAt?: string; ceilingAlertedAt?: string; callCeilingAlertedAt?: string } = { paused: false };
  operatorPending: PendingOperatorAlert[] = [];
  /** Tests set this to make the log refuse writes. */
  failLogs = false;

  async create(record: SpenderRecord, caps?: OpenBudgetCaps): Promise<{ ok: true } | { ok: false; code: CreateRefusal }> {
    if (this.failLogs) return { ok: false, code: "store_unavailable" };
    if (record.budget && [...this.records.values()].some((r) => r.budget === record.budget)) return { ok: false, code: "budget_taken" };
    // One process, and no await between the count and the write: atomic like the database function.
    if (caps) {
      const live = [...this.records.values()].filter((r) => r.network === record.network && (r.status === "pending" || r.status === "open"));
      if (caps.total < 1 || caps.perPayer < 1 || live.length >= caps.total) return { ok: false, code: "budgets_full" };
      if (live.filter((r) => r.payer === record.payer).length >= caps.perPayer) return { ok: false, code: "payer_budgets_full" };
    }
    this.records.set(record.id, structuredClone(record));
    return { ok: true as const };
  }
  async byId(id: string) {
    const r = this.records.get(id);
    return r ? structuredClone(r) : undefined;
  }
  async byBudget(budget: string) {
    for (const r of this.records.values()) if (r.budget === budget) return structuredClone(r);
    return undefined;
  }
  async withStatus(statuses: SpenderStatus[]) {
    return [...this.records.values()].filter((r) => statuses.includes(r.status)).map((r) => structuredClone(r));
  }
  async update(next: SpenderRecord): Promise<Write<SpenderRecord>> {
    const current = this.records.get(next.id);
    if (!current || current.version !== next.version - 1) return { ok: false, code: "conflict" };
    if (!/^0[23][0-9a-f]{64}$/.test(next.spenderKey)) throw new Error("a record names its compressed P-256 public key");
    this.records.set(next.id, structuredClone(next));
    return { ok: true, value: structuredClone(next) };
  }
  async logUse(use: SpenderUse) {
    if (this.failLogs) return false;
    this.uses.push({ ...use });
    return true;
  }
  async usesSince(spenderId: string, since: string) {
    return this.uses.filter((u) => u.spenderId === spenderId && u.at >= since).length;
  }
  /** Synchronous body, so atomic within the one process this store serves. `use.at` is the clock. */
  async claimUse(use: SpenderUse, limits: UseLimits): Promise<ClaimResult> {
    if (this.failLogs) return "store_unavailable";
    const record = this.records.get(use.spenderId);
    if (!record) return "unknown";
    if (use.byOperator && use.purpose !== "close") throw new Error("the operator path approves only a close");
    if (use.purpose === "close" && record.status === "closed") return "closed";
    if (!use.byOperator) {
      if (this.control.paused) return "paused";
      // A waive may also go to a closing record: a no-judge Budget's slices are released after close (20261127120000).
      if (use.purpose === "waive" ? record.status !== "open" && record.status !== "closing" : use.purpose !== "close" && record.status !== "open") return "not_open";
      const since = new Date(Date.parse(use.at) - 10 * 60 * 1000).toISOString();
      // Calls and approvals are counted apart, each against the limits passed with it.
      const isCall = use.purpose === "call";
      const counted = this.uses.filter((u) => !u.byOperator && u.at >= since && (u.purpose === "call") === isCall).map((u) => ({ u, r: this.records.get(u.spenderId) }));
      if (counted.filter(({ u }) => u.spenderId === use.spenderId).length >= limits.perBudget) return "overuse";
      if (counted.filter(({ r }) => r?.payer === record.payer && r?.network === record.network).length >= limits.perPayer) return "payer_overuse";
      if (counted.filter(({ r }) => r?.network === record.network).length >= limits.global) {
        // Calls and approvals each have their own alert marker, so one ceiling never silences the other.
        const marker = isCall ? "callCeilingAlertedAt" : "ceilingAlertedAt";
        const alerted = this.control[marker];
        if (!alerted || alerted < since) {
          this.control = { ...this.control, [marker]: use.at };
          return "global_overuse_new";
        }
        return "global_overuse";
      }
    }
    this.uses.push({ ...use });
    return "ok";
  }
  readonly networkWatchedAt = new Map<BudgetNetwork, string>();
  async watchedAt(network?: BudgetNetwork) {
    return network ? this.networkWatchedAt.get(network) : this.control.watchedAt;
  }
  async markWatched(at: string, network?: BudgetNetwork) {
    if (network) this.networkWatchedAt.set(network, at);
    else this.control = { ...this.control, watchedAt: at };
    return true;
  }
  async logAlert(alert: BudgetAlertRow) {
    if (this.failLogs) return false;
    this.alerts.push(structuredClone(alert));
    return true;
  }
  async paused() {
    return { paused: this.control.paused, ...(this.control.reason ? { reason: this.control.reason } : {}) };
  }
  async setPaused(paused: boolean, reason: string) {
    this.control = { ...this.control, paused, reason };
    return true;
  }
  readonly holdLog: SignerHold[] = [];
  async addHold(hold: SignerHold) {
    if (this.failLogs) return false;
    this.holdLog.push({ ...hold });
    return true;
  }
  async holds(spenderId: string) {
    const rows = this.holdLog.filter((h) => h.scope === "all" || h.spenderId === spenderId).map((h) => ({ ...h }));
    if (rows.length > HOLD_LOG_LIMIT) throw new HoldLogOverflow(rows.length, 0);
    return rows;
  }
  async claimCall(use: SpenderUse & { payee: string }, limits: UseLimits) {
    const last = Math.max(0, ...this.uses.filter((u) => u.spenderId === use.spenderId && u.purpose === "call" && u.payee === use.payee).map((u) => Number(u.detail?.sequence ?? 0)));
    if (last + 1 > MAX_SIGNED_CALL_NUMBER) return { result: "exhausted" as const };
    const sequence = last + 1;
    const result = await this.claimUse({ ...use, detail: { ...(use.detail ?? {}), sequence: String(sequence) } }, limits);
    return result === "ok" ? { result, sequence } : { result };
  }
  async queueOperatorAlert(alert: PendingOperatorAlert) {
    if (this.failLogs) return false;
    // One of each: the same alert queued again (the watcher repeats some every pass) is not kept twice.
    if (this.operatorPending.some((a) => a.kind === alert.kind && a.subject === alert.subject && (a.spenderId ?? "") === (alert.spenderId ?? ""))) return true;
    this.operatorPending = [...this.operatorPending, structuredClone(alert)].slice(-50);
    return true;
  }
  async takeOperatorAlerts() {
    const taken = this.operatorPending;
    this.operatorPending = [];
    return taken;
  }
}

import { supabaseOrigin } from "@/lib/supabase/config";

type StoreResponse = { ok: boolean; status: number; json(): Promise<unknown>; headers?: { get(name: string): string | null } };
type FetchLike = (input: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<StoreResponse>;

const HEX32 = /^[0-9a-f]{32}$/;
const PAGE = 500;
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

type Row = { id: string; spender: string; spender_key: string; payer: string; budget: string | null; network: BudgetNetwork; status: SpenderStatus; record: SpenderRecord; version: number };

function fromRow(row: Row): SpenderRecord {
  return { ...row.record, id: row.id, spender: row.spender, spenderKey: row.spender_key, payer: row.payer, network: row.network, status: row.status, version: row.version, ...(row.budget ? { budget: row.budget } : {}) };
}

function toRow(record: SpenderRecord) {
  return {
    id: record.id,
    spender: record.spender,
    spender_key: record.spenderKey,
    payer: record.payer,
    budget: record.budget ?? null,
    network: record.network,
    status: record.status,
    record,
    version: record.version,
    updated_at: new Date().toISOString(),
  };
}

/** The columns the mainnet watcher's role may update (`supabase/migrations/20261130090000_budget_mainnet_watch.sql`). */
function watcherColumns(row: ReturnType<typeof toRow>) {
  return { status: row.status, record: row.record, version: row.version, updated_at: row.updated_at };
}

/**
 * How the store reaches its tables. Devnet: the `public` schema with the
 * service role key. Mainnet (#1205): a schema of its own, as a database role
 * of its own (`role`), named by a token only the mainnet project holds; the
 * service role key has no rights there.
 */
export type CustodyStoreConfig =
  | { url: string; serviceKey: string; fetchImpl?: FetchLike }
  | { url: string; schema: string; apiKey: string; roleToken: string; fetchImpl?: FetchLike };

/** The custody tables through Supabase's REST API. */
export class SupabaseBudgetCustodyStore implements BudgetCustodyStore {
  /** The mainnet watcher's role may change only a record's status, body, version and time, so only those are sent. */
  private readonly watcherOnly: boolean;
  constructor(private readonly config: CustodyStoreConfig) {
    this.watcherOnly = "roleToken" in config && tokenRole(config.roleToken) === MAINNET_WATCH_ROLE;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    if ("serviceKey" in this.config) return { apikey: this.config.serviceKey, authorization: `Bearer ${this.config.serviceKey}`, "content-type": "application/json", ...extra };
    // Accept-Profile names the schema for reads, Content-Profile for writes and functions.
    return { apikey: this.config.apiKey, authorization: `Bearer ${this.config.roleToken}`, "accept-profile": this.config.schema, "content-profile": this.config.schema, "content-type": "application/json", ...extra };
  }
  private fetch(path: string, init: { method: string; headers: Record<string, string>; body?: string }) {
    return (this.config.fetchImpl ?? (fetch as unknown as FetchLike))(`${this.config.url}/rest/v1/${path}`, init);
  }
  private async insert(table: string, body: unknown): Promise<boolean> {
    try {
      const response = await this.fetch(table, { method: "POST", headers: this.headers({ prefer: "return=minimal" }), body: JSON.stringify(body) });
      return response.ok;
    } catch {
      return false;
    }
  }
  private async rows(filter: string): Promise<SpenderRecord[]> {
    const response = await this.fetch(`budget_spenders?${filter}&select=id,spender,spender_key,payer,budget,network,status,record,version`, { method: "GET", headers: this.headers() });
    if (!response.ok) throw new Error(`budget custody store: ${response.status}`);
    return ((await response.json()) as Row[]).map(fromRow);
  }

  async create(record: SpenderRecord, caps?: OpenBudgetCaps): Promise<{ ok: true } | { ok: false; code: CreateRefusal }> {
    if (caps) {
      // Counted and stored in one step under a lock per network (migration 20261201210000).
      try {
        const response = await this.fetch("rpc/budget_spender_create", { method: "POST", headers: this.headers(), body: JSON.stringify({ p_row: toRow(record), p_max_total: caps.total, p_max_payer: caps.perPayer }) });
        if (!response.ok) return { ok: false, code: "store_unavailable" };
        const answer = await response.json();
        if (answer === "ok") return { ok: true };
        const refused = (["budget_taken", "budgets_full", "payer_budgets_full"] as const).find((v) => v === answer);
        return { ok: false, code: refused ?? "store_unavailable" };
      } catch {
        return { ok: false, code: "store_unavailable" };
      }
    }
    try {
      const response = await this.fetch("budget_spenders", { method: "POST", headers: this.headers({ prefer: "return=minimal" }), body: JSON.stringify(toRow(record)) });
      if (response.ok) return { ok: true as const };
      // 409: the unique `budget` column already names this Budget.
      return { ok: false as const, code: response.status === 409 ? ("budget_taken" as const) : ("store_unavailable" as const) };
    } catch {
      return { ok: false as const, code: "store_unavailable" as const };
    }
  }
  async byId(id: string) {
    return HEX32.test(id) ? (await this.rows(`id=eq.${id}&limit=1`))[0] : undefined;
  }
  async byBudget(budget: string) {
    return BASE58.test(budget) ? (await this.rows(`budget=eq.${budget}&limit=1`))[0] : undefined;
  }
  async withStatus(statuses: SpenderStatus[]) {
    const all: SpenderRecord[] = [];
    for (let offset = 0; ; offset += PAGE) {
      const page = await this.rows(`status=in.(${statuses.join(",")})&order=created_at.asc,id.asc&limit=${PAGE}&offset=${offset}`);
      all.push(...page);
      if (page.length < PAGE) return all;
    }
  }
  async update(next: SpenderRecord): Promise<Write<SpenderRecord>> {
    if (!HEX32.test(next.id)) return { ok: false, code: "conflict" };
    try {
      const response = await this.fetch(`budget_spenders?id=eq.${next.id}&version=eq.${next.version - 1}`, {
        method: "PATCH",
        headers: this.headers({ prefer: "return=representation" }),
        body: JSON.stringify(this.watcherOnly ? watcherColumns(toRow(next)) : toRow(next)),
      });
      if (!response.ok) return { ok: false, code: "store_unavailable" };
      const rows = (await response.json()) as Row[];
      return rows.length === 1 ? { ok: true, value: next } : { ok: false, code: "conflict" };
    } catch {
      return { ok: false, code: "store_unavailable" };
    }
  }
  async logUse(use: SpenderUse) {
    return this.insert("budget_spender_uses", { spender_id: use.spenderId, purpose: use.purpose, payee: use.payee ?? null, message_sha256: use.messageSha256, detail: use.detail ?? {}, by_operator: use.byOperator === true, at: use.at });
  }
  async usesSince(spenderId: string, since: string) {
    if (!HEX32.test(spenderId)) return 0;
    // Counted by reading at most 1,000 ids: far above any limit the relay sets.
    const response = await this.fetch(`budget_spender_uses?spender_id=eq.${spenderId}&at=gte.${encodeURIComponent(since)}&select=id&limit=1000`, { method: "GET", headers: this.headers() });
    if (!response.ok) throw new Error(`budget custody store: ${response.status}`);
    return ((await response.json()) as unknown[]).length;
  }
  async claimUse(use: SpenderUse, limits: UseLimits): Promise<ClaimResult> {
    if (!HEX32.test(use.spenderId)) return "unknown";
    try {
      const response = await this.fetch("rpc/budget_spender_use", {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({
          p_spender_id: use.spenderId,
          p_purpose: use.purpose,
          p_payee: use.payee ?? null,
          p_message_sha256: use.messageSha256,
          p_detail: use.detail ?? {},
          p_by_operator: use.byOperator === true,
          p_max_uses: limits.perBudget,
          p_max_payer: limits.perPayer,
          p_max_global: limits.global,
        }),
      });
      if (!response.ok) return "store_unavailable";
      const answer = await response.json();
      return (["ok", "unknown", "closed", "paused", "not_open", "overuse", "payer_overuse", "global_overuse", "global_overuse_new"] as const).find((v) => v === answer) ?? "store_unavailable";
    } catch {
      return "store_unavailable";
    }
  }
  async watchedAt(network?: BudgetNetwork) {
    const path = network ? `budget_watch_passes?network=eq.${network}&select=watched_at` : "budget_controls?id=eq.1&select=watched_at";
    const response = await this.fetch(path, { method: "GET", headers: this.headers() });
    if (!response.ok) throw new Error(`budget custody store: ${response.status}`);
    return ((await response.json()) as { watched_at: string | null }[])[0]?.watched_at ?? undefined;
  }
  async markWatched(at: string, network?: BudgetNetwork) {
    try {
      // The per-network rows exist from the migration, so a PATCH that matches no row is a failure, not a silent no-op.
      const path = network ? `budget_watch_passes?network=eq.${network}` : "budget_controls?id=eq.1";
      const response = await this.fetch(path, { method: "PATCH", headers: this.headers({ prefer: "return=representation" }), body: JSON.stringify({ watched_at: at }) });
      if (!response.ok) return false;
      const rows = await response.json().catch(() => []);
      return Array.isArray(rows) && rows.length === 1;
    } catch {
      return false;
    }
  }
  async logAlert(alert: BudgetAlertRow) {
    return this.insert("budget_alerts", { spender_id: alert.spenderId ?? null, audience: alert.audience, kind: alert.kind, detail: alert.detail, delivered: alert.delivered, at: alert.at });
  }
  async paused() {
    const response = await this.fetch("budget_controls?id=eq.1&select=paused,reason", { method: "GET", headers: this.headers() });
    if (!response.ok) throw new Error(`budget custody store: ${response.status}`);
    const row = ((await response.json()) as { paused: boolean; reason: string | null }[])[0];
    // No row means the table is missing or emptied: treat that as paused.
    if (!row) return { paused: true, reason: "budget_controls has no row" };
    return { paused: row.paused, ...(row.reason ? { reason: row.reason } : {}) };
  }
  async claimCall(use: SpenderUse & { payee: string }, limits: UseLimits) {
    try {
      const response = await this.fetch("rpc/budget_spender_call", {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({ p_spender_id: use.spenderId, p_payee: use.payee, p_message_sha256: use.messageSha256, p_detail: use.detail ?? {}, p_max_uses: limits.perBudget, p_max_payer: limits.perPayer, p_max_global: limits.global }),
      });
      if (!response.ok) return { result: "store_unavailable" as const };
      const answer = await response.json();
      const numbered = typeof answer === "string" ? /^ok:(\d{1,7})$/.exec(answer) : null;
      if (numbered) return { result: "ok" as const, sequence: Number(numbered[1]) };
      const result = (["unknown", "closed", "paused", "not_open", "overuse", "payer_overuse", "global_overuse", "global_overuse_new", "exhausted"] as const).find((v) => v === answer);
      return { result: result ?? ("store_unavailable" as const) };
    } catch {
      return { result: "store_unavailable" as const };
    }
  }
  async addHold(hold: SignerHold) {
    // The row's id and time are the database's own: the app cannot place a row elsewhere in the log.
    return this.insert("budget_signer_holds", { scope: hold.scope, spender_id: hold.spenderId ?? null, kind: hold.kind, reason: hold.reason, mac: hold.mac ?? null });
  }
  async holds(spenderId: string) {
    const filter = /^[0-9a-f]{32}$/.test(spenderId) ? `or=(scope.eq.all,spender_id.eq.${spenderId})` : "scope=eq.all";
    // The API may return fewer rows than asked (its max-rows cap), so the total comes from Content-Range and must match.
    const response = await this.fetch(`budget_signer_holds?${filter}&select=scope,spender_id,kind,reason,at,mac&order=id.asc&limit=${HOLD_LOG_LIMIT}`, { method: "GET", headers: this.headers({ prefer: "count=exact" }) });
    if (!response.ok && response.status !== 206) throw new Error(`budget custody store: ${response.status}`);
    const rows = (await response.json()) as { scope: "all" | "spender"; spender_id: string | null; kind: "hold" | "release"; reason: string; at: string; mac: string | null }[];
    if (!Array.isArray(rows)) throw new Error("budget custody store: unreadable hold log");
    const range = response.headers?.get("content-range") ?? "";
    const total = /\/(\d+)$/.test(range) ? Number(range.split("/")[1]) : undefined;
    if (total === undefined || total !== rows.length || total > HOLD_LOG_LIMIT) throw new HoldLogOverflow(total, rows.length);
    return rows.map((row) => ({ scope: row.scope, ...(row.spender_id ? { spenderId: row.spender_id } : {}), kind: row.kind, reason: row.reason, at: row.at, ...(row.mac ? { mac: row.mac } : {}) }));
  }
  async setPaused(paused: boolean, reason: string) {
    try {
      const response = await this.fetch("budget_controls?id=eq.1", { method: "PATCH", headers: this.headers({ prefer: "return=minimal" }), body: JSON.stringify({ paused, reason, at: new Date().toISOString() }) });
      return response.ok;
    } catch {
      return false;
    }
  }
  async queueOperatorAlert(alert: PendingOperatorAlert) {
    try {
      const response = await this.fetch("rpc/budget_operator_alert_queue", { method: "POST", headers: this.headers(), body: JSON.stringify({ p_alert: alert }) });
      return response.ok && (await response.json()) === true;
    } catch {
      return false;
    }
  }
  async takeOperatorAlerts() {
    const response = await this.fetch("rpc/budget_operator_alert_take", { method: "POST", headers: this.headers(), body: "{}" });
    if (!response.ok) throw new Error(`budget custody store: ${response.status}`);
    const taken = await response.json();
    return Array.isArray(taken) ? (taken as PendingOperatorAlert[]) : [];
  }
}

/** The schema that holds mainnet Budget records (`supabase/migrations/20261126150000_budget_mainnet_custody.sql`). */
export const MAINNET_CUSTODY_SCHEMA = "budget_mainnet";
/** The database roles that may reach it: the mainnet signer's and the mainnet app's. */
export const MAINNET_CUSTODY_ROLES = ["budget_mainnet_signer", "budget_mainnet_app"] as const;
/** The mainnet watcher project's own role (`apps/budget-watch`): only `watcherStoreConfig` in `watch-service.ts` asks for it. */
export const MAINNET_WATCH_ROLE = "budget_mainnet_watch";

/** The `role` a token names, read without checking its signature (the database checks that). */
export function tokenRole(token: string): string | undefined {
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  try {
    const claims: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    const role = claims && typeof claims === "object" ? (claims as Record<string, unknown>).role : undefined;
    return typeof role === "string" ? role : undefined;
  } catch {
    return undefined;
  }
}

/**
 * How this deployment's environment says to reach the custody tables, or why
 * it cannot.
 *
 * - Devnet: `NEXT_PUBLIC_SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`.
 * - Mainnet: `BUDGET_CUSTODY_SCHEMA=budget_mainnet`, `BUDGET_CUSTODY_ROLE_TOKEN`
 *   (a token for one of `roles`: `budget_mainnet_signer` or
 *   `budget_mainnet_app` unless the caller names others) and the
 *   public `NEXT_PUBLIC_SUPABASE_ANON_KEY`. The service role key is never
 *   used for mainnet, even when it is set: a deployment holding only devnet
 *   credentials gets no mainnet store.
 */
export function custodyStoreConfig(
  env: Record<string, string | undefined>,
  network: BudgetNetwork,
  roles: readonly string[] = MAINNET_CUSTODY_ROLES,
): { ok: true; config: CustodyStoreConfig } | { ok: false; problem: string } {
  const url = supabaseOrigin(env.NEXT_PUBLIC_SUPABASE_URL);
  if (!url) return { ok: false, problem: "NEXT_PUBLIC_SUPABASE_URL is not set" };
  const schema = env.BUDGET_CUSTODY_SCHEMA?.trim();
  if (network === "solana-devnet") {
    if (schema) return { ok: false, problem: "BUDGET_CUSTODY_SCHEMA is for the mainnet store; a devnet deployment must not set it" };
    const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY?.trim();
    return serviceKey ? { ok: true, config: { url, serviceKey } } : { ok: false, problem: "SUPABASE_SERVICE_ROLE_KEY is not set" };
  }
  if (schema !== MAINNET_CUSTODY_SCHEMA) return { ok: false, problem: `BUDGET_CUSTODY_SCHEMA must be ${MAINNET_CUSTODY_SCHEMA} for mainnet Budgets` };
  const roleToken = env.BUDGET_CUSTODY_ROLE_TOKEN?.trim();
  const apiKey = env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  if (!roleToken) return { ok: false, problem: "BUDGET_CUSTODY_ROLE_TOKEN is not set" };
  if (!apiKey) return { ok: false, problem: "NEXT_PUBLIC_SUPABASE_ANON_KEY is not set" };
  const role = tokenRole(roleToken);
  if (!role || !roles.includes(role)) {
    return { ok: false, problem: `BUDGET_CUSTODY_ROLE_TOKEN must be a token for ${roles.join(" or ")}` };
  }
  return { ok: true, config: { url, schema, apiKey, roleToken } };
}

const configured = new Map<BudgetNetwork, BudgetCustodyStore>();

/**
 * The server's store for one network, or undefined when its settings are
 * missing or wrong (Budget relay routes then refuse). `network` defaults to
 * devnet, as before mainnet Budgets; a mainnet deployment names its network.
 */
export function budgetCustodyStore(env: Record<string, string | undefined> = process.env, network: BudgetNetwork = "solana-devnet"): BudgetCustodyStore | undefined {
  const existing = configured.get(network);
  if (existing) return existing;
  const read = custodyStoreConfig(env, network);
  if (!read.ok) return undefined;
  const store = new SupabaseBudgetCustodyStore(read.config);
  configured.set(network, store);
  return store;
}
