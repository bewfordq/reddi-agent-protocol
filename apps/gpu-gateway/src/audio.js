// A buyer's recording, sent inline with a Transcribe start: what it is and how long it runs, read from its own
// headers so the desk can bill by the second without trusting the buyer's word. WAV (PCM), FLAC and MP3 only.

import { Refused } from "./templates.js";

// The most a desk request can carry is about 1.4 MB, so about 1 MB of audio once base64 is decoded.
export const MAX_INPUT_AUDIO_BYTES = 1_000_000;
export const MAX_INPUT_AUDIO_SECONDS = 600;

const TYPES = { wav: "audio/wav", flac: "audio/flac", mp3: "audio/mpeg" };

/** Decodes base64 audio and returns { ext, type, bytes, seconds }, or refuses it. minSeconds and maxSeconds
 * narrow the length for a desk (the Voice clone desk takes a 10 to 30 s reference clip). */
export function readInputAudio(value, { minSeconds = 0.1, maxSeconds = MAX_INPUT_AUDIO_SECONDS, what = "the recording" } = {}) {
  if (typeof value !== "string" || !value) throw new Refused("audio must be a base64-encoded WAV, FLAC or MP3");
  if (value.length > Math.ceil(MAX_INPUT_AUDIO_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new Refused(`audio must be base64 of at most ${MAX_INPUT_AUDIO_BYTES / 1_000_000} MB`);
  }
  let bytes;
  try {
    bytes = Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
  } catch {
    throw new Refused("audio is not valid base64");
  }
  const found = wav(bytes) ?? flac(bytes) ?? mp3(bytes);
  if (!found) throw new Refused("audio must be a WAV (PCM), FLAC or MP3 recording");
  const seconds = Math.round(found.seconds * 1000) / 1000;
  if (!(seconds > 0.1)) throw new Refused(`${what} is empty or too short`);
  if (seconds > MAX_INPUT_AUDIO_SECONDS) throw new Refused(`${what} is limited to ${MAX_INPUT_AUDIO_SECONDS / 60} minutes; this is ${(seconds / 60).toFixed(1)}`);
  if (seconds < minSeconds || seconds > maxSeconds) throw new Refused(`${what} must be ${minSeconds} to ${maxSeconds} seconds long; this is ${seconds.toFixed(1)}`);
  return { ext: found.ext, type: TYPES[found.ext], bytes, seconds };
}

const ascii = (b, at, s) => s.split("").every((c, i) => b[at + i] === c.charCodeAt(0));

function wav(b) {
  if (b.length < 12 || !ascii(b, 0, "RIFF") || !ascii(b, 8, "WAVE")) return undefined;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let byteRate = 0;
  for (let at = 12; at + 8 <= b.length; ) {
    const size = v.getUint32(at + 4, true);
    if (ascii(b, at, "fmt ") && at + 20 <= b.length) {
      if (v.getUint16(at + 8, true) !== 1 && v.getUint16(at + 8, true) !== 0xfffe) return undefined; // PCM only
      byteRate = v.getUint32(at + 16, true);
    } else if (ascii(b, at, "data")) {
      if (!byteRate) return undefined;
      return { ext: "wav", seconds: Math.min(size, b.length - at - 8) / byteRate };
    }
    at += 8 + size + (size % 2);
  }
  return undefined;
}

function flac(b) {
  // "fLaC", then STREAMINFO: sample rate (20 bits) at byte 18, total samples (36 bits) after it.
  if (b.length < 42 || !ascii(b, 0, "fLaC") || (b[4] & 0x7f) !== 0) return undefined;
  const rate = (b[18] << 12) | (b[19] << 4) | (b[20] >> 4);
  const total = (b[21] & 0x0f) * 2 ** 32 + ((b[22] << 24) >>> 0) + (b[23] << 16) + (b[24] << 8) + b[25];
  return rate > 0 && total > 0 ? { ext: "flac", seconds: total / rate } : undefined;
}

// MPEG-1/2/2.5 Layer III: kbit/s by [version is MPEG-1][index], and sample rates by version.
const BITRATES = { 1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320], 2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160] };
const RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

function mp3(b) {
  let at = 0;
  if (ascii(b, 0, "ID3") && b.length >= 10) at = 10 + ((b[6] & 0x7f) << 21 | (b[7] & 0x7f) << 14 | (b[8] & 0x7f) << 7 | (b[9] & 0x7f));
  let seconds = 0;
  let frames = 0;
  while (at + 4 <= b.length) {
    if (b[at] !== 0xff || (b[at + 1] & 0xe0) !== 0xe0) break;
    const version = (b[at + 1] >> 3) & 3; // 3 = MPEG-1, 2 = MPEG-2, 0 = MPEG-2.5
    const layer = (b[at + 1] >> 1) & 3; // 1 = Layer III
    const kbps = BITRATES[version === 3 ? 1 : 2]?.[b[at + 2] >> 4];
    const rate = RATES[version]?.[(b[at + 2] >> 2) & 3];
    if (version === 1 || layer !== 1 || !kbps || !rate) break;
    const samples = version === 3 ? 1152 : 576;
    const size = Math.floor((samples / 8) * kbps * 1000 / rate) + ((b[at + 2] >> 1) & 1);
    seconds += samples / rate;
    frames += 1;
    at += size;
  }
  return frames >= 2 ? { ext: "mp3", seconds } : undefined;
}
