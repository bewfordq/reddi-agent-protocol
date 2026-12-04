import assert from "node:assert/strict";
import test from "node:test";
import { createOpenAiCompatibleUpstream } from "../src/upstream.js";

function capture(baseUrl: string) {
  const bodies: Array<Record<string, unknown>> = [];
  const upstream = createOpenAiCompatibleUpstream({
    baseUrl,
    apiKey: "test",
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(init.body) as Record<string, unknown>);
      return { ok: true, status: 200, json: async () => ({ choices: [{ index: 0, message: { role: "assistant", content: "ok" } }] }) };
    },
  });
  return { upstream, bodies };
}

const request = { model: "gpt-6-luna", messages: [{ role: "user" as const, content: "hi" }], max_tokens: 50 };

test("OpenAI's own API gets max_completion_tokens, not max_tokens (it answers 400 to max_tokens)", async () => {
  const { upstream, bodies } = capture("https://api.openai.com/v1");
  await upstream.createChatCompletion(request);
  assert.equal(bodies[0]?.max_completion_tokens, 50);
  assert.equal("max_tokens" in (bodies[0] ?? {}), false);
  assert.equal(bodies[0]?.stream, false);
  assert.equal(bodies[0]?.model, "gpt-6-luna");
});

test("other OpenAI-compatible servers keep max_tokens", async () => {
  const { upstream, bodies } = capture("https://openrouter.ai/api/v1");
  await upstream.createChatCompletion(request);
  assert.equal(bodies[0]?.max_tokens, 50);
  assert.equal("max_completion_tokens" in (bodies[0] ?? {}), false);
});
