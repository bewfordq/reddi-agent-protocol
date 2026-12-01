import { PublicKey } from "@solana/web3.js";
import type { AlertSender } from "@/lib/budget/alerts";
import { GENESIS_HASH, MemoryBudgetCustodyStore, SupabaseBudgetCustodyStore, type SpenderRecord } from "@/lib/budget/store";
import type { BudgetChainReader } from "@/lib/budget/watch";
import { WATCH_ALERT_PROMISE_MS, handleWatchCron, handleWatchHealth, watcherNetwork, watcherProblem, watcherStoreConfig, type WatcherContext } from "@/lib/budget/watch-service";
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore the Worker is plain JavaScript
import worker from "@/ops/budget-watch-worker/worker.js";

const PROGRAM = new PublicKey("DcfW3CxtZ6GnDU9xgA3sB7X4iFSvKRneYJ2Kvgdj5Ucu");
const NOW = Date.parse("2026-11-27T00:00:00Z");
const SECRET = "s".repeat(40);
const ENV = { BUDGET_WATCH_CRON_SECRET: SECRET, RESEND_API_KEY: "re_x", BUDGET_ALERT_FROM: "RAP <alerts@example.com>", BUDGET_OPS_EMAIL: "ops@example.com" };

function ctx(over: Partial<WatcherContext> = {}, genesis = GENESIS_HASH["solana-mainnet-beta"]): WatcherContext & { store: MemoryBudgetCustodyStore; sent: string[] } {
  const sent: string[] = [];
  const sender: AlertSender = { email: async (to) => (sent.push(to), "sent"), webhook: async () => "sent" };
  const chain: BudgetChainReader = { readAccount: async () => null, reservations: async () => [], slot: async () => BigInt(1000), genesisHash: async () => genesis };
  return { network: "solana-mainnet-beta", programId: PROGRAM, chain, store: new MemoryBudgetCustodyStore(), sender, origin: "https://app.example.com", env: ENV, nowMs: NOW, sent, ...over } as never;
}
const call = (c: WatcherContext, auth = `Bearer ${SECRET}`) => handleWatchCron(new Request("https://watch.example.com/api/cron/watch", { headers: { authorization: auth } }), c);

describe("Budget watcher as its own deployment (#1208)", () => {
  it("reads its network from its own setting and refuses anything else", () => {
    expect(watcherNetwork({})).toBe("solana-devnet");
    expect(watcherNetwork({ BUDGET_WATCH_NETWORK: "solana-mainnet-beta" })).toBe("solana-mainnet-beta");
    expect(watcherNetwork({ BUDGET_WATCH_NETWORK: "mainnet" })).toBeUndefined();
  });

  it("names the missing setting, never a value", () => {
    expect(watcherProblem(ctx())).toBeUndefined();
    expect(watcherProblem(ctx({ programId: undefined }))).toMatch(/BUDGET_WATCH_PROGRAM_ID/);
    expect(watcherProblem(ctx({ chain: undefined }))).toMatch(/BUDGET_WATCH_RPC_URL/);
    expect(watcherProblem(ctx({ env: { ...ENV, RESEND_API_KEY: "" } }))).toMatch(/RESEND_API_KEY/);
    expect(watcherProblem(ctx({ env: { ...ENV, BUDGET_OPS_EMAIL: "" } }))).toMatch(/BUDGET_OPS_EMAIL/);
    expect(watcherProblem(ctx({ env: { ...ENV, RESEND_API_KEY: "" } }))).not.toContain("re_x");
  });

  it("runs only with its own cron secret", async () => {
    expect((await call(ctx({ env: { ...ENV, BUDGET_WATCH_CRON_SECRET: "" } }))).status).toBe(503);
    expect((await call(ctx(), "Bearer wrong")).status).toBe(401);
    expect((await call(ctx(), "")).status).toBe(401);
  });

  it("refuses to watch when it is not fully set up or its RPC is on another cluster", async () => {
    const unset = await call(ctx({ env: { ...ENV, RESEND_API_KEY: "" } }));
    expect(unset.status).toBe(503);
    expect(await unset.json()).toMatchObject({ ok: false, code: "not_configured" });
    const devnetRpc = ctx({}, GENESIS_HASH["solana-devnet"]);
    const wrong = await call(devnetRpc);
    expect(wrong.status).toBe(503);
    expect(await wrong.json()).toMatchObject({ ok: false, code: "wrong_cluster" });
    expect(await devnetRpc.store.watchedAt("solana-mainnet-beta")).toBeUndefined();
    const down = await call(ctx({ chain: { ...ctx().chain!, genesisHash: async () => Promise.reject(new Error("down")) } }));
    expect(await down.json()).toMatchObject({ ok: false, code: "rpc_unavailable" });
  });

  it("a complete pass marks only its own network's time", async () => {
    const c = ctx();
    const res = await call(c);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, network: "solana-mainnet-beta", complete: true, budgets: 0 });
    expect(await c.store.watchedAt("solana-mainnet-beta")).toBe(new Date(NOW).toISOString());
    expect(await c.store.watchedAt("solana-devnet")).toBeUndefined();
    expect(await c.store.watchedAt()).toBeUndefined();
  });

  it("watches only its own network's Budgets", async () => {
    const c = ctx();
    const devnetRecord = { id: "a".repeat(32), network: "solana-devnet", status: "open", budget: "CcSH3XrYivZhbeGnEWx498dWa6A4fUNPwEsUyJotBWCy", version: 1 } as unknown as SpenderRecord;
    c.store.records.set(devnetRecord.id, devnetRecord);
    const res = await call(c);
    // The devnet record is neither watched nor reported as on the wrong cluster.
    expect(await res.json()).toMatchObject({ ok: true, budgets: 0, errors: 0 });
    expect(c.sent).toEqual([]);
  });

  it("RAP-MB6-S2: health is green inside the promise and red once the watcher has stopped", async () => {
    const c = ctx();
    const never = await handleWatchHealth(c);
    expect(never.status).toBe(503);
    expect(await never.json()).toMatchObject({ ok: false, lastCompletePassAgeSeconds: null, promiseSeconds: 600 });
    await c.store.markWatched(new Date(NOW - WATCH_ALERT_PROMISE_MS).toISOString(), "solana-mainnet-beta");
    expect((await handleWatchHealth(c)).status).toBe(200);
    await c.store.markWatched(new Date(NOW - 15 * 60_000).toISOString(), "solana-mainnet-beta");
    const late = await handleWatchHealth(c);
    expect(late.status).toBe(503);
    expect(await late.json()).toMatchObject({ ok: false, lastCompletePassAgeSeconds: 900 });
    // The other network's fresh pass does not make this one look healthy.
    await c.store.markWatched(new Date(NOW).toISOString(), "solana-devnet");
    expect((await handleWatchHealth(c)).status).toBe(503);
    const noStore = await handleWatchHealth(ctx({ store: undefined }));
    expect(await noStore.json()).toMatchObject({ ok: false, problem: expect.stringMatching(/SUPABASE/) });
  });

  it("the Supabase store keeps a time per network and fails when the network has no row", async () => {
    const calls: { path: string; method: string; body?: string }[] = [];
    let patched: unknown[] = [{ network: "solana-mainnet-beta" }];
    const fetchImpl = async (url: string, init: { method: string; body?: string }) => {
      calls.push({ path: url.split("/rest/v1/")[1], method: init.method, body: init.body });
      const body = init.method === "PATCH" ? patched : [{ watched_at: "2026-11-27T00:00:00.000Z" }];
      return { ok: true, status: 200, json: async () => body } as never;
    };
    const store = new SupabaseBudgetCustodyStore({ url: "https://x.supabase.co", serviceKey: "k", fetchImpl: fetchImpl as never });
    expect(await store.watchedAt("solana-mainnet-beta")).toBe("2026-11-27T00:00:00.000Z");
    expect(calls[0].path).toBe("budget_watch_passes?network=eq.solana-mainnet-beta&select=watched_at");
    expect(await store.markWatched("2026-11-27T00:05:00.000Z", "solana-mainnet-beta")).toBe(true);
    expect(calls[1]).toMatchObject({ path: "budget_watch_passes?network=eq.solana-mainnet-beta", method: "PATCH" });
    patched = [];
    expect(await store.markWatched("2026-11-27T00:10:00.000Z", "solana-mainnet-beta")).toBe(false);
    patched = [{ id: 1 }];
    expect(await store.markWatched("2026-11-27T00:10:00.000Z")).toBe(true);
    expect(calls.at(-1)!.path).toBe("budget_controls?id=eq.1");
  });
});

// Security round at 934d6d0 (S5-934-01, S6-01, S7-A-02): the mainnet watcher read devnet's store.
describe("the mainnet watcher reads the mainnet custody schema as its own role", () => {
  const roleToken = (role: string) => `${Buffer.from(JSON.stringify({ alg: "ES256" })).toString("base64url")}.${Buffer.from(JSON.stringify({ role })).toString("base64url")}.sig`;
  const BASE = {
    ...ENV,
    BUDGET_WATCH_NETWORK: "solana-mainnet-beta",
    BUDGET_WATCH_PROGRAM_ID: PROGRAM.toBase58(),
    BUDGET_WATCH_RPC_URL: "https://rpc.example.com",
    NEXT_PUBLIC_SUPABASE_URL: "https://project.supabase.co",
  };
  const MAINNET = { ...BASE, BUDGET_CUSTODY_SCHEMA: "budget_mainnet", BUDGET_CUSTODY_ROLE_TOKEN: roleToken("budget_mainnet_watch"), NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon" };
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  // The context is cached per module, as in a deployment: each case loads its own.
  function freshContext(env: Record<string, string>): WatcherContext {
    let made: WatcherContext | undefined;
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      made = require("@/lib/budget/watch-service").watcherContext(env);
    });
    return made!;
  }
  function recordCalls() {
    const seen: { url: string; method: string; headers: Record<string, string>; body?: string }[] = [];
    global.fetch = (async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
      seen.push({ url: String(url), method: init.method, headers: init.headers, body: init.body });
      return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    return seen;
  }

  it("gets a store from the mainnet settings, and every request names budget_mainnet and the watcher's token", async () => {
    const seen = recordCalls();
    const c = freshContext(MAINNET);
    expect(c.store).toBeDefined();
    expect(watcherProblem(c)).toBeUndefined();
    await c.store!.withStatus(["open", "frozen", "closing"]);
    await c.store!.watchedAt("solana-mainnet-beta");
    expect(seen.length).toBe(2);
    for (const call of seen) {
      expect(call.headers["accept-profile"]).toBe("budget_mainnet");
      expect(call.headers.authorization).toBe(`Bearer ${MAINNET.BUDGET_CUSTODY_ROLE_TOKEN}`);
      expect(call.headers.apikey).toBe("anon");
    }
    expect(seen[1].url).toContain("budget_watch_passes?network=eq.solana-mainnet-beta");
  });

  it("never reads mainnet records from the devnet public tables with the service role key", async () => {
    const seen = recordCalls();
    const documentedBefore = freshContext({ ...BASE, SUPABASE_SERVICE_ROLE_KEY: "service-role-key" });
    expect(documentedBefore.store).toBeUndefined();
    expect(watcherProblem(documentedBefore)).toMatch(/BUDGET_CUSTODY_SCHEMA|SUPABASE_SERVICE_ROLE_KEY/);
    // Even next to the right mainnet settings, the service role key is refused outright.
    const both = freshContext({ ...MAINNET, SUPABASE_SERVICE_ROLE_KEY: "service-role-key" });
    expect(both.store).toBeUndefined();
    expect(watcherProblem(both)).toMatch(/SUPABASE_SERVICE_ROLE_KEY must not be set/);
    expect(watcherProblem(both)).not.toContain("service-role-key");
    const health = await handleWatchHealth(both);
    expect(health.status).toBe(503);
    const pass = await handleWatchCron(new Request("https://watch.example.com/api/cron/watch", { headers: { authorization: `Bearer ${SECRET}` } }), both);
    expect(pass.status).toBe(503);
    expect(await pass.json()).toMatchObject({ ok: false, code: "not_configured" });
    expect(seen).toEqual([]);
  });

  it("refuses another project's role token, and a devnet watcher refuses the mainnet settings", () => {
    for (const role of ["budget_mainnet_app", "budget_mainnet_signer", "budget_mainnet_judge", "service_role"]) {
      const read = watcherStoreConfig({ ...MAINNET, BUDGET_CUSTODY_ROLE_TOKEN: roleToken(role) }, "solana-mainnet-beta");
      expect(read).toEqual({ ok: false, problem: "BUDGET_CUSTODY_ROLE_TOKEN must be a token for budget_mainnet_watch" });
    }
    expect(freshContext({ ...MAINNET, BUDGET_CUSTODY_ROLE_TOKEN: roleToken("budget_mainnet_app") }).store).toBeUndefined();
    expect(watcherStoreConfig({ ...MAINNET, BUDGET_CUSTODY_SCHEMA: "public" }, "solana-mainnet-beta").ok).toBe(false);
    expect(watcherStoreConfig(MAINNET, "solana-devnet").ok).toBe(false);
    // Devnet is as before: the public tables with the service role key.
    const devnet = watcherStoreConfig({ NEXT_PUBLIC_SUPABASE_URL: BASE.NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: "k" }, "solana-devnet");
    expect(devnet).toEqual({ ok: true, config: { url: "https://project.supabase.co", serviceKey: "k" } });
  });

  it("as the watcher's role, a record update sends only the columns that role may change", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl = async (_url: string, init: { method: string; body?: string }) => {
      if (init.body) bodies.push(JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => [{}] } as never;
    };
    const record = { id: "a".repeat(32), spender: "S", spenderKey: "02" + "0".repeat(64), payer: "P", budget: "B", network: "solana-mainnet-beta", status: "open", version: 2 } as unknown as SpenderRecord;
    const watcher = new SupabaseBudgetCustodyStore({ url: "https://x.supabase.co", schema: "budget_mainnet", apiKey: "anon", roleToken: roleToken("budget_mainnet_watch"), fetchImpl: fetchImpl as never });
    expect((await watcher.update(record)).ok).toBe(true);
    expect(Object.keys(bodies[0]).sort()).toEqual(["record", "status", "updated_at", "version"]);
    const app = new SupabaseBudgetCustodyStore({ url: "https://x.supabase.co", schema: "budget_mainnet", apiKey: "anon", roleToken: roleToken("budget_mainnet_app"), fetchImpl: fetchImpl as never });
    expect((await app.update(record)).ok).toBe(true);
    expect(Object.keys(bodies[1])).toEqual(expect.arrayContaining(["id", "spender", "spender_key", "payer", "budget", "network", "status", "record", "version"]));
  });
});

describe("Budget watcher timer and outside monitor (Cloudflare Worker)", () => {
  // The Worker is plain JavaScript: its functions are typed here, with a loose fetch so tests can pass small fakes.
  type Fake = (url: string, init: RequestInit) => Promise<unknown>;
  type Env = Record<string, string>;
  const { passes, judgePasses, monitors, shouldPage, page, run, httpsOrigin } = worker.internals as {
    passes(env: Env): string[][];
    judgePasses(env: Env, scheduledMs: number): string[][];
    monitors(env: Env): string[][];
    shouldPage(health: { ok: boolean; ageSeconds: number | null; promiseSeconds: number | null }, scheduledMs: number): boolean;
    page(env: Env, subject: string, text: string, fetchImpl: Fake): Promise<string[]>;
    run(env: Env, scheduledMs: number, fetchImpl: Fake): Promise<void>;
    httpsOrigin(value: string): string;
  };
  const TOPIC = "rap-budget-monitor-0123456789abcdef";

  it("calls a watcher project only when both its origin and its secret are set, over https", () => {
    expect(passes({ CRON_SECRET: "a" }).map((p) => p[0])).toEqual(["app watcher", "budget jobs", "sandbox sweep"]);
    expect(passes({ CRON_SECRET: "a", WATCH_ORIGIN: "https://w.example.com" })).toHaveLength(3);
    expect(passes({ CRON_SECRET: "a", WATCH_MAINNET_ORIGIN: "https://m.example.com/x", WATCH_MAINNET_CRON_SECRET: "b" }).at(-1)).toEqual(["mainnet watcher", "https://m.example.com/api/cron/watch", "b"]);
    expect(httpsOrigin("http://w.example.com")).toBe("");
    expect(monitors({ WATCH_MAINNET_ORIGIN: "https://m.example.com" }).map((m) => m[1])).toEqual(["https://app.agent-protocol.reddi.tech/api/cron/budget-watch/health", "https://m.example.com/api/v1/health"]);
  });

  it("moves the sandbox sweep to the devnet app only when its https origin and secret are both set", () => {
    const sweep = (env: Env) => passes(env).find((p) => p[0] === "sandbox sweep");
    expect(sweep({ CRON_SECRET: "a" })).toEqual(["sandbox sweep", "https://app.agent-protocol.reddi.tech/api/cron/sandbox-budgets", "a"]);
    expect(sweep({ CRON_SECRET: "a", DEVNET_APP_ORIGIN: "https://devnet.example.com/try" })).toEqual(["sandbox sweep", "https://app.agent-protocol.reddi.tech/api/cron/sandbox-budgets", "a"]);
    expect(sweep({ CRON_SECRET: "a", DEVNET_APP_ORIGIN: "http://devnet.example.com", DEVNET_APP_CRON_SECRET: "d" })?.[1]).toBe("https://app.agent-protocol.reddi.tech/api/cron/sandbox-budgets");
    expect(sweep({ CRON_SECRET: "a", DEVNET_APP_ORIGIN: "https://devnet.example.com/try", DEVNET_APP_CRON_SECRET: "d" })).toEqual(["sandbox sweep", "https://devnet.example.com/api/cron/sandbox-budgets", "d"]);
    expect(sweep({ DEVNET_APP_ORIGIN: "https://devnet.example.com", DEVNET_APP_CRON_SECRET: "d" })?.[2]).toBe("d");
    expect(sweep({})).toBeUndefined();
  });

  it("runs each judge's pass every 10 minutes, only when its https origin and secret are both set", async () => {
    const env = { JUDGE_ORIGIN: "https://j.example.com/x", JUDGE_CRON_SECRET: "j", JUDGE_MAINNET_ORIGIN: "https://jm.example.com", JUDGE_MAINNET_CRON_SECRET: "k" };
    expect(judgePasses(env, 0)).toEqual([["devnet judge", "https://j.example.com/api/cron/judge", "j"], ["mainnet judge", "https://jm.example.com/api/cron/judge", "k"]]);
    expect(judgePasses(env, 300_000)).toEqual([]);
    expect(judgePasses(env, 600_000)).toHaveLength(2);
    expect(judgePasses({ JUDGE_MAINNET_ORIGIN: "https://jm.example.com" }, 0)).toEqual([]);
    expect(judgePasses({ JUDGE_MAINNET_ORIGIN: "http://jm.example.com", JUDGE_MAINNET_CRON_SECRET: "k" }, 0)).toEqual([]);
    // A judge pass that fails fails the run, like any other pass; a judge alone is not a configured timer.
    const log = jest.spyOn(console, "log").mockImplementation(() => undefined);
    const called: string[] = [];
    const fetchImpl = async (url: string) => {
      called.push(url);
      if (url.includes("/api/cron/judge")) return { status: 503, json: async () => ({ ok: false }) } as Response;
      return { status: 200, json: async () => ({ ok: true, lastCompletePassAgeSeconds: 10 }) } as Response;
    };
    await expect(run({ CRON_SECRET: "a", ...env }, 0, fetchImpl)).rejects.toThrow(/devnet judge 503, mainnet judge 503/);
    expect(called.filter((u) => u.includes("/api/cron/judge"))).toHaveLength(2);
    await expect(run(env, 0, fetchImpl)).rejects.toThrow(/no pass is configured/);
    log.mockRestore();
  });

  it("pages once when a watcher falls behind, then once an hour", () => {
    const at = (ageSeconds: number) => shouldPage({ ok: false, ageSeconds, promiseSeconds: 600 }, 0);
    expect(shouldPage({ ok: true, ageSeconds: 5, promiseSeconds: 600 }, 0)).toBe(false);
    expect(at(600)).toBe(true);
    expect(at(899)).toBe(true);
    expect(at(900)).toBe(false);
    expect(at(600 + 3599)).toBe(false);
    expect(at(600 + 3600)).toBe(true);
    // No age (never passed, or unreadable): every half hour by the clock.
    expect(shouldPage({ ok: false, ageSeconds: null, promiseSeconds: null }, 0)).toBe(true);
    expect(shouldPage({ ok: false, ageSeconds: null, promiseSeconds: null }, 300_000)).toBe(false);
    expect(shouldPage({ ok: false, ageSeconds: null, promiseSeconds: null }, 1_800_000)).toBe(true);
  });

  it("tells the owner by phone push and by email, and says which channels took it", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const fetchImpl = async (url: string, init: RequestInit) => (seen.push({ url, init }), { ok: true } as Response);
    const env = { NTFY_TOPIC: TOPIC, RESEND_API_KEY: "re_x", MONITOR_EMAIL_TO: "owner@example.com", MONITOR_EMAIL_FROM: "RAP <alerts@example.com>" };
    expect(await page(env, "subject", "text", fetchImpl)).toEqual(["push", "email"]);
    expect(seen[0].url).toBe(`https://ntfy.sh/${TOPIC}`);
    expect(seen[1].url).toBe("https://api.resend.com/emails");
    expect(await page({ NTFY_TOPIC: "short" }, "s", "t", fetchImpl)).toEqual([]);
    expect(await page(env, "s", "t", async () => ({ ok: false }) as Response)).toEqual([]);
  });

  it("RAP-MB6-S2: a stalled watcher fails the run and pages the owner", async () => {
    const pages: string[] = [];
    const fetchImpl = async (url: string) => {
      if (url.includes("ntfy.sh")) return pages.push(url), ({ ok: true } as Response);
      if (url.endsWith("/api/v1/health")) return { status: 503, json: async () => ({ ok: false, lastCompletePassAgeSeconds: 900 - 60, promiseSeconds: 600 }) } as Response;
      return { status: 200, json: async () => ({ ok: true, lastCompletePassAgeSeconds: 10 }) } as Response;
    };
    const env = { CRON_SECRET: "a", WATCH_MAINNET_ORIGIN: "https://m.example.com", WATCH_MAINNET_CRON_SECRET: "b", NTFY_TOPIC: TOPIC };
    const log = jest.spyOn(console, "log").mockImplementation(() => undefined);
    await expect(run(env, 0, fetchImpl)).rejects.toThrow(/mainnet watcher health 503/);
    expect(pages).toHaveLength(1);
    // A page nobody received is itself a failure.
    await expect(run({ ...env, NTFY_TOPIC: "" }, 0, fetchImpl)).rejects.toThrow(/page not delivered/);
    // All green: nothing thrown, nobody paged.
    pages.length = 0;
    await run(env, 0, async () => ({ status: 200, json: async () => ({ ok: true, lastCompletePassAgeSeconds: 10, promiseSeconds: 600 }) }) as Response);
    expect(pages).toEqual([]);
    await expect(run({}, 0, fetchImpl)).rejects.toThrow(/no pass is configured/);
    log.mockRestore();
  });
});
