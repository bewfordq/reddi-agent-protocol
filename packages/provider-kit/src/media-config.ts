/**
 * The `media` section of a provider's config: what kind of media it sells
 * (speech, images or video), the adapter that makes it, the limits on a job,
 * and where results are kept. Parsing fails closed, like the rest of the
 * config: anything missing or malformed is an error that names the field.
 */

export type MediaKind = "speech" | "image" | "video";
export const MEDIA_KINDS: readonly MediaKind[] = ["speech", "image", "video"];

/** Output tokens a second of speech or video is counted as: one a millisecond. */
export const TOKENS_PER_SECOND = 1_000;

export type MediaAdapterConfig =
  /** Makes a short tone, a plain image or a one-second clip without a model. Devnet only. */
  | { type: "mock" }
  /** A server with OpenAI's `POST /audio/speech`, such as a local Kokoro server. */
  | { type: "comfyui"; baseUrl: string; workflow: Record<string, unknown>; inputs: ComfyInputs; fps?: number; sizes: string[]; outputNode?: string; pollMs: number }
  | { type: "openai-speech"; baseUrl: string; model: string; voices: string[]; format: "wav" | "flac"; apiKey?: string; apiKeyEnv: string }
  /** A server with OpenAI's `POST /images/generations` that answers with base64 images. */
  | { type: "openai-images"; baseUrl: string; model: string; sizes: string[]; sendResponseFormat: boolean; apiKey?: string; apiKeyEnv: string };

export interface MediaLimits {
  /** Speech and video: the longest result, and the longest clip a buyer may ask for. */
  maxSeconds: number;
  /** Images: the most a job may ask for. */
  maxCount: number;
  maxPromptChars: number;
  /** The largest single result file. */
  maxFileBytes: number;
  /** A job that runs longer than this is stopped and fails. */
  jobTimeoutMs: number;
  /** Jobs one Budget may have waiting or running at once. */
  jobsPerBudget: number;
  /** Finished jobs one Budget may leave uncollected before it must collect one. */
  uncollectedPerBudget: number;
  /** Jobs waiting for the GPU, over all buyers. */
  maxQueued: number;
  /** Speech: the slowest the voice reads, in characters a second. Sizes the most a script can cost before it is made. */
  minCharsPerSecond: number;
}

export interface MediaConfig {
  kind: MediaKind;
  adapter: MediaAdapterConfig;
  limits: MediaLimits;
  results: {
    /** Where results, the job list and the link-signing secret are kept. */
    dir: string;
    /** How long a finished job's files are kept. */
    keepMs: number;
    /** How long a download link works. Never past the files themselves. */
    linkMs: number;
    /** The most disk all results may take. */
    maxStorageBytes: number;
  };
  /** Lower-cased words and phrases: a prompt that contains one is refused at start. */
  refuse: string[];
  /** The most output tokens (milliseconds or images) one job can be billed. */
  maxUnits: number;
}

/** One input of one node in a ComfyUI workflow, written "<node id>.<input name>" in the config. */
export interface ComfyNodeInput {
  node: string;
  input: string;
}
export interface ComfyInputs {
  prompt: ComfyNodeInput;
  seed?: ComfyNodeInput;
  count?: ComfyNodeInput;
  width?: ComfyNodeInput;
  height?: ComfyNodeInput;
  frames?: ComfyNodeInput;
}
const COMFY_INPUT_NAMES = ["prompt", "seed", "count", "width", "height", "frames"] as const;
/** The workflow file is read whole and sent with every job. */
const MAX_WORKFLOW_BYTES = 1024 * 1024;

export const DEFAULT_MEDIA_DIR = ".rap-provider/media";
const MB = 1024 * 1024;

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/** `value` as a decimal string times ten to the `shift`, exactly. Undefined when it is not a plain positive decimal. */
export function shiftDecimal(value: string, shift: number): string | undefined {
  if (!/^\d{1,9}(\.\d{1,12})?$/.test(value)) return undefined;
  const [whole, fraction = ""] = value.split(".");
  const digits = whole + fraction.padEnd(Math.max(shift, fraction.length), "0");
  const point = whole.length + shift;
  const left = digits.slice(0, point).replace(/^0+(?=\d)/, "") || "0";
  const right = digits.slice(point).replace(/0+$/, "");
  const out = right ? `${left}.${right}` : left;
  return /^0(\.0+)?$/.test(out) ? undefined : out;
}

export interface MediaParseContext {
  network: string;
  /** The provider's `model`, sent to the adapter unless it names another. */
  model: string;
  env: Record<string, string | undefined>;
  /** True for an http(s) URL with no credentials, query or fragment. */
  isServiceUrl: (value: string) => boolean;
}

/**
 * Reads `media`. Pushes what is wrong onto `errors` and returns undefined, or
 * returns the checked section. Unknown keys are errors: a limit spelled wrong
 * must not be silently ignored.
 */
export function parseMediaConfig(raw: unknown, context: MediaParseContext, errors: string[]): MediaConfig | undefined {
  const before = errors.length;
  if (!isRecord(raw)) {
    errors.push('media: must be an object such as { "kind": "speech", "adapter": { "type": "openai-speech", ... } }');
    return undefined;
  }
  const known = (where: string, value: Record<string, unknown>, keys: readonly string[]) => {
    for (const key of Object.keys(value)) if (!keys.includes(key)) errors.push(`${where}.${key}: not a setting this kit knows`);
  };
  known("media", raw, ["kind", "adapter", "limits", "results", "refuse"]);

  const kind = text(raw.kind) as MediaKind;
  if (!MEDIA_KINDS.includes(kind)) errors.push(`media.kind: must be one of ${MEDIA_KINDS.join(", ")}`);

  const whole = (where: string, value: unknown, fallback: number, min: number, max: number): number => {
    if (value === undefined) return fallback;
    const n = Number(value);
    if (typeof value !== "number" || !Number.isSafeInteger(n) || n < min || n > max) {
      errors.push(`${where}: must be a whole number from ${min} to ${max}`);
      return fallback;
    }
    return n;
  };

  const limitsRaw = raw.limits === undefined ? {} : isRecord(raw.limits) ? raw.limits : undefined;
  if (!limitsRaw) errors.push("media.limits: must be an object");
  else known("media.limits", limitsRaw, ["maxSeconds", "maxCount", "maxPromptChars", "maxFileMb", "jobTimeoutSeconds", "jobsPerBudget", "uncollectedPerBudget", "maxQueued", "minCharsPerSecond"]);
  const l = limitsRaw ?? {};
  if (kind === "image" && l.maxSeconds !== undefined) errors.push("media.limits.maxSeconds: an image provider has no length; use maxCount");
  if (kind !== "image" && MEDIA_KINDS.includes(kind) && l.maxCount !== undefined) errors.push("media.limits.maxCount: only an image provider makes several results a job");
  if (kind !== "speech" && MEDIA_KINDS.includes(kind) && l.minCharsPerSecond !== undefined) errors.push("media.limits.minCharsPerSecond: only for a speech provider");
  const limits: MediaLimits = {
    maxSeconds: whole("media.limits.maxSeconds", l.maxSeconds, kind === "video" ? 5 : 60, 1, 3_600),
    maxCount: whole("media.limits.maxCount", l.maxCount, 4, 1, 16),
    maxPromptChars: whole("media.limits.maxPromptChars", l.maxPromptChars, 2_000, 1, 20_000),
    maxFileBytes: whole("media.limits.maxFileMb", l.maxFileMb, 50, 1, 200) * MB,
    jobTimeoutMs: whole("media.limits.jobTimeoutSeconds", l.jobTimeoutSeconds, 300, 5, 3_600) * 1_000,
    jobsPerBudget: whole("media.limits.jobsPerBudget", l.jobsPerBudget, 2, 1, 16),
    uncollectedPerBudget: whole("media.limits.uncollectedPerBudget", l.uncollectedPerBudget, 3, 1, 64),
    maxQueued: whole("media.limits.maxQueued", l.maxQueued, 8, 1, 256),
    minCharsPerSecond: whole("media.limits.minCharsPerSecond", l.minCharsPerSecond, 8, 1, 100),
  };

  const resultsRaw = raw.results === undefined ? {} : isRecord(raw.results) ? raw.results : undefined;
  if (!resultsRaw) errors.push("media.results: must be an object");
  else known("media.results", resultsRaw, ["dir", "keepHours", "linkHours", "maxStorageMb"]);
  const r = resultsRaw ?? {};
  if (r.dir !== undefined && !text(r.dir)) errors.push("media.results.dir: must be a folder path");
  const keepHours = whole("media.results.keepHours", r.keepHours, 24, 1, 168);
  const linkHours = whole("media.results.linkHours", r.linkHours, Math.min(24, keepHours), 1, 168);
  if (linkHours > keepHours) errors.push("media.results.linkHours: a link cannot outlive the files (keepHours)");
  const maxStorageBytes = whole("media.results.maxStorageMb", r.maxStorageMb, 2_000, 10, 1_000_000) * MB;
  if (maxStorageBytes < limits.maxFileBytes) errors.push("media.results.maxStorageMb: must hold at least one file of limits.maxFileMb");

  const refuse: string[] = [];
  if (raw.refuse !== undefined) {
    if (!Array.isArray(raw.refuse) || raw.refuse.length > 500) errors.push("media.refuse: must be a list of up to 500 words or phrases");
    else for (const entry of raw.refuse) {
      const phrase = text(entry).toLowerCase();
      if (!phrase || phrase.length > 200) errors.push("media.refuse: each entry must be a word or phrase of at most 200 characters");
      else if (!refuse.includes(phrase)) refuse.push(phrase);
    }
  }

  let adapter: MediaAdapterConfig | undefined;
  const a = raw.adapter;
  if (!isRecord(a)) errors.push('media.adapter: must be an object such as { "type": "openai-speech", "baseUrl": "http://localhost:8880/v1" }');
  else {
    const type = text(a.type);
    const baseUrl = text(a.baseUrl).replace(/\/+$/, "");
    const apiKeyEnv = text(a.apiKeyEnv) || "MEDIA_API_KEY";
    const apiKey = text(context.env[apiKeyEnv]) || undefined;
    const model = text(a.model) || context.model;
    const strings = (where: string, value: unknown, pattern: RegExp): string[] => {
      if (!Array.isArray(value) || value.length < 1 || value.length > 64 || value.some((v) => typeof v !== "string" || !pattern.test(v))) {
        errors.push(`${where}: must be a list of 1 to 64 names`);
        return [];
      }
      return [...new Set(value as string[])];
    };
    const server = () => {
      if (!context.isServiceUrl(baseUrl)) errors.push(`media.adapter.baseUrl: must be the server's base URL, such as "http://localhost:8880/v1"`);
      if (!/^[A-Z_][A-Z0-9_]*$/.test(apiKeyEnv)) errors.push("media.adapter.apiKeyEnv: must be the name of an environment variable");
    };
    if (type === "mock") {
      known("media.adapter", a, ["type"]);
      if (context.network === "solana-mainnet-beta") errors.push("media.adapter: mock results cannot be sold on mainnet");
      adapter = { type: "mock" };
    } else if (type === "openai-speech") {
      known("media.adapter", a, ["type", "baseUrl", "model", "voices", "format", "apiKeyEnv"]);
      if (MEDIA_KINDS.includes(kind) && kind !== "speech") errors.push('media.adapter: "openai-speech" makes speech only');
      server();
      const voices = strings("media.adapter.voices", a.voices, /^[A-Za-z0-9_.+-]{1,64}$/);
      const format = a.format === undefined ? "wav" : text(a.format);
      if (format !== "wav" && format !== "flac") errors.push('media.adapter.format: must be "wav" or "flac", the formats the kit can measure');
      adapter = { type, baseUrl, model, voices, format: format === "flac" ? "flac" : "wav", ...(apiKey ? { apiKey } : {}), apiKeyEnv };
    } else if (type === "openai-images") {
      known("media.adapter", a, ["type", "baseUrl", "model", "sizes", "sendResponseFormat", "apiKeyEnv"]);
      if (MEDIA_KINDS.includes(kind) && kind !== "image") errors.push('media.adapter: "openai-images" makes images only');
      server();
      const sizes = a.sizes === undefined ? ["1024x1024"] : strings("media.adapter.sizes", a.sizes, /^[1-9]\d{1,4}x[1-9]\d{1,4}$/);
      if (a.sendResponseFormat !== undefined && typeof a.sendResponseFormat !== "boolean") errors.push("media.adapter.sendResponseFormat: must be true or false");
      adapter = { type, baseUrl, model, sizes, sendResponseFormat: a.sendResponseFormat !== false, ...(apiKey ? { apiKey } : {}), apiKeyEnv };
    } else if (type === "comfyui") {
      known("media.adapter", a, ["type", "baseUrl", "workflow", "workflowFile", "inputs", "fps", "sizes", "outputNode", "pollSeconds"]);
      if (kind === "speech") errors.push('media.adapter: "comfyui" makes images and video only');
      if (!context.isServiceUrl(baseUrl)) errors.push('media.adapter.baseUrl: must be your ComfyUI address, such as "http://127.0.0.1:8188"');
      // The CLI reads workflowFile and passes its JSON as `workflow`; a library caller passes `workflow` itself.
      const workflow = a.workflow;
      const nodes = isRecord(workflow) ? Object.entries(workflow) : [];
      if (!isRecord(workflow) || nodes.length === 0 || nodes.some(([, node]) => !isRecord(node) || typeof node.class_type !== "string" || !isRecord(node.inputs))) {
        errors.push('media.adapter.workflowFile: must name a ComfyUI workflow saved in API format ("Export (API)"), a file next to the config');
      } else if (JSON.stringify(workflow).length > MAX_WORKFLOW_BYTES) errors.push("media.adapter.workflowFile: the workflow is over 1 MB");
      const inputs: Partial<ComfyInputs> = {};
      if (!isRecord(a.inputs)) errors.push('media.adapter.inputs: must name where job values go, such as { "prompt": "6.text", "seed": "3.seed" }');
      else {
        known("media.adapter.inputs", a.inputs, COMFY_INPUT_NAMES);
        for (const name of COMFY_INPUT_NAMES) {
          const spot: unknown = (a.inputs as Record<string, unknown>)[name];
          if (spot === undefined) continue;
          const at: number = typeof spot === "string" ? spot.indexOf(".") : -1;
          const node = at > 0 ? (spot as string).slice(0, at) : "";
          const input = at > 0 ? (spot as string).slice(at + 1) : "";
          const target = isRecord(workflow) && isRecord(workflow[node]) && isRecord((workflow[node] as Record<string, unknown>).inputs) ? ((workflow[node] as Record<string, unknown>).inputs as Record<string, unknown>) : undefined;
          if (!node || !input) errors.push(`media.adapter.inputs.${name}: must be "<node id>.<input name>", such as "6.text"`);
          else if (!target || !Object.hasOwn(target, input)) errors.push(`media.adapter.inputs.${name}: the workflow has no node "${node}" with an input "${input}"`);
          // A link to another node's output: writing over it would rewire the workflow.
          else if (Array.isArray(target[input]) || isRecord(target[input])) errors.push(`media.adapter.inputs.${name}: "${spot as string}" is wired to another node; name an input that holds a plain value`);
          else inputs[name] = { node, input };
        }
        if (a.inputs.prompt === undefined) errors.push('media.adapter.inputs.prompt: required, the node input that takes the buyer\'s prompt, such as "6.text"');
      }
      const sizes = a.sizes === undefined ? [] : strings("media.adapter.sizes", a.sizes, /^[1-9]\d{1,3}x[1-9]\d{1,3}$/);
      if (sizes.length > 0 && (!inputs.width || !inputs.height) && isRecord(a.inputs)) errors.push("media.adapter.sizes: needs inputs.width and inputs.height, or leave sizes out to sell the workflow's own size");
      if (kind === "image" && !inputs.count && limits.maxCount !== 1 && isRecord(a.inputs)) errors.push('media.limits.maxCount: set it to 1, or name the batch size input in media.adapter.inputs.count (such as "5.batch_size")');
      let fps: number | undefined;
      if (kind === "video") {
        fps = Number(a.fps);
        if (!Number.isSafeInteger(fps) || fps < 1 || fps > 120) errors.push("media.adapter.fps: required for video, the frames a second your workflow renders (1 to 120)");
        if (!inputs.frames && isRecord(a.inputs)) errors.push('media.adapter.inputs.frames: required for video, the node input that takes the frame count, such as "40.length"');
      } else if (a.fps !== undefined) errors.push("media.adapter.fps: only for video");
      const outputNode = a.outputNode === undefined ? undefined : text(a.outputNode);
      if (outputNode !== undefined && !(isRecord(workflow) && isRecord(workflow[outputNode]))) errors.push("media.adapter.outputNode: must be the id of a node in the workflow");
      const pollSeconds = a.pollSeconds === undefined ? 1 : Number(a.pollSeconds);
      if (!(pollSeconds >= 0.2 && pollSeconds <= 30)) errors.push("media.adapter.pollSeconds: must be from 0.2 to 30");
      if (isRecord(workflow) && inputs.prompt) adapter = { type, baseUrl, workflow, inputs: inputs as ComfyInputs, ...(fps !== undefined ? { fps } : {}), sizes, ...(outputNode !== undefined ? { outputNode } : {}), pollMs: Math.round(pollSeconds * 1_000) };
    } else errors.push('media.adapter.type: must be "openai-speech", "openai-images", "comfyui" or "mock"');
  }

  if (errors.length > before || !adapter) return undefined;
  const maxUnits = kind === "image" ? limits.maxCount : limits.maxSeconds * TOKENS_PER_SECOND;
  return {
    kind,
    adapter,
    limits,
    results: { dir: text(r.dir) || DEFAULT_MEDIA_DIR, keepMs: keepHours * 3_600_000, linkMs: linkHours * 3_600_000, maxStorageBytes },
    refuse,
    maxUnits,
  };
}

/**
 * The plain price of a media provider (`price.perSecond` or `price.perImage`)
 * as the per-token price the kit meters with: a second is a thousand output
 * tokens, an image is one, and input is free.
 */
export function mediaPrice(kind: MediaKind, priceRaw: Record<string, unknown>, errors: string[]): { outputPerMillion: string; outputUnit: { unit: "second" | "image"; tokensPerUnit: number } } | undefined {
  const field = kind === "image" ? "perImage" : "perSecond";
  const other = kind === "image" ? "perSecond" : "perImage";
  for (const key of ["inputPerMillion", "outputPerMillion", "maxOutputTokens", "outputUnit", other]) {
    if (priceRaw[key] !== undefined) errors.push(`price.${key}: a ${kind} provider is priced with price.${field} alone`);
  }
  const value = text(priceRaw[field]);
  // A second is 1000 tokens, so its price is 1000 times the per-million price's millionth; an image is one token.
  const outputPerMillion = shiftDecimal(value, kind === "image" ? 6 : 3);
  if (!outputPerMillion) {
    errors.push(`price.${field}: give the price of one ${kind === "image" ? "image" : "second"} as a decimal above zero, such as "${kind === "image" ? "0.015" : "0.02"}"`);
    return undefined;
  }
  return { outputPerMillion, outputUnit: { unit: kind === "image" ? "image" : "second", tokensPerUnit: kind === "image" ? 1 : TOKENS_PER_SECOND } };
}
