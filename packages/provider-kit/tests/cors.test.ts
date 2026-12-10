import assert from "node:assert/strict";
import test from "node:test";
import { MemoryNonceReplayStore } from "@redditech/x402-solana";
import { corsOrigin, parseProviderConfig, type ProviderConfigFile } from "../src/config.js";
import { createProviderHandler } from "../src/handler.js";
import { createMockUpstream } from "../src/upstream.js";
import { config, configFile, fakeChain } from "./helpers.js";

const PAGE = "http://localhost:5173";
const BODY = JSON.stringify({ messages: [{ role: "user", content: "hello" }] });

function handlerWith(file: Partial<ProviderConfigFile> = {}) {
  return createProviderHandler(config(file), { chain: fakeChain(), upstream: createMockUpstream(), replayStore: new MemoryNonceReplayStore(), signMessage: () => new Uint8Array(64), log: () => undefined });
}
const chat = (headers: Record<string, string> = {}) => new Request("http://localhost:8787/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: BODY });
const preflight = (origin: string) =>
  new Request("http://localhost:8787/v1/chat/completions", { method: "OPTIONS", headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "content-type, x402-budget, x402-budget-signature, x402-budget-reserve" } });

test("CORS is off by default: no page gets the go-ahead, and the API answers as before", async () => {
  assert.deepEqual(config().cors.allowOrigins, []);
  const handler = handlerWith();
  const pre = await handler(preflight(PAGE));
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("access-control-allow-origin"), null);
  const unpaid = await handler(chat({ origin: PAGE }));
  assert.equal(unpaid.status, 402);
  assert.equal(unpaid.headers.get("access-control-allow-origin"), null);
});

test("a listed origin may send the payment headers and read the price, the answer and the receipts", async () => {
  const handler = handlerWith({ cors: { allowOrigins: [PAGE] } });
  const pre = await handler(preflight(PAGE));
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("access-control-allow-origin"), PAGE);
  assert.match(pre.headers.get("access-control-allow-methods") ?? "", /POST/);
  for (const name of ["content-type", "x402-payment", "x402-budget", "x402-budget-signature", "x402-budget-reserve"]) assert.match(pre.headers.get("access-control-allow-headers") ?? "", new RegExp(`(^|, )${name}(,|$)`));
  assert.equal(pre.headers.get("vary"), "Origin");

  const unpaid = await handler(chat({ origin: PAGE }));
  assert.equal(unpaid.status, 402);
  assert.equal(unpaid.headers.get("access-control-allow-origin"), PAGE);
  assert.match(unpaid.headers.get("access-control-expose-headers") ?? "", /x-reddi-provider-receipt/);
  assert.match(unpaid.headers.get("access-control-expose-headers") ?? "", /x402-request/);
  assert.equal(((await unpaid.json()) as { error: { code: string } }).error.code, "payment_required", "the 402 body is unchanged");
  assert.equal(unpaid.headers.get("x402-request") !== null, true, "its own headers are kept");

  const health = await handler(new Request("http://localhost:8787/healthz", { headers: { origin: PAGE } }));
  assert.equal(health.headers.get("access-control-allow-origin"), PAGE);
});

test("an origin that is not listed gets no CORS headers, even one that differs only by port or scheme", async () => {
  const handler = handlerWith({ cors: { allowOrigins: [PAGE] } });
  for (const other of ["http://localhost:5174", "https://localhost:5173", "https://evil.example", "null"]) {
    const pre = await handler(preflight(other));
    assert.equal(pre.headers.get("access-control-allow-origin"), null, other);
    const unpaid = await handler(chat({ origin: other }));
    assert.equal(unpaid.headers.get("access-control-allow-origin"), null, other);
  }
});

test("allowOrigins takes exact https origins, and localhost over http on devnet only", () => {
  assert.equal(corsOrigin("https://my-page.example", "solana-mainnet-beta"), "https://my-page.example");
  assert.equal(corsOrigin("https://My-Page.example:443/", "solana-devnet"), "https://my-page.example");
  assert.equal(corsOrigin("http://localhost:5173", "solana-devnet"), PAGE);
  assert.equal(corsOrigin("http://127.0.0.1:5173", "solana-devnet"), "http://127.0.0.1:5173");
  const refused = (value: unknown, network = "solana-devnet") => {
    const result = corsOrigin(value, network);
    assert.equal(typeof result, "object", String(value));
    return (result as { error: string }).error;
  };
  assert.match(refused("*"), /wildcards/);
  assert.match(refused("https://*.example"), /wildcards/);
  assert.match(refused("https://my-page.example/app"), /no path/);
  assert.match(refused("https://my-page.example?x=1"), /no path/);
  assert.match(refused("http://my-page.example"), /must be https/);
  assert.match(refused("http://localhost:5173", "solana-mainnet-beta"), /devnet provider only/);
  assert.match(refused("not a url"), /not an origin/);
  assert.match(refused(42), /not an origin/);

  const errors = (file: ProviderConfigFile, env: Record<string, string> = {}) => {
    const parsed = parseProviderConfig(file, env);
    return parsed.ok ? [] : parsed.errors;
  };
  assert.match(errors(configFile({ cors: { allowOrigins: ["*"] } })).join("\n"), /cors\.allowOrigins: \*: wildcards/);
  assert.match(errors(configFile({ cors: { allowOrigins: Array.from({ length: 17 }, (_, i) => `https://p${i}.example`) } })).join("\n"), /up to 16/);
  assert.match(errors(configFile({ cors: "yes" as never })).join("\n"), /cors: must be an object/);
  const mainnet = configFile({ network: "solana-mainnet-beta", publicUrl: "https://provider.example", upstream: { baseUrl: "https://openrouter.ai/api/v1" }, cors: { allowOrigins: [PAGE] } });
  assert.match(errors(mainnet, { SOLANA_RPC_URL: "https://rpc.example" }).join("\n"), /localhost pages may call a devnet provider only/);
  assert.deepEqual(config({ cors: { allowOrigins: [PAGE, `${PAGE}/`] } }).cors.allowOrigins, [PAGE], "duplicates collapse");
});
