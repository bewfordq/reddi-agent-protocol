import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseProviderConfig } from "../src/config.js";
import { runCli } from "../src/cli.js";
import { runDoctor } from "../src/doctor.js";
import { providerMetadata } from "../src/handler.js";
import { createMediaDesk } from "../src/media.js";
import { createMockMediaAdapter, mockPng } from "../src/media-adapters.js";
import { createComfyUiAdapter, fillWorkflow, type ComfyConfig } from "../src/media-comfyui.js";
import type { UpstreamCaller, UpstreamRequest } from "../src/upstream.js";
import { configFile, fakeChain, provider } from "./helpers.js";

const tmp = () => mkdtempSync(join(tmpdir(), "rap-comfy-"));
/** A small text-to-image workflow in ComfyUI's API format. */
const IMAGE_WORKFLOW = {
  "3": { class_type: "KSampler", inputs: { seed: 1, steps: 8, model: ["4", 0], positive: ["6", 0], negative: ["7", 0], latent_image: ["5", 0] } },
  "4": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "model.safetensors" } },
  "5": { class_type: "EmptyLatentImage", inputs: { width: 1024, height: 1024, batch_size: 1 } },
  "6": { class_type: "CLIPTextEncode", inputs: { text: "placeholder", clip: ["4", 1] } },
  "7": { class_type: "CLIPTextEncode", inputs: { text: "blurry", clip: ["4", 1] } },
  "9": { class_type: "SaveImage", inputs: { filename_prefix: "rap", images: ["8", 0] } },
};
const VIDEO_WORKFLOW = {
  "6": { class_type: "CLIPTextEncode", inputs: { text: "placeholder" } },
  "40": { class_type: "EmptyHunyuanLatentVideo", inputs: { width: 832, height: 480, length: 81, batch_size: 1 } },
  "3": { class_type: "KSampler", inputs: { seed: 1 } },
  "50": { class_type: "SaveVideo", inputs: { filename_prefix: "rap", format: "mp4" } },
};
const IMAGE_ADAPTER = { type: "comfyui", baseUrl: "http://127.0.0.1:8188", workflow: IMAGE_WORKFLOW, inputs: { prompt: "6.text", seed: "3.seed", count: "5.batch_size", width: "5.width", height: "5.height" }, sizes: ["1024x1024", "768x1344"], outputNode: "9", pollSeconds: 0.2 };
const VIDEO_ADAPTER = { type: "comfyui", baseUrl: "http://127.0.0.1:8188", workflow: VIDEO_WORKFLOW, inputs: { prompt: "6.text", seed: "3.seed", frames: "40.length" }, fps: 16, pollSeconds: 0.2 };

function parse(kind: "image" | "video" | "speech", adapter: Record<string, unknown>, limits?: Record<string, unknown>) {
  const price = kind === "image" ? { currency: "USDC", perImage: "0.015" } : { currency: "USDC", perSecond: "0.10" };
  return parseProviderConfig(configFile({ upstream: undefined, price, budgets: { enabled: true }, media: { kind, adapter, ...(limits ? { limits } : {}), results: { dir: tmp() } } } as never), {});
}
function adapterConfig(kind: "image" | "video", adapter: Record<string, unknown>): ComfyConfig {
  const parsed = parse(kind, adapter);
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.errors.join("; "));
  return parsed.config.media!.adapter as ComfyConfig;
}

const JOB_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
type Call = { method: string; url: string; body?: unknown };
/** A ComfyUI that answers the history only on the `readyAfter`-th ask. */
function fakeComfy(options: { promptStatus?: number; readyAfter?: number; entry?: unknown; files?: Record<string, Uint8Array>; running?: string[]; onPoll?: (n: number) => void }) {
  const calls: Call[] = [];
  let polls = 0;
  const id = JOB_ID;
  const respond = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, arrayBuffer: async () => (body instanceof Uint8Array ? body : new TextEncoder().encode(JSON.stringify(body))).slice().buffer as ArrayBuffer });
  const fetchImpl = async (url: string, init: { method: string; body?: string; signal?: AbortSignal }) => {
    calls.push({ method: init.method, url, ...(init.body ? { body: JSON.parse(init.body) } : {}) });
    if (init.signal?.aborted) throw new Error("aborted");
    const path = url.replace("http://127.0.0.1:8188", "");
    if (init.method === "POST" && path === "/prompt") return (options.promptStatus ?? 200) === 200 ? respond(200, { prompt_id: id, number: 1, node_errors: {} }) : respond(options.promptStatus!, { error: { message: "secret node C:\\models\\private.safetensors missing" } });
    if (path === `/history/${id}`) {
      polls += 1;
      options.onPoll?.(polls);
      return respond(200, polls >= (options.readyAfter ?? 1) ? { [id]: options.entry } : {});
    }
    if (path.startsWith("/view?")) {
      const name = new URL(url).searchParams.get("filename")!;
      return options.files?.[name] ? respond(200, options.files[name]) : respond(404, {});
    }
    if (init.method === "GET" && path === "/queue") return respond(200, { queue_running: (options.running ?? []).map((p, n) => [n, p, {}, {}, []]), queue_pending: [] });
    return respond(200, {});
  };
  return { calls, id, fetchImpl: fetchImpl as never };
}
const run = { signal: new AbortController().signal, maxFileBytes: 1_000_000 };

test("the workflow gets the job's values in the named inputs only, and the provider's copy is not changed", () => {
  const config = adapterConfig("image", IMAGE_ADAPTER);
  const prompt = 'a garden"; rm -rf / $(whoami) {"class_type":"LoadImage"}';
  const filled = fillWorkflow(config, { kind: "image", prompt, count: 2, size: "768x1344" }, 42) as Record<string, { class_type: string; inputs: Record<string, unknown> }>;
  assert.equal(filled["6"]!.inputs.text, prompt);
  assert.equal(filled["3"]!.inputs.seed, 42);
  assert.deepEqual(filled["5"]!.inputs, { width: 768, height: 1344, batch_size: 2 });
  // Everything else is as the provider saved it: no node added, none rewired.
  assert.deepEqual(Object.keys(filled), Object.keys(IMAGE_WORKFLOW));
  assert.equal(filled["7"]!.inputs.text, "blurry");
  assert.deepEqual(filled["3"]!.inputs.positive, ["6", 0]);
  assert.equal(IMAGE_WORKFLOW["6"].inputs.text, "placeholder");
  // No size asked: the workflow's own size stands.
  assert.equal((fillWorkflow(config, { kind: "image", prompt: "x", count: 1 }, 1) as typeof filled)["5"]!.inputs.width, 1024);
  const video = fillWorkflow(adapterConfig("video", VIDEO_ADAPTER), { kind: "video", prompt: "x", seconds: 5 }, 1) as typeof filled;
  assert.equal(video["40"]!.inputs.length, 81);
});

test("a ComfyUI config that could misfire is refused, with the reason", () => {
  const errors = (kind: "image" | "video" | "speech", adapter: Record<string, unknown>, limits?: Record<string, unknown>) => {
    const parsed = parse(kind, adapter, limits);
    return parsed.ok ? [] : parsed.errors;
  };
  assert.deepEqual(errors("image", IMAGE_ADAPTER), []);
  assert.deepEqual(errors("video", VIDEO_ADAPTER), []);
  assert.match(errors("speech", IMAGE_ADAPTER).join("\n"), /"comfyui" makes images and video only/);
  assert.match(errors("image", { ...IMAGE_ADAPTER, workflow: undefined }).join("\n"), /workflowFile: must name a ComfyUI workflow saved in API format/);
  // The editor's own save format (nodes in a list) is not the API format.
  assert.match(errors("image", { ...IMAGE_ADAPTER, workflow: { nodes: [], links: [] } }).join("\n"), /API format/);
  assert.match(errors("image", { ...IMAGE_ADAPTER, inputs: { prompt: "66.text" } }, { maxCount: 1 }).join("\n"), /inputs\.prompt: the workflow has no node "66" with an input "text"/);
  assert.match(errors("image", { ...IMAGE_ADAPTER, inputs: { ...IMAGE_ADAPTER.inputs, prompt: "3.positive" } }).join("\n"), /wired to another node/);
  assert.match(errors("image", { ...IMAGE_ADAPTER, inputs: { seed: "3.seed" } }).join("\n"), /inputs\.prompt: required/);
  assert.match(errors("image", { ...IMAGE_ADAPTER, inputs: { prompt: "6.text" } }).join("\n"), /sizes: needs inputs\.width and inputs\.height/);
  assert.match(errors("image", { ...IMAGE_ADAPTER, sizes: undefined, inputs: { prompt: "6.text" } }).join("\n"), /maxCount: set it to 1, or name the batch size input/);
  assert.deepEqual(errors("image", { ...IMAGE_ADAPTER, sizes: undefined, inputs: { prompt: "6.text" } }, { maxCount: 1 }), []);
  assert.match(errors("video", { ...VIDEO_ADAPTER, fps: undefined }).join("\n"), /fps: required for video/);
  assert.match(errors("video", { ...VIDEO_ADAPTER, inputs: { prompt: "6.text" } }).join("\n"), /inputs\.frames: required for video/);
  assert.match(errors("image", { ...IMAGE_ADAPTER, outputNode: "99" }).join("\n"), /outputNode: must be the id of a node/);
  assert.match(errors("image", { ...IMAGE_ADAPTER, baseUrl: "http://user:pw@127.0.0.1:8188" }).join("\n"), /baseUrl/);
  assert.match(errors("image", { ...IMAGE_ADAPTER, apiKeyEnv: "X" }).join("\n"), /apiKeyEnv: not a setting this kit knows/);
});

test("the adapter queues the workflow, waits for its own job and takes only the files that job saved", async () => {
  const png = mockPng(8, 8, [1, 2, 3]);
  const comfy = fakeComfy({
    readyAfter: 3,
    entry: {
      status: { status_str: "success", completed: true },
      outputs: {
        "9": { images: [{ filename: "rap_00001_.png", subfolder: "", type: "output" }, { filename: "rap_00002_.png", subfolder: "day/1", type: "output" }, { filename: "rap_00003_.png", subfolder: "", type: "output" }] },
        // Another node's previews, a temp file, a path that climbs, a file of another type: none is fetched.
        "12": { images: [{ filename: "preview.png", subfolder: "", type: "output" }] },
        "13": { images: [{ filename: "tmp.png", subfolder: "", type: "temp" }, { filename: "../../secrets.png", subfolder: "", type: "output" }, { filename: "notes.txt", subfolder: "", type: "output" }, { filename: "ok.png", subfolder: "../..", type: "output" }] },
      },
    },
    files: { "rap_00001_.png": png, "rap_00002_.png": png, "rap_00003_.png": png },
  });
  const files = await createComfyUiAdapter(adapterConfig("image", IMAGE_ADAPTER), comfy.fetchImpl).run({ kind: "image", prompt: "a garden at dawn", count: 2 }, run);
  assert.equal(files.length, 2);
  assert.deepEqual(Buffer.from(files[0]!), Buffer.from(png));
  const queued = comfy.calls[0]!;
  assert.equal(queued.url, "http://127.0.0.1:8188/prompt");
  assert.equal((queued.body as { prompt: Record<string, { inputs: { text?: string } }> }).prompt["6"]!.inputs.text, "a garden at dawn");
  assert.equal(comfy.calls.filter((c) => c.url.includes("/history/")).length, 3);
  const views = comfy.calls.filter((c) => c.url.includes("/view?")).map((c) => new URL(c.url).searchParams);
  assert.deepEqual(views.map((v) => [v.get("filename"), v.get("subfolder"), v.get("type")]), [["rap_00001_.png", "", "output"], ["rap_00002_.png", "day/1", "output"]]);
  // Every request went to the configured ComfyUI and nowhere else.
  assert.ok(comfy.calls.every((c) => c.url.startsWith("http://127.0.0.1:8188/")));
  // Without outputNode, any save node's files of the right type count; with nothing of that type, the job fails.
  const { outputNode: _one, ...anyNode } = IMAGE_ADAPTER;
  const wide = fakeComfy({ entry: { status: { status_str: "success", completed: true }, outputs: { "13": { images: [{ filename: "notes.txt", subfolder: "", type: "output" }] } } } });
  await assert.rejects(createComfyUiAdapter(adapterConfig("image", anyNode), wide.fetchImpl).run({ kind: "image", prompt: "x", count: 1 }, run), /the workflow saved no image file/);
});

test("a workflow ComfyUI refuses or cannot finish fails the job without passing on its details", async () => {
  const refused = fakeComfy({ promptStatus: 400 });
  await assert.rejects(createComfyUiAdapter(adapterConfig("image", IMAGE_ADAPTER), refused.fetchImpl).run({ kind: "image", prompt: "x", count: 1 }, run), (error: Error) => {
    assert.match(error.message, /ComfyUI did not take the workflow \(400\)/);
    assert.doesNotMatch(error.message, /private|safetensors/);
    return true;
  });
  const failed = fakeComfy({ entry: { status: { status_str: "error", completed: false }, outputs: {} } });
  await assert.rejects(createComfyUiAdapter(adapterConfig("image", IMAGE_ADAPTER), failed.fetchImpl).run({ kind: "image", prompt: "x", count: 1 }, run), /could not finish the workflow/);
  const big = fakeComfy({ entry: { status: { status_str: "success", completed: true }, outputs: { "9": { images: [{ filename: "a.png", subfolder: "", type: "output" }] } } }, files: { "a.png": new Uint8Array(2_000) } });
  await assert.rejects(createComfyUiAdapter(adapterConfig("image", IMAGE_ADAPTER), big.fetchImpl).run({ kind: "image", prompt: "x", count: 1 }, { ...run, maxFileBytes: 1_000 }), /larger than this provider's file limit/);
});

test("a job past its time limit is taken off ComfyUI, and a job that is not ours is never interrupted", async () => {
  for (const oursRunning of [false, true]) {
    const controller = new AbortController();
    // The other id is the provider's own render, queued in the same ComfyUI.
    const fake = fakeComfy({ readyAfter: 99, onPoll: (n) => n === 2 && controller.abort(), running: oursRunning ? [JOB_ID] : ["11111111-2222-3333-4444-555555555555"] });
    await assert.rejects(createComfyUiAdapter(adapterConfig("video", VIDEO_ADAPTER), fake.fetchImpl).run({ kind: "video", prompt: "x", seconds: 1 }, { signal: controller.signal, maxFileBytes: 1_000_000 }), /ran past this provider's time limit/);
    const posts = fake.calls.filter((c) => c.method === "POST").map((c) => [c.url.replace("http://127.0.0.1:8188", ""), c.body]);
    assert.deepEqual(posts[1], ["/queue", { delete: [fake.id] }]);
    const interrupts = posts.filter(([path]) => path === "/interrupt");
    assert.deepEqual(interrupts, oursRunning ? [["/interrupt", { prompt_id: fake.id }]] : []);
  }
});

test("through the desk: a ComfyUI video job is billed on the clip's measured length", async () => {
  const parsed = parse("video", VIDEO_ADAPTER);
  assert.ok(parsed.ok);
  const media = parsed.config.media!;
  const [clip] = await createMockMediaAdapter().run({ kind: "video", prompt: "x", seconds: 1 }, run);
  // The workflow also saves a preview still: only the MP4 is the result.
  const comfy = fakeComfy({ readyAfter: 2, entry: { status: { status_str: "success", completed: true }, outputs: { "50": { images: [{ filename: "rap_00001_.png", subfolder: "", type: "output" }, { filename: "rap_00001_.mp4", subfolder: "video", type: "output" }], animated: [true] } } }, files: { "rap_00001_.mp4": clip! } });
  const desk = createMediaDesk({ media, publicUrl: "http://localhost:8787", adapter: createComfyUiAdapter(media.adapter as ComfyConfig, comfy.fetchImpl) });
  const caller: UpstreamCaller = { payment: "budget", account: provider.publicKey.toBase58(), createdSlot: "100", payer: provider.publicKey.toBase58() };
  const send = async (instruction: Record<string, unknown>) => {
    const request: UpstreamRequest = { model: "m", messages: [{ role: "user", content: JSON.stringify(instruction) }], max_tokens: 100_000, caller };
    const answer = (await desk.upstream.createChatCompletion(request)) as { choices: [{ message: { content: string } }]; usage: { completion_tokens: number } };
    return { content: JSON.parse(answer.choices[0].message.content) as Record<string, any>, tokens: answer.usage.completion_tokens };
  };
  const started = await send({ action: "start", job: { prompt: "a garden at dawn", seconds: 1 } });
  assert.equal(started.tokens, 0);
  await desk.idle();
  const collected = await send({ action: "collect", task: started.content.task });
  assert.equal(collected.tokens, 1_000);
  assert.equal(collected.content.files[0].type, "video/mp4");
  assert.equal((comfy.calls[0]!.body as { prompt: Record<string, { inputs: { length?: number } }> }).prompt["40"]!.inputs.length, 17);
  // The metadata names the sizes a buyer may ask for, and nothing of the workflow.
  const image = parse("image", IMAGE_ADAPTER);
  assert.ok(image.ok);
  const metadata = JSON.stringify(providerMetadata(image.config));
  assert.match(metadata, /768x1344/);
  assert.doesNotMatch(metadata, /KSampler|safetensors|8188/);
});

test("doctor checks ComfyUI answers but runs no job on the GPU", async () => {
  const parsed = parse("image", IMAGE_ADAPTER);
  assert.ok(parsed.ok);
  const asked: string[] = [];
  const doctor = (up: boolean) =>
    runDoctor({
      config: parsed.config, chain: fakeChain(null), key: { ok: true } as never, canWrite: () => true, reach: { getJson: async () => ({ status: 200, body: {} }) } as never,
      fetchImpl: async (url, init) => {
        asked.push(`${init?.method ?? "GET"} ${url}`);
        if (url === "http://127.0.0.1:8188/queue" && up) return { ok: true, status: 200, json: async () => ({ queue_running: [[0, "a"]], queue_pending: [[1, "b"], [2, "c"]] }) };
        if (url.startsWith("http://127.0.0.1:8188")) throw new Error("down");
        return { ok: false, status: 404 };
      },
    });
  const good = (await doctor(true)).checks.find((c) => c.name === "Media model")!;
  assert.equal(good.status, "pass");
  assert.match(good.detail, /ComfyUI answers \(1 running, 2 waiting\)\. No test job was run/);
  assert.ok(asked.every((line) => !line.includes("/prompt")));
  assert.equal((await doctor(false)).checks.find((c) => c.name === "Media model")!.status, "fail");
});

test("the CLI reads the workflow from the file next to the config", async () => {
  const dir = tmp();
  const { workflow, ...adapter } = IMAGE_ADAPTER;
  const file = configFile({ upstream: undefined, price: { currency: "USDC", perImage: "0.015" }, media: { kind: "image", adapter: { ...adapter, workflowFile: "workflow-api.json" }, results: { dir: join(dir, "media") } } } as never);
  writeFileSync(join(dir, "provider.json"), JSON.stringify(file));
  const lines = () => {
    const out: string[] = [];
    const err: string[] = [];
    return { out, err, io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l), env: {} } as never };
  };
  const missing = lines();
  assert.equal(await runCli(["adl", "--config", join(dir, "provider.json")], missing.io), 1);
  assert.match(missing.err.join("\n"), /workflowFile: workflow-api\.json could not be read as JSON\. Export the workflow from ComfyUI with "Export \(API\)"/);
  writeFileSync(join(dir, "workflow-api.json"), JSON.stringify(workflow));
  const good = lines();
  assert.equal(await runCli(["adl", "--config", join(dir, "provider.json")], good.io), 0, good.err.join("\n"));
  assert.match(good.out.join("\n"), /image/);
});
