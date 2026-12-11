/**
 * Media jobs: selling speech, images or video through the kit's usual paid
 * chat call. The buyer's last user message is one JSON instruction:
 *
 *   {"action": "start",   "job": {"kind": "speech", "prompt": "..."}}   queue a job          (charged 0)
 *   {"action": "status",  "task": "t_..."}                              where it is          (charged 0)
 *   {"action": "collect", "task": "t_..."}                              links to the files   (charged once)
 *   {"action": "run",     "job": {...}}                                 all three in one call, for a short job
 *
 * The answer is JSON in the assistant message, so the receipt the handler
 * signs covers it: each file's size and sha256 are in the signed answer.
 *
 * What is billed is read from the result file (`./media-measure`): one output
 * token is one millisecond of speech or video, or one image. A job is billed
 * once, at collect, and never more than the most the buyer allowed when it
 * started the job. Start, status and a second collect report zero output
 * tokens, so the handler charges nothing for them; a refusal is an
 * `UpstreamRefusal`, which the handler answers without charging.
 *
 * A task belongs to the Budget that started it, as the handler verified that
 * Budget: another caller is told there is no such task. Files are kept on the
 * provider's own disk and handed out through links that carry an expiry and
 * an HMAC over the task, the file and the expiry.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { mediaAdapterFor, type CheckedJob, type MediaAdapter } from "./media-adapters.js";
import { TOKENS_PER_SECOND, type MediaConfig, type MediaKind } from "./media-config.js";
import { MEDIA_CONTENT_TYPES, measureMediaFile, type MediaFileType } from "./media-measure.js";
import { UpstreamRefusal, type Upstream, type UpstreamCaller, type UpstreamRequest } from "./upstream.js";

export const MEDIA_PATH_PREFIX = "/v1/media/";
const TASK_ID = /^t_[A-Za-z0-9_-]{22}$/;
/** File names are made by the kit, never taken from a buyer or a model. */
const FILE_NAME = /^out-(?:[1-9]|1[0-6])\.(?:wav|flac|mp4|png|jpeg|webp)$/;
const SIGNATURE = /^[A-Za-z0-9_-]{43}$/;
/**
 * The longest a one-call job (`run`) may take, whatever the provider's job
 * time limit: the handler holds the payer's lease for the length of a call,
 * and that lease must outlast it.
 */
export const RUN_TIME_LIMIT_MS = 240_000;
/** A result may run this much past `maxSeconds` (encoders pad) before it counts as over the limit. */
const LENGTH_TOLERANCE = 1.02;

export interface MediaTaskFile {
  name: string;
  type: MediaFileType;
  bytes: number;
  sha256: string;
  seconds?: number;
}

export interface MediaTask {
  task: string;
  /** Who started it: `budget:<address>:<created slot>` or `lock:<escrow>:<created slot>`. */
  owner: string;
  kind: MediaKind;
  status: "queued" | "running" | "ready" | "failed";
  /** The prompt is not kept, only its hash, so a dispute can be matched to a request. */
  promptHash: string;
  /** The most the buyer allowed for this job when it started it. */
  maxUnits: number;
  createdMs: number;
  doneMs?: number;
  error?: string;
  files: MediaTaskFile[];
  /** Milliseconds or images in the result. */
  units: number;
  collectedMs?: number;
  billedUnits?: number;
}

export interface MediaDesk {
  /** Stands where a chat model would: the handler calls it for every paid call. */
  upstream: Upstream;
  /** `GET /v1/media/<task>/<file>?exp=...&sig=...`: the file, to whoever holds an unexpired signed link. */
  serveFile(request: Request): Promise<Response>;
  /** Deletes results older than `results.keepHours`. Runs on every call too. */
  sweep(): void;
  /** One small unpaid job straight through the adapter, for `doctor`. The file is left for `cleanup` to remove. */
  tryJob(): Promise<{ ok: true; detail: string; link: string; cleanup: () => void } | { ok: false; detail: string }>;
  /** For tests and logs: the tasks known now. */
  tasks(): MediaTask[];
  /** Resolves once no job is running or waiting. */
  idle(): Promise<void>;
}

export interface MediaDeskOptions {
  media: MediaConfig;
  /** Where buyers reach the provider: links are made under it. */
  publicUrl: string;
  adapter?: MediaAdapter;
  now?: () => number;
  log?: (event: Record<string, unknown>) => void;
  /**
   * For `doctor`, which may run beside a live provider: the job list is
   * neither read nor rewritten and nothing is swept, so the running
   * provider's jobs are left alone. Only `tryJob` and `serveFile` are of use.
   */
  inspectOnly?: boolean;
}

const unitName = (kind: MediaKind) => (kind === "image" ? "image" : "millisecond");

/** What buyers and pages read about a media provider's jobs. No secrets. */
export function mediaMetadata(media: MediaConfig): Record<string, unknown> {
  const a = media.adapter;
  return {
    kind: media.kind,
    how: 'Send a paid chat call whose last user message is one JSON instruction: {"action":"start","job":{...}}, {"action":"status","task":"t_..."}, {"action":"collect","task":"t_..."} or {"action":"run","job":{...}}. Set max_tokens to the most units you allow.',
    actions: ["start", "status", "collect", "run"],
    billedUnit: unitName(media.kind),
    inputs: "text",
    job: {
      kind: media.kind,
      prompt: `text, up to ${media.limits.maxPromptChars} characters`,
      ...(media.kind === "speech" && a.type === "openai-speech" ? { voice: a.voices } : {}),
      ...(media.kind === "image" ? { count: `1 to ${media.limits.maxCount}`, ...((a.type === "openai-images" || a.type === "comfyui") && a.sizes.length > 0 ? { size: a.sizes } : {}) } : {}),
      ...(media.kind === "video" ? { seconds: `1 to ${media.limits.maxSeconds}` } : {}),
    },
    // What `max_tokens` must cover when a job starts. `maxUnits` always does.
    maximum: {
      maxUnits: media.maxUnits,
      worstCase: media.kind === "speech" ? `ceil(prompt characters / ${media.limits.minCharsPerSecond}) seconds, in milliseconds` : media.kind === "image" ? "job.count images" : `ceil(job.seconds x ${LENGTH_TOLERANCE} x 1000) milliseconds`,
      ...(media.kind === "speech" ? { minCharsPerSecond: media.limits.minCharsPerSecond } : {}),
      ...(media.kind === "video" ? { lengthTolerance: LENGTH_TOLERANCE } : {}),
    },
    limits: {
      ...(media.kind === "image" ? { maxCount: media.limits.maxCount } : { maxSeconds: media.limits.maxSeconds }),
      maxPromptChars: media.limits.maxPromptChars,
      jobsPerBudget: media.limits.jobsPerBudget,
      uncollectedPerBudget: media.limits.uncollectedPerBudget,
      jobTimeoutSeconds: media.limits.jobTimeoutMs / 1_000,
    },
    results: { keptHours: media.results.keepMs / 3_600_000, linkHours: media.results.linkMs / 3_600_000 },
  };
}

function ownerOf(caller: UpstreamCaller | undefined): string | undefined {
  if (!caller) return undefined;
  return `${caller.payment === "budget" ? "budget" : "lock"}:${caller.account}:${caller.createdSlot}`;
}

function completion(model: string, content: Record<string, unknown>, outputTokens: number): Record<string, unknown> {
  return {
    id: `media-${randomBytes(8).toString("hex")}`,
    object: "chat.completion",
    model,
    choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify(content) }, finish_reason: "stop" }],
    usage: { prompt_tokens: 0, completion_tokens: outputTokens, total_tokens: outputTokens },
  };
}

function instruction(request: UpstreamRequest): Record<string, unknown> {
  const last = [...request.messages].reverse().find((m) => m.role === "user");
  try {
    const parsed: unknown = JSON.parse(last?.content ?? "");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new UpstreamRefusal(400, "invalid_instruction", 'Send one JSON instruction as the last user message: {"action": "start" | "status" | "collect" | "run", ...}.');
}

export function createMediaDesk(options: MediaDeskOptions): MediaDesk {
  const { media } = options;
  const limits = media.limits;
  const now = options.now ?? (() => Date.now());
  const log = options.log ?? (() => undefined);
  const adapter = options.adapter ?? mediaAdapterFor(media);
  const publicUrl = options.publicUrl.replace(/\/+$/, "");

  const dir = resolve(media.results.dir);
  const filesDir = join(dir, "files");
  const tasksFile = join(dir, "tasks.jsonl");
  mkdirSync(filesDir, { recursive: true, mode: 0o700 });
  const filesRoot = realpathSync(filesDir);

  // The key that signs download links: made once, kept beside the results, readable by its owner only.
  const secretFile = join(dir, "link-secret");
  if (!existsSync(secretFile)) {
    try {
      writeFileSync(secretFile, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
    } catch (error) {
      // Another start made it between the check and the write: that one is used.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const secret = Buffer.from(readFileSync(secretFile, "utf8").trim(), "hex");
  if (secret.length !== 32) throw new Error(`${secretFile} is not a link-signing secret: delete it and start again (links already given out stop working)`);

  const tasks = new Map<string, MediaTask>();
  const save = (task: MediaTask) => appendFileSync(tasksFile, `${JSON.stringify(task)}\n`, { mode: 0o600 });
  const forget = (task: MediaTask) => {
    tasks.delete(task.task);
    rmSync(join(filesDir, task.task), { recursive: true, force: true });
    appendFileSync(tasksFile, `${JSON.stringify({ task: task.task, deleted: true })}\n`, { mode: 0o600 });
  };

  // Restore: the last line for a task wins. A job that was waiting or running when the provider stopped has failed.
  if (!options.inspectOnly && existsSync(tasksFile)) {
    for (const line of readFileSync(tasksFile, "utf8").split("\n")) {
      if (!line.trim()) continue;
      let record: MediaTask & { deleted?: boolean };
      try {
        record = JSON.parse(line) as MediaTask & { deleted?: boolean };
      } catch {
        continue; // a line cut short by a crash
      }
      if (typeof record.task !== "string" || !TASK_ID.test(record.task)) continue;
      if (record.deleted) tasks.delete(record.task);
      else tasks.set(record.task, record);
    }
    for (const task of tasks.values()) {
      if (task.status === "queued" || task.status === "running") {
        task.status = "failed";
        task.error = "the provider restarted before the job finished";
        task.doneMs = now();
      }
    }
    writeFileSync(tasksFile, [...tasks.values()].map((t) => `${JSON.stringify(t)}\n`).join(""), { mode: 0o600 });
  }

  const storedBytes = () => [...tasks.values()].reduce((total, t) => total + t.files.reduce((sum, f) => sum + f.bytes, 0), 0);

  function sweep(): void {
    if (options.inspectOnly) return;
    const at = now();
    for (const task of [...tasks.values()]) {
      if (task.doneMs !== undefined && task.doneMs + media.results.keepMs <= at) forget(task);
    }
    // A folder no task names (a crash mid-job, a doctor run) goes once it is as old as any result may be.
    let names: string[] = [];
    try {
      names = readdirSync(filesDir);
    } catch {
      return;
    }
    for (const name of names) {
      if (tasks.has(name)) continue;
      try {
        if (statSync(join(filesDir, name)).mtimeMs + media.results.keepMs <= at) rmSync(join(filesDir, name), { recursive: true, force: true });
      } catch {
        // gone already
      }
    }
  }

  function sign(task: string, name: string, expires: number): string {
    return createHmac("sha256", secret).update(`${task}\n${name}\n${expires}`).digest("base64url");
  }
  function link(task: string, name: string, untilMs: number): { url: string; url_expires: string } {
    const expires = Math.floor(untilMs / 1_000);
    return { url: `${publicUrl}${MEDIA_PATH_PREFIX}${task}/${name}?exp=${expires}&sig=${sign(task, name, expires)}`, url_expires: new Date(expires * 1_000).toISOString() };
  }

  /** Checks a buyer's job against the provider's limits. Only the fields named here ever reach the adapter. */
  function checkJob(raw: unknown): { job: CheckedJob; worstUnits: number } {
    const bad = (message: string) => new UpstreamRefusal(400, "invalid_job", message);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw bad('job must be an object such as {"kind": "speech", "prompt": "..."}.');
    const j = raw as Record<string, unknown>;
    const allowed = media.kind === "speech" ? ["kind", "prompt", "voice"] : media.kind === "image" ? ["kind", "prompt", "count", "size"] : ["kind", "prompt", "seconds"];
    const extra = Object.keys(j).find((key) => !allowed.includes(key));
    if (extra) throw bad(`This provider's ${media.kind} jobs take ${allowed.join(", ")} only, not "${extra.slice(0, 40)}". It works from text alone: it takes no files, links or reference media.`);
    if (j.kind !== undefined && j.kind !== media.kind) throw bad(`This provider makes ${media.kind} only.`);
    if (typeof j.prompt !== "string" || !j.prompt.trim()) throw bad("job.prompt must be text.");
    const prompt = j.prompt.trim();
    if (prompt.length > limits.maxPromptChars) throw bad(`job.prompt is ${prompt.length} characters; this provider takes up to ${limits.maxPromptChars}.`);
    const lowered = prompt.toLowerCase();
    if (media.refuse.some((phrase) => lowered.includes(phrase))) throw new UpstreamRefusal(422, "job_refused", "This provider does not take this prompt (its own content rules).");

    if (media.kind === "speech") {
      const voices = media.adapter.type === "openai-speech" ? media.adapter.voices : undefined;
      if (j.voice !== undefined && (typeof j.voice !== "string" || (voices ? !voices.includes(j.voice) : !/^[A-Za-z0-9_.+-]{1,64}$/.test(j.voice)))) throw bad(voices ? `job.voice must be one of ${voices.join(", ")}.` : "job.voice must be a voice name.");
      // The most the script can run, at the slowest the voice reads.
      const worstSeconds = Math.ceil(prompt.length / limits.minCharsPerSecond);
      if (worstSeconds > limits.maxSeconds) throw bad(`This script could run ${worstSeconds} seconds; this provider makes up to ${limits.maxSeconds}. Send it in parts.`);
      return { job: { kind: "speech", prompt, ...(typeof j.voice === "string" ? { voice: j.voice } : {}) }, worstUnits: Math.max(1, worstSeconds) * TOKENS_PER_SECOND };
    }
    if (media.kind === "image") {
      const count = j.count === undefined ? 1 : j.count;
      if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1 || count > limits.maxCount) throw bad(`job.count must be a whole number from 1 to ${limits.maxCount}.`);
      const sizes = media.adapter.type === "openai-images" || media.adapter.type === "comfyui" ? media.adapter.sizes : undefined;
      if (j.size !== undefined && sizes && sizes.length === 0) throw bad("This provider makes one size: leave job.size out.");
      if (j.size !== undefined && (typeof j.size !== "string" || (sizes ? !sizes.includes(j.size) : !/^[1-9]\d{1,3}x[1-9]\d{1,3}$/.test(j.size)))) throw bad(sizes ? `job.size must be one of ${sizes.join(", ")}.` : "job.size must be a size such as 512x512.");
      return { job: { kind: "image", prompt, count, ...(typeof j.size === "string" ? { size: j.size } : {}) }, worstUnits: count };
    }
    const seconds = j.seconds === undefined ? Math.min(5, limits.maxSeconds) : j.seconds;
    if (typeof seconds !== "number" || !Number.isSafeInteger(seconds) || seconds < 1 || seconds > limits.maxSeconds) throw bad(`job.seconds must be a whole number from 1 to ${limits.maxSeconds}.`);
    return { job: { kind: "video", prompt, seconds }, worstUnits: Math.ceil(seconds * LENGTH_TOLERANCE * TOKENS_PER_SECOND) };
  }

  /** Measures what the adapter returned and keeps the files. Throws with the reason when the result cannot be sold. */
  function accept(task: MediaTask, job: CheckedJob, results: Uint8Array[]): void {
    if (!Array.isArray(results) || results.length === 0) throw new Error("the model returned no file");
    const wanted = job.kind === "image" ? job.count : 1;
    const kept: Array<{ file: MediaTaskFile; bytes: Uint8Array }> = [];
    let firstProblem: string | undefined;
    for (const bytes of results.slice(0, wanted)) {
      try {
        if (!(bytes instanceof Uint8Array) || bytes.length === 0) throw new Error("the model returned an empty file");
        if (bytes.length > limits.maxFileBytes) throw new Error(`the result is larger than this provider's file limit (${Math.round(limits.maxFileBytes / 1024 / 1024)} MB)`);
        const measured = measureMediaFile(media.kind, bytes);
        if (measured.seconds !== undefined && measured.seconds > limits.maxSeconds * LENGTH_TOLERANCE) throw new Error(`the result runs ${measured.seconds.toFixed(1)} seconds, over this provider's limit of ${limits.maxSeconds}`);
        kept.push({ bytes, file: { name: `out-${kept.length + 1}.${measured.type}`, type: measured.type, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), ...(measured.seconds !== undefined ? { seconds: Math.round(measured.seconds * 1_000) / 1_000 } : {}) } });
      } catch (error) {
        firstProblem ??= error instanceof Error ? error.message : "the result could not be read";
        // One bad image does not sink the good ones; a speech or video job has only the one file.
      }
    }
    if (kept.length === 0) throw new Error(firstProblem ?? "the result could not be read");
    const size = kept.reduce((sum, k) => sum + k.file.bytes, 0);
    if (storedBytes() + size > media.results.maxStorageBytes) throw new Error("this provider's results folder is full");
    const folder = join(filesDir, task.task);
    mkdirSync(folder, { mode: 0o700 });
    for (const k of kept) writeFileSync(join(folder, k.file.name), k.bytes, { mode: 0o600, flag: "wx" });
    task.files = kept.map((k) => k.file);
    task.units = media.kind === "image" ? kept.length : Math.max(1, Math.round((kept[0]!.file.seconds ?? 0) * TOKENS_PER_SECOND));
  }

  // One job at a time on the GPU; the rest wait their turn.
  const waiting: Array<{ task: MediaTask; job: CheckedJob; timeoutMs: number; settled: () => void }> = [];
  let running = false;
  let idleWaiters: Array<() => void> = [];
  async function runJob(entry: { task: MediaTask; job: CheckedJob; timeoutMs: number }): Promise<void> {
    const { task, job, timeoutMs } = entry;
    task.status = "running";
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // An adapter that ignores the signal cannot hold the queue: the time limit ends the wait either way.
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`the job ran past this provider's time limit of ${timeoutMs / 1_000} seconds`));
      }, timeoutMs);
      // A job's clock alone does not keep the process up.
      timer.unref();
    });
    try {
      const results = await Promise.race([adapter.run(job, { signal: controller.signal, maxFileBytes: limits.maxFileBytes }), timedOut]);
      accept(task, job, results);
      task.status = "ready";
    } catch (error) {
      task.status = "failed";
      // An adapter's message is written for buyers (no address, no key); anything else is not passed on.
      task.error = error instanceof Error && error.message ? error.message.slice(0, 300) : "the job failed";
      rmSync(join(filesDir, task.task), { recursive: true, force: true });
      task.files = [];
      task.units = 0;
    } finally {
      clearTimeout(timer);
      task.doneMs = now();
      try {
        save(task);
      } catch {
        log({ event: "media_task_not_saved", task: task.task, alert: true });
      }
      log({ event: "media_job_done", task: task.task, kind: task.kind, status: task.status, units: task.units, ...(task.error ? { detail: task.error } : {}) });
    }
  }
  function pump(): void {
    if (running) return;
    const next = waiting.shift();
    if (!next) {
      for (const done of idleWaiters) done();
      idleWaiters = [];
      return;
    }
    running = true;
    void runJob(next).finally(() => {
      running = false;
      next.settled();
      pump();
    });
  }

  function begin(body: Record<string, unknown>, request: UpstreamRequest, owner: string, timeoutMs: number = limits.jobTimeoutMs): { task: MediaTask; finished: Promise<void> } {
    const { job, worstUnits } = checkJob(body.job);
    // The call's limit is the most the buyer allows for this job, and what the handler checked its payment can cover.
    if (request.max_tokens < worstUnits) {
      throw new UpstreamRefusal(400, "max_too_low", `This job can cost up to ${worstUnits} ${unitName(media.kind)}s. Send it with max_tokens of at least ${worstUnits}, the most you allow for it.`);
    }
    const mine = [...tasks.values()].filter((t) => t.owner === owner);
    const active = mine.filter((t) => t.status === "queued" || t.status === "running").length;
    if (active >= limits.jobsPerBudget) throw new UpstreamRefusal(429, "too_many_jobs", `This payer already has ${active} jobs waiting or running here; the most is ${limits.jobsPerBudget}. Wait for one to finish.`);
    const uncollected = mine.filter((t) => t.status === "ready" && t.collectedMs === undefined).length;
    if (uncollected >= limits.uncollectedPerBudget) throw new UpstreamRefusal(429, "collect_first", `This payer has ${uncollected} finished jobs it has not collected; the most is ${limits.uncollectedPerBudget}. Collect one first.`);
    if (waiting.length >= limits.maxQueued) throw new UpstreamRefusal(503, "provider_busy", "This provider's job queue is full.", 30);
    const files = job.kind === "image" ? job.count : 1;
    if (storedBytes() + files * limits.maxFileBytes > media.results.maxStorageBytes) throw new UpstreamRefusal(503, "storage_full", "This provider has no room for another result until older ones expire.", 600);

    const task: MediaTask = {
      task: `t_${randomBytes(16).toString("base64url")}`,
      owner,
      kind: media.kind,
      status: "queued",
      promptHash: createHash("sha256").update(job.prompt, "utf8").digest("hex"),
      maxUnits: request.max_tokens,
      createdMs: now(),
      files: [],
      units: 0,
    };
    tasks.set(task.task, task);
    save(task);
    const finished = new Promise<void>((settled) => waiting.push({ task, job, timeoutMs, settled }));
    pump();
    return { task, finished };
  }

  function find(body: Record<string, unknown>, owner: string): MediaTask {
    const id = body.task;
    const task = typeof id === "string" && TASK_ID.test(id) ? tasks.get(id) : undefined;
    // Another payer's task is not told apart from one that never was.
    if (!task || task.owner !== owner) throw new UpstreamRefusal(404, "no_such_task", "No such task for this payer. A task answers only to the Budget that started it, and is gone once its files expire.");
    return task;
  }

  const expiresMs = (task: MediaTask) => (task.doneMs ?? now()) + media.results.keepMs;

  function collect(task: MediaTask, request: UpstreamRequest): { content: Record<string, unknown>; units: number } {
    if (task.status === "failed") throw new UpstreamRefusal(409, "job_failed", `Task ${task.task} failed: ${task.error ?? "no result"}.`);
    if (task.status !== "ready") throw new UpstreamRefusal(409, "not_ready", `Task ${task.task} is ${task.status}, not ready.`, 5);
    const first = task.collectedMs === undefined;
    // Billed on the measured result, never above what the buyer allowed when it started the job.
    const due = Math.min(task.units, task.maxUnits);
    if (first && request.max_tokens < due) {
      throw new UpstreamRefusal(400, "max_too_low", `This result costs ${due} ${unitName(task.kind)}s. Collect it with max_tokens of at least ${due}; a result is not handed over for less than it costs.`);
    }
    const at = now();
    if (first) {
      task.collectedMs = at;
      task.billedUnits = due;
      save(task);
    }
    const until = Math.min(at + media.results.linkMs, expiresMs(task));
    const seconds = task.kind === "image" ? undefined : task.files[0]?.seconds;
    return {
      units: first ? due : 0,
      content: {
        task: task.task,
        kind: task.kind,
        status: "ready",
        files: task.files.map((f) => ({ name: f.name, type: MEDIA_CONTENT_TYPES[f.type], bytes: f.bytes, sha256: f.sha256, ...(f.seconds !== undefined ? { seconds: f.seconds } : {}), ...link(task.task, f.name, until) })),
        billed: {
          unit: unitName(task.kind),
          units: first ? due : 0,
          ...(seconds !== undefined ? { seconds } : { images: task.files.length }),
          ...(first ? (due < task.units ? { note: "capped at the most you allowed when you started the job" } : {}) : { note: "already collected: not charged again" }),
        },
        files_kept_until: new Date(expiresMs(task)).toISOString(),
      },
    };
  }

  const upstream: Upstream = {
    light(messages) {
      try {
        const action = instruction({ model: "", messages, max_tokens: 0 }).action;
        return action === "status" || action === "collect";
      } catch {
        return false;
      }
    },
    async createChatCompletion(request) {
      sweep();
      const body = instruction(request);
      const owner = ownerOf(request.caller);
      // Without a payer the handler verified, a task would belong to nobody: refused.
      if (!owner || !request.caller) throw new UpstreamRefusal(400, "payer_unknown", "Media jobs need a paid call.");
      const budget = request.caller.payment === "budget";
      switch (body.action) {
        case "start": {
          if (!budget) throw new UpstreamRefusal(400, "budget_required", 'Start, status and collect are paid from a Budget. With a lock, send {"action": "run", "job": {...}} for a job short enough to answer in one call.');
          const { task } = begin(body, request, owner);
          log({ event: "media_job_started", task: task.task, kind: task.kind });
          return completion(request.model, { task: task.task, kind: task.kind, status: task.status, queue_position: waiting.findIndex((w) => w.task === task) + 1, max_units: task.maxUnits, billed: { unit: unitName(task.kind), units: 0, note: "starting is free; you pay once, when you collect" } }, 0);
        }
        case "status": {
          if (!budget) throw new UpstreamRefusal(400, "budget_required", "Status is for jobs started from a Budget.");
          const task = find(body, owner);
          const position = waiting.findIndex((w) => w.task === task) + 1;
          return completion(request.model, { task: task.task, kind: task.kind, status: task.status, ...(position > 0 ? { queue_position: position } : {}), ...(task.error ? { error: task.error } : {}), ...(task.status === "ready" ? { units: Math.min(task.units, task.maxUnits), collected: task.collectedMs !== undefined, files_kept_until: new Date(expiresMs(task)).toISOString() } : {}), billed: { unit: unitName(task.kind), units: 0 } }, 0);
        }
        case "collect": {
          if (!budget) throw new UpstreamRefusal(400, "budget_required", "Collect is for jobs started from a Budget.");
          const { content, units } = collect(find(body, owner), request);
          return completion(request.model, content, units);
        }
        case "run": {
          // One call, one answer: only when nothing is ahead of it, so the call's time goes to this job alone.
          if (running || waiting.length > 0) throw new UpstreamRefusal(503, "provider_busy", "This provider is working on another job.", 10);
          const { task, finished } = begin(body, request, owner, Math.min(limits.jobTimeoutMs, RUN_TIME_LIMIT_MS));
          await finished;
          try {
            const { content, units } = collect(task, request);
            return completion(request.model, content, units);
          } catch (error) {
            // A failed one-call job leaves nothing behind to ask about.
            if (task.status === "failed") forget(task);
            throw error;
          }
        }
        default:
          throw new UpstreamRefusal(400, "invalid_instruction", 'action must be "start", "status", "collect" or "run".');
      }
    },
  };

  const FILE_HEADERS = {
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
    "referrer-policy": "no-referrer",
    "cache-control": "private, no-store",
    "accept-ranges": "bytes",
  };
  const refuseFile = (status: number, code: string, message: string) =>
    new Response(JSON.stringify({ error: { code, message } }), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

  async function serveFile(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const rest = url.pathname.startsWith(MEDIA_PATH_PREFIX) ? url.pathname.slice(MEDIA_PATH_PREFIX.length).split("/") : [];
    const [task, name] = rest;
    const exp = url.searchParams.get("exp") ?? "";
    const sig = url.searchParams.get("sig") ?? "";
    // Every malformed or unsigned request gets the same answer: nothing is said about what exists.
    const invalid = () => refuseFile(403, "link_invalid", "This link is not valid.");
    if (rest.length !== 2 || !task || !name || !TASK_ID.test(task) || !FILE_NAME.test(name) || !/^\d{10}$/.test(exp) || !SIGNATURE.test(sig)) return invalid();
    const expected = Buffer.from(sign(task, name, Number(exp)), "utf8");
    const given = Buffer.from(sig, "utf8");
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return invalid();
    if (Number(exp) * 1_000 <= now()) return refuseFile(403, "link_expired", "This link has expired. Collect the task again for a fresh one while its files are kept.");

    const path = join(filesDir, task, name);
    let size: number;
    try {
      // A plain file inside the results folder, reached without following a link.
      const real = realpathSync(path);
      const info = lstatSync(path);
      if (!info.isFile() || real !== join(filesRoot, task, name) || !real.startsWith(filesRoot + sep)) return refuseFile(404, "file_gone", "This file is no longer kept.");
      size = info.size;
    } catch {
      return refuseFile(404, "file_gone", "This file is no longer kept.");
    }
    const type = MEDIA_CONTENT_TYPES[name.slice(name.lastIndexOf(".") + 1) as MediaFileType];
    const headers: Record<string, string> = { ...FILE_HEADERS, "content-type": type, "content-disposition": `attachment; filename="${task}-${name}"` };

    // One byte range, as a browser's audio and video players ask for.
    let start = 0;
    let end = size - 1;
    let partial = false;
    const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get("range") ?? "");
    if (range && (range[1] || range[2])) {
      if (range[1]) {
        start = Number(range[1]);
        if (range[2]) end = Math.min(Number(range[2]), size - 1);
      } else start = Math.max(0, size - Number(range[2]));
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) return new Response(null, { status: 416, headers: { ...FILE_HEADERS, "content-range": `bytes */${size}` } });
      partial = true;
    }
    const length = end - start + 1;
    headers["content-length"] = String(length);
    if (partial) headers["content-range"] = `bytes ${start}-${end}/${size}`;
    if (request.method === "HEAD") return new Response(null, { status: partial ? 206 : 200, headers });
    const bytes = Buffer.alloc(length);
    let fd: number | undefined;
    try {
      fd = openSync(path, "r");
      let read = 0;
      while (read < length) {
        const n = readSync(fd, bytes, read, length - read, start + read);
        if (n === 0) break;
        read += n;
      }
      if (read !== length) return refuseFile(404, "file_gone", "This file is no longer kept.");
    } catch {
      return refuseFile(404, "file_gone", "This file is no longer kept.");
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    return new Response(bytes, { status: partial ? 206 : 200, headers });
  }

  async function tryJob(): ReturnType<MediaDesk["tryJob"]> {
    const job: CheckedJob = media.kind === "speech" ? { kind: "speech", prompt: "Testing, one, two, three." } : media.kind === "image" ? { kind: "image", prompt: "a plain test card", count: 1 } : { kind: "video", prompt: "a plain test card", seconds: 1 };
    const task: MediaTask = { task: `t_${randomBytes(16).toString("base64url")}`, owner: "doctor", kind: media.kind, status: "running", promptHash: "", maxUnits: 0, createdMs: now(), files: [], units: 0 };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), limits.jobTimeoutMs);
    const started = Date.now();
    try {
      const results = await adapter.run(job, { signal: controller.signal, maxFileBytes: limits.maxFileBytes });
      accept(task, job, results);
    } catch (error) {
      rmSync(join(filesDir, task.task), { recursive: true, force: true });
      return { ok: false, detail: error instanceof Error ? error.message : "the job failed" };
    } finally {
      clearTimeout(timer);
    }
    const file = task.files[0]!;
    const what = file.seconds !== undefined ? `${file.seconds} s of ${task.kind} (${file.type})` : `a ${file.type} image`;
    return {
      ok: true,
      detail: `a test job made ${what}, ${file.bytes} bytes, in ${((Date.now() - started) / 1_000).toFixed(1)} s`,
      link: link(task.task, file.name, now() + 120_000).url,
      cleanup: () => rmSync(join(filesDir, task.task), { recursive: true, force: true }),
    };
  }

  sweep();
  return {
    upstream,
    serveFile,
    sweep,
    tryJob,
    tasks: () => [...tasks.values()],
    idle: () => (running || waiting.length > 0 ? new Promise<void>((done) => idleWaiters.push(done)) : Promise.resolve()),
  };
}
