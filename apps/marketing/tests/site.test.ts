import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveAppUrl, SCENARIOS } from "../lib/copy.ts";
import { resolveSandboxUrl, scenarioUrl } from "../lib/sandbox.ts";
import { APEX_ORIGIN, resolveIndexable, resolveSiteUrl, robotsRules } from "../lib/site.ts";

test("sandbox link: only a well-formed https address opens it", () => {
  assert.equal(resolveSandboxUrl(undefined), null);
  assert.equal(resolveSandboxUrl(""), null);
  assert.equal(resolveSandboxUrl("http://sandbox.example"), null);
  assert.equal(resolveSandboxUrl("javascript:alert(1)"), null);
  assert.equal(resolveSandboxUrl("not a url"), null);
  assert.equal(resolveSandboxUrl(" https://sandbox.example/try "), "https://sandbox.example/try");
});

test("canonical origin: production is the public host, previews use their own address", () => {
  assert.equal(APEX_ORIGIN, "https://agent-protocol.reddi.tech");
  assert.equal(resolveSiteUrl({ VERCEL_ENV: "production", VERCEL_URL: "x.vercel.app" }), APEX_ORIGIN);
  assert.equal(resolveSiteUrl({ VERCEL_ENV: "preview", VERCEL_URL: "x.vercel.app" }), "https://x.vercel.app");
  assert.equal(resolveSiteUrl({ NEXT_PUBLIC_SITE_URL: "https://a.example/" }), "https://a.example");
});

test("indexing stays off unless production and the owner's switch are both set", () => {
  assert.equal(resolveIndexable({ VERCEL_ENV: "production", NODE_ENV: "production" }), false);
  assert.equal(resolveIndexable({ VERCEL_ENV: "preview", SITE_PUBLIC: "1" }), false);
  assert.equal(resolveIndexable({ NODE_ENV: "production", SITE_PUBLIC: "1" }), false);
  assert.equal(resolveIndexable({ VERCEL_ENV: "production", NODE_ENV: "production", SITE_PUBLIC: "1" }), true);
  assert.deepEqual(robotsRules(false, APEX_ORIGIN), { rules: { userAgent: "*", disallow: "/" } });
  assert.deepEqual(robotsRules(true, APEX_ORIGIN).rules.disallow, ["/api/", "/newsletter/"]);
});

test("developer app link: https origin only, otherwise the default address", () => {
  const fallback = "https://reddi-agent-protocol.vercel.app";
  assert.equal(resolveAppUrl(undefined), fallback);
  assert.equal(resolveAppUrl("http://app.example"), fallback);
  assert.equal(resolveAppUrl("javascript:alert(1)"), fallback);
  assert.equal(resolveAppUrl("https://app.agent-protocol.reddi.tech/some/path"), "https://app.agent-protocol.reddi.tech");
});

test("sandbox scenarios: the four sandbox ids, each with a deep link only when the sandbox is open", () => {
  assert.deepEqual(SCENARIOS.map((s) => s.id), ["buy-a-review", "shop-around", "try-to-cheat", "provider-offline"]);
  assert.equal(scenarioUrl(null, "shop-around"), null);
  assert.equal(scenarioUrl("https://app.example/sandbox", "shop-around"), "https://app.example/sandbox?scenario=shop-around");
});

test("footer social links: X, TikTok and the RAP YouTube playlist, never the shared channel", async () => {
  const { TIKTOK_URL, X_URL, YOUTUBE_URL } = await import("../lib/copy.ts");
  assert.equal(X_URL, "https://x.com/reddiagent");
  assert.equal(TIKTOK_URL, "https://www.tiktok.com/@reddiagent");
  assert.match(YOUTUBE_URL, /^https:\/\/www\.youtube\.com\/playlist\?list=PL[\w-]+$/);
  const { readFileSync } = await import("node:fs");
  const layout = readFileSync(new URL("../app/layout.tsx", import.meta.url), "utf8");
  for (const name of ["X_URL", "TIKTOK_URL", "YOUTUBE_URL"]) assert.match(layout, new RegExp(`href=\\{${name}\\}`));
});
