/**
 * Server only. Where the chat-app connector (#1378) keeps its connections:
 * one row per chat app connected to one Budget key. Devnet rows live in the
 * public schema through the service key; mainnet rows in `budget_mainnet`
 * through the mainnet app's own role, like the custody store
 * (`lib/budget/store.ts`). Migrations `20261211090000_mcp_connections.sql`
 * and `20261211091000_budget_mainnet_mcp_connections.sql`.
 *
 * A row holds token HASHES, never tokens, and the agent secret only sealed
 * under a token (`./crypto`).
 */

import { custodyStoreConfig, type BudgetNetwork, type CustodyStoreConfig } from "@/lib/budget/store";

export type ConnectionStatus = "pending" | "active" | "revoked";

export type ConnectionRecord = {
  /** 32 hex characters. */
  id: string;
  network: BudgetNetwork;
  /** The Budget key's record id (`budget_spenders.id`). */
  spenderId: string;
  /** The Budget's address. */
  budget: string;
  /** The name the chat app registered with, as shown on the connect page. */
  clientName: string;
  /** SHA-256 hex of the client id the code was issued to: only that client may use the connection's tokens. */
  clientIdHash: string;
  /** Where the code was sent: the token request must name the same. */
  redirectUri: string;
  status: ConnectionStatus;
  /** The most this connection may spend, in the Budget's base units. */
  capBase: string;
  /** What calls through this connection have been charged so far, in base units. */
  spentBase: string;
  /** While pending: the authorization code, its sealed secret, PKCE challenge and expiry. */
  code?: { hash: string; sealed: string; challenge: string; expiresAt: string };
  access?: { hash: string; sealed: string; expiresAt: string };
  refresh?: { hash: string; sealed: string };
  /** The refresh token this one replaced: presenting it again revokes the connection (token theft). */
  previousRefreshHash?: string;
  /** A paid call running through this connection: no second one starts until it ends or this time passes. */
  inFlight?: { requestHash: string; until: string };
  /** The last paid call's request hash and its result, sealed like the secret, for a repeat within 2 minutes (S6). */
  lastResult?: { requestHash: string; at: string; sealed: string };
  /** Per provider (payee): the slice's running cost and calls as of this connection's last call, from the verified receipt. */
  slices?: Record<string, { cost: string; calls: number }>;
  /** The last 10 calls through this connection, newest first. */
  calls?: { at: string; provider: string; charged: "true" | "false" | "unknown"; costBase: string }[];
  /** The connection ends at this time even if its Budget is still open. */
  expiresAt: string;
  revokedReason?: string;
  version: number;
  createdAt: string;
};

export type Write = { ok: true } | { ok: false; code: "conflict" | "store_unavailable" };

export interface ConnectorStore {
  create(record: ConnectionRecord): Promise<Write>;
  byId(id: string): Promise<ConnectionRecord | undefined>;
  byCodeHash(hash: string): Promise<ConnectionRecord | undefined>;
  byAccessHash(hash: string): Promise<ConnectionRecord | undefined>;
  /** The connection whose current OR previous refresh token has this hash. */
  byRefreshHash(hash: string): Promise<ConnectionRecord | undefined>;
  /** Connections of one Budget key that are not revoked. */
  liveForSpender(spenderId: string): Promise<ConnectionRecord[]>;
  /** Writes `next` if the stored version is `next.version - 1`. */
  update(next: ConnectionRecord): Promise<Write>;
}

const HEX32 = /^[0-9a-f]{32}$/;
const HEX64 = /^[0-9a-f]{64}$/;

/** In memory, for tests. */
export class MemoryConnectorStore implements ConnectorStore {
  readonly rows = new Map<string, ConnectionRecord>();
  async create(record: ConnectionRecord): Promise<Write> {
    if (this.rows.has(record.id)) return { ok: false, code: "conflict" };
    this.rows.set(record.id, structuredClone(record));
    return { ok: true };
  }
  private find(test: (r: ConnectionRecord) => boolean) {
    for (const r of this.rows.values()) if (test(r)) return structuredClone(r);
    return undefined;
  }
  async byId(id: string) {
    return this.find((r) => r.id === id);
  }
  async byCodeHash(hash: string) {
    return this.find((r) => r.code?.hash === hash);
  }
  async byAccessHash(hash: string) {
    return this.find((r) => r.access?.hash === hash);
  }
  async byRefreshHash(hash: string) {
    return this.find((r) => r.refresh?.hash === hash || r.previousRefreshHash === hash);
  }
  async liveForSpender(spenderId: string) {
    return [...this.rows.values()].filter((r) => r.spenderId === spenderId && r.status !== "revoked").map((r) => structuredClone(r));
  }
  async update(next: ConnectionRecord): Promise<Write> {
    const current = this.rows.get(next.id);
    if (!current || current.version !== next.version - 1) return { ok: false, code: "conflict" };
    this.rows.set(next.id, structuredClone(next));
    return { ok: true };
  }
}

type Row = {
  id: string;
  network: BudgetNetwork;
  spender_id: string;
  status: ConnectionStatus;
  code_hash: string | null;
  access_hash: string | null;
  refresh_hash: string | null;
  previous_refresh_hash: string | null;
  record: ConnectionRecord;
  version: number;
};

function toRow(r: ConnectionRecord): Row {
  return {
    id: r.id,
    network: r.network,
    spender_id: r.spenderId,
    status: r.status,
    code_hash: r.code?.hash ?? null,
    access_hash: r.access?.hash ?? null,
    refresh_hash: r.refresh?.hash ?? null,
    previous_refresh_hash: r.previousRefreshHash ?? null,
    record: r,
    version: r.version,
  };
}

type StoreResponse = { ok: boolean; status: number; json(): Promise<unknown> };
type FetchLike = (input: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<StoreResponse>;

/** The connections table through Supabase's REST API. */
export class SupabaseConnectorStore implements ConnectorStore {
  constructor(private readonly config: CustodyStoreConfig & { fetchImpl?: FetchLike }) {}

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    if ("serviceKey" in this.config) return { apikey: this.config.serviceKey, authorization: `Bearer ${this.config.serviceKey}`, "content-type": "application/json", ...extra };
    return { apikey: this.config.apiKey, authorization: `Bearer ${this.config.roleToken}`, "accept-profile": this.config.schema, "content-profile": this.config.schema, "content-type": "application/json", ...extra };
  }
  private call(path: string, init: { method: string; headers: Record<string, string>; body?: string }) {
    const doFetch = this.config.fetchImpl ?? (fetch as unknown as FetchLike);
    return doFetch(`${this.config.url}/rest/v1/${path}`, { ...init, signal: AbortSignal.timeout(5_000) });
  }
  private async one(filter: string): Promise<ConnectionRecord | undefined> {
    const response = await this.call(`mcp_connections?${filter}&select=record,version&limit=1`, { method: "GET", headers: this.headers() });
    if (!response.ok) throw new Error(`mcp connector store: ${response.status}`);
    const rows = (await response.json()) as { record: ConnectionRecord; version: number }[];
    return rows[0] ? { ...rows[0].record, version: rows[0].version } : undefined;
  }

  async create(record: ConnectionRecord): Promise<Write> {
    try {
      const response = await this.call("mcp_connections", { method: "POST", headers: this.headers({ prefer: "return=minimal" }), body: JSON.stringify(toRow(record)) });
      if (response.ok) return { ok: true };
      return { ok: false, code: response.status === 409 ? "conflict" : "store_unavailable" };
    } catch {
      return { ok: false, code: "store_unavailable" };
    }
  }
  async byId(id: string) {
    return HEX32.test(id) ? this.one(`id=eq.${id}`) : undefined;
  }
  async byCodeHash(hash: string) {
    return HEX64.test(hash) ? this.one(`code_hash=eq.${hash}`) : undefined;
  }
  async byAccessHash(hash: string) {
    return HEX64.test(hash) ? this.one(`access_hash=eq.${hash}`) : undefined;
  }
  async byRefreshHash(hash: string) {
    return HEX64.test(hash) ? this.one(`or=(refresh_hash.eq.${hash},previous_refresh_hash.eq.${hash})`) : undefined;
  }
  async liveForSpender(spenderId: string) {
    if (!HEX32.test(spenderId)) return [];
    const response = await this.call(`mcp_connections?spender_id=eq.${spenderId}&status=neq.revoked&select=record,version&order=created_at.asc&limit=100`, { method: "GET", headers: this.headers() });
    if (!response.ok) throw new Error(`mcp connector store: ${response.status}`);
    return ((await response.json()) as { record: ConnectionRecord; version: number }[]).map((r) => ({ ...r.record, version: r.version }));
  }
  async update(next: ConnectionRecord): Promise<Write> {
    if (!HEX32.test(next.id)) return { ok: false, code: "conflict" };
    try {
      const response = await this.call(`mcp_connections?id=eq.${next.id}&version=eq.${next.version - 1}`, {
        method: "PATCH",
        headers: this.headers({ prefer: "return=representation" }),
        body: JSON.stringify({ ...toRow(next), updated_at: new Date().toISOString() }),
      });
      if (!response.ok) return { ok: false, code: response.status === 409 ? "conflict" : "store_unavailable" };
      const rows = (await response.json()) as unknown[];
      return rows.length === 1 ? { ok: true } : { ok: false, code: "conflict" };
    } catch {
      return { ok: false, code: "store_unavailable" };
    }
  }
}

const configured = new Map<BudgetNetwork, ConnectorStore>();

/** The connector store of a network, with the same credentials as its custody store (the app's role on mainnet). */
export function connectorStore(env: Record<string, string | undefined>, network: BudgetNetwork): ConnectorStore | undefined {
  const existing = configured.get(network);
  if (existing) return existing;
  const read = custodyStoreConfig(env, network, ["budget_mainnet_app"]);
  if (!read.ok) return undefined;
  const store = new SupabaseConnectorStore(read.config);
  configured.set(network, store);
  return store;
}
