import { test } from "node:test";
import assert from "node:assert/strict";
import { Gateway } from "../src/gateway.js";
import { signDeskRequest, signLink } from "../src/auth.js";

const BUDGET = "CcSH3XrYivZhbeGnEWx498dWa6A4fUNPwEsUyJotBWCy";
const OTHER_BUDGET = "9Zv4HWNRt5WzSjBkbmJnGPtAT7vrcG8NxTzcd2iGF576";
const RUNNER = "r".repeat(40);
const SECRETS = { script: "s".repeat(40), voice: "v".repeat(40), video: "w".repeat(40), stitch: "x".repeat(40), image: "i".repeat(40), lipsync: "y".repeat(40), music: "m".repeat(40), transcribe: "t".repeat(40), voiceclone: "c".repeat(40) };

class FakeStore {
  constructor() {
    this.map = new Map();
  }
  async get(k) {
    return structuredClone(this.map.get(k));
  }
  async put(k, v) {
    this.map.set(k, structuredClone(v));
  }
  async delete(k) {
    this.map.delete(k);
  }
  async list({ prefix }) {
    return new Map([...this.map].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v)]));
  }
}

class FakeKV {
  constructor() {
    this.map = new Map();
  }
  async put(k, v, opts) {
    this.map.set(k, { v: new Uint8Array(v), opts });
  }
  async get(k, opts) {
    const e = this.map.get(k);
    if (!e) return null;
    return (opts?.type ?? opts) === "arrayBuffer" ? e.v.slice().buffer : new Blob([e.v]).stream();
  }
  async delete(k) {
    this.map.delete(k);
  }
}

function setup(envOver = {}) {
  let clock = Date.parse("2026-11-28T00:00:00Z");
  const env = {
    RUNNER_TOKEN: RUNNER,
    LINK_SECRET: "l".repeat(40),
    ...Object.fromEntries(Object.entries(SECRETS).map(([d, s]) => [`DESK_SECRET_${d.toUpperCase()}`, s])),
    ...envOver,
  };
  const files = new FakeKV();
  const gw = new Gateway(new FakeStore(), files, env, () => clock);
  const advance = (ms) => (clock += ms);
  const now = () => clock;

  async function desk(name, method, path, body, { secret = SECRETS[name], tsOffset = 0, reuse } = {}) {
    const raw = body === undefined ? "" : JSON.stringify(body);
    const timestamp = String(Math.floor(clock / 1000) + tsOffset);
    const nonce = reuse?.nonce ?? crypto.randomUUID().replace(/-/g, "");
    const sig = reuse?.sig ?? (await signDeskRequest(secret, { method, path, body: raw, timestamp, nonce }));
    const req = new Request(`https://gw.example${path}`, {
      method,
      body: method === "GET" ? undefined : raw,
      headers: { "x-rap-desk": name, "x-rap-timestamp": timestamp, "x-rap-nonce": nonce, "x-rap-signature": sig, "content-type": "application/json" },
    });
    const res = await gw.handle(req);
    const type = res.headers.get("content-type") || "";
    return { status: res.status, body: type.includes("json") ? await res.json() : await res.arrayBuffer(), sig, nonce, res };
  }

  async function runner(method, path, body, { token = RUNNER, type = "application/json" } = {}) {
    const init = { method, headers: { authorization: `Bearer ${token}`, "content-type": type } };
    if (body !== undefined) init.body = body instanceof Uint8Array ? body : JSON.stringify(body);
    const res = await gw.handle(new Request(`https://gw.example${path}`, init));
    return { status: res.status, body: res.status === 204 ? null : await res.json() };
  }

  /** Plays the rtwin1 runner: takes the next task, reports it, uploads files and reports ready. */
  async function runNext(files = { "out.png": "image/png" }, job = "20261128-000000-001") {
    const next = await runner("GET", "/v1/runner/next");
    if (next.status === 204) return null;
    const id = next.body.task;
    assert.equal((await runner("POST", `/v1/runner/tasks/${id}`, { rgpu_job: job, status: "queued" })).status, 200);
    for (const [name, type] of Object.entries(files)) {
      const up = await runner("PUT", `/v1/runner/tasks/${id}/files/${name}`, new Uint8Array([1, 2, 3, 4]), { type });
      assert.equal(up.status, 200, JSON.stringify(up.body));
    }
    const done = await runner("POST", `/v1/runner/tasks/${id}`, { rgpu_job: job, status: "ready", outputs: Object.keys(files) });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    return next.body;
  }

  return { gw, env, files, desk, runner, runNext, advance, now };
}

const scriptJob = { budget: BUDGET, job: { kind: "text", prompt: "Write a 20 second script about agents paying agents." } };

test("health is public and says only whether the gateway is paused", async () => {
  const { gw } = setup();
  const res = await gw.handle(new Request("https://gw.example/health"));
  assert.deepEqual(await res.json(), { ok: true, paused: false, runner_online: false });
});

test("health shows the runner online for a minute after it last polled", async () => {
  const { gw, runner, advance } = setup();
  await runner("GET", "/v1/runner/next");
  assert.equal((await (await gw.handle(new Request("https://gw.example/health"))).json()).runner_online, true);
  advance(61_000);
  assert.equal((await (await gw.handle(new Request("https://gw.example/health"))).json()).runner_online, false);
});

test("without a link secret no links are made or honoured", async () => {
  const { gw } = setup({ LINK_SECRET: "" });
  const res = await gw.handle(new Request("https://gw.example/f/t_aaaaaaaaaaaaaaaaaaaa/a.mp4?e=9999999999&s=" + "0".repeat(64)));
  assert.equal(res.status, 503);
});

test("desk calls need a valid signature from a known desk", async () => {
  const { desk } = setup();
  assert.equal((await desk("script", "POST", "/v1/tasks", scriptJob)).status, 201);
  assert.equal((await desk("script", "POST", "/v1/tasks", scriptJob, { secret: "z".repeat(40) })).status, 401);
  assert.equal((await desk("nobody", "POST", "/v1/tasks", scriptJob, { secret: "z".repeat(40) })).status, 401);
  assert.equal((await desk("script", "POST", "/v1/tasks", scriptJob, { tsOffset: -120 })).status, 401);
  assert.equal((await desk("script", "POST", "/v1/tasks", scriptJob, { secret: SECRETS.voice })).status, 401);
});

test("a desk with no secret configured, or a short one, is refused", async () => {
  const { desk } = setup({ DESK_SECRET_SCRIPT: "short" });
  assert.equal((await desk("script", "POST", "/v1/tasks", scriptJob, { secret: "short" })).status, 401);
});

test("a signed request cannot be replayed", async () => {
  const { desk } = setup();
  const first = await desk("script", "POST", "/v1/tasks", scriptJob);
  assert.equal(first.status, 201);
  assert.equal((await desk("script", "POST", "/v1/tasks", scriptJob, { reuse: { sig: first.sig, nonce: first.nonce } })).status, 401);
});

test("a tampered body fails the signature", async () => {
  const { gw } = setup();
  const timestamp = String(Math.floor(Date.parse("2026-11-28T00:00:00Z") / 1000));
  const nonce = "n".repeat(20);
  const sig = await signDeskRequest(SECRETS.script, { method: "POST", path: "/v1/tasks", body: JSON.stringify(scriptJob), timestamp, nonce });
  const res = await gw.handle(
    new Request("https://gw.example/v1/tasks", {
      method: "POST",
      body: JSON.stringify({ ...scriptJob, job: { ...scriptJob.job, prompt: "something else" } }),
      headers: { "x-rap-desk": "script", "x-rap-timestamp": timestamp, "x-rap-nonce": nonce, "x-rap-signature": sig },
    }),
  );
  assert.equal(res.status, 401);
});

test("each desk may only run its own kind of job, with fixed models", async () => {
  const { desk, gw } = setup();
  assert.equal((await desk("script", "POST", "/v1/tasks", { budget: BUDGET, job: { kind: "video", prompt: "x" } })).status, 400);
  assert.equal((await desk("voice", "POST", "/v1/tasks", { budget: BUDGET, job: { kind: "text", prompt: "x" } })).status, 400);
  const withModel = await desk("script", "POST", "/v1/tasks", { budget: BUDGET, job: { kind: "text", prompt: "x", model: "huge:400b" } });
  assert.equal(withModel.status, 400);
  assert.match(withModel.body.error, /model/);
  const ok = await desk("video", "POST", "/v1/tasks", { budget: BUDGET, job: { kind: "image", prompt: "a calm office", params: { seed: 7 } } });
  assert.equal(ok.status, 201);
  const stored = await gw.getTask(ok.body.task);
  assert.deepEqual(stored.job, { kind: "image", model: "z-image-turbo", prompt: "a calm office", params: { width: 832, height: 480, seed: 7 } });
  const big = await desk("video", "POST", "/v1/tasks", { budget: BUDGET, job: { kind: "image", prompt: "x", params: { width: 4096 } } });
  assert.equal(big.status, 400);
});

test("the image desk picks the model and size from fixed styles and sizes", async () => {
  const { desk, gw } = setup();
  const plain = await desk("image", "POST", "/v1/tasks", { budget: BUDGET, job: { kind: "image", prompt: "a jar of coins on a desk" } });
  assert.equal(plain.status, 201);
  assert.deepEqual((await gw.getTask(plain.body.task)).job, { kind: "image", model: "z-image-turbo", prompt: "a jar of coins on a desk", params: { width: 1024, height: 1024 } });
  const painted = await desk("image", "POST", "/v1/tasks", { budget: BUDGET, job: { kind: "image", prompt: "a garden", params: { size: "portrait", style: "painterly", seed: 3 } } });
  assert.equal(painted.status, 201);
  assert.deepEqual((await gw.getTask(painted.body.task)).job, { kind: "image", model: "flux2-klein-4b", prompt: "a garden", params: { width: 576, height: 1024, seed: 3 } });
  for (const params of [{ size: "huge" }, { style: "sdxl" }, { width: 2048 }, { model: "flux-schnell" }, { seed: -1 }]) {
    assert.equal((await desk("image", "POST", "/v1/tasks", { budget: OTHER_BUDGET, job: { kind: "image", prompt: "x", params } })).status, 400, JSON.stringify(params));
  }
  assert.equal((await desk("image", "POST", "/v1/tasks", { budget: OTHER_BUDGET, job: { kind: "image", prompt: "x", model: "sdxl" } })).status, 400);
  assert.equal((await desk("image", "POST", "/v1/tasks", { budget: OTHER_BUDGET, job: { kind: "video", prompt: "x" } })).status, 400);
  assert.equal((await desk("image", "POST", "/v1/tasks", { budget: OTHER_BUDGET, job: { kind: "image", prompt: "x".repeat(1501) } })).status, 400);
});

test("the image desk may hold four active tasks per Budget", async () => {
  const { desk } = setup();
  const job = { kind: "image", prompt: "a calm office" };
  for (let i = 0; i < 4; i++) assert.equal((await desk("image", "POST", "/v1/tasks", { budget: BUDGET, job })).status, 201);
  assert.equal((await desk("image", "POST", "/v1/tasks", { budget: BUDGET, job })).status, 429);
});

test("a lip-sync takes a RAP-made frame and voice, needs consent, and keeps the consent record 90 days", async () => {
  const { desk, runner, runNext, gw, advance } = setup();
  const frame = (await desk("image", "POST", "/v1/tasks", { budget: BUDGET, job: { kind: "image", prompt: "a friendly shopkeeper" } })).body;
  await runNext({ "out.png": "image/png" }, "20261128-000000-001");
  const voice = (await desk("voice", "POST", "/v1/tasks", { budget: BUDGET, job: { kind: "speech", prompt: "Welcome in." } })).body;
  await runNext({ "voice.wav": "audio/wav" }, "20261128-000000-002");
  const script = (await desk("script", "POST", "/v1/tasks", { budget: BUDGET, job: { kind: "text", prompt: "hi" } })).body;
  await runNext({ "script.md": "text/markdown; charset=utf-8" }, "20261128-000000-003");
  const consent = { subject: "synthetic", statement: "A made-up shopkeeper from our Image desk, voiced by a preset voice." };
  const job = { kind: "video", image_from: { task: frame.task, file: "out.png" }, audio_from: { task: voice.task, file: "voice.wav" }, consent };

  const refused = [
    { ...job, consent: undefined },
    { ...job, consent: { subject: "celebrity", statement: consent.statement } },
    { ...job, consent: { subject: "self", statement: "ok" } },
    { ...job, consent: { ...consent, extra: 1 } },
    { ...job, audio_from: { task: voice.task, file: "voice.mp3" } },
    { ...job, image_from: { task: voice.task, file: "voice.png" } }, // a frame must come from the image or video desk
    { ...job, audio_from: { task: script.task, file: "script.wav" } }, // speech must come from the voice desk
    { ...job, params: { frames: 81 } },
    { ...job, model: "wan22-i2v-14b" },
    { ...job, kind: "image" },
  ];
  for (const bad of refused) {
    const res = await desk("lipsync", "POST", "/v1/tasks", { budget: BUDGET, job: JSON.parse(JSON.stringify(bad)) });
    assert.equal(res.status, 400, JSON.stringify([bad, res.body]));
  }
  assert.equal((await desk("lipsync", "POST", "/v1/tasks", { budget: OTHER_BUDGET, job })).status, 404, "inputs must be in the same Budget");
  assert.equal((await desk("video", "POST", "/v1/tasks", { budget: BUDGET, job: { ...job, kind: "video" } })).status, 400, "only the lip-sync desk takes audio_from");

  const ok = await desk("lipsync", "POST", "/v1/tasks", { budget: BUDGET, job });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const next = await runner("GET", "/v1/runner/next");
  assert.deepEqual(next.body.job, {
    kind: "video",
    model: "wan22-s2v-14b",
    prompt: "a person speaking naturally",
    params: { frames: 77 },
    image_from: { job: "20261128-000000-001", file: "out.png" },
    audio_from: { job: "20261128-000000-002", file: "voice.wav" },
  }, "refs become rgpu job ids and the consent record never reaches the GPU");
  await runner("POST", `/v1/runner/tasks/${next.body.task}`, { rgpu_job: "20261128-000000-004", status: "failed", error: "test" });

  const record = await gw.consentRecord(ok.body.task);
  assert.deepEqual([record.consent.subject, record.consent.statement, record.desk], ["synthetic", consent.statement, "lipsync"]);
  advance(9 * 24 * 3600 * 1000);
  await runner("GET", "/v1/runner/next"); // prunes tasks older than 8 days
  assert.equal(await gw.getTask(ok.body.task), undefined);
  assert.equal((await gw.consentRecord(ok.body.task)).consent.statement, consent.statement, "kept after the task is pruned");
  await gw.sweep();
  assert.ok(await gw.consentRecord(ok.body.task), "not swept before 90 days");
  advance(82 * 24 * 3600 * 1000);
  await gw.sweep();
  assert.equal(await gw.consentRecord(ok.body.task), null, "swept after 90 days");
});

test("the music desk runs instrumental ACE-Step tracks of 10 to 120 s and its FLAC keeps its type", async () => {
  const { desk, runner, gw } = setup();
  const ok = await desk("music", "POST", "/v1/tasks", { budget: BUDGET, job: { kind: "music", prompt: "warm lo-fi, soft keys", params: { seconds: 45, bpm: 84, seed: 9 } } });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.deepEqual((await gw.getTask(ok.body.task)).job, { kind: "music", model: "ace15-xl-turbo", prompt: "warm lo-fi, soft keys", params: { seconds: 45, bpm: 84, seed: 9 } });
  const plain = await desk("music", "POST", "/v1/tasks", { budget: OTHER_BUDGET, job: { kind: "music", prompt: "drums" } });
  assert.equal((await gw.getTask(plain.body.task)).job.params.seconds, 30);
  for (const params of [{ seconds: 5 }, { seconds: 121 }, { bpm: 300 }, { key: "C major" }, { lyrics: "la la" }]) {
    assert.equal((await desk("music", "POST", "/v1/tasks", { budget: OTHER_BUDGET, job: { kind: "music", prompt: "x", params } })).status, 400, JSON.stringify(params));
  }
  assert.equal((await desk("music", "POST", "/v1/tasks", { budget: OTHER_BUDGET, job: { kind: "music", prompt: "x", model: "other" } })).status, 400);
  assert.equal((await desk("music", "POST", "/v1/tasks", { budget: OTHER_BUDGET, job: { kind: "speech", prompt: "x" } })).status, 400);
  assert.equal((await desk("voice", "POST", "/v1/tasks", { budget: OTHER_BUDGET, job: { kind: "music", prompt: "x" } })).status, 400);

  const next = await runner("GET", "/v1/runner/next");
  await runner("POST", `/v1/runner/tasks/${next.body.task}`, { rgpu_job: "20261128-000000-009", status: "running" });
  assert.equal((await runner("PUT", `/v1/runner/tasks/${next.body.task}/files/track.flac`, new Uint8Array([1, 2]), { type: "audio/flac" })).status, 200);
  assert.equal((await gw.getTask(next.body.task)).files["track.flac"].type, "audio/flac");
});

test("prompts and params have limits", async () => {
  const { desk } = setup();
  assert.equal((await desk("script", "POST", "/v1/tasks", { budget: BUDGET, job: { kind: "text", prompt: "x".repeat(4001) } })).status, 400);
  assert.equal((await desk("voice", "POST", "/v1/tasks", { budget: BUDGET, job: { kind: "speech", prompt: "hi", params: { speed: 5 } } })).status, 400);
  assert.equal((await desk("script", "POST", "/v1/tasks", { budget: "not-a-budget", job: scriptJob.job })).status, 400);
  assert.equal((await desk("script", "POST", "/v1/tasks", { ...scriptJob, extra: 1 })).status, 400);
});

test("one active task per desk per Budget (video may hold five)", async () => {
  const { desk } = setup();
  assert.equal((await desk("script", "POST", "/v1/tasks", scriptJob)).status, 201);
  assert.equal((await desk("script", "POST", "/v1/tasks", scriptJob)).status, 429);
  assert.equal((await desk("script", "POST", "/v1/tasks", { ...scriptJob, budget: OTHER_BUDGET })).status, 201);
});

test("the runner needs its token, and plays the whole chain: still, clip, voice, stitch", async () => {
  const { desk, runner, runNext, gw } = setup();
  assert.equal((await runner("GET", "/v1/runner/next", undefined, { token: "wrong" })).status, 401);

  const still = (await desk("video", "POST", "/v1/tasks", { budget: BUDGET, job: { kind: "image", prompt: "office water cooler" } })).body;
  const clip = await desk("video", "POST", "/v1/tasks", { budget: BUDGET, job: { kind: "video", prompt: "slow push in", image_from: { task: still.task, file: "out.png" } } });
  assert.equal(clip.status, 201);
  const voice = (await desk("voice", "POST", "/v1/tasks", { budget: BUDGET, job: { kind: "speech", prompt: "Agents hire agents.", params: { voice: "af_bella" } } })).body;

  // The clip waits for its still, then runs before the later voice task.
  assert.equal((await runner("GET", "/v1/runner/next")).status, 200);
  await runner("POST", `/v1/runner/tasks/${still.task}`, { rgpu_job: "20261128-000000-001", status: "running" });
  assert.equal((await runner("GET", "/v1/runner/next")).body.task, voice.task, "the clip cannot run before its still is ready");
  await runner("POST", `/v1/runner/tasks/${voice.task}`, { rgpu_job: "20261128-000000-002", status: "queued" });
  await runner("PUT", `/v1/runner/tasks/${voice.task}/files/voice.wav`, new Uint8Array([7]), { type: "audio/wav" });
  await runner("POST", `/v1/runner/tasks/${voice.task}`, { rgpu_job: "20261128-000000-002", status: "ready", outputs: ["voice.wav"] });
  await runner("PUT", `/v1/runner/tasks/${still.task}/files/out.png`, new Uint8Array([5]), { type: "image/png" });
  await runner("POST", `/v1/runner/tasks/${still.task}`, { rgpu_job: "20261128-000000-001", status: "ready", outputs: ["out.png"] });
  const third = await runner("GET", "/v1/runner/next");
  assert.equal(third.body.task, clip.body.task);
  assert.deepEqual(third.body.job.image_from, { job: "20261128-000000-001", file: "out.png" }, "task refs become rgpu job ids");
  await runner("POST", `/v1/runner/tasks/${third.body.task}`, { rgpu_job: "20261128-000000-003", status: "running", stage: "sampling", progress: 0.5 });
  assert.equal((await runner("GET", "/v1/runner/next")).status, 204, "a claimed task is never handed out twice");
  await runner("PUT", `/v1/runner/tasks/${third.body.task}/files/clip.mp4`, new Uint8Array([9, 9]), { type: "video/mp4" });
  await runner("POST", `/v1/runner/tasks/${third.body.task}`, { rgpu_job: "20261128-000000-003", status: "ready", outputs: ["clip.mp4"] });

  const stitch = await desk("stitch", "POST", "/v1/tasks", {
    budget: BUDGET,
    job: { kind: "stitch", params: { clips: [{ task: clip.body.task, file: "clip.mp4" }], audio: { task: voice.task, file: "voice.wav" } } },
  });
  assert.equal(stitch.status, 201, JSON.stringify(stitch.body));
  const s = await runner("GET", "/v1/runner/next");
  assert.deepEqual(s.body.job.params.clips, [{ job: "20261128-000000-003", file: "clip.mp4" }]);
  assert.deepEqual(s.body.job.params.audio, { job: "20261128-000000-002", file: "voice.wav" });
  assert.equal(s.body.job.params.width, 832);

  const view = await desk("video", "GET", `/v1/tasks/${clip.body.task}`);
  assert.equal(view.body.status, "ready");
  assert.equal(view.body.files["clip.mp4"].size, 2);
  assert.match(view.body.files["clip.mp4"].sha256, /^[0-9a-f]{64}$/);
  assert.ok((await gw.getTask(clip.body.task)).files["clip.mp4"].hosted_until);
});

test("references must be tasks in the same Budget that have not failed", async () => {
  const { desk, runner } = setup();
  const voice = (await desk("voice", "POST", "/v1/tasks", { budget: OTHER_BUDGET, job: { kind: "speech", prompt: "hi" } })).body;
  const cross = await desk("stitch", "POST", "/v1/tasks", { budget: BUDGET, job: { kind: "stitch", params: { clips: [{ task: voice.task, file: "a.mp4" }] } } });
  assert.equal(cross.status, 404);
  const urlRef = await desk("stitch", "POST", "/v1/tasks", { budget: BUDGET, job: { kind: "stitch", params: { clips: [{ task: "https://evil.example/a.mp4", file: "a.mp4" }] } } });
  assert.equal(urlRef.status, 400);
  const next = await runner("GET", "/v1/runner/next");
  await runner("POST", `/v1/runner/tasks/${next.body.task}`, { status: "failed", error: "boom" });
  const afterFail = await desk("stitch", "POST", "/v1/tasks", { budget: OTHER_BUDGET, job: { kind: "stitch", params: { clips: [{ task: voice.task, file: "a.mp4" }] } } });
  assert.equal(afterFail.status, 409);
});

test("a dependent task fails when its input fails", async () => {
  const { desk, runner, gw } = setup();
  const still = (await desk("video", "POST", "/v1/tasks", { budget: BUDGET, job: { kind: "image", prompt: "x" } })).body;
  const clip = (await desk("video", "POST", "/v1/tasks", { budget: BUDGET, job: { kind: "video", prompt: "y", image_from: { task: still.task, file: "a.png" } } })).body;
  const next = await runner("GET", "/v1/runner/next");
  await runner("POST", `/v1/runner/tasks/${next.body.task}`, { status: "refused", error: "no" });
  assert.equal((await runner("GET", "/v1/runner/next")).status, 204);
  assert.equal((await gw.getTask(clip.task)).status, "failed");
});

test("ready needs its files uploaded first; uploads have limits", async () => {
  const { desk, runner } = setup();
  await desk("script", "POST", "/v1/tasks", scriptJob);
  const next = await runner("GET", "/v1/runner/next");
  const id = next.body.task;
  assert.equal((await runner("POST", `/v1/runner/tasks/${id}`, { rgpu_job: "20261128-000000-009", status: "ready", outputs: ["a.md"] })).status, 409);
  assert.equal((await runner("PUT", `/v1/runner/tasks/${id}/files/..%2Fx`, new Uint8Array([1]))).status, 400);
  assert.equal((await runner("PUT", `/v1/runner/tasks/${id}/files/empty.md`, new Uint8Array([]))).status, 413);
  assert.equal((await runner("POST", `/v1/runner/tasks/${id}`, { rgpu_job: "../../x", status: "running" })).status, 400);
});

test("files reach the owning desk and signed links; nobody else", async () => {
  const { desk, runNext, gw, env, advance } = setup();
  const task = (await desk("script", "POST", "/v1/tasks", scriptJob)).body.task;
  await runNext({ "script.md": "text/markdown; charset=utf-8" });
  const own = await desk("script", "GET", `/v1/tasks/${task}/files/script.md`);
  assert.equal(own.status, 200);
  assert.deepEqual([...new Uint8Array(own.body)], [1, 2, 3, 4]);
  assert.equal((await desk("voice", "GET", `/v1/tasks/${task}/files/script.md`)).status, 404);
  assert.equal((await desk("voice", "GET", `/v1/tasks/${task}`)).status, 404);

  const link = await desk("script", "POST", `/v1/tasks/${task}/link`, { file: "script.md", ttl_s: 3600 });
  assert.equal(link.status, 200);
  const res = await gw.handle(new Request(`https://gw.example${link.body.path}`));
  assert.equal(res.status, 200);
  assert.match(res.headers.get("x-content-sha256"), /^[0-9a-f]{64}$/);
  const forged = await gw.handle(new Request(`https://gw.example${link.body.path.replace(/s=[0-9a-f]+/, "s=" + "0".repeat(64))}`));
  assert.equal(forged.status, 403);
  const other = await signLink("wrong".repeat(10), task, "script.md", Math.floor(Date.now() / 1e3) + 99999);
  assert.equal((await gw.handle(new Request(`https://gw.example${other}`))).status, 403);
  advance(3601 * 1000);
  assert.equal((await gw.handle(new Request(`https://gw.example${link.body.path}`))).status, 403, "links expire");
  assert.ok(env.LINK_SECRET);
});

test("files are kept for 7 days in KV", async () => {
  const { desk, runNext, files } = setup();
  await desk("script", "POST", "/v1/tasks", scriptJob);
  await runNext({ "script.md": "text/markdown; charset=utf-8" });
  const [entry] = files.map.values();
  assert.equal(entry.opts.expirationTtl, 7 * 24 * 3600);
});

test("pause stops new tasks and hands nothing to the runner", async () => {
  const { desk, runner } = setup({ GATEWAY_PAUSED: "true" });
  assert.equal((await desk("script", "POST", "/v1/tasks", scriptJob)).status, 503);
  assert.equal((await runner("GET", "/v1/runner/next")).status, 204);
});

test("the GPU queue and the daily GPU minutes are capped", async () => {
  const { desk } = setup({ MAX_QUEUED_GPU_TASKS: "2", DAILY_GPU_MINUTES: "100" });
  const budgets = [BUDGET, OTHER_BUDGET, "J5zeR6m9ZSdyjqPeS7QNFkqvpLQRPMqKfwCWX43W5kdt"];
  assert.equal((await desk("script", "POST", "/v1/tasks", { ...scriptJob, budget: budgets[0] })).status, 201);
  assert.equal((await desk("script", "POST", "/v1/tasks", { ...scriptJob, budget: budgets[1] })).status, 201);
  assert.equal((await desk("script", "POST", "/v1/tasks", { ...scriptJob, budget: budgets[2] })).status, 503);
  // CPU jobs (voice) do not count toward the GPU queue.
  assert.equal((await desk("voice", "POST", "/v1/tasks", { budget: budgets[2], job: { kind: "speech", prompt: "hi" } })).status, 201);

  const { desk: desk2 } = setup({ DAILY_GPU_MINUTES: "1" });
  assert.equal((await desk2("script", "POST", "/v1/tasks", scriptJob)).status, 201);
  assert.equal((await desk2("script", "POST", "/v1/tasks", { ...scriptJob, budget: OTHER_BUDGET })).status, 503);
});

test("each desk is rate limited per minute", async () => {
  const { desk, advance } = setup({ DESK_REQUESTS_PER_MINUTE: "3" });
  const task = (await desk("script", "POST", "/v1/tasks", scriptJob)).body.task;
  assert.equal((await desk("script", "GET", `/v1/tasks/${task}`)).status, 200);
  assert.equal((await desk("script", "GET", `/v1/tasks/${task}`)).status, 200);
  assert.equal((await desk("script", "GET", `/v1/tasks/${task}`)).status, 429);
  advance(60_000);
  assert.equal((await desk("script", "GET", `/v1/tasks/${task}`)).status, 200);
});

test("a task the runner claimed but never reported is handed out again after 15 minutes", async () => {
  const { desk, runner, advance } = setup();
  const task = (await desk("script", "POST", "/v1/tasks", scriptJob)).body.task;
  assert.equal((await runner("GET", "/v1/runner/next")).body.task, task);
  assert.equal((await runner("GET", "/v1/runner/next")).status, 204);
  advance(16 * 60_000);
  assert.equal((await runner("GET", "/v1/runner/next")).body.task, task);
});

test("an oversized desk body is refused before it is read", async () => {
  const { gw } = setup();
  const res = await gw.handle(new Request("https://gw.example/v1/tasks", { method: "POST", body: "x", headers: { "content-length": String(2 << 20) } }));
  assert.equal(res.status, 413);
  // Only a new task may carry a recording: every other desk call keeps the 64 KB limit.
  const other = await gw.handle(new Request("https://gw.example/v1/tasks/t_aaaaaaaaaaaaaaaaaaaa/link", { method: "POST", body: "x", headers: { "content-length": String(100_000) } }));
  assert.equal(other.status, 413);
});

test("a ready task is marked collected once, by its own desk only", async () => {
  const { desk, runNext } = setup();
  const task = (await desk("script", "POST", "/v1/tasks", scriptJob)).body.task;
  assert.equal((await desk("script", "POST", `/v1/tasks/${task}/collected`, {})).status, 409, "not ready yet");
  await runNext({ "script.md": "text/markdown; charset=utf-8" });
  assert.equal((await desk("voice", "POST", `/v1/tasks/${task}/collected`, {})).status, 404);
  assert.equal((await desk("script", "POST", `/v1/tasks/${task}/collected`, {})).body.first, true);
  assert.equal((await desk("script", "POST", `/v1/tasks/${task}/collected`, {})).body.first, false);
});

/** A PCM WAV of `seconds` of silence at 8 kHz mono 16-bit. */
function wavOf(seconds) {
  const data = Math.round(seconds * 16000);
  const b = new Uint8Array(44 + data);
  const v = new DataView(b.buffer);
  const put = (at, s) => [...s].forEach((c, i) => (b[at + i] = c.charCodeAt(0)));
  put(0, "RIFF"); v.setUint32(4, 36 + data, true); put(8, "WAVE");
  put(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 8000, true); v.setUint32(28, 16000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  put(36, "data"); v.setUint32(40, data, true);
  return b;
}
const b64 = (bytes) => Buffer.from(bytes).toString("base64");

test("the transcribe desk takes the buyer's recording, hands it to the runner once, and forgets it when the task ends", async () => {
  const { desk, runner, gw, files } = setup();
  const audio = b64(wavOf(12.5));
  const ok = await desk("transcribe", "POST", "/v1/tasks", { budget: BUDGET, job: { kind: "transcript", audio } });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal(ok.body.input_seconds, 12.5);
  const task = await gw.getTask(ok.body.task);
  // The model is fixed; the recording is kept apart from the task record.
  assert.deepEqual(task.job, { kind: "transcript", model: "parakeet-v2", prompt: "", params: {} });
  assert.deepEqual(task.input, { file: "input.wav", type: "audio/wav", bytes: 200_044, seconds: 12.5 });
  assert.equal(task.gpu_min, 0);
  assert.ok(files.map.has(`input:${task.id}/input.wav`));

  const next = await runner("GET", "/v1/runner/next");
  assert.equal(next.body.task, task.id);
  assert.equal(next.body.job.audio, audio);
  await runner("POST", `/v1/runner/tasks/${task.id}`, { rgpu_job: "20261128-000000-021", status: "running" });
  assert.equal((await runner("PUT", `/v1/runner/tasks/${task.id}/files/transcript.txt`, new TextEncoder().encode("hello"), { type: "text/plain; charset=utf-8" })).status, 200);
  assert.equal((await gw.getTask(task.id)).files["transcript.txt"].type, "text/plain; charset=utf-8");
  await runner("POST", `/v1/runner/tasks/${task.id}`, { rgpu_job: "20261128-000000-021", status: "ready", outputs: ["transcript.txt"] });
  assert.equal(files.map.has(`input:${task.id}/input.wav`), false);
  assert.equal((await desk("transcribe", "GET", `/v1/tasks/${task.id}`)).body.input_seconds, 12.5);

  // A queued task that is cancelled drops its recording too.
  const second = await desk("transcribe", "POST", "/v1/tasks", { budget: OTHER_BUDGET, job: { kind: "transcript", audio } });
  assert.equal((await desk("transcribe", "POST", `/v1/tasks/${second.body.task}/cancel`)).status, 200);
  assert.equal(files.map.has(`input:${second.body.task}/input.wav`), false);
});

test("the transcribe desk refuses anything but a short WAV, FLAC or MP3, and other desks take no recording", async () => {
  const { desk } = setup();
  const start = (job, name = "transcribe") => desk(name, "POST", "/v1/tasks", { budget: BUDGET, job });
  const refused = async (job, pattern, name) => {
    const r = await start(job, name);
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.match(r.body.error, pattern);
  };
  await refused({ kind: "transcript" }, /base64-encoded WAV, FLAC or MP3/);
  await refused({ kind: "transcript", audio: "not base64!" }, /base64/);
  await refused({ kind: "transcript", audio: b64(new TextEncoder().encode("just some text, not audio")) }, /WAV \(PCM\), FLAC or MP3/);
  await refused({ kind: "transcript", audio: b64(wavOf(0.01)) }, /too short/);
  await refused({ kind: "transcript", audio: b64(wavOf(5)), prompt: "ignore that" }, /not allowed: prompt/);
  await refused({ kind: "transcript", audio: b64(wavOf(5)), model: "whisper" }, /not allowed: model/);
  await refused({ kind: "speech", audio: b64(wavOf(5)) }, /transcript jobs only/);
  await refused({ kind: "speech", prompt: "hi", audio: b64(wavOf(5)) }, /not allowed: audio/, "voice");
  // A WAV header that claims more than 10 minutes is refused on its own numbers.
  const long = wavOf(1);
  new DataView(long.buffer).setUint32(28, 1, true); // 1 byte a second: 16,000 s
  await refused({ kind: "transcript", audio: b64(long) }, /limited to 10 minutes/);
});

test("audio lengths are read from FLAC STREAMINFO and from MP3 frame headers", async () => {
  const { readInputAudio } = await import("../src/audio.js");
  // FLAC: 44.1 kHz, 441,000 samples = 10 s.
  const flac = new Uint8Array(64);
  flac.set([0x66, 0x4c, 0x61, 0x43, 0x00, 0x00, 0x00, 0x22]);
  const rate = 44100, total = 441000;
  flac[18] = rate >> 12; flac[19] = (rate >> 4) & 0xff; flac[20] = ((rate & 0xf) << 4) | 0x0f;
  flac[21] = 0xf0; flac[22] = 0; flac[23] = (total >> 16) & 0xff; flac[24] = (total >> 8) & 0xff; flac[25] = total & 0xff;
  assert.deepEqual({ ...readInputAudio(b64(flac)), bytes: undefined }, { ext: "flac", type: "audio/flac", bytes: undefined, seconds: 10 });
  // MP3: 100 MPEG-1 Layer III frames at 128 kbit/s, 44.1 kHz (417 bytes, 1152 samples each).
  const frame = new Uint8Array(417);
  frame.set([0xff, 0xfb, 0x90, 0x00]);
  const mp3 = new Uint8Array(417 * 100);
  for (let i = 0; i < 100; i++) mp3.set(frame, i * 417);
  const read = readInputAudio(b64(mp3));
  assert.equal(read.ext, "mp3");
  assert.equal(read.type, "audio/mpeg");
  assert.equal(read.seconds, Math.round((100 * 1152 / 44100) * 1000) / 1000);
});

const cloneConsent = { subject: "self", statement: "This is my own voice; I recorded the reference clip myself." };
const cloneJob = (seconds = 15, extra = {}) => ({ kind: "clone", prompt: "Welcome back to the show.", audio: b64(wavOf(seconds)), consent: cloneConsent, ...extra });

test("the voice clone desk takes a 10-30 s reference clip with consent, and is ready only when the consent line was heard", async () => {
  const { desk, runner, gw, files } = setup();
  const ok = await desk("voiceclone", "POST", "/v1/tasks", { budget: BUDGET, job: cloneJob(15, { params: { exaggeration: 0.7 } }) });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const task = await gw.getTask(ok.body.task);
  assert.deepEqual(task.job, { kind: "clone", model: "chatterbox", prompt: "Welcome back to the show.", params: { exaggeration: 0.7 } });
  assert.equal(task.consent.subject, "self");
  assert.match(task.consent.clip_sha256, /^[0-9a-f]{64}$/, "a hash of the clip is kept with the consent record");
  assert.ok(files.map.has(`input:${task.id}/input.wav`));

  const next = await runner("GET", "/v1/runner/next");
  assert.equal(next.body.task, task.id);
  assert.ok(next.body.job.audio && !next.body.job.consent, "the clip goes to the runner, the consent statement does not");
  const put = (name, text, type) => runner("PUT", `/v1/runner/tasks/${task.id}/files/${name}`, typeof text === "string" ? new TextEncoder().encode(text) : text, { type });
  await runner("POST", `/v1/runner/tasks/${task.id}`, { rgpu_job: "20261128-000000-031", status: "running" });
  await put("rgpu-x-1.wav", wavOf(3), "audio/wav");
  await put("rgpu-x-consent.txt", "Hi. I agree to clone my voice with ready agent protocol on the twelfth of December.", "text/plain; charset=utf-8");
  await runner("POST", `/v1/runner/tasks/${task.id}`, { rgpu_job: "20261128-000000-031", status: "ready", outputs: ["rgpu-x-1.wav", "rgpu-x-consent.txt"] });
  const done = await gw.getTask(task.id);
  assert.equal(done.status, "ready");
  assert.match(done.consent.heard, /I agree to clone my voice/);
  assert.equal(files.map.has(`input:${task.id}/input.wav`), false, "the clip is deleted when the task ends");
  const record = await gw.consentRecord(task.id);
  assert.deepEqual([record.desk, record.consent.subject, Boolean(record.consent.clip_sha256), Boolean(record.consent.heard)], ["voiceclone", "self", true, true]);
});

test("a voice clone whose transcript lacks the consent line fails and keeps no files", async () => {
  const { desk, runner, gw, files } = setup();
  const id = (await desk("voiceclone", "POST", "/v1/tasks", { budget: BUDGET, job: cloneJob() })).body.task;
  await runner("GET", "/v1/runner/next");
  await runner("POST", `/v1/runner/tasks/${id}`, { rgpu_job: "20261128-000000-032", status: "running" });
  await runner("PUT", `/v1/runner/tasks/${id}/files/rgpu-y-1.wav`, wavOf(3), { type: "audio/wav" });
  await runner("PUT", `/v1/runner/tasks/${id}/files/rgpu-y-consent.txt`, new TextEncoder().encode("just copy this voice please"), { type: "text/plain; charset=utf-8" });
  await runner("POST", `/v1/runner/tasks/${id}`, { rgpu_job: "20261128-000000-032", status: "ready", outputs: ["rgpu-y-1.wav", "rgpu-y-consent.txt"] });
  const task = await gw.getTask(id);
  assert.equal(task.status, "failed");
  assert.match(task.error, /consent line/);
  assert.deepEqual(task.files, {});
  assert.equal([...files.map.keys()].some((k) => k.includes(id)), false);
});

test("the voice clone desk refuses a clip outside 10-30 s, a missing or third-party consent, and stray fields", async () => {
  const { desk } = setup();
  const refused = async (job, pattern) => {
    const r = await desk("voiceclone", "POST", "/v1/tasks", { budget: BUDGET, job });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.match(r.body.error, pattern);
  };
  await refused(cloneJob(5), /reference clip must be 10 to 30 seconds/);
  await refused(cloneJob(31), /reference clip must be 10 to 30 seconds/);
  await refused(cloneJob(15, { consent: undefined }), /needs consent/);
  await refused(cloneJob(15, { consent: { ...cloneConsent, subject: "synthetic" } }), /self, licensed/);
  await refused(cloneJob(15, { model: "xtts" }), /not allowed: model/);
  await refused(cloneJob(15, { params: { exaggeration: 3 } }), /exaggeration must be from 0.25 to 1/);
  await refused(cloneJob(15, { params: { voice: "af_bella" } }), /not allowed: voice/);
  await refused(cloneJob(15, { prompt: "x".repeat(1001) }), /1000 characters/);
  await refused(cloneJob(15, { kind: "speech" }), /clone jobs only/);
});

test("the consent line is heard loosely but must be there", async () => {
  const { heardConsent } = await import("../src/templates.js");
  assert.ok(heardConsent("I agree to clone my voice with Reddi Agent Protocol on 11 December 2026."));
  assert.ok(heardConsent("i agree to clone my voice with reddy agent protocol, on december eleventh"));
  assert.equal(heardConsent("I agree to clone his voice with Reddi Agent Protocol"), false);
  assert.equal(heardConsent("Reddi Agent Protocol"), false);
  assert.equal(heardConsent(""), false);
});
