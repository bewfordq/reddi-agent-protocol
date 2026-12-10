/**
 * Is the GPU behind this provider free? For a home provider whose one GPU
 * also runs games, ComfyUI or other models. Asked before a buyer locks
 * anything, so a busy GPU is a "busy" answer, not a call that times out after
 * the lock.
 *
 * Two kinds of check:
 * - a URL: any 2xx answer means free, anything else (or no answer) means busy.
 *   Point it at a GPU gate's health route, or a small script of your own.
 * - Ollama: reads `/api/ps`; another model loaded on the GPU means busy. It
 *   cannot see non-Ollama work (ComfyUI, games): use a URL check for that.
 *
 * A check that fails or takes too long counts as busy. Answers are cached for
 * a few seconds so a burst of quotes asks once.
 */

export type BusyCheckConfig =
  | { kind: "url"; url: string; cacheMs: number; timeoutMs: number }
  | { kind: "ollama"; baseUrl: string; model: string; cacheMs: number; timeoutMs: number };

export type BusyAnswer = { busy: false } | { busy: true; detail: string };

export interface BusyProbe {
  check(nowMs: number): Promise<BusyAnswer>;
}

type FetchLike = (url: string, init: { method: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export const DEFAULT_BUSY_CACHE_MS = 5_000;
export const DEFAULT_BUSY_TIMEOUT_MS = 2_000;

/** Ollama's native API root for an OpenAI-compatible base URL such as http://localhost:11434/v1. */
export function ollamaRoot(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
}

/** Ollama names a model `name:tag`, with `latest` when no tag is given. */
const ollamaName = (name: string) => (name.includes(":") ? name : `${name}:latest`);

/** The names of the models Ollama has loaded now, from its `/api/ps` answer. */
export function loadedOllamaModels(body: unknown): string[] {
  const models = body && typeof body === "object" && Array.isArray((body as { models?: unknown }).models) ? (body as { models: unknown[] }).models : [];
  return models.flatMap((m) => {
    if (!m || typeof m !== "object") return [];
    const entry = m as { name?: unknown; model?: unknown; size_vram?: unknown };
    // A model held only in system memory does not take the GPU.
    if (typeof entry.size_vram === "number" && entry.size_vram <= 0) return [];
    const name = typeof entry.name === "string" ? entry.name : typeof entry.model === "string" ? entry.model : "";
    return name ? [name] : [];
  });
}

/** Another model than ours on the GPU means busy. Our own model loaded, or nothing loaded, means free. */
export function ollamaVerdict(loaded: string[], ourModel: string): BusyAnswer {
  const ours = ollamaName(ourModel);
  const others = loaded.filter((name) => ollamaName(name) !== ours);
  return others.length > 0 ? { busy: true, detail: `Ollama has ${others.join(", ")} loaded on the GPU` } : { busy: false };
}

export function createBusyProbe(config: BusyCheckConfig, options: { fetchImpl?: FetchLike } = {}): BusyProbe {
  const fetchImpl = options.fetchImpl ?? (fetch as unknown as FetchLike);
  let cached: { atMs: number; answer: BusyAnswer } | undefined;
  let inFlight: Promise<BusyAnswer> | undefined;

  const ask = async (): Promise<BusyAnswer> => {
    try {
      if (config.kind === "url") {
        const response = await fetchImpl(config.url, { method: "GET", signal: AbortSignal.timeout(config.timeoutMs) });
        return response.ok ? { busy: false } : { busy: true, detail: `the busy check answered ${response.status}` };
      }
      const response = await fetchImpl(`${ollamaRoot(config.baseUrl)}/api/ps`, { method: "GET", signal: AbortSignal.timeout(config.timeoutMs) });
      if (!response.ok) return { busy: true, detail: `Ollama's /api/ps answered ${response.status}` };
      return ollamaVerdict(loadedOllamaModels(await response.json()), config.model);
    } catch {
      return { busy: true, detail: "the busy check did not answer in time" };
    }
  };

  return {
    async check(nowMs) {
      if (cached && nowMs - cached.atMs < config.cacheMs) return cached.answer;
      // Quotes that arrive together share one question.
      inFlight ??= ask().finally(() => {
        inFlight = undefined;
      });
      const answer = await inFlight;
      cached = { atMs: nowMs, answer };
      return answer;
    },
  };
}
