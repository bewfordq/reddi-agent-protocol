// What each studio desk may ask rtwin1 to run. Anything not described here is refused before it is queued.
// The rgpu runner on rtwin1 checks the job again (defence in depth), but these are the rules that matter.

import { readInputAudio } from "./audio.js";

export const DESKS = ["script", "voice", "video", "stitch", "image", "lipsync", "music", "transcribe", "voiceclone"];

const PLAIN_FILE = /^[A-Za-z0-9._-]{1,80}$/;
const TASK_ID = /^t_[A-Za-z0-9_-]{16,40}$/;

// Rough GPU minutes a task holds the card, for the daily cap. CPU kinds (speech, stitch) count 0.
export const GPU_MINUTES = { text: 1, image: 1, video: 7, speech: 0, stitch: 0, music: 2, transcript: 0, clone: 1 };

// Active (queued or running) tasks one desk may hold for one Budget.
export const ACTIVE_PER_BUDGET = { script: 1, voice: 1, video: 5, stitch: 1, image: 4, lipsync: 2, music: 2, transcribe: 2, voiceclone: 1 };

// The image desk's sizes (each within the 1024x1024 the image workflows allow) and styles (which model).
export const IMAGE_SIZES = { square: [1024, 1024], landscape: [1024, 576], portrait: [576, 1024] };
export const IMAGE_STYLES = { realistic: "z-image-turbo", painterly: "flux2-klein-4b" };

// Who a lip-sync may show and voice. Every lip-sync start carries one of these, with the buyer's statement.
export const CONSENT_SUBJECTS = ["synthetic", "self", "licensed"];
// A voice clone copies a real recording, so it is the buyer's own voice or a person who agreed in writing.
export const CLONE_CONSENT_SUBJECTS = ["self", "licensed"];

// What a Voice clone reference clip must say. The runner checks it with Parakeet before Chatterbox starts, and
// the gateway checks the transcript it reports again before the task can be ready. The date is not checked, and
// the brand is matched loosely, because speech-to-text hears "Reddi" as ready, reddy, reddit and so on.
export const CONSENT_LINE = "I agree to clone my voice with Reddi Agent Protocol on <date>";
const CONSENT_HEARD =
  /\bi agree to clone my voice with (?:the )?(?:reddi|reddy|ready|redi|reddie|redy|reddit|red e|red i|red) ?agent protocol\b/;

/** True when a transcript of a reference clip contains the consent line. */
export function heardConsent(transcript) {
  const words = String(transcript).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/).join(" ");
  return CONSENT_HEARD.test(words);
}

export class Refused extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function onlyKeys(obj, allowed, what) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Refused(`${what} must be an object`);
  const extra = Object.keys(obj).filter((k) => !allowed.includes(k));
  if (extra.length) throw new Refused(`${what}: not allowed: ${extra.sort().join(", ")}`);
}

function text(value, max, what) {
  if (typeof value !== "string" || !value.trim()) throw new Refused(`${what} must be non-empty text`);
  if (value.length > max) throw new Refused(`${what} is limited to ${max} characters`);
  return value;
}

function int(value, low, high, what, fallback) {
  const v = value ?? fallback;
  if (!Number.isInteger(v) || v < low || v > high) throw new Refused(`${what} must be a whole number from ${low} to ${high}`);
  return v;
}

/** A reference to an earlier task's output file: { task, file }. */
export function taskRef(value, suffix, what) {
  onlyKeys(value, ["task", "file"], what);
  if (typeof value.task !== "string" || !TASK_ID.test(value.task)) throw new Refused(`${what}.task must be a task id`);
  if (typeof value.file !== "string" || !PLAIN_FILE.test(value.file) || !value.file.endsWith(suffix)) {
    throw new Refused(`${what}.file must be an output file name ending in ${suffix}`);
  }
  return { task: value.task, file: value.file };
}

function consentOf(value, subjects = CONSENT_SUBJECTS) {
  onlyKeys(value, ["subject", "statement"], "consent");
  if (!subjects.includes(value.subject)) throw new Refused(`consent.subject must be one of ${subjects.join(", ")}`);
  const statement = text(value.statement, 500, "consent.statement");
  if (statement.trim().length < 10) throw new Refused("consent.statement must say who agreed, in at least 10 characters");
  return { subject: value.subject, statement };
}

/**
 * Checks a desk's job and returns { job, refs, consent? }: the job as rgpu will get it (refs still by task
 * id), the earlier tasks it reads (a ref may name the desks it must come from) and, for a lip-sync, the
 * buyer's consent record, which is kept with the task and never sent to the GPU (a voice clone has one too), and
 * for a transcript or a voice clone the buyer's recording ({ ext, type, bytes, seconds }). Models and sizes are
 * fixed here, not chosen by the caller.
 */
export function checkJob(desk, job, env = {}) {
  const keys = {
    lipsync: ["kind", "prompt", "params", "image_from", "audio_from", "consent"],
    transcribe: ["kind", "audio"],
    voiceclone: ["kind", "prompt", "params", "audio", "consent"],
  };
  onlyKeys(job, keys[desk] ?? ["kind", "prompt", "params", "image_from"], "job");
  const params = job.params ?? {};
  switch (desk) {
    case "script": {
      if (job.kind !== "text") throw new Refused("the script desk runs text jobs only");
      onlyKeys(params, ["system", "num_predict"], "params");
      const out = { think: false, num_predict: int(params.num_predict, 64, 1500, "num_predict", 800) };
      if (params.system !== undefined) out.system = text(params.system, 2000, "system");
      return { job: { kind: "text", model: env.SCRIPT_MODEL || "qwen3.8:27b", prompt: text(job.prompt, 4000, "prompt"), params: out }, refs: [] };
    }
    case "voice": {
      if (job.kind !== "speech") throw new Refused("the voice desk runs speech jobs only");
      onlyKeys(params, ["voice", "speed"], "params");
      const out = {};
      if (params.voice !== undefined) {
        if (typeof params.voice !== "string" || !/^[a-z]{2}_[a-z]{2,16}$/.test(params.voice)) throw new Refused("voice must be a voice name");
        out.voice = params.voice;
      }
      if (params.speed !== undefined) {
        if (typeof params.speed !== "number" || params.speed < 0.5 || params.speed > 2) throw new Refused("speed must be from 0.5 to 2");
        out.speed = params.speed;
      }
      return { job: { kind: "speech", prompt: text(job.prompt, 2000, "prompt"), params: out }, refs: [] };
    }
    case "video": {
      if (job.kind === "image") {
        if (job.image_from !== undefined) throw new Refused("an image job takes no image_from");
        onlyKeys(params, ["seed"], "params");
        const out = { width: 832, height: 480 };
        if (params.seed !== undefined) out.seed = int(params.seed, 0, 2 ** 31 - 1, "seed");
        return { job: { kind: "image", model: "z-image-turbo", prompt: text(job.prompt, 1500, "prompt"), params: out }, refs: [] };
      }
      if (job.kind === "video") {
        const ref = taskRef(job.image_from, ".png", "image_from");
        onlyKeys(params, ["seed", "frames"], "params");
        // 81 frames at 16 fps is the model's 5 s clip; shorter is allowed, longer is not.
        const out = { frames: int(params.frames, 17, 81, "frames", 81) };
        if (params.seed !== undefined) out.seed = int(params.seed, 0, 2 ** 31 - 1, "seed");
        return { job: { kind: "video", model: "wan22-i2v-14b", prompt: text(job.prompt, 1500, "prompt"), params: out, image_from: ref }, refs: [ref] };
      }
      throw new Refused("the video desk runs image and video jobs only");
    }
    case "stitch": {
      if (job.kind !== "stitch") throw new Refused("the stitch desk runs stitch jobs only");
      onlyKeys(params, ["clips", "audio"], "params");
      if (!Array.isArray(params.clips) || params.clips.length < 1 || params.clips.length > 6) throw new Refused("clips must list 1 to 6 clips");
      const clips = params.clips.map((c, i) => taskRef(c, ".mp4", `clips[${i}]`));
      const audio = params.audio === undefined ? undefined : taskRef(params.audio, ".wav", "audio");
      const out = { clips, width: 832, height: 480, fps: 16, ...(audio ? { audio } : {}) };
      return { job: { kind: "stitch", prompt: text(job.prompt ?? "final cut", 200, "prompt"), params: out }, refs: audio ? [...clips, audio] : clips };
    }
    case "image": {
      if (job.kind !== "image") throw new Refused("the image desk runs image jobs only");
      if (job.image_from !== undefined) throw new Refused("an image job takes no image_from");
      onlyKeys(params, ["size", "style", "seed"], "params");
      const size = params.size ?? "square";
      if (!Object.hasOwn(IMAGE_SIZES, size)) throw new Refused(`size must be one of ${Object.keys(IMAGE_SIZES).join(", ")}`);
      const style = params.style ?? "realistic";
      if (!Object.hasOwn(IMAGE_STYLES, style)) throw new Refused(`style must be one of ${Object.keys(IMAGE_STYLES).join(", ")}`);
      const [width, height] = IMAGE_SIZES[size];
      const out = { width, height };
      if (params.seed !== undefined) out.seed = int(params.seed, 0, 2 ** 31 - 1, "seed");
      return { job: { kind: "image", model: IMAGE_STYLES[style], prompt: text(job.prompt, 1500, "prompt"), params: out }, refs: [] };
    }
    case "lipsync": {
      if (job.kind !== "video") throw new Refused("the lip-sync desk runs video jobs only");
      if (job.consent === undefined) throw new Refused("a lip-sync needs consent: {subject, statement}");
      const consent = consentOf(job.consent);
      // Inputs are RAP-made only: a start frame from the Image or Video desk and speech from the Voice or Voice
      // clone desk.
      const image = { ...taskRef(job.image_from, ".png", "image_from"), desks: ["image", "video"] };
      const audio = { ...taskRef(job.audio_from, ".wav", "audio_from"), desks: ["voice", "voiceclone"] };
      onlyKeys(params, ["seed", "frames"], "params");
      // 77 frames at 16 fps (4.8 s) is the workflow's default and the most the runner allows.
      const out = { frames: int(params.frames, 17, 77, "frames", 77) };
      if (params.seed !== undefined) out.seed = int(params.seed, 0, 2 ** 31 - 1, "seed");
      const prompt = text(job.prompt ?? "a person speaking naturally", 1500, "prompt");
      const ref = ({ task, file }) => ({ task, file });
      return { job: { kind: "video", model: "wan22-s2v-14b", prompt, params: out, image_from: ref(image), audio_from: ref(audio) }, refs: [image, audio], consent };
    }
    case "music": {
      if (job.kind !== "music") throw new Refused("the music desk runs music jobs only");
      if (job.image_from !== undefined) throw new Refused("a music job takes no image_from");
      onlyKeys(params, ["seconds", "bpm", "seed"], "params");
      // Instrumental only (the workflow sets no lyrics); 120 s is about 2 GPU minutes and a ~15 MB FLAC.
      const out = { seconds: int(params.seconds, 10, 120, "seconds", 30) };
      if (params.bpm !== undefined) out.bpm = int(params.bpm, 60, 200, "bpm");
      if (params.seed !== undefined) out.seed = int(params.seed, 0, 2 ** 31 - 1, "seed");
      return { job: { kind: "music", model: "ace15-xl-turbo", prompt: text(job.prompt, 1000, "prompt"), params: out }, refs: [] };
    }
    case "transcribe": {
      if (job.kind !== "transcript") throw new Refused("the transcribe desk runs transcript jobs only");
      // The recording is the buyer's own upload: kept apart from the job and handed to the runner with it.
      const input = readInputAudio(job.audio);
      return { job: { kind: "transcript", model: "parakeet-v2", prompt: "", params: {} }, refs: [], input };
    }
    case "voiceclone": {
      if (job.kind !== "clone") throw new Refused("the voice clone desk runs clone jobs only");
      if (job.consent === undefined) throw new Refused("a voice clone needs consent: {subject, statement}");
      const consent = consentOf(job.consent, CLONE_CONSENT_SUBJECTS);
      // The reference clip is the buyer's upload: kept apart from the job, deleted when the task ends.
      const input = readInputAudio(job.audio, { minSeconds: 10, maxSeconds: 30, what: "the reference clip" });
      onlyKeys(params, ["exaggeration", "cfg_weight"], "params");
      const out = {};
      for (const [key, low, high] of [["exaggeration", 0.25, 1], ["cfg_weight", 0.2, 1]]) {
        if (params[key] === undefined) continue;
        if (typeof params[key] !== "number" || !(params[key] >= low && params[key] <= high)) throw new Refused(`${key} must be from ${low} to ${high}`);
        out[key] = params[key];
      }
      return { job: { kind: "clone", model: "chatterbox", prompt: text(job.prompt, 1000, "prompt"), params: out }, refs: [], input, consent };
    }
    default:
      throw new Refused("unknown desk", 403);
  }
}

/** The job with task refs replaced by rgpu job ids, for the runner. */
export function resolveRefs(job, rgpuJobOf) {
  const swap = (ref) => ({ job: rgpuJobOf(ref.task), file: ref.file });
  const out = structuredClone(job);
  if (out.image_from) out.image_from = swap(out.image_from);
  if (out.audio_from) out.audio_from = swap(out.audio_from);
  if (out.kind === "stitch") {
    out.params.clips = out.params.clips.map(swap);
    if (out.params.audio) out.params.audio = swap(out.params.audio);
  }
  return out;
}

export { PLAIN_FILE, TASK_ID };
