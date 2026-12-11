/**
 * What makes the media: a model server the provider runs, reached through an
 * adapter. Every adapter takes one checked job and returns the result files'
 * bytes. It never returns more than the size limit, never follows a link a
 * model server hands back, and says nothing of the server's address or key
 * in its errors.
 */
import { deflateSync } from "node:zlib";
import { UpstreamError } from "./upstream.js";
import type { MediaAdapterConfig, MediaConfig } from "./media-config.js";
import { createComfyUiAdapter } from "./media-comfyui.js";

/** A job after the kit's checks: only these fields ever reach an adapter. */
export type CheckedJob =
  | { kind: "speech"; prompt: string; voice?: string }
  | { kind: "image"; prompt: string; count: number; size?: string }
  | { kind: "video"; prompt: string; seconds: number };

export interface MediaAdapter {
  /** Resolves with the result files. Rejects when there is no usable result; the job is then failed and nothing is charged. */
  run(job: CheckedJob, options: { signal: AbortSignal; maxFileBytes: number }): Promise<Uint8Array[]>;
}

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; body?: ReadableStream<Uint8Array> | null; arrayBuffer(): Promise<ArrayBuffer> }>;

/** Reads a response body, giving up (and cancelling the download) once it passes `limit`. */
export async function readLimited(response: { body?: ReadableStream<Uint8Array> | null; arrayBuffer(): Promise<ArrayBuffer> }, limit: number): Promise<Uint8Array> {
  if (!response.body) {
    const all = new Uint8Array(await response.arrayBuffer());
    if (all.length > limit) throw new UpstreamError("the result is larger than this provider's file limit");
    return all;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      throw new UpstreamError("the result is larger than this provider's file limit");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

async function post(fetchImpl: FetchLike, url: string, apiKey: string | undefined, body: Record<string, unknown>, signal: AbortSignal) {
  let response: Awaited<ReturnType<FetchLike>>;
  try {
    response = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) }, body: JSON.stringify(body), signal });
  } catch {
    // The cause is not passed on: it can carry the request, key included.
    throw new UpstreamError(signal.aborted ? "the job ran past this provider's time limit" : "the media model could not be reached");
  }
  if (!response.ok) throw new UpstreamError(`the media model answered with status ${response.status}`, response.status);
  return response;
}

/** OpenAI's speech endpoint: one request, the audio file comes back as the body. */
export function createOpenAiSpeechAdapter(config: Extract<MediaAdapterConfig, { type: "openai-speech" }>, fetchImpl: FetchLike = fetch as unknown as FetchLike): MediaAdapter {
  return {
    async run(job, { signal, maxFileBytes }) {
      if (job.kind !== "speech") throw new UpstreamError("this adapter makes speech only");
      const response = await post(fetchImpl, `${config.baseUrl}/audio/speech`, config.apiKey, { model: config.model, input: job.prompt, voice: job.voice ?? config.voices[0], response_format: config.format }, signal);
      return [await readLimited(response, maxFileBytes)];
    },
  };
}

/** OpenAI's image endpoint, asked for base64 results. A result given as a link is refused, not fetched. */
export function createOpenAiImagesAdapter(config: Extract<MediaAdapterConfig, { type: "openai-images" }>, fetchImpl: FetchLike = fetch as unknown as FetchLike): MediaAdapter {
  return {
    async run(job, { signal, maxFileBytes }) {
      if (job.kind !== "image") throw new UpstreamError("this adapter makes images only");
      const response = await post(fetchImpl, `${config.baseUrl}/images/generations`, config.apiKey, { model: config.model, prompt: job.prompt, n: job.count, size: job.size ?? config.sizes[0], ...(config.sendResponseFormat ? { response_format: "b64_json" } : {}) }, signal);
      // Base64 is a third larger than the bytes, and the JSON around it is small.
      const raw = await readLimited(response, Math.ceil(maxFileBytes * 1.4) * job.count + 65_536);
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder().decode(raw));
      } catch {
        throw new UpstreamError("the media model's answer was not JSON");
      }
      const data = (parsed as { data?: unknown } | null)?.data;
      if (!Array.isArray(data) || data.length === 0) throw new UpstreamError("the media model returned no image");
      const images: Uint8Array[] = [];
      for (const item of data.slice(0, job.count)) {
        const b64 = (item as { b64_json?: unknown } | null)?.b64_json;
        if (typeof b64 !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw new UpstreamError("the media model did not return its images as base64 (b64_json); links are not followed");
        const bytes = new Uint8Array(Buffer.from(b64, "base64"));
        if (bytes.length > maxFileBytes) throw new UpstreamError("the result is larger than this provider's file limit");
        images.push(bytes);
      }
      return images;
    },
  };
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** A plain one-colour PNG. */
export function mockPng(width: number, height: number, rgb: [number, number, number]): Uint8Array {
  const chunk = (type: string, data: Uint8Array) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "latin1");
    out.set(data, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8 bits, RGB, no interlace
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x++) row.set(rgb, 1 + x * 3);
  const pixels = Buffer.concat(Array.from({ length: height }, () => row));
  return new Uint8Array(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(pixels)), chunk("IEND", new Uint8Array(0))]));
}

/** A quiet 440 Hz tone: 16-bit mono WAV at 8 kHz. */
export function mockWav(seconds: number): Uint8Array {
  const rate = 8_000;
  const samples = Math.max(1, Math.round(seconds * rate));
  const out = Buffer.alloc(44 + samples * 2);
  out.write("RIFF", 0, "latin1");
  out.writeUInt32LE(36 + samples * 2, 4);
  out.write("WAVEfmt ", 8, "latin1");
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write("data", 36, "latin1");
  out.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) out.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 6_000), 44 + i * 2);
  return new Uint8Array(out);
}

/** One second of a plain green frame, 160x90, H.264. Made once with ffmpeg; it plays in a browser. */
const MOCK_MP4_BASE64 = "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";

/** No model: a tone as long as the script would take to read, plain images, or a one-second clip. For trying the flow. */
export function createMockMediaAdapter(): MediaAdapter {
  return {
    async run(job) {
      if (job.kind === "speech") return [mockWav(Math.max(0.5, job.prompt.length / 15))];
      if (job.kind === "image") {
        const [width, height] = (job.size ?? "64x64").split("x").map((n) => Math.min(Number(n) || 64, 256));
        return Array.from({ length: job.count }, (_, i) => mockPng(width!, height!, [31 + i * 40, 111, 92]));
      }
      return [new Uint8Array(Buffer.from(MOCK_MP4_BASE64, "base64"))];
    },
  };
}

export function mediaAdapterFor(config: MediaConfig): MediaAdapter {
  const a = config.adapter;
  if (a.type === "openai-speech") return createOpenAiSpeechAdapter(a);
  if (a.type === "openai-images") return createOpenAiImagesAdapter(a);
  if (a.type === "comfyui") return createComfyUiAdapter(a);
  return createMockMediaAdapter();
}
