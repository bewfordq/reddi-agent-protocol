/**
 * What a media result really is, read from the file itself: how long a WAV,
 * FLAC or MP4 runs, and whether bytes are a PNG, JPEG or WebP image. A media
 * job is billed on these, never on what the model or the buyer said.
 * Standard library only.
 */

/** Seconds of audio in a WAV, or throws. */
export function wavSeconds(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (bytes.length < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("not a WAV file");
  let at = 12;
  let byteRate = 0;
  while (at + 8 <= bytes.length) {
    const id = tag(at);
    const size = view.getUint32(at + 4, true);
    if (id === "fmt " && at + 20 <= bytes.length) byteRate = view.getUint32(at + 16, true);
    if (id === "data") {
      if (!byteRate) throw new Error("WAV has no format chunk before its data");
      // A streamed WAV may state a size it does not have: only the bytes that are there count.
      return Math.min(size, bytes.length - at - 8) / byteRate;
    }
    at += 8 + size + (size & 1);
  }
  throw new Error("WAV has no data chunk");
}

/** Seconds of an MP4 from its moov/mvhd box, or throws. */
export function mp4Seconds(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  function find(start: number, end: number, want: string): [number, number] | undefined {
    let at = start;
    while (at + 8 <= end) {
      let size = view.getUint32(at);
      let header = 8;
      if (size === 1) {
        if (at + 16 > end) return undefined;
        size = Number(view.getBigUint64(at + 8));
        header = 16;
      } else if (size === 0) size = end - at;
      if (size < header || at + size > end) return undefined;
      if (tag(at + 4) === want) return [at + header, at + size];
      at += size;
    }
    return undefined;
  }
  if (!find(0, bytes.length, "ftyp")) throw new Error("not an MP4 file");
  const moov = find(0, bytes.length, "moov");
  if (!moov) throw new Error("MP4 has no moov box");
  const mvhd = find(moov[0], moov[1], "mvhd");
  if (!mvhd) throw new Error("MP4 has no mvhd box");
  const [at, end] = mvhd;
  const version = bytes[at];
  if (at + (version === 1 ? 32 : 20) > end) throw new Error("MP4 movie header is cut short");
  const timescale = version === 1 ? view.getUint32(at + 20) : view.getUint32(at + 12);
  const duration = version === 1 ? Number(view.getBigUint64(at + 24)) : view.getUint32(at + 16);
  if (!timescale) throw new Error("MP4 has no timescale");
  return duration / timescale;
}

/** Seconds of audio in a FLAC from its STREAMINFO block (always the first metadata block), or throws. */
export function flacSeconds(bytes: Uint8Array): number {
  const tag = String.fromCharCode(...bytes.subarray(0, 4));
  if (bytes.length < 4 + 4 + 34 || tag !== "fLaC") throw new Error("not a FLAC file");
  if ((bytes[4]! & 0x7f) !== 0) throw new Error("FLAC does not start with STREAMINFO");
  const at = 8 + 10; // after the block header and the block/frame size fields
  const rate = (bytes[at]! << 12) | (bytes[at + 1]! << 4) | (bytes[at + 2]! >> 4);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const samples = (bytes[at + 3]! & 0x0f) * 2 ** 32 + view.getUint32(at + 4);
  if (!rate) throw new Error("FLAC has no sample rate");
  if (!samples) throw new Error("FLAC does not record its length");
  return samples / rate;
}

export type ImageType = "png" | "jpeg" | "webp";

/** The image type the bytes start as, or undefined. Only the header is read: it says what the file claims to be, not that it decodes. */
export function imageType(bytes: Uint8Array): ImageType | undefined {
  const starts = (...head: number[]) => bytes.length > head.length && head.every((b, i) => bytes[i] === b);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "png";
  if (starts(0xff, 0xd8, 0xff)) return "jpeg";
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (bytes.length > 12 && tag(0) === "RIFF" && tag(8) === "WEBP") return "webp";
  return undefined;
}

export type MediaFileType = "wav" | "flac" | "mp4" | ImageType;

export const MEDIA_CONTENT_TYPES: Record<MediaFileType, string> = {
  wav: "audio/wav",
  flac: "audio/flac",
  mp4: "video/mp4",
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
};

/**
 * What one result file is and how much of it there is, or throws when it is
 * not a file this kind of job may produce. Audio and video are measured in
 * seconds; an image counts as one.
 */
export function measureMediaFile(kind: "speech" | "image" | "video", bytes: Uint8Array): { type: MediaFileType; seconds?: number } {
  if (kind === "image") {
    const type = imageType(bytes);
    if (!type) throw new Error("the result is not a PNG, JPEG or WebP image");
    return { type };
  }
  const head = String.fromCharCode(...bytes.subarray(0, 4));
  let type: MediaFileType;
  let seconds: number;
  if (kind === "speech") {
    if (head === "RIFF") [type, seconds] = ["wav", wavSeconds(bytes)];
    else if (head === "fLaC") [type, seconds] = ["flac", flacSeconds(bytes)];
    else throw new Error("the result is not a WAV or FLAC file");
  } else [type, seconds] = ["mp4", mp4Seconds(bytes)];
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("the result has no length");
  return { type, seconds };
}
