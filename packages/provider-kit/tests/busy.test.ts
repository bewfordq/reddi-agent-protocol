import assert from "node:assert/strict";
import { createPrivateKey, sign as edSign } from "node:crypto";
import test from "node:test";
import { MemoryNonceReplayStore } from "@redditech/x402-solana";
import { createBusyProbe, loadedOllamaModels, ollamaRoot, ollamaVerdict, type BusyProbe } from "../src/busy.js";
import { ConcurrencyGate } from "../src/capacity.js";
import { parseProviderConfig, type ProviderConfigFile } from "../src/config.js";
import { ownModelServer, runDoctor } from "../src/doctor.js";
import { createProviderHandler } from "../src/handler.js";
import type { Upstream } from "../src/upstream.js";
import { config, configFile, fakeChain, paymentHeader, provider, singleCallHeaders } from "./helpers.js";

const NOW = Date.parse("2026-12-11T00:00:00.000Z");
const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(provider.secretKey.subarray(0, 32))]), format: "der", type: "pkcs8" });
const signMessage = (message: Uint8Array) => edSign(null, message, privateKey);
const BODY = JSON.stringify({ messages: [{ role: "user", content: "x".repeat(400) }] });
const ANSWER = { id: "c1", choices: [{ message: { role: "assistant", content: "hello" } }], usage: { prompt_tokens: 120, completion_tokens: 333 } };

/** A model that answers only when told to, so a call can be held in flight. */
function heldUpstream() {
  const waiting: (() => void)[] = [];
  const u: Upstream & { calls: number; started: Promise<void>; finish(): void } = {
    calls: 0,
    started: Promise.resolve(),
    async createChatCompletion() {
      u.calls += 1;
      await new Promise<void>((resolve) => waiting.push(resolve));
      return ANSWER;
    },
    finish() {
      waiting.shift()?.();
    },
  };
  return u;
}

function setup(file: Partial<ProviderConfigFile>, upstream: Upstream, busyProbe?: BusyProbe) {
  const chain = fakeChain();
  const events: Record<string, unknown>[] = [];
  const handler = createProviderHandler(config(file), { chain, upstream, replayStore: new MemoryNonceReplayStore(), signMessage, now: () => new Date(NOW), log: (e) => events.push(e), ...(busyProbe ? { busyProbe } : {}) });
  const unpaid = () => handler(new Request("http://localhost:8787/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: BODY }));
  const paid = async () => handler(new Request("http://localhost:8787/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json", ...(await singleCallHeaders(BODY, NOW)), "x402-payment": paymentHeader() }, body: BODY }));
  const health = async () => (await handler(new Request("http://localhost:8787/healthz"))).json() as Promise<Record<string, unknown>>;
  return { handler, chain, unpaid, paid, health, events };
}

const until = async (done: () => boolean) => {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setImmediate(r));
  assert.ok(done(), "timed out waiting");
};

test("RAP-TUT-BUSY-S1: with maxConcurrent 1 and a paid call in flight, a second buyer's quote is 503 provider_busy with retry-after, and nothing is locked", async () => {
  const upstream = heldUpstream();
  const { unpaid, paid, chain, health } = setup({ capacity: { maxConcurrent: 1 } }, upstream);
  assert.equal((await unpaid()).status, 402, "free before the call");

  const first = paid();
  await until(() => upstream.calls === 1);
  const sentDuring = chain.sent.length;

  const second = await unpaid();
  assert.equal(second.status, 503);
  assert.equal(second.headers.get("retry-after"), "5");
  const body = (await second.json()) as { error: { code: string; message: string }; charged: boolean; busy: { reason: string; retryAfterSeconds: number } };
  assert.equal(body.error.code, "provider_busy");
  assert.deepEqual(body.busy, { reason: "concurrent_limit", retryAfterSeconds: 5 });
  assert.equal(body.charged, false);
  assert.equal(chain.sent.length, sentDuring, "nothing sent on chain for the second buyer");
  assert.equal((await health()).available, false);

  upstream.finish();
  assert.equal((await first).status, 200);
  assert.equal((await unpaid()).status, 402, "the slot is given back once the model answers");
  assert.equal((await health()).available, true);
});

test("a model that fails gives its slot back too", async () => {
  let fail = true;
  const upstream: Upstream = { async createChatCompletion() { if (fail) throw new Error("boom"); return ANSWER; } };
  const { unpaid, paid } = setup({ capacity: { maxConcurrent: 1 } }, upstream);
  assert.equal((await paid()).status, 502);
  fail = false;
  assert.equal((await unpaid()).status, 402);
});

test("RAP-TUT-BUSY-S2: with a busy check saying another model holds the GPU, a quote is busy and offers no lock", async () => {
  let busy = true;
  const probe: BusyProbe = { async check() { return busy ? { busy: true, detail: "Ollama has llava:13b loaded on the GPU" } : { busy: false }; } };
  const upstream = heldUpstream();
  const { unpaid, paid, chain, health } = setup({}, upstream, probe);
  const offer = await unpaid();
  assert.equal(offer.status, 503);
  assert.equal(offer.headers.get("retry-after"), "15");
  const body = (await offer.json()) as Record<string, unknown> & { busy: { reason: string } };
  assert.equal(body.busy.reason, "gpu_busy");
  assert.equal(offer.headers.get("payment-required"), null);
  assert.ok(!("accepts" in body) && !("terms" in body), "no lock terms offered");
  // A lock sent anyway is not used and the model is not called.
  const sent = chain.sent.length;
  assert.equal((await paid()).status, 503);
  assert.equal(chain.sent.length, sent);
  assert.equal(upstream.calls, 0);
  assert.equal((await health()).available, false);
  busy = false;
  assert.equal((await unpaid()).status, 402);
});

test("a busy check that throws counts as busy", async () => {
  const probe: BusyProbe = { async check() { throw new Error("down"); } };
  const { unpaid } = setup({}, heldUpstream(), probe);
  assert.equal((await unpaid()).status, 503);
});

test("Ollama check: another model on the GPU is busy; ours, none, or one held only in RAM is free", () => {
  assert.equal(ollamaRoot("http://localhost:11434/v1"), "http://localhost:11434");
  assert.deepEqual(loadedOllamaModels({ models: [{ name: "qwen3:8b", size_vram: 5e9 }, { name: "nomic-embed-text:latest", size_vram: 0 }] }), ["qwen3:8b"]);
  assert.deepEqual(ollamaVerdict([], "qwen3:8b"), { busy: false });
  assert.deepEqual(ollamaVerdict(["qwen3:8b"], "qwen3:8b"), { busy: false });
  assert.deepEqual(ollamaVerdict(["mistral:latest"], "mistral"), { busy: false });
  assert.equal(ollamaVerdict(["llava:13b", "qwen3:8b"], "qwen3:8b").busy, true);
  assert.deepEqual(loadedOllamaModels("nonsense"), []);
});

test("busy probe: caches its answer, asks a URL, and treats errors and slow answers as busy", async () => {
  let asked = 0;
  let status = 200;
  const fetchImpl = async (url: string) => {
    asked += 1;
    assert.equal(url, "http://gpu.local:9000/healthz");
    return { ok: status < 300, status, json: async () => ({}) };
  };
  const probe = createBusyProbe({ kind: "url", url: "http://gpu.local:9000/healthz", cacheMs: 5_000, timeoutMs: 1_000 }, { fetchImpl });
  assert.deepEqual(await probe.check(NOW), { busy: false });
  status = 503;
  assert.deepEqual(await probe.check(NOW + 4_000), { busy: false }, "cached");
  assert.equal(asked, 1);
  assert.equal((await probe.check(NOW + 5_000)).busy, true);
  const broken = createBusyProbe({ kind: "ollama", baseUrl: "http://localhost:11434/v1", model: "qwen3:8b", cacheMs: 0, timeoutMs: 1_000 }, { fetchImpl: async () => { throw new Error("refused"); } });
  assert.equal((await broken.check(NOW)).busy, true);
  const ollama = createBusyProbe({ kind: "ollama", baseUrl: "http://localhost:11434/v1", model: "qwen3:8b", cacheMs: 0, timeoutMs: 1_000 }, {
    fetchImpl: async (url) => {
      assert.equal(url, "http://localhost:11434/api/ps");
      return { ok: true, status: 200, json: async () => ({ models: [{ name: "gemma4:27b", size_vram: 2e10 }] }) };
    },
  });
  assert.equal((await ollama.check(NOW)).busy, true);
});

test("concurrency gate: counts calls and refuses past the limit; no limit means never full", () => {
  const g = new ConcurrencyGate(1);
  assert.equal(g.enter(), true);
  assert.equal(g.full, true);
  assert.equal(g.enter(), false);
  g.leave();
  assert.equal(g.enter(), true);
  const open = new ConcurrencyGate();
  for (let i = 0; i < 50; i++) assert.equal(open.enter(), true);
  assert.equal(open.full, false);
});

test("config: maxConcurrent, busyCheck and warmUp are checked", () => {
  const ok = parseProviderConfig(configFile({ upstream: { baseUrl: "http://localhost:11434/v1", model: "qwen3:8b", warmUp: { onStart: true, keepWarmMinutes: 10 } }, capacity: { maxConcurrent: 1, busyCheck: "ollama", busyCheckCacheSeconds: 3 } }), {});
  assert.ok(ok.ok, ok.ok ? "" : ok.errors.join("; "));
  assert.equal(ok.config.capacity.maxConcurrent, 1);
  assert.deepEqual(ok.config.busyCheck, { kind: "ollama", baseUrl: "http://localhost:11434/v1", model: "qwen3:8b", cacheMs: 3_000, timeoutMs: 2_000 });
  assert.deepEqual(ok.config.upstream.warmUp, { onStart: true, keepWarmMinutes: 10 });

  const url = parseProviderConfig(configFile({ capacity: { busyCheck: { url: "http://100.64.0.5:7777/gpu" } } }), {});
  assert.ok(url.ok && url.config.busyCheck?.kind === "url");

  const none = parseProviderConfig(configFile(), {});
  assert.ok(none.ok && none.config.busyCheck === undefined && none.config.upstream.warmUp === undefined && none.config.capacity.maxConcurrent === undefined);

  const bad = parseProviderConfig(configFile({ upstream: { mock: true, warmUp: { onStart: true } }, capacity: { maxConcurrent: 0, busyCheck: "ollama" } }), {});
  assert.ok(!bad.ok);
  assert.ok(bad.errors.some((e) => e.startsWith("capacity.maxConcurrent")));
  assert.ok(bad.errors.some((e) => e.startsWith("capacity.busyCheck")));
  assert.ok(bad.errors.some((e) => e.startsWith("upstream.warmUp")));
  const badUrl = parseProviderConfig(configFile({ capacity: { busyCheck: { url: "ftp://x" } } }), {});
  assert.ok(!badUrl.ok);
});

test("warm-up sends one tiny request, and is skipped while the GPU is busy or a call runs", async () => {
  const requests: unknown[] = [];
  const upstream = heldUpstream();
  const wrapped: Upstream = { async createChatCompletion(r) { requests.push(r); return upstream.createChatCompletion(r); } };
  let busy = true;
  const probe: BusyProbe = { async check() { return busy ? { busy: true, detail: "x" } : { busy: false }; } };
  const { handler, unpaid } = setup({ upstream: { baseUrl: "http://localhost:11434/v1", warmUp: { onStart: true } }, capacity: { maxConcurrent: 1 } }, wrapped, probe);
  assert.deepEqual(await handler.warmUp(), { warmed: false, reason: "gpu_busy" });
  busy = false;
  const warming = handler.warmUp();
  await until(() => upstream.calls === 1);
  assert.equal((await unpaid()).status, 503, "a buyer arriving during a cold load hears busy");
  assert.deepEqual(await handler.warmUp(), { warmed: false, reason: "call_in_flight" });
  upstream.finish();
  assert.equal((await warming).warmed, true);
  assert.deepEqual(requests[0], { model: "test/model-1", messages: [{ role: "user", content: "Hi" }], max_tokens: 1 });
  assert.equal((await unpaid()).status, 402);
});

const key = { ok: true as const, key: { keypair: provider, signMessage: () => new Uint8Array(64) } };
const okFetch = async () => ({ ok: true, status: 200 });

test("RAP-TUT-BUSY-S3: doctor warns when a cold call is near upstream.timeoutMs and suggests a warm-up or keep-alive", async () => {
  let t = 0;
  const slow: Upstream = { async createChatCompletion() { t += 90_000; return ANSWER; } };
  const file = { upstream: { baseUrl: "http://localhost:11434/v1", timeoutMs: 120_000 }, publicUrl: "https://provider.example" };
  const result = await runDoctor({ config: config(file), chain: fakeChain(null), key, fetchImpl: okFetch, canWrite: () => true, upstream: slow, clock: () => t });
  const cold = result.checks.find((c) => c.name === "Cold start")!;
  assert.equal(cold.status, "warn");
  assert.match(cold.detail, /90\.0 s .*near the 120\.0 s upstream\.timeoutMs/);
  assert.match(cold.fix!, /upstream\.warmUp/);
  assert.match(cold.fix!, /OLLAMA_KEEP_ALIVE/);

  const fast: Upstream = { async createChatCompletion() { t += 2_000; return ANSWER; } };
  const ok = await runDoctor({ config: config(file), chain: fakeChain(null), key, fetchImpl: okFetch, canWrite: () => true, upstream: fast, clock: () => t });
  assert.equal(ok.checks.find((c) => c.name === "Cold start")!.status, "pass");
});

test("doctor times a cold start only for a model on the operator's own machine or network, and reports the busy check", async () => {
  assert.equal(ownModelServer("http://localhost:11434/v1"), true);
  assert.equal(ownModelServer("https://rtwin1.tail1234.ts.net/v1"), true);
  assert.equal(ownModelServer("https://100.101.1.2/v1"), true);
  assert.equal(ownModelServer("https://openrouter.ai/api/v1"), false);
  let called = 0;
  const counting: Upstream = { async createChatCompletion() { called += 1; return ANSWER; } };
  const hosted = await runDoctor({ config: config({ upstream: { baseUrl: "https://openrouter.ai/api/v1" }, publicUrl: "https://provider.example" }), chain: fakeChain(null), key, fetchImpl: okFetch, canWrite: () => true, upstream: counting });
  assert.equal(hosted.checks.find((c) => c.name === "Cold start"), undefined);
  assert.equal(called, 0, "a hosted model is never called");

  const psFetch = async (url: string) => (url.endsWith("/api/ps") ? { ok: true, status: 200, json: async () => ({ models: [{ name: "flux-other:1b", size_vram: 1e9 }] }) } : { ok: true, status: 200 });
  const busy = await runDoctor({ config: config({ upstream: { baseUrl: "http://localhost:11434/v1", model: "qwen3:8b" }, capacity: { busyCheck: "ollama" }, publicUrl: "https://provider.example" }), chain: fakeChain(null), key, fetchImpl: psFetch, canWrite: () => true, upstream: counting });
  assert.equal(busy.checks.find((c) => c.name === "Busy check")!.status, "warn");
  assert.match(busy.checks.find((c) => c.name === "Cold start")!.detail, /was not loaded/);
});
