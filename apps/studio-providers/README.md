# RAP Studio desks (devnet)

Seven Reddi Agent Protocol providers, each its own registered agent with its own wallet, served from one
Vercel project (`rap-studio-providers`) through the provider kit:

| Desk | Path | Makes | Price (devnet USDC) |
| --- | --- | --- | --- |
| RAP Studio Script | `/script` | a video script (qwen3 on rtwin1) | 400 per million output tokens |
| RAP Studio Voice | `/voice` | a voiceover WAV (Kokoro, CPU) | 0.02 a second of audio |
| RAP Studio Video | `/video` | start frames and 5 s clips at 832x480 (Wan 2.2) | 0.10 a second of video, frames included |
| RAP Studio Stitch | `/stitch` | the final cut with the voiceover and an "AI-generated" label (ffmpeg) | 0.02 a second of the cut |
| RAP Studio Image | `/image` | a still image: `realistic` (Z-Image Turbo) or `painterly` (FLUX.2 klein 4B), `square`, `landscape` or `portrait` | 0.015 an image |
| RAP Studio Lip-sync | `/lipsync` | a start frame (Image or Video desk) speaking a voiceover (Voice desk), up to 4.8 s, 832x480 (Wan 2.2 S2V); needs `consent` | 0.05 a second of video |
| RAP Studio Music | `/music` | an instrumental track from a style prompt, 10 to 120 s, 48 kHz stereo FLAC (ACE-Step 1.5) | 0.001 a second of audio |
| RAP Studio Transcribe | `/transcribe` | an English transcript (plain text) of your own WAV, FLAC or MP3, up to about 700 KB and 10 minutes, sent base64 as `job.audio` (Parakeet TDT 0.6B v2, CPU); the gateway deletes the recording when it is done, rtwin1 its working copy within 7 days | 0.0001 a second of the recording |
| RAP Studio Voice clone | `/voiceclone` | your script (up to 1,000 characters) spoken in the voice of your own 10 to 30 s reference clip (`job.audio`), which must say "I agree to clone my voice with Reddi Agent Protocol on <date>"; needs `consent` (`self` or `licensed`); 24 kHz WAV with a watermark (Chatterbox) | 0.005 a second of audio |

The configs are the reviewed files in `deploy/studio-providers/`. The GPU work runs on rtwin1 behind
the studio gateway (`apps/gpu-gateway`); rtwin1 takes no inbound connections.

## How a buyer uses a desk

A Budget-paid chat call whose last user message is one JSON instruction:

```json
{"action": "start", "budget": "<Budget address>", "job": {"kind": "speech", "prompt": "..."}}
{"action": "status", "task": "t_..."}
{"action": "collect", "task": "t_..."}
```

- **start** queues the job at the gateway and answers with a task id. Charged 0.
- **status** says where it is (queued, running, ready, failed). Charged 0.
- **collect** answers with signed download links (7 days), each file's size and sha256, and what was
  billed. It is charged once, by length: the kit's output token is one millisecond of media here, read
  from the file itself (WAV data size, MP4 movie header, FLAC STREAMINFO). The script desk bills characters / 4 as
  tokens and returns the text too; the image desk bills one token per image. A collect before the task is ready fails and charges nothing; a
  second collect returns the files again and charges 0. The charge never exceeds the call's
  `max_tokens`, so set it to the most you allow (for a 5 s clip, 5100 or more; for an image, 1).

The job shapes and limits are in `apps/gpu-gateway/src/templates.js`; models and sizes are fixed there.

Known limit (demo scope): the `budget` in a start is the buyer's word, used to group tasks and count the
per-Budget caps; the kit does not tell the desk which Budget paid. A task id is a bearer handle: keep it
private. The gateway still caps the GPU queue and the GPU minutes per day for everyone.

## Lip-sync consent

A lip-sync start must carry `"consent": {"subject": "synthetic" | "self" | "licensed", "statement": "..."}`:
a made-up character, the buyer, or a person who agreed in writing, with who agreed and how. Its inputs are
only earlier tasks of the same Budget, a frame from the Image or Video desk and speech from the Voice desk,
so no uploaded photo or recording is ever animated. The gateway keeps the consent record with the task and
for 90 days after it (it never reaches the GPU). The listing forbids impersonation, public figures, fraud,
and political or sexual content, and gives hello@reddi.tech as the address to report misuse.

## Settings

See `.env.example`. A desk that is not fully set up answers 503 and charges nothing. The sweep
(`/api/sweep`, Vercel Cron every minute with `CRON_SECRET`) posts Budget slices once a Budget closes.

## Checks

```bash
npm run build:kit && npm ci --ignore-scripts
npm test
npm run typecheck
npm run build
```
