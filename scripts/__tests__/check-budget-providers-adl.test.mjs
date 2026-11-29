import assert from "node:assert/strict";
import test from "node:test";
import { buildProviderAdl, formatAdlDocument } from "../../packages/agent-protocol/dist/adl.js";
import { adlUrlFor, checkBudgetProviders } from "../check-budget-providers-adl.mjs";

const JUDGE = "9Zv4HWNRt5WzSjBkbmJnGPtAT7vrcG8NxTzcd2iGF576";
const PAYEE = "hbr2Fee3ewDbm33wTDrdEF3e7byNCzNgQ57CwJWaPtt";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const adl = (over = {}) => formatAdlDocument(buildProviderAdl({ name: "Writer", model: "writer-1", network: "solana-mainnet-beta", currency: "USDC", mint: USDC, payTo: PAYEE, endpointUrl: "https://providers.example.org/writer", price: { per: "token", inputPerMillion: "3", outputPerMillion: "15", maxPerCall: "3.1" }, budget: { acceptedJudges: [JUDGE], minReservation: "0.10" }, ...over }));
const entry = (over = {}) => ({ id: "writer", name: "Writer", model: "writer-1", url: "https://providers.example.org/writer/v1/chat/completions", payee: PAYEE, inputPerMillionUsd: "3.00", outputPerMillionUsd: "15", ...over });
const serve = (text, status = 200) => async () => new Response(text, { status });
const options = (fetchImpl) => ({ network: "solana-mainnet-beta", judge: JUDGE, fetchImpl });

test("the ADL address comes from the chat endpoint, path prefix kept", () => {
  assert.equal(adlUrlFor("https://providers.example.org/writer/v1/chat/completions"), "https://providers.example.org/writer/.well-known/adl.yaml");
  assert.equal(adlUrlFor("https://p.example.org/v1/chat/completions?x=1"), "https://p.example.org/.well-known/adl.yaml");
  assert.throws(() => adlUrlFor("http://p.example.org/v1/chat/completions"), /https/);
});

test("an entry that says what its provider's ADL says passes", async () => {
  const seen = [];
  const [result] = await checkBudgetProviders([entry()], options(async (url) => (seen.push(url), new Response(adl()))));
  assert.deepEqual(result.problems, []);
  assert.deepEqual(seen, ["https://providers.example.org/writer/.well-known/adl.yaml"]);
});

test("every difference is reported", async () => {
  const cases = [
    [entry({ payee: JUDGE }), adl(), /payee/],
    [entry({ outputPerMillionUsd: "1.5" }), adl(), /outputPerMillionUsd/],
    [entry({ inputPerMillionUsd: "0.3" }), adl(), /inputPerMillionUsd/],
    [entry({ model: "writer-2" }), adl(), /declared model/],
    [entry({ url: "https://other.example.org/writer/v1/chat/completions" }), adl(), /endpoint/],
    [entry(), adl({ network: "solana-devnet", mint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU" }), /solana-devnet/],
    [entry(), adl({ budget: undefined }), /no Budget terms/],
    [entry(), adl({ budget: { acceptedJudges: [] } }), /does not accept the judge/],
    [entry(), "not: [an adl", /could not be read|Level 3/],
  ];
  for (const [e, text, why] of cases) {
    const [result] = await checkBudgetProviders([e], options(serve(text)));
    assert.ok(result.problems.some((p) => why.test(p)), `${why}: ${JSON.stringify(result.problems)}`);
  }
  const [missing] = await checkBudgetProviders([entry()], options(serve("", 404)));
  assert.match(missing.problems[0], /answered 404/);
  await assert.rejects(checkBudgetProviders({}, options(serve(""))), /JSON array/);
});
