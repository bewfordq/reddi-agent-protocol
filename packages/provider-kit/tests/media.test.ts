import { pinLaunchRateClock } from "./launch-clock.js";
import assert from "node:assert/strict";
import { createHash, createPrivateKey, sign as edSign } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import { MemoryNonceReplayStore, SOLANA_GENESIS_HASHES } from "@redditech/x402-solana";
import { reservationAddress } from "@redditech/x402-solana/budget";
import { budgetRequestHeaders } from "@redditech/x402-solana/budget-provider";
import { verifyReddiReceiptV2, type SignedReddiReceiptV2 } from "@redditech/agent-protocol/receipt-v2";
import { providerAdl } from "../src/adl.js";
import { MemoryBudgetSliceStore } from "../src/budgets.js";
import type { BusyProbe } from "../src/busy.js";
import { parseProviderConfig } from "../src/config.js";
import { runDoctor } from "../src/doctor.js";
import { createProviderHandler, PROVIDER_RECEIPT_HEADER, providerMetadata } from "../src/handler.js";
import { createMediaDesk, type MediaDesk } from "../src/media.js";
import { createMockMediaAdapter, createOpenAiImagesAdapter, createOpenAiSpeechAdapter, mockPng, mockWav, type MediaAdapter } from "../src/media-adapters.js";
import { shiftDecimal, type MediaConfig } from "../src/media-config.js";
import { imageType, measureMediaFile, mp4Seconds, wavSeconds } from "../src/media-measure.js";
import { createServerlessProvider } from "../src/serverless.js";
import { UpstreamRefusal, type UpstreamCaller, type UpstreamRequest } from "../src/upstream.js";
import { ata, config, configFile, CURRENT_SLOT, fakeChain, PROGRAM, provider, USDC } from "./helpers.js";

pinLaunchRateClock();

const tmp = () => mkdtempSync(join(tmpdir(), "rap-media-"));
type Kind = "speech" | "image" | "video";
const PRICE: Record<Kind, Record<string, string>> = { speech: { currency: "USDC", perSecond: "0.02" }, image: { currency: "USDC", perImage: "0.015" }, video: { currency: "USDC", perSecond: "0.10" } };
/** A media provider's config file: the mock adapter, results in a fresh folder. */
function mediaFile(kind: Kind, media: Record<string, unknown> = {}, dir = tmp()) {
  return { upstream: undefined, price: PRICE[kind], media: { kind, adapter: { type: "mock" }, ...media, results: { ...(media.results as Record<string, unknown> | undefined), dir } } } as never;
}
const mediaConfig = (kind: Kind, media: Record<string, unknown> = {}, dir?: string): MediaConfig => config(mediaFile(kind, media, dir)).media!;

const BUDGET_A: UpstreamCaller = { payment: "budget", account: Keypair.generate().publicKey.toBase58(), createdSlot: "100", payer: Keypair.generate().publicKey.toBase58() };
const BUDGET_B: UpstreamCaller = { payment: "budget", account: Keypair.generate().publicKey.toBase58(), createdSlot: "100", payer: Keypair.generate().publicKey.toBase58() };
const LOCK: UpstreamCaller = { payment: "lock", account: Keypair.generate().publicKey.toBase58(), createdSlot: "200", payer: Keypair.generate().publicKey.toBase58() };

function deskFor(kind: Kind, options: { media?: Record<string, unknown>; adapter?: MediaAdapter; now?: () => number; dir?: string } = {}) {
  const media = mediaConfig(kind, options.media, options.dir);
  const desk = createMediaDesk({ media, publicUrl: "http://localhost:8787", ...(options.adapter ? { adapter: options.adapter } : {}), ...(options.now ? { now: options.now } : {}) });
  return { desk, media };
}
type Answer = { content: Record<string, any>; tokens: number };
async function send(desk: MediaDesk, instruction: Record<string, unknown>, caller: UpstreamCaller | null = BUDGET_A, maxTokens = 100_000): Promise<Answer> {
  const request: UpstreamRequest = { model: "m", messages: [{ role: "user", content: JSON.stringify(instruction) }], max_tokens: maxTokens, ...(caller ? { caller } : {}) };
  const answer = (await desk.upstream.createChatCompletion(request)) as { choices: [{ message: { content: string } }]; usage: { completion_tokens: number; prompt_tokens: number } };
  assert.equal(answer.usage.prompt_tokens, 0);
  return { content: JSON.parse(answer.choices[0].message.content) as Record<string, any>, tokens: answer.usage.completion_tokens };
}
async function refusal(promise: Promise<unknown>): Promise<UpstreamRefusal> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof UpstreamRefusal, `expected a refusal, got ${String(error)}`);
    return error;
  }
  assert.fail("expected a refusal");
}
const get = (desk: MediaDesk, url: string, headers: Record<string, string> = {}, method = "GET") => desk.serveFile(new Request(url, { method, headers }));
const SPEECH = { kind: "speech", prompt: "Ship the feature. Skip the SaaS. Thirty characters more." };

test("files are measured from their own bytes, and anything else is not a result", async () => {
  assert.equal(wavSeconds(mockWav(2.5)), 2.5);
  // A streamed WAV that claims more data than it holds is measured on what is there.
  const lying = Buffer.from(mockWav(1));
  lying.writeUInt32LE(0xffffffff, 40);
  assert.equal(wavSeconds(lying), 1);
  const [clip] = await createMockMediaAdapter().run({ kind: "video", prompt: "x", seconds: 1 }, { signal: new AbortController().signal, maxFileBytes: 1e6 });
  assert.equal(mp4Seconds(clip!), 1);
  assert.equal(imageType(mockPng(8, 8, [1, 2, 3])), "png");
  assert.equal(imageType(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>")), undefined);
  assert.deepEqual(measureMediaFile("speech", mockWav(1)), { type: "wav", seconds: 1 });
  assert.throws(() => measureMediaFile("speech", clip!), /not a WAV or FLAC/);
  assert.throws(() => measureMediaFile("video", mockWav(1)), /not an MP4/);
  assert.throws(() => measureMediaFile("image", new TextEncoder().encode("<html><script>alert(1)</script>")), /not a PNG, JPEG or WebP/);
  assert.throws(() => measureMediaFile("speech", mockWav(1).subarray(0, 44)), /no length/);
});

test("a plain price per second or per image becomes the per-token price the kit meters with", () => {
  assert.equal(shiftDecimal("0.02", 3), "20");
  assert.equal(shiftDecimal("0.015", 6), "15000");
  assert.equal(shiftDecimal("0.0001", 3), "0.1");
  assert.equal(shiftDecimal("12", 3), "12000");
  for (const bad of ["0", "0.000", "-1", "1e3", "abc", ""]) assert.equal(shiftDecimal(bad, 3), undefined, bad);

  const speech = config(mediaFile("speech", { limits: { maxSeconds: 90 } }));
  assert.deepEqual(speech.terms.price, { currency: "USDC", inputPerMillion: "0", outputPerMillion: "20" });
  assert.equal(speech.terms.maxOutputTokens, 90_000);
  assert.deepEqual(speech.outputUnit, { unit: "second", tokensPerUnit: "1000" });
  assert.equal(speech.upstream.mock, false);
  const image = config(mediaFile("image", { limits: { maxCount: 3 } }));
  assert.equal(image.terms.price.outputPerMillion, "15000");
  assert.equal(image.terms.maxOutputTokens, 3);
  assert.deepEqual(image.outputUnit, { unit: "image", tokensPerUnit: "1" });

  // The listing, the ADL and the public metadata state the unit and how to run a job.
  const adl = providerAdl(speech) as { payment: { intents: Array<{ price: Record<string, unknown> }> } } & Record<string, unknown>;
  assert.match(JSON.stringify(adl), /"outputUnit":\{"unit":"second","tokensPerUnit":"1000"\}/);
  const meta = providerMetadata(image) as { media: { kind: string; actions: string[]; billedUnit: string; inputs: string }; pricing: { outputUnit: unknown } };
  assert.equal(meta.media.kind, "image");
  assert.deepEqual(meta.media.actions, ["start", "status", "collect", "run"]);
  assert.equal(meta.media.billedUnit, "image");
  assert.equal(meta.media.inputs, "text");
  assert.equal((providerMetadata(config()) as Record<string, unknown>).media, undefined);
});

test("the media config fails closed", () => {
  const errors = (overrides: Record<string, unknown>, env: Record<string, string> = {}) => {
    const parsed = parseProviderConfig(configFile(overrides as never), env);
    return parsed.ok ? [] : parsed.errors;
  };
  const base = mediaFile("speech") as Record<string, any>;
  assert.deepEqual(errors(base), []);
  assert.match(errors({ ...base, upstream: { mock: true } }).join(), /upstream: a media provider has no chat model/);
  assert.match(errors({ ...base, systemPrompt: "x" }).join(), /no system prompt/);
  assert.match(errors({ ...base, sessions: { enabled: true } }).join(), /no sessions/);
  assert.match(errors({ ...base, price: { currency: "USDC", perSecond: "0.02", outputPerMillion: "20" } }).join(), /price.outputPerMillion: a speech provider is priced with price.perSecond alone/);
  assert.match(errors({ ...base, price: { currency: "USDC", perImage: "0.02" } }).join(), /price.perImage/);
  assert.match(errors({ ...base, price: { currency: "USDC", perSecond: "free" } }).join(), /price.perSecond: give the price of one second/);
  assert.match(errors({ ...base, network: "solana-mainnet-beta" }, { SOLANA_RPC_URL: "https://rpc.example" }).join(), /mock results cannot be sold on mainnet/);
  assert.match(errors({ ...base, media: { ...base.media, limits: { maxSecond: 5 } } }).join(), /media.limits.maxSecond: not a setting this kit knows/);
  assert.match(errors({ ...base, media: { ...base.media, kind: "music" } }).join(), /media.kind/);
  assert.match(errors({ ...base, media: { ...base.media, adapter: { type: "command", run: "rm -rf /" } } }).join(), /media.adapter.type/);
  assert.match(errors({ ...base, media: { ...base.media, adapter: { type: "openai-images", baseUrl: "http://localhost:1/v1" } } }).join(), /makes images only/);
  assert.match(errors({ ...base, media: { ...base.media, adapter: { type: "openai-speech", baseUrl: "http://localhost:1/v1?key=1", voices: ["a"] } } }).join(), /media.adapter.baseUrl/);
  assert.match(errors({ ...base, media: { ...base.media, adapter: { type: "openai-speech", baseUrl: "http://localhost:1/v1" } } }).join(), /media.adapter.voices/);
  assert.match(errors({ ...base, media: { ...base.media, results: { keepHours: 2, linkHours: 3 } } }).join(), /a link cannot outlive the files/);
  assert.match(errors({ ...base, media: { ...base.media, limits: { maxSeconds: "60" } } }).join(), /media.limits.maxSeconds: must be a whole number/);
  // A chat provider cannot use the plain media prices.
  assert.match(errors({ price: { currency: "USDC", inputPerMillion: "1", outputPerMillion: "1", perSecond: "1" } }).join(), /price.perSecond: only for a speech or video provider/);
  // The adapter's key comes from the environment only.
  const keyed = parseProviderConfig(configFile({ ...base, media: { ...base.media, adapter: { type: "openai-speech", baseUrl: "http://localhost:8880/v1", voices: ["af_heart"], apiKeyEnv: "TTS_KEY" } } } as never), { TTS_KEY: "secret-1" });
  assert.ok(keyed.ok);
  assert.equal(keyed.ok && keyed.config.media!.adapter.type === "openai-speech" && keyed.config.media!.adapter.apiKey, "secret-1");
  // A serverless host keeps no disk or queue between requests.
  const serverless = createServerlessProvider({ file: configFile(base as never), env: {}, pool: {} as never, keyEnv: "K" });
  assert.equal(serverless.ok, false);
  assert.match(serverless.ok ? "" : serverless.message, /media jobs are not offered on a serverless host/);
});

test("S1 speech: start is free, collect charges the measured milliseconds once and links a WAV with its sha256", async () => {
  const { desk } = deskFor("speech");
  const started = await send(desk, { action: "start", job: SPEECH });
  assert.equal(started.tokens, 0);
  assert.match(started.content.task, /^t_[A-Za-z0-9_-]{22}$/);
  assert.equal(started.content.billed.units, 0);
  await desk.idle();
  const status = await send(desk, { action: "status", task: started.content.task });
  assert.equal(status.tokens, 0);
  assert.equal(status.content.status, "ready");
  assert.equal(status.content.collected, false);

  const collected = await send(desk, { action: "collect", task: started.content.task });
  // The mock reads 15 characters a second: 56 characters is 3.733 s, read from the WAV itself.
  const [file] = collected.content.files;
  const seconds = wavSeconds(mockWav(SPEECH.prompt.length / 15));
  assert.equal(collected.tokens, Math.round(seconds * 1000));
  assert.deepEqual(collected.content.billed, { unit: "millisecond", units: collected.tokens, seconds: Math.round(seconds * 1000) / 1000 });
  assert.equal(file.name, "out-1.wav");
  assert.equal(file.type, "audio/wav");
  const download = await get(desk, file.url);
  assert.equal(download.status, 200);
  const bytes = Buffer.from(await download.arrayBuffer());
  assert.equal(bytes.length, file.bytes);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), file.sha256);
  assert.equal(wavSeconds(bytes), seconds);
  // Served as a download of a fixed type that a browser will not run or sniff.
  assert.equal(download.headers.get("content-type"), "audio/wav");
  assert.equal(download.headers.get("x-content-type-options"), "nosniff");
  assert.match(download.headers.get("content-disposition")!, /^attachment; filename="t_[A-Za-z0-9_-]{22}-out-1\.wav"$/);
  assert.equal(download.headers.get("content-security-policy"), "default-src 'none'; sandbox");
  assert.equal(download.headers.get("referrer-policy"), "no-referrer");
  assert.equal(download.headers.get("cache-control"), "private, no-store");
});

test("S2 images: two are asked for, two are linked and charged; a bad file among them is not charged", async () => {
  const { desk } = deskFor("image");
  const two = await send(desk, { action: "run", job: { kind: "image", prompt: "a garden at dawn", count: 2 } }, BUDGET_A, 2);
  assert.equal(two.tokens, 2);
  assert.equal(two.content.files.length, 2);
  assert.deepEqual(two.content.billed, { unit: "image", units: 2, images: 2 });
  assert.deepEqual(two.content.files.map((f: { name: string; type: string }) => [f.name, f.type]), [["out-1.png", "image/png"], ["out-2.png", "image/png"]]);
  for (const f of two.content.files) assert.equal((await get(desk, f.url)).status, 200);

  // One real image and one HTML page dressed as an image: one file, one charged.
  const mixed: MediaAdapter = { run: async () => [new TextEncoder().encode("<html><script>alert(1)</script></html>"), mockPng(4, 4, [9, 9, 9])] };
  const { desk: other } = deskFor("image", { adapter: mixed });
  const one = await send(other, { action: "run", job: { prompt: "x", count: 2 } }, BUDGET_A, 2);
  assert.equal(one.tokens, 1);
  assert.equal(one.content.files.length, 1);
  assert.equal(one.content.billed.images, 1);
  // More files than were asked for are dropped, not billed.
  const greedy: MediaAdapter = { run: async () => [mockPng(4, 4, [1, 1, 1]), mockPng(4, 4, [2, 2, 2]), mockPng(4, 4, [3, 3, 3])] };
  const { desk: third } = deskFor("image", { adapter: greedy });
  assert.equal((await send(third, { action: "run", job: { prompt: "x" } }, BUDGET_A, 1)).tokens, 1);
});

test("S3: a job that fails, runs too long, or breaks the limits is charged nothing and says why", async () => {
  // The model fails.
  const failing: MediaAdapter = { run: async () => { throw new Error("the media model answered with status 500"); } };
  const { desk } = deskFor("video", { adapter: failing });
  const started = await send(desk, { action: "start", job: { kind: "video", prompt: "a kite", seconds: 2 } });
  await desk.idle();
  const status = await send(desk, { action: "status", task: started.content.task });
  assert.equal(status.content.status, "failed");
  assert.equal(status.content.error, "the media model answered with status 500");
  assert.equal(status.tokens, 0);
  const collect = await refusal(send(desk, { action: "collect", task: started.content.task }));
  assert.equal(collect.code, "job_failed");
  assert.match(collect.message, /status 500/);

  // The job runs past the time limit, even when the adapter ignores the signal.
  const stuck: MediaAdapter = { run: () => new Promise(() => undefined) };
  const slow = deskFor("video", { adapter: stuck });
  (slow.media.limits as { jobTimeoutMs: number }).jobTimeoutMs = 30;
  // (A job's clock does not hold the process up by itself; a running provider's server does. Here a timer stands in.)
  const alive = setInterval(() => undefined, 1_000);
  const late = await refusal(send(slow.desk, { action: "run", job: { prompt: "x", seconds: 1 } })).finally(() => clearInterval(alive));
  assert.equal(late.code, "job_failed");
  assert.match(late.message, /time limit/);
  assert.equal(slow.desk.tasks().length, 0);

  // A result longer than the provider's limit, an oversized file, and something that is not media at all.
  const long = deskFor("speech", { media: { limits: { maxSeconds: 2 } }, adapter: { run: async () => [mockWav(3)] } });
  assert.match((await refusal(send(long.desk, { action: "run", job: { prompt: "short" } }))).message, /runs 3\.0 seconds, over this provider's limit of 2/);
  const big = deskFor("speech", { media: { limits: { maxFileMb: 1 } }, adapter: { run: async () => [mockWav(70)] } });
  assert.match((await refusal(send(big.desk, { action: "run", job: { prompt: "short" } }))).message, /larger than this provider's file limit/);
  const junk = deskFor("video", { adapter: { run: async () => [new TextEncoder().encode("not a video")] } });
  assert.match((await refusal(send(junk.desk, { action: "run", job: { prompt: "x", seconds: 1 } }))).message, /not an MP4/);
  // Nothing of a failed job is left on disk.
  for (const d of [long, big, junk]) assert.deepEqual(d.desk.tasks(), []);

  // Over the limits at start: refused before any work.
  let ran = 0;
  const counting: MediaAdapter = { run: async () => { ran += 1; return [mockWav(1)]; } };
  const strict = deskFor("speech", { media: { limits: { maxSeconds: 5, maxPromptChars: 100 }, refuse: ["Forbidden Phrase"] }, adapter: counting });
  assert.equal((await refusal(send(strict.desk, { action: "start", job: { prompt: "x".repeat(101) } }))).code, "invalid_job");
  assert.match((await refusal(send(strict.desk, { action: "start", job: { prompt: "y".repeat(60) } }))).message, /could run 8 seconds; this provider makes up to 5/);
  assert.equal((await refusal(send(strict.desk, { action: "start", job: { prompt: "say the FORBIDDEN phrase now" } }))).code, "job_refused");
  assert.equal((await refusal(send(strict.desk, { action: "start", job: { kind: "video", prompt: "x" } }))).code, "invalid_job");
  // Text only: no files, links or reference media get through.
  for (const extra of ["voice_url", "reference_audio", "image", "input", "__proto__x"]) assert.match((await refusal(send(strict.desk, { action: "start", job: { prompt: "hi", [extra]: "https://example.com/a.wav" } }))).message, /works from text alone/);
  const video = deskFor("video", { media: { limits: { maxSeconds: 5 } } });
  assert.equal((await refusal(send(video.desk, { action: "start", job: { prompt: "x", seconds: 6 } }))).code, "invalid_job");
  const image = deskFor("image", { media: { limits: { maxCount: 2 } } });
  assert.equal((await refusal(send(image.desk, { action: "start", job: { prompt: "x", count: 3 } }))).code, "invalid_job");
  assert.equal((await refusal(send(image.desk, { action: "start", job: { prompt: "x", size: "huge" } }))).code, "invalid_job");
  assert.equal(ran, 0);
  for (const bad of ["{}", "not json", "[1]", JSON.stringify({ action: "delete" })]) {
    const error = await refusal(strict.desk.upstream.createChatCompletion({ model: "m", messages: [{ role: "user", content: bad }], max_tokens: 10, caller: BUDGET_A }));
    assert.equal(error.code, "invalid_instruction");
  }
});

test("S4: a second collect returns fresh links and charges nothing", async () => {
  let at = Date.parse("2026-12-11T00:00:00Z");
  const { desk } = deskFor("speech", { now: () => at, media: { results: { keepHours: 48, linkHours: 1 } } });
  const started = await send(desk, { action: "start", job: SPEECH });
  await desk.idle();
  const first = await send(desk, { action: "collect", task: started.content.task });
  assert.ok(first.tokens > 0);
  at += 60_000;
  const second = await send(desk, { action: "collect", task: started.content.task });
  assert.equal(second.tokens, 0);
  assert.deepEqual(second.content.billed, { unit: "millisecond", units: 0, seconds: first.content.billed.seconds, note: "already collected: not charged again" });
  assert.equal(second.content.files[0].sha256, first.content.files[0].sha256);
  assert.notEqual(second.content.files[0].url, first.content.files[0].url);
  assert.equal((await get(desk, second.content.files[0].url)).status, 200);
  assert.equal((await send(desk, { action: "status", task: started.content.task })).content.collected, true);
});

test("S5: the buyer's maximum is set at start and never passed; a collect that allows less than the result costs is refused, not discounted", async () => {
  const { desk } = deskFor("speech");
  // 56 characters could run 7 s at the slowest: the start must allow 7000 ms.
  const low = await refusal(send(desk, { action: "start", job: SPEECH }, BUDGET_A, 6_999));
  assert.equal(low.code, "max_too_low");
  assert.match(low.message, /max_tokens of at least 7000/);
  assert.equal(desk.tasks().length, 0);
  const started = await send(desk, { action: "start", job: SPEECH }, BUDGET_A, 7_000);
  assert.equal(started.content.max_units, 7_000);
  await desk.idle();
  // Collecting with max_tokens 1 does not buy 3.7 s of audio for a millisecond.
  const cheap = await refusal(send(desk, { action: "collect", task: started.content.task }, BUDGET_A, 1));
  assert.equal(cheap.code, "max_too_low");
  assert.equal(desk.tasks()[0]!.collectedMs, undefined);
  const paid = await send(desk, { action: "collect", task: started.content.task }, BUDGET_A, 3_733);
  assert.equal(paid.tokens, 3_733);

  // A result longer than the buyer allowed at start is charged at that maximum, and says so.
  const slowVoice: MediaAdapter = { run: async () => [mockWav(4)] };
  const { desk: other } = deskFor("speech", { adapter: slowVoice });
  const capped = await send(other, { action: "run", job: { prompt: "tiny" } }, BUDGET_A, 1_000);
  assert.equal(capped.tokens, 1_000);
  assert.equal(capped.content.billed.units, 1_000);
  assert.equal(capped.content.billed.seconds, 4);
  assert.match(capped.content.billed.note, /capped at the most you allowed/);
});

test("S6: a link opens only unexpired, unaltered and for its own file", async () => {
  let at = Date.parse("2026-12-11T00:00:00Z");
  const dir = tmp();
  const { desk } = deskFor("image", { now: () => at, dir, media: { results: { keepHours: 4, linkHours: 1 } } });
  const made = await send(desk, { action: "run", job: { prompt: "x", count: 2 } }, BUDGET_A, 2);
  const [one, two] = made.content.files as Array<{ url: string; name: string; url_expires: string }>;
  assert.equal(one!.url_expires, new Date(at + 3_600_000).toISOString());
  const url = new URL(one!.url);
  const task = made.content.task as string;
  const statusOf = async (u: URL | string, headers?: Record<string, string>) => (await get(desk, String(u), headers)).status;
  assert.equal(await statusOf(url), 200);

  const alter = (change: (u: URL) => void) => { const u = new URL(url); change(u); return u; };
  // Another file, a longer life, a changed or missing signature, another task: all refused alike, with no bytes.
  const sig = url.searchParams.get("sig")!;
  const refusedLinks = [
    alter((u) => { u.pathname = u.pathname.replace("out-1.png", "out-2.png"); }),
    alter((u) => { u.searchParams.set("exp", String(Number(u.searchParams.get("exp")) + 1)); }),
    alter((u) => { u.searchParams.set("sig", (sig[0] === "A" ? "B" : "A") + sig.slice(1)); }),
    alter((u) => { u.searchParams.set("sig", sig.slice(0, 42)); }),
    alter((u) => { u.searchParams.delete("sig"); }),
    alter((u) => { u.searchParams.delete("exp"); }),
    alter((u) => { u.pathname = u.pathname.replace(task, `t_${"A".repeat(22)}`); }),
    alter((u) => { u.pathname = `/v1/media/${task}/../${task}/out-1.png`; }),
    alter((u) => { u.pathname = `/v1/media/${task}/%2e%2e%2flink-secret`; }),
    alter((u) => { u.pathname = `/v1/media/${task}/out-1.png/extra`; }),
    alter((u) => { u.pathname = `/v1/media/${task}`; }),
    "http://localhost:8787/v1/media/",
  ];
  for (const bad of refusedLinks) {
    const response = await get(desk, String(bad));
    // (A path the URL parser folds back to the signed one is the signed one.)
    if (new URL(String(bad)).pathname === url.pathname && String(bad).includes(sig)) continue;
    assert.equal(response.status, 403, String(bad));
    assert.deepEqual(await response.json(), { error: { code: "link_invalid", message: "This link is not valid." } });
  }
  // The second file's own link works; each signature is for one file.
  assert.equal(await statusOf(two!.url), 200);

  // A symlink planted in the results folder is not followed, even with a valid signature for its name.
  const folder = join(dir, "files", task);
  writeFileSync(join(dir, "outside.png"), mockPng(2, 2, [0, 0, 0]));
  symlinkSync(join(dir, "outside.png"), join(folder, "out-3.png"));
  const secret = Buffer.from(readFileSync(join(dir, "link-secret"), "utf8"), "hex");
  const exp = url.searchParams.get("exp")!;
  const { createHmac } = await import("node:crypto");
  const forged = createHmac("sha256", secret).update(`${task}\nout-3.png\n${exp}`).digest("base64url");
  assert.equal(await statusOf(`http://localhost:8787/v1/media/${task}/out-3.png?exp=${exp}&sig=${forged}`), 404);

  // Byte ranges, as a browser's player asks for.
  const part = await get(desk, String(url), { range: "bytes=0-7" });
  assert.equal(part.status, 206);
  assert.deepEqual([...new Uint8Array(await part.arrayBuffer())], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.match(part.headers.get("content-range")!, /^bytes 0-7\/\d+$/);
  assert.equal((await get(desk, String(url), { range: "bytes=999999-" })).status, 416);
  const head = await get(desk, String(url), {}, "HEAD");
  assert.equal(head.status, 200);
  assert.equal((await head.arrayBuffer()).byteLength, 0);

  // Expired: the same link stops working; a fresh collect gives a new one while the files are kept.
  at += 3_600_000;
  const expired = await get(desk, String(url));
  assert.equal(expired.status, 403);
  assert.equal(((await expired.json()) as { error: { code: string } }).error.code, "link_expired");
  const again = await send(desk, { action: "collect", task });
  assert.equal(again.tokens, 0);
  assert.equal(await statusOf(again.content.files[0].url), 200);
  // A link never outlives the files: with 3 h of keeping left, it is cut to that.
  at += 2.5 * 3_600_000;
  const late = await send(desk, { action: "collect", task });
  assert.equal(late.content.files[0].url_expires, late.content.files_kept_until);
  // Once the files expire, the task and its files are gone.
  at += 3_600_000;
  desk.sweep();
  assert.equal(existsSync(folder), false);
  assert.equal(await statusOf(late.content.files[0].url), 403);
  assert.equal((await refusal(send(desk, { action: "status", task }))).code, "no_such_task");
  // The secret is private to its owner.
  if (process.platform !== "win32") assert.equal((await import("node:fs")).statSync(join(dir, "link-secret")).mode & 0o077, 0);
});

test("S7: a task answers only to the Budget that started it", async () => {
  const { desk } = deskFor("speech");
  const started = await send(desk, { action: "start", job: SPEECH }, BUDGET_A);
  await desk.idle();
  for (const action of ["status", "collect"]) {
    const other = await refusal(send(desk, { action, task: started.content.task }, BUDGET_B));
    assert.equal(other.code, "no_such_task");
    assert.equal(other.status, 404);
    // The same words as for a task that never was.
    const never = await refusal(send(desk, { action, task: `t_${"z".repeat(22)}` }, BUDGET_B));
    assert.equal(never.message, other.message);
  }
  // The same Budget address opened again later is another payer.
  assert.equal((await refusal(send(desk, { action: "collect", task: started.content.task }, { ...BUDGET_A, createdSlot: "101" }))).code, "no_such_task");
  // No verified payer, no task.
  assert.equal((await refusal(send(desk, { action: "status", task: started.content.task }, null))).code, "payer_unknown");
  assert.equal(desk.tasks()[0]!.collectedMs, undefined);
  assert.ok((await send(desk, { action: "collect", task: started.content.task }, BUDGET_A)).tokens > 0);
  // The prompt itself is not kept with the task, only its hash.
  assert.equal(JSON.stringify(desk.tasks()).includes("Ship the feature"), false);
});

test("S8: one Budget cannot pile up waiting or uncollected jobs, and the queue and disk are bounded", async () => {
  let release: (() => void) | undefined;
  const gate = () => new Promise<void>((go) => { release = go; });
  let waitFor = gate();
  const held: MediaAdapter = { run: async () => { await waitFor; return [mockWav(1)]; } };
  const { desk } = deskFor("speech", { adapter: held, media: { limits: { jobsPerBudget: 2, uncollectedPerBudget: 2, maxQueued: 2 } } });
  const a1 = await send(desk, { action: "start", job: { prompt: "one" } });
  await send(desk, { action: "start", job: { prompt: "two" } });
  const third = await refusal(send(desk, { action: "start", job: { prompt: "three" } }));
  assert.equal(third.code, "too_many_jobs");
  assert.equal(third.status, 429);
  // Another Budget still gets in, until the queue itself is full.
  await send(desk, { action: "start", job: { prompt: "b one" } }, BUDGET_B);
  const full = await refusal(send(desk, { action: "start", job: { prompt: "b two" } }, BUDGET_B));
  assert.equal(full.code, "provider_busy");
  assert.equal(full.retryAfterSeconds, 30);
  // A one-call job does not jump the queue.
  assert.equal((await refusal(send(desk, { action: "run", job: { prompt: "now" } }, LOCK))).code, "provider_busy");
  assert.equal((await send(desk, { action: "status", task: a1.content.task })).content.status, "running");
  release!();
  await desk.idle();
  // Two finished and uncollected: collect one before starting more.
  const blocked = await refusal(send(desk, { action: "start", job: { prompt: "four" } }));
  assert.equal(blocked.code, "collect_first");
  await send(desk, { action: "collect", task: a1.content.task });
  waitFor = Promise.resolve();
  await send(desk, { action: "start", job: { prompt: "four" } });
  await desk.idle();

  // No room on disk for one more file: refused at start.
  const tight = deskFor("speech", { media: { limits: { maxFileMb: 10 }, results: { maxStorageMb: 10 } }, adapter: { run: async () => [mockWav(1)] } });
  await send(tight.desk, { action: "run", job: { prompt: "fits" } });
  const noRoom = await refusal(send(tight.desk, { action: "start", job: { prompt: "does not" } }));
  assert.equal(noRoom.code, "storage_full");
});

test("S9: a lock pays for a one-call job only; start, status and collect need a Budget", async () => {
  const { desk } = deskFor("speech");
  for (const instruction of [{ action: "start", job: SPEECH }, { action: "status", task: `t_${"a".repeat(22)}` }, { action: "collect", task: `t_${"a".repeat(22)}` }]) {
    assert.equal((await refusal(send(desk, instruction, LOCK))).code, "budget_required");
    assert.equal((await refusal(send(desk, instruction, { ...LOCK, payment: "session" }))).code, "budget_required");
  }
  assert.equal(desk.tasks().length, 0);
  const ran = await send(desk, { action: "run", job: SPEECH }, LOCK, 7_000);
  assert.equal(ran.tokens, 3_733);
  assert.equal(ran.content.status, "ready");
  assert.equal((await get(desk, ran.content.files[0].url)).status, 200);
});

test("S10: after a restart a job that was running has failed and costs nothing; a finished one still collects", async () => {
  const dir = tmp();
  const never: MediaAdapter = { run: (job) => (job.prompt === "hangs" ? new Promise(() => undefined) : Promise.resolve([mockWav(1)])) };
  const first = deskFor("speech", { adapter: never, dir });
  const done = await send(first.desk, { action: "start", job: { prompt: "done" } });
  // The first job finishes; the second is running and a third waits when the provider stops.
  await new Promise((r) => setTimeout(r, 20));
  const running = await send(first.desk, { action: "start", job: { prompt: "hangs" } });
  const queued = await send(first.desk, { action: "start", job: { prompt: "waits" } }, BUDGET_B);
  assert.equal((await send(first.desk, { action: "status", task: running.content.task })).content.status, "running");

  const second = deskFor("speech", { adapter: never, dir });
  for (const [task, caller] of [[running.content.task, BUDGET_A], [queued.content.task, BUDGET_B]] as const) {
    const status = await send(second.desk, { action: "status", task }, caller);
    assert.equal(status.content.status, "failed");
    assert.match(status.content.error, /restarted before the job finished/);
    assert.equal((await refusal(send(second.desk, { action: "collect", task }, caller))).code, "job_failed");
  }
  const collected = await send(second.desk, { action: "collect", task: done.content.task });
  assert.equal(collected.tokens, 1_000);
  // Links signed before the restart still open: the secret is kept.
  assert.equal((await get(second.desk, collected.content.files[0].url)).status, 200);
  // And a collect made before a restart is remembered after it.
  const third = deskFor("speech", { adapter: never, dir });
  assert.equal((await send(third.desk, { action: "collect", task: done.content.task })).tokens, 0);
});

test("the speech and image adapters send only the checked job, cap what they read, and never follow a link", async () => {
  const sent: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
  const respond = (body: BodyInit, status = 200) => async (url: string, init: { headers: Record<string, string>; body: string }) => {
    sent.push({ url, headers: init.headers, body: JSON.parse(init.body) as Record<string, unknown> });
    return new Response(body, { status });
  };
  const options = { signal: new AbortController().signal, maxFileBytes: 100_000 };
  const speech = createOpenAiSpeechAdapter({ type: "openai-speech", baseUrl: "http://tts.local/v1", model: "kokoro", voices: ["af_heart", "am_michael"], format: "wav", apiKey: "k-1", apiKeyEnv: "MEDIA_API_KEY" }, respond(mockWav(1) as never) as never);
  const [wav] = await speech.run({ kind: "speech", prompt: "hello", voice: "am_michael" }, options);
  assert.equal(wavSeconds(wav!), 1);
  assert.deepEqual(sent[0], { url: "http://tts.local/v1/audio/speech", headers: { "content-type": "application/json", authorization: "Bearer k-1" }, body: { model: "kokoro", input: "hello", voice: "am_michael", response_format: "wav" } });
  // A body past the file limit is cut off, not buffered.
  const flood = createOpenAiSpeechAdapter({ type: "openai-speech", baseUrl: "http://tts.local/v1", model: "kokoro", voices: ["a"], format: "wav", apiKeyEnv: "X" }, respond(mockWav(30) as never) as never);
  await assert.rejects(flood.run({ kind: "speech", prompt: "hello" }, options), /larger than this provider's file limit/);
  // The server's status is passed on; its address and key never are.
  const down = createOpenAiSpeechAdapter({ type: "openai-speech", baseUrl: "http://tts.local/v1", model: "kokoro", voices: ["a"], format: "wav", apiKey: "k-1", apiKeyEnv: "X" }, (async () => { throw new Error("connect ECONNREFUSED http://tts.local/v1 Bearer k-1"); }) as never);
  await assert.rejects(down.run({ kind: "speech", prompt: "hello" }, options), (error: Error) => error.message === "the media model could not be reached");

  const b64 = Buffer.from(mockPng(4, 4, [1, 2, 3])).toString("base64");
  const images = createOpenAiImagesAdapter({ type: "openai-images", baseUrl: "http://img.local/v1", model: "z-image", sizes: ["512x512"], sendResponseFormat: true, apiKeyEnv: "X" }, respond(JSON.stringify({ data: [{ b64_json: b64 }, { b64_json: b64 }, { b64_json: b64 }] })) as never);
  const made = await images.run({ kind: "image", prompt: "a cat", count: 2 }, options);
  assert.equal(made.length, 2);
  assert.deepEqual(sent.at(-1)!.body, { model: "z-image", prompt: "a cat", n: 2, size: "512x512", response_format: "b64_json" });
  const linked = createOpenAiImagesAdapter({ type: "openai-images", baseUrl: "http://img.local/v1", model: "z", sizes: ["512x512"], sendResponseFormat: false, apiKeyEnv: "X" }, respond(JSON.stringify({ data: [{ url: "http://169.254.169.254/latest/meta-data" }] })) as never);
  await assert.rejects(linked.run({ kind: "image", prompt: "a cat", count: 1 }, options), /links are not followed/);
  assert.equal("response_format" in sent.at(-1)!.body, false);
  const failed = createOpenAiImagesAdapter({ type: "openai-images", baseUrl: "http://img.local/v1", model: "z", sizes: ["512x512"], sendResponseFormat: true, apiKeyEnv: "X" }, respond("busy", 503) as never);
  await assert.rejects(failed.run({ kind: "image", prompt: "a cat", count: 1 }, options), /status 503/);
});

// --- Through the handler, paid from a pooled Budget ---------------------------------------------

const pkcs8 = (k: Keypair) => createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(k.secretKey.subarray(0, 32))]), format: "der", type: "pkcs8" });
const signer = (k: Keypair) => (message: Uint8Array) => new Uint8Array(edSign(null, Buffer.from(message), pkcs8(k)));
const disc = (name: string) => createHash("sha256").update(name).digest().subarray(0, 8);
const CREATED = CURRENT_SLOT - 1_000n;

function budgetSetup(kind: Kind, reserved = 1_000_000n, busyProbe?: BusyProbe) {
  const payer = Keypair.generate().publicKey;
  const spender = Keypair.generate();
  const budgetKey = Keypair.generate().publicKey;
  const chain = fakeChain(null);
  const budget = Buffer.alloc(349);
  disc("account:Budget").copy(budget, 0);
  payer.toBuffer().copy(budget, 8);
  spender.publicKey.toBuffer().copy(budget, 40);
  USDC.toBuffer().copy(budget, 104);
  budget.writeBigUInt64LE(CREATED, 152);
  budget.writeBigUInt64LE(648_000n, 160);
  budget.writeBigUInt64LE(216_000n, 168);
  budget.writeBigUInt64LE(648_000n, 176);
  budget.writeBigUInt64LE(50_000_000n, 184);
  budget.writeBigUInt64LE(50_000_000n, 192);
  chain.accounts.set(budgetKey.toBase58(), { owner: PROGRAM, data: budget, lamports: 3_000_000n, executable: false });
  const reservation = Buffer.alloc(147);
  disc("account:Reservation").copy(reservation, 0);
  budgetKey.toBuffer().copy(reservation, 8);
  reservation.writeBigUInt64LE(CREATED, 40);
  provider.publicKey.toBuffer().copy(reservation, 48);
  ata(provider.publicKey).toBuffer().copy(reservation, 80);
  reservation.writeBigUInt64LE(reserved, 112);
  chain.accounts.set(reservationAddress(budgetKey, provider.publicKey, PROGRAM).toBase58(), { owner: PROGRAM, data: reservation, lamports: 1_500_000n, executable: false });

  const cfg = config({ ...(mediaFile(kind) as Record<string, unknown>), budgets: { enabled: true } } as never);
  const desk = createMediaDesk({ media: cfg.media!, publicUrl: cfg.publicUrl });
  const store = new MemoryBudgetSliceStore();
  const handler = createProviderHandler(cfg, { chain, upstream: desk.upstream, media: desk, replayStore: new MemoryNonceReplayStore(), budgetSlices: store, ...(busyProbe ? { busyProbe } : {}), signMessage: (m) => edSign(null, m, pkcs8(provider)), now: () => new Date("2026-12-05T00:00:00.000Z") });
  let sequence = 0;
  /** One Budget-paid call carrying a media instruction. A served call takes the next number; a refused one does not. */
  const call = async (instruction: Record<string, unknown>, maxTokens = 7_000) => {
    const body = JSON.stringify({ messages: [{ role: "user", content: JSON.stringify(instruction) }], max_tokens: maxTokens });
    const headers = await budgetRequestHeaders({ genesisHash: SOLANA_GENESIS_HASHES["solana-devnet"], action: "call", budget: budgetKey, createdSlot: CREATED, provider: provider.publicKey, sequence: sequence + 1, body }, signer(spender));
    const response = await handler(new Request("http://localhost:8787/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json", ...headers }, body }));
    if (response.status === 200) sequence += 1;
    return response;
  };
  return { handler, call, desk, store, budgetKey, cfg };
}
const answerOf = async (response: Response) => {
  const text = await response.text();
  const body = JSON.parse(text) as { choices: [{ message: { content: string } }]; error?: { code: string; message: string }; charged?: boolean };
  return { text, body, content: body.choices ? (JSON.parse(body.choices[0].message.content) as Record<string, any>) : undefined };
};

test("through the handler: a Budget pays seconds times price once, the receipt covers the files, and the link downloads with no payment", async () => {
  const { handler, call, desk, store, budgetKey } = budgetSetup("speech");
  const started = await call({ action: "start", job: SPEECH });
  assert.equal(started.status, 200, await started.clone().text());
  const task = (await answerOf(started)).content!.task as string;
  assert.equal((await store.get(budgetKey.toBase58()))!.spent, "0");
  await desk.idle();

  // Not the model failing: the provider's own words and code reach the buyer, nothing is charged, the call number is not used up.
  const cheap = await call({ action: "collect", task }, 10);
  assert.equal(cheap.status, 400);
  const refusedBody = (await answerOf(cheap)).body;
  assert.equal(refusedBody.error!.code, "max_too_low");
  assert.match(refusedBody.error!.message, /Nothing was charged; call 2 can be sent again\.$/);
  assert.equal(refusedBody.charged, false);
  const missing = await call({ action: "status", task: `t_${"q".repeat(22)}` });
  assert.equal(missing.status, 404);
  assert.equal((await answerOf(missing)).body.error!.code, "no_such_task");

  const collected = await call({ action: "collect", task });
  assert.equal(collected.status, 200, await collected.clone().text());
  const { text, content } = await answerOf(collected);
  // 3.733 s at 0.02 USDC a second: 3733 ms x 20 base units.
  assert.equal(content!.billed.units, 3_733);
  assert.equal((await store.get(budgetKey.toBase58()))!.spent, String(3_733 * 20));
  const signed = JSON.parse(Buffer.from(collected.headers.get(PROVIDER_RECEIPT_HEADER)!, "base64url").toString("utf8")) as SignedReddiReceiptV2;
  assert.equal(verifyReddiReceiptV2(signed, { providerId: provider.publicKey.toBase58(), budget: { address: budgetKey.toBase58() } }).ok, true);
  // The signed answer hash covers the file's sha256 and size.
  assert.equal((signed as unknown as { receipt: { responseHash: string } }).receipt.responseHash, createHash("sha256").update(text).digest("hex"));
  assert.ok(text.includes(content!.files[0].sha256));

  // Zero-charge calls are signed too: the start's receipt names the Budget.
  const startReceipt = JSON.parse(Buffer.from(started.headers.get(PROVIDER_RECEIPT_HEADER)!, "base64url").toString("utf8")) as SignedReddiReceiptV2;
  assert.equal(verifyReddiReceiptV2(startReceipt, { providerId: provider.publicKey.toBase58(), budget: { address: budgetKey.toBase58() } }).ok, true);

  // The link is a plain GET on the provider: no payment header.
  const download = await handler(new Request(content!.files[0].url));
  assert.equal(download.status, 200);
  // No page was listed in cors.allowOrigins, so none may read the file, and nothing limits where it may be embedded.
  assert.equal(download.headers.get("access-control-allow-origin"), null);
  assert.equal(download.headers.get("cross-origin-resource-policy"), null);
  assert.equal(createHash("sha256").update(Buffer.from(await download.arrayBuffer())).digest("hex"), content!.files[0].sha256);
  assert.equal((await handler(new Request(`${content!.files[0].url}x`))).status, 403);

  // Collected again: files again, nothing more spent.
  const again = await call({ action: "collect", task });
  assert.equal((await answerOf(again)).content!.billed.units, 0);
  assert.equal((await store.get(budgetKey.toBase58()))!.spent, String(3_733 * 20));
});

test("through the handler: a job the slice cannot cover is refused before it starts", async () => {
  // The slice holds 0.05 USDC; a 7 s worst case at 0.02 a second is 0.14.
  const { call, desk } = budgetSetup("speech", 50_000n);
  const response = await call({ action: "start", job: SPEECH });
  assert.notEqual(response.status, 200);
  assert.equal((await answerOf(response)).body.charged, false);
  assert.equal(desk.tasks().length, 0);
});

test("a provider without media serves no file route", async () => {
  const handler = createProviderHandler(config(), { chain: fakeChain(null), upstream: { async createChatCompletion() { return {}; } }, replayStore: new MemoryNonceReplayStore(), signMessage: () => new Uint8Array(64) });
  assert.equal((await handler(new Request(`http://localhost:8787/v1/media/t_${"a".repeat(22)}/out-1.wav?exp=1&sig=x`))).status, 404);
});

test("S12 doctor: a media provider is proved with one unpaid test job and its signed link", async () => {
  const cfg = config({ ...(mediaFile("speech") as Record<string, unknown>), budgets: { enabled: true } } as never);
  const desk = createMediaDesk({ media: cfg.media!, publicUrl: cfg.publicUrl, inspectOnly: true });
  const fetched: string[] = [];
  const run = (fetchStatus: number | "down", mediaDesk: Pick<MediaDesk, "tryJob"> = desk) =>
    runDoctor({
      config: cfg, chain: fakeChain(null), key: { ok: true } as never, mediaDesk, canWrite: () => true, reach: { getJson: async () => ({ status: 200, body: {} }) } as never,
      fetchImpl: async (url) => {
        fetched.push(url);
        if (fetchStatus === "down") throw new Error("down");
        if (!url.includes("/v1/media/")) return { ok: false, status: 404 };
        // The real file route answers for the link doctor made.
        return fetchStatus === 200 ? { ok: true, status: (await desk.serveFile(new Request(url))).status } : { ok: false, status: fetchStatus };
      },
    });
  const find = (result: Awaited<ReturnType<typeof runDoctor>>, name: string) => result.checks.find((c) => c.name === name);
  const good = await run(200);
  assert.match(find(good, "Configuration")!.detail, /speech from test\/model-1, 20 USDC per million milliseconds, at most 60 s a job/);
  assert.equal(find(good, "Media model")!.status, "warn");
  assert.equal(find(good, "Media test job")!.status, "pass");
  assert.match(find(good, "Media test job")!.detail, /a test job made 1\.667 s of speech \(wav\), \d+ bytes, in [\d.]+ s; nothing was charged/);
  assert.equal(find(good, "Media links")!.status, "pass");
  assert.equal(find(good, "Model"), undefined);
  assert.equal(find(good, "Cold start"), undefined);
  // The test file is removed afterwards, and no job list was written beside a live provider's.
  assert.equal((await desk.serveFile(new Request(fetched.find((u) => u.includes("/v1/media/"))!))).status, 404);
  assert.equal(existsSync(join(cfg.media!.results.dir, "tasks.jsonl")), false);

  assert.equal(find(await run("down"), "Media links")!.status, "warn");
  assert.equal(find(await run(403), "Media links")!.status, "fail");
  const broken = await run(200, { tryJob: async () => ({ ok: false, detail: "the media model could not be reached" }) });
  assert.equal(find(broken, "Media test job")!.status, "fail");
  assert.equal(broken.ok, false);
});

test("over real HTTP the file arrives byte for byte, and a range is honoured", async () => {
  const { serve } = await import("../src/server.js");
  const { handler, call, desk } = budgetSetup("video");
  const ran = await answerOf(await call({ action: "run", job: { prompt: "a kite", seconds: 1 } }, 1_020));
  const file = ran.content!.files[0] as { url: string; sha256: string; bytes: number; type: string; seconds: number };
  assert.equal(file.type, "video/mp4");
  assert.equal(file.seconds, 1);
  assert.equal(ran.content!.billed.units, 1_000);
  const server = serve(handler, "http://localhost:8787");
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  try {
    const port = (server.address() as { port: number }).port;
    const local = file.url.replace("http://localhost:8787", `http://127.0.0.1:${port}`);
    const whole = await fetch(local);
    assert.equal(whole.status, 200);
    const bytes = Buffer.from(await whole.arrayBuffer());
    // An MP4 is not valid UTF-8: it survives only if the server sends bytes, not text.
    assert.equal(bytes.length, file.bytes);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), file.sha256);
    const part = await fetch(local, { headers: { range: "bytes=4-7" } });
    assert.equal(part.status, 206);
    assert.equal(Buffer.from(await part.arrayBuffer()).toString("latin1"), "ftyp");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await desk.idle();
  }
});

test("a page listed in cors.allowOrigins may fetch a result file in parts and read its length; another page may not", async () => {
  const cfg = config({ ...(mediaFile("speech") as Record<string, unknown>), cors: { allowOrigins: ["http://localhost:5173"] } } as never);
  const desk = createMediaDesk({ media: cfg.media!, publicUrl: cfg.publicUrl });
  const handler = createProviderHandler(cfg, { chain: {} as never, upstream: desk.upstream, media: desk, replayStore: new MemoryNonceReplayStore(), signMessage: (m) => edSign(null, m, pkcs8(provider)) });
  const preflight = await handler(new Request("http://localhost:8787/v1/media/t_x/out-1.wav", { method: "OPTIONS", headers: { origin: "http://localhost:5173", "access-control-request-method": "GET", "access-control-request-headers": "range" } }));
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get("access-control-allow-headers")!, /\brange\b/);
  assert.match(preflight.headers.get("access-control-allow-methods")!, /\bHEAD\b/);
  // Even a refusal is readable by the listed page, so it can say what went wrong.
  const listed = await handler(new Request("http://localhost:8787/v1/media/t_x/out-1.wav?exp=1&sig=x", { headers: { origin: "http://localhost:5173" } }));
  assert.equal(listed.headers.get("access-control-allow-origin"), "http://localhost:5173");
  assert.match(listed.headers.get("access-control-expose-headers")!, /content-range/);
  const other = await handler(new Request("http://localhost:8787/v1/media/t_x/out-1.wav?exp=1&sig=x", { headers: { origin: "https://elsewhere.example" } }));
  assert.equal(other.headers.get("access-control-allow-origin"), null);
});

test("while the GPU is busy a new job is turned away, but status and collect of a job still answer", async () => {
  let busy = false;
  const { call, desk } = budgetSetup("speech", 1_000_000n, { check: async () => (busy ? { busy: true, detail: "test" } : { busy: false }) });
  const started = await call({ action: "start", job: SPEECH });
  assert.equal(started.status, 200, await started.clone().text());
  const task = (await answerOf(started)).content!.task as string;
  await desk.idle();
  // The provider's own job, or its other work, holds the GPU.
  busy = true;
  const second = await call({ action: "start", job: SPEECH });
  assert.equal(second.status, 503);
  assert.equal((await answerOf(second)).body.error!.code, "provider_busy");
  const run = await call({ action: "run", job: SPEECH });
  assert.equal(run.status, 503);
  const status = await call({ action: "status", task }, 1);
  assert.equal(status.status, 200, await status.clone().text());
  assert.equal((await answerOf(status)).content!.status, "ready");
  const collected = await call({ action: "collect", task });
  assert.equal(collected.status, 200);
  assert.equal((await answerOf(collected)).content!.billed.units, 3_733);
  // Not a JSON instruction: treated as work, so the busy check applies.
  assert.equal(desk.upstream.light!([{ role: "user", content: "status please" }]), false);
});

test("a media provider asks a Budget for a slice of two worst-case calls unless it sets another number", () => {
  assert.equal(config(mediaFile("speech")).budgets.reserveCalls, 2);
  assert.equal(config({ ...(mediaFile("speech") as Record<string, unknown>), budgets: { enabled: true, reserveCalls: 5 } } as never).budgets.reserveCalls, 5);
  assert.equal(config({}).budgets.reserveCalls, 10);
});

test("a provider is a media provider or a decision provider, never both", () => {
  const parsed = parseProviderConfig({ ...configFile(mediaFile("speech")), budgets: { enabled: true }, decision: { answers: ["yes", "no"] } } as never, {});
  assert.equal(parsed.ok, false);
  assert.match(parsed.ok ? "" : parsed.errors.join("\n"), /sells media jobs or decisions, not both/);
});
