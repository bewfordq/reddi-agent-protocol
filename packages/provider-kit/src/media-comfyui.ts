/**
 * The ComfyUI adapter: images and video from a workflow the provider made.
 *
 * The provider exports its workflow from ComfyUI in API format and names
 * which node inputs take the buyer's prompt, the seed and the size. The kit
 * fills only those inputs, queues the workflow on the provider's own ComfyUI,
 * waits for it, and copies the files that job wrote.
 *
 * What it will not do: put buyer text anywhere but the named inputs, fetch a
 * file the job's own history entry does not name, fetch from any address but
 * the configured one, or stop a job that is not its own (the same ComfyUI
 * may be running the provider's other work).
 */
import { randomInt } from "node:crypto";
import { UpstreamError } from "./upstream.js";
import { readLimited, type CheckedJob, type MediaAdapter } from "./media-adapters.js";
import type { MediaAdapterConfig } from "./media-config.js";

export type ComfyConfig = Extract<MediaAdapterConfig, { type: "comfyui" }>;

type ComfyFetch = (url: string, init: { method: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; body?: ReadableStream<Uint8Array> | null; arrayBuffer(): Promise<ArrayBuffer> }>;

const PROMPT_ID = /^[A-Za-z0-9-]{8,64}$/;
/** File names ComfyUI's save nodes write: no path parts. */
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,199}$/;
const SUBFOLDER = /^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,199}$/;
const EXTENSIONS = { image: ["png", "jpg", "jpeg", "webp"], video: ["mp4"] } as const;
/** History and queue answers are JSON about one job: small. */
const JSON_LIMIT = 4 * 1024 * 1024;

/** The workflow with this job's values in the inputs the provider named. The original is not changed. */
export function fillWorkflow(config: ComfyConfig, job: CheckedJob, seed: number): Record<string, unknown> {
  const workflow = JSON.parse(JSON.stringify(config.workflow)) as Record<string, { inputs: Record<string, unknown> }>;
  const set = (where: { node: string; input: string } | undefined, value: string | number) => {
    if (where) workflow[where.node]!.inputs[where.input] = value;
  };
  set(config.inputs.prompt, job.prompt);
  set(config.inputs.seed, seed);
  if (job.kind === "image") {
    set(config.inputs.count, job.count);
    if (job.size) {
      const [width, height] = job.size.split("x").map(Number) as [number, number];
      set(config.inputs.width, width);
      set(config.inputs.height, height);
    }
  }
  // One frame more than seconds x fps: video models count the first frame.
  if (job.kind === "video" && config.fps) set(config.inputs.frames, job.seconds * config.fps + 1);
  return workflow;
}

const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });

export function createComfyUiAdapter(config: ComfyConfig, fetchImpl: ComfyFetch = fetch as unknown as ComfyFetch): MediaAdapter {
  const late = "the job ran past this provider's time limit";
  const call = async (method: "GET" | "POST", path: string, body: unknown, signal: AbortSignal | undefined, limit: number) => {
    let response: Awaited<ReturnType<ComfyFetch>>;
    try {
      response = await fetchImpl(`${config.baseUrl}${path}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), ...(signal ? { signal } : {}) });
    } catch {
      throw new UpstreamError(signal?.aborted ? late : "ComfyUI could not be reached");
    }
    return { ok: response.ok, status: response.status, bytes: response.ok ? await readLimited(response, limit) : new Uint8Array() };
  };
  const json = (bytes: Uint8Array): unknown => {
    try {
      return JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new UpstreamError("ComfyUI's answer was not JSON");
    }
  };

  /** Takes this job, and only this job, off ComfyUI: out of the queue if it waits, interrupted only if it is the one running. */
  async function stop(promptId: string): Promise<void> {
    const giveUp = AbortSignal.timeout(5_000);
    try {
      await call("POST", "/queue", { delete: [promptId] }, giveUp, JSON_LIMIT);
      const queue = await call("GET", "/queue", undefined, giveUp, JSON_LIMIT);
      const running = queue.ok ? (json(queue.bytes) as { queue_running?: unknown } | null)?.queue_running : undefined;
      const mine = Array.isArray(running) && running.some((entry) => Array.isArray(entry) && entry[1] === promptId);
      if (mine) await call("POST", "/interrupt", { prompt_id: promptId }, giveUp, JSON_LIMIT);
    } catch {
      // Best effort: the job is failed and uncharged either way.
    }
  }

  return {
    async run(job, { signal, maxFileBytes }) {
      if (job.kind === "speech") throw new UpstreamError("this adapter makes images and video only");
      const queued = await call("POST", "/prompt", { prompt: fillWorkflow(config, job, randomInt(0, 2 ** 32)), client_id: "rap-provider-kit" }, signal, JSON_LIMIT);
      // ComfyUI's reasons name nodes and files of the provider's workflow: not passed on.
      if (!queued.ok) throw new UpstreamError(`ComfyUI did not take the workflow (${queued.status})`, queued.status);
      const promptId = (json(queued.bytes) as { prompt_id?: unknown } | null)?.prompt_id;
      if (typeof promptId !== "string" || !PROMPT_ID.test(promptId)) throw new UpstreamError("ComfyUI gave no job id");

      let entry: { outputs?: unknown; status?: { status_str?: unknown; completed?: unknown } } | undefined;
      try {
        for (;;) {
          if (signal.aborted) throw new UpstreamError(late);
          const history = await call("GET", `/history/${promptId}`, undefined, signal, JSON_LIMIT);
          if (history.ok) {
            const found = (json(history.bytes) as Record<string, unknown> | null)?.[promptId];
            if (found && typeof found === "object") {
              entry = found as NonNullable<typeof entry>;
              break;
            }
          }
          await wait(config.pollMs, signal);
        }
      } catch (error) {
        await stop(promptId);
        throw error;
      }
      if (entry.status?.status_str === "error" || entry.status?.completed === false) throw new UpstreamError("ComfyUI could not finish the workflow");

      const outputs = entry.outputs && typeof entry.outputs === "object" ? (entry.outputs as Record<string, unknown>) : {};
      const wanted = job.kind === "image" ? job.count : 1;
      const extensions: readonly string[] = EXTENSIONS[job.kind];
      const named: Array<{ filename: string; subfolder: string }> = [];
      for (const [node, output] of Object.entries(outputs)) {
        if (config.outputNode !== undefined && node !== config.outputNode) continue;
        if (!output || typeof output !== "object") continue;
        // Save nodes list their files under "images" (stills and saved video), "gifs" or "videos".
        for (const list of Object.values(output as Record<string, unknown>)) {
          if (!Array.isArray(list)) continue;
          for (const item of list) {
            const file = item as { filename?: unknown; subfolder?: unknown; type?: unknown } | null;
            if (!file || typeof file !== "object" || file.type !== "output" || typeof file.filename !== "string") continue;
            const subfolder = typeof file.subfolder === "string" ? file.subfolder : "";
            if (!FILE_NAME.test(file.filename) || (subfolder !== "" && (!SUBFOLDER.test(subfolder) || subfolder.includes("..")))) continue;
            if (!extensions.includes(file.filename.split(".").pop()!.toLowerCase())) continue;
            named.push({ filename: file.filename, subfolder });
          }
        }
      }
      if (named.length === 0) throw new UpstreamError(`the workflow saved no ${job.kind} file`);

      const files: Uint8Array[] = [];
      for (const file of named.slice(0, wanted)) {
        const query = new URLSearchParams({ filename: file.filename, subfolder: file.subfolder, type: "output" });
        const fetched = await call("GET", `/view?${query.toString()}`, undefined, signal, maxFileBytes);
        if (!fetched.ok) throw new UpstreamError("ComfyUI did not hand over the result file");
        files.push(fetched.bytes);
      }
      return files;
    },
  };
}
