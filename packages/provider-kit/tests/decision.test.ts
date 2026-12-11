import { pinLaunchRateClock } from "./launch-clock.js";
import assert from "node:assert/strict";
import { createHash, createPrivateKey, sign as edSign } from "node:crypto";
import test from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import { MemoryNonceReplayStore, SOLANA_GENESIS_HASHES } from "@redditech/x402-solana";
import { reservationAddress } from "@redditech/x402-solana/budget";
import { budgetRequestHeaders } from "@redditech/x402-solana/budget-provider";
import { adlPricePerUnit, checkAdlConformance, formatAdlDocument, parseAdlDocument, providerTermsFromAdl } from "@redditech/agent-protocol/adl";
import { verifyReddiReceiptV2, type SignedReddiReceiptV2 } from "@redditech/agent-protocol/receipt-v2";
import { createProviderHandler, PROVIDER_RECEIPT_HEADER, providerMetadata } from "../src/handler.js";
import { providerAdl } from "../src/adl.js";
import { MemoryBudgetSliceStore } from "../src/budgets.js";
import { parseProviderConfig, priceSummary } from "../src/config.js";
import { decisionSchemaProblems, meetsDecisionSchema, parseDecisionConfig, perDecisionToOutputPerMillion, readDecision, type DecisionConfig } from "../src/decision.js";
import { createMockUpstream, type Upstream, type UpstreamRequest } from "../src/upstream.js";
import { ata, config, configFile, CURRENT_SLOT, fakeChain, paymentHeader, PROGRAM, provider, USDC, type FakeChain } from "./helpers.js";

pinLaunchRateClock();

const pkcs8 = (k: Keypair) => createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(k.secretKey.subarray(0, 32))]), format: "der", type: "pkcs8" });
const signer = (k: Keypair) => (message: Uint8Array) => new Uint8Array(edSign(null, Buffer.from(message), pkcs8(k)));
const disc = (name: string) => createHash("sha256").update(name).digest().subarray(0, 8);

const payer = Keypair.generate().publicKey;
const spender = Keypair.generate();
const budgetKey = Keypair.generate().publicKey;
const CREATED = CURRENT_SLOT - 1_000n;
const GENESIS = SOLANA_GENESIS_HASHES["solana-devnet"];
const URL = "http://localhost:8787/v1/chat/completions";
/** 0.0002 USDC a decision. */
const PRICE = 200n;

function budgetBytes(): Uint8Array {
  const data = Buffer.alloc(349);
  disc("account:Budget").copy(data, 0);
  payer.toBuffer().copy(data, 8);
  spender.publicKey.toBuffer().copy(data, 40);
  USDC.toBuffer().copy(data, 104);
  data.writeBigUInt64LE(CREATED, 152);
  data.writeBigUInt64LE(648_000n, 160);
  data.writeBigUInt64LE(216_000n, 168);
  data.writeBigUInt64LE(648_000n, 176);
  data.writeBigUInt64LE(50_000_000n, 184);
  data.writeBigUInt64LE(50_000_000n, 192);
  return data;
}
function reservationBytes(reserved: bigint): Uint8Array {
  const data = Buffer.alloc(147);
  disc("account:Reservation").copy(data, 0);
  budgetKey.toBuffer().copy(data, 8);
  data.writeBigUInt64LE(CREATED, 40);
  provider.publicKey.toBuffer().copy(data, 48);
  ata(provider.publicKey).toBuffer().copy(data, 80);
  data.writeBigUInt64LE(reserved, 112);
  return data;
}
const reservationKey = reservationAddress(budgetKey, provider.publicKey, PROGRAM);

const spamCheck = { decision: { answers: ["spam", "not_spam"], typicalLatencyMs: 300 }, price: { currency: "USDC", perDecision: "0.0002" }, budgets: { enabled: true }, capacity: { requestsPerMinute: 600 } };

function setup(options: { replies?: string[]; file?: Record<string, unknown>; upstream?: Upstream } = {}) {
  const chain = fakeChain(null) as FakeChain;
  chain.accounts.set(budgetKey.toBase58(), { owner: PROGRAM, data: budgetBytes(), lamports: 3_000_000n, executable: false });
  chain.accounts.set(reservationKey.toBase58(), { owner: PROGRAM, data: reservationBytes(1_000_000n), lamports: 1_500_000n, executable: false });
  const requests: UpstreamRequest[] = [];
  // Each model call takes the next reply; with none queued the model answers {"answer":"spam"}.
  const replies: string[] = [...(options.replies ?? [])];
  const upstream: Upstream = options.upstream ?? {
    async createChatCompletion(request) {
      requests.push(request);
      // The usage is large on purpose: a decision is one price whatever the model used.
      return { id: "c", model: "m", choices: [{ message: { role: "assistant", content: replies.shift() ?? '{"answer":"spam"}' } }], usage: { prompt_tokens: 9_000, completion_tokens: 9_000 } };
    },
  };
  const store = new MemoryBudgetSliceStore();
  const cfg = config({ ...spamCheck, ...options.file } as never);
  const handler = createProviderHandler(cfg, { chain, upstream, replayStore: new MemoryNonceReplayStore(), budgetSlices: store, signMessage: (m) => edSign(null, m, pkcs8(provider)), now: () => new Date("2026-12-11T00:00:00.000Z") });
  const call = async (sequence: number, body: string) => {
    const headers = await budgetRequestHeaders({ genesisHash: GENESIS, action: "call", budget: budgetKey, createdSlot: CREATED, provider: provider.publicKey, sequence, body }, signer(spender));
    return handler(new Request(URL, { method: "POST", headers: { "content-type": "application/json", ...headers }, body }));
  };
  return { chain, handler, call, store, requests, replies, cfg };
}

type Served = { choices: { message: { content: string } }[]; usage?: unknown; reddi: { decision: { answer: unknown; decisions: number; attempts: number }; metered: { inputTokens: number; outputTokens: number; budget: { cost: string; cumulativeCost: string } } } };
type Refused = { error: { code: string; message: string }; charged?: boolean; budget?: unknown; decision?: { pricePerDecision: string }; maxInputChars?: number };

test("RAP-TUT-DECISION-S1: 20 inputs from a Budget give 20 answers from the two labels, 20 decisions charged, receipts that verify", async () => {
  // The model answers in the shapes small models really use: the object, a bare label, other capitals, a fence, thinking first.
  const shapes = ['{"answer":"spam"}', "not_spam", '"Spam"', "```json\n{\"answer\": \"not_spam\"}\n```", "<think>looks like an ad</think>\nSPAM."];
  const { call, store, requests, replies } = setup();
  let previous: string | undefined;
  for (let n = 1; n <= 20; n++) {
    replies.push(shapes[(n - 1) % shapes.length]);
    requests.length = 0;
    const response = await call(n, JSON.stringify({ input: `message ${n}: ${"buy now ".repeat(n)}` }));
    assert.equal(response.status, 200, await response.clone().text());
    const text = await response.clone().text();
    const served = JSON.parse(text) as Served;
    const content = JSON.parse(served.choices[0].message.content) as { answer: string };
    assert.ok(["spam", "not_spam"].includes(content.answer), content.answer);
    assert.deepEqual(Object.keys(content), ["answer"]);
    assert.equal(served.reddi.decision.answer, content.answer);
    assert.equal(served.reddi.decision.decisions, 1);
    assert.deepEqual([served.reddi.metered.inputTokens, served.reddi.metered.outputTokens], [0, 1000]);
    assert.equal(served.reddi.metered.budget.cost, "0.0002");
    assert.equal(served.usage, undefined, "the model's own usage is not passed on: a decision is one price");
    const signed = JSON.parse(Buffer.from(response.headers.get(PROVIDER_RECEIPT_HEADER)!, "base64url").toString("utf8")) as SignedReddiReceiptV2;
    const verified = verifyReddiReceiptV2(signed, { providerId: provider.publicKey.toBase58(), budget: { address: budgetKey.toBase58() } });
    assert.equal(verified.ok, true, JSON.stringify(verified));
    const receipt = signed.receipt as unknown as { session: Record<string, string>; responseHash: string };
    assert.equal(receipt.session.sequence, String(n));
    assert.equal(receipt.session.outputTokens, "1000");
    assert.equal(receipt.session.cumulativeCost, (PRICE * BigInt(n)).toString());
    assert.equal(receipt.session.previousReceiptHash, previous);
    assert.equal(receipt.responseHash, createHash("sha256").update(text).digest("hex"));
    previous = (await store.get(budgetKey.toBase58()))?.lastReceiptHash;
    // The model was asked for the declared shape, with a small output limit and no randomness.
    assert.equal(requests.length, 1);
    assert.equal(requests[0].temperature, 0);
    assert.equal(requests[0].max_tokens, 64);
    assert.deepEqual((requests[0].response_format as { json_schema: { schema: { properties: { answer: unknown } } } }).json_schema.schema.properties.answer, { enum: ["spam", "not_spam"] });
    assert.match(requests[0].messages[0].content, /exactly one of: "spam", "not_spam"/);
  }
  assert.equal((await store.get(budgetKey.toBase58()))?.spent, (PRICE * 20n).toString());
});

test("RAP-TUT-DECISION-S2: an answer outside the declared set twice fails with decision_invalid and charges nothing", async () => {
  const { call, store, requests, replies } = setup();
  replies.push("It could be spam, hard to say.", '{"answer":"maybe"}');
  const failed = await call(1, JSON.stringify({ input: "hello" }));
  assert.equal(failed.status, 502);
  const body = (await failed.json()) as Refused;
  assert.equal(body.error.code, "decision_invalid");
  assert.equal(body.charged, false);
  assert.equal(failed.headers.get(PROVIDER_RECEIPT_HEADER), null);
  assert.equal(requests.length, 2, "the model is asked once more, and no more");
  assert.match(requests[1].messages.at(-1)!.content, /did not fit/);
  const slice = await store.get(budgetKey.toBase58());
  assert.ok(!slice || slice.spent === "0", "nothing was recorded against the slice");
  // The same call number is free to be sent again, and is charged once when it fits.
  const again = await call(1, JSON.stringify({ input: "hello" }));
  assert.equal(again.status, 200, await again.clone().text());
  assert.equal((await store.get(budgetKey.toBase58()))?.spent, PRICE.toString());
});

test("one answer that does not fit is asked again, and the call is charged one decision", async () => {
  const { call, store, requests, replies } = setup();
  replies.push("Sure! Here is my analysis.", "not_spam");
  const response = await call(1, JSON.stringify({ messages: [{ role: "user", content: "lunch at 12?" }] }));
  assert.equal(response.status, 200);
  const served = (await response.json()) as Served;
  assert.equal(served.reddi.decision.answer, "not_spam");
  assert.equal(served.reddi.decision.attempts, 2);
  assert.equal(requests.length, 2);
  assert.equal((await store.get(budgetKey.toBase58()))?.spent, PRICE.toString());
});

test("RAP-TUT-DECISION-S3: the ADL and the public metadata state the unit, the price of a decision and the allowed answers", async () => {
  const { cfg, handler } = setup();
  const document = providerAdl(cfg);
  assert.equal(checkAdlConformance(document, { requestedLevel: 3 }).status, "pass");
  const parsed = parseAdlDocument(formatAdlDocument(document));
  assert.ok(parsed.ok);
  const read = providerTermsFromAdl(parsed.document);
  assert.ok(read.ok);
  assert.deepEqual(read.terms.price, { per: "token", inputPerMillion: "0", outputPerMillion: "0.2", maxPerCall: "0.0002", outputUnit: { unit: "decision", tokensPerUnit: "1000" } });
  assert.equal(adlPricePerUnit(read.terms.price), "0.0002");
  assert.deepEqual(read.terms.decision, { answerSchema: { type: "object", additionalProperties: false, required: ["answer"], properties: { answer: { enum: ["spam", "not_spam"] } } }, latencyBudget: "300ms" });
  assert.ok(read.terms.budget, "it says it takes Budgets");
  // The same, served without a paid call.
  const served = await handler(new Request("http://localhost:8787/.well-known/adl.yaml"));
  assert.equal(served.status, 200);
  assert.match(await served.text(), /unit: decision/);
  const metadata = providerMetadata(cfg) as { pricing: { settlement: string; outputUnit: unknown }; decision: Record<string, unknown> };
  assert.equal(metadata.pricing.settlement, "budget");
  assert.deepEqual(metadata.pricing.outputUnit, { unit: "decision", tokensPerUnit: "1000" });
  assert.equal(metadata.decision.pricePerDecision, "0.0002");
  assert.deepEqual(metadata.decision.answers, { type: "labels", labels: ["spam", "not_spam"] });
  assert.equal(metadata.decision.maxInputChars, 2000);
  assert.equal(metadata.decision.typicalLatencyMs, 300);
  assert.equal(metadata.decision.decisionsPerMinute, 600);
});

test("RAP-TUT-DECISION-S4: a per-call lock is answered with budget_required, and nothing is read, locked or asked of the model", async () => {
  const { handler, chain, requests } = setup();
  const reads = { n: 0 };
  const readAccount = chain.readAccount.bind(chain);
  chain.readAccount = async (address) => { reads.n += 1; return readAccount(address); };
  const body = JSON.stringify({ input: "hello" });
  const locked = await handler(new Request(URL, { method: "POST", headers: { "x402-payment": paymentHeader() }, body }));
  assert.equal(locked.status, 402);
  const refused = (await locked.json()) as Refused & { metered?: unknown };
  assert.equal(refused.error.code, "budget_required");
  assert.equal(refused.charged, false);
  assert.equal(refused.metered, undefined, "no lock is offered");
  assert.ok(refused.budget, "a Budget slice is offered instead");
  assert.equal(refused.decision?.pricePerDecision, "0.0002");
  assert.equal(locked.headers.get("x402-request"), null);
  // With no payment at all, the offer is a Budget slice only.
  const bare = await handler(new Request(URL, { method: "POST", body }));
  assert.equal(bare.status, 402);
  const offer = (await bare.json()) as Refused & { metered?: unknown };
  assert.equal(offer.error.code, "payment_required");
  assert.equal(offer.metered, undefined);
  assert.ok(offer.budget);
  assert.deepEqual([reads.n, chain.sent.length, requests.length], [0, 0, 0]);
});

test("RAP-TUT-DECISION-S5: input over the declared limit is refused before anything is asked or charged", async () => {
  const { call, handler, store, requests } = setup({ file: { decision: { answers: ["spam", "not_spam"], maxInputChars: 50 } } });
  const long = JSON.stringify({ input: "x".repeat(51) });
  for (const response of [await handler(new Request(URL, { method: "POST", body: long })), await call(1, long), await call(1, JSON.stringify({ messages: [{ role: "system", content: "x".repeat(30) }, { role: "user", content: "x".repeat(21) }] }))]) {
    assert.equal(response.status, 413);
    const body = (await response.json()) as Refused;
    assert.equal(body.error.code, "input_too_long");
    assert.equal(body.charged, false);
    assert.equal(body.maxInputChars, 50);
  }
  assert.equal(requests.length, 0);
  assert.equal(await store.get(budgetKey.toBase58()), undefined);
  const fits = await call(1, JSON.stringify({ input: "x".repeat(50) }));
  assert.equal(fits.status, 200, await fits.clone().text());
});

test("yes or no, a score and a schema are each held to their shape", async () => {
  const yesNo = setup({ file: { decision: { answers: "boolean" } }, replies: ["yes"] });
  assert.equal(((await (await yesNo.call(1, JSON.stringify({ input: "is this urgent?" }))).json()) as Served).reddi.decision.answer, true);
  const score = setup({ file: { decision: { answers: { min: 0, max: 1 } } }, replies: ["1.4", '{"answer":0.73}'] });
  const scored = (await (await score.call(1, JSON.stringify({ input: "how toxic?" }))).json()) as Served;
  assert.equal(scored.reddi.decision.answer, 0.73);
  assert.equal(scored.reddi.decision.attempts, 2, "1.4 is outside 0 to 1");
  const schema = { type: "object", additionalProperties: false, required: ["tool", "confidence"], properties: { tool: { enum: ["search", "calculator", "none"] }, confidence: { type: "number", minimum: 0, maximum: 1 } } };
  const router = setup({ file: { decision: { answers: { schema } } }, replies: ['{"tool":"search","confidence":0.9,"why":"x"}', '{"tool":"search","confidence":0.9}'] });
  const routed = await router.call(1, JSON.stringify({ input: "who won the 1992 world cup?" }));
  const routedBody = (await routed.json()) as Served;
  assert.deepEqual(routedBody.reddi.decision.answer, { tool: "search", confidence: 0.9 });
  assert.equal(routedBody.choices[0].message.content, '{"tool":"search","confidence":0.9}');
  assert.equal(routedBody.reddi.decision.attempts, 2, "an extra key is outside the schema");
});

test("the mock model gives a valid answer, so the flow can be tried without a model", async () => {
  const { call } = setup({ upstream: createMockUpstream() });
  const response = await call(1, JSON.stringify({ input: "anything" }));
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(((await response.json()) as Served).reddi.decision.answer, "spam");
});

test("a decision provider that turned constrained output off sends no response_format and is still checked", async () => {
  const { call, requests, replies } = setup({ file: { decision: { answers: ["spam", "not_spam"], constrained: false } } });
  replies.push("neither", "also neither");
  assert.equal((await call(1, JSON.stringify({ input: "x" }))).status, 502);
  assert.equal(requests[0].response_format, undefined);
});

test("config: a decision provider needs a price per decision and Budgets, and nothing else about price", () => {
  const errors = (overrides: Record<string, unknown>) => {
    const parsed = parseProviderConfig(configFile({ ...spamCheck, ...overrides } as never), {});
    return parsed.ok ? [] : parsed.errors;
  };
  assert.deepEqual(errors({}), []);
  assert.ok(errors({ budgets: { enabled: false } }).some((e) => e.startsWith("budgets.enabled: a decision provider is paid from Budgets only")));
  assert.ok(errors({ budgets: undefined }).some((e) => e.startsWith("budgets.enabled:")));
  assert.ok(errors({ price: { currency: "USDC" } }).some((e) => e.startsWith("price.perDecision:")));
  assert.ok(errors({ price: { currency: "USDC", perDecision: "0" } }).some((e) => e.startsWith("price.perDecision:")));
  assert.ok(errors({ price: { currency: "USDC", perDecision: "0.0000001" } }).some((e) => e.startsWith("price.perDecision:")), "USDC has 6 decimal places");
  assert.ok(errors({ price: { currency: "USDC", perDecision: "0.0002", outputPerMillion: "1" } }).some((e) => e.startsWith("price.outputPerMillion:")));
  assert.ok(errors({ sessions: { enabled: true } }).some((e) => e.startsWith("sessions.enabled: a decision provider")));
  assert.ok(errors({ decision: { answers: ["only_one"] } }).some((e) => e.startsWith("decision.answers:")));
  assert.ok(errors({ decision: { answers: ["Spam", "spam"] } }).some((e) => e.includes("labels must differ")));
  assert.ok(errors({ decision: { answers: { min: 1, max: 1 } } }).some((e) => e.includes("min below max")));
  assert.ok(errors({ decision: { answers: { schema: { type: "object", patternProperties: {} } } } }).some((e) => e.includes("patternProperties: not supported")));
  assert.ok(errors({ decision: { answers: { schema: { type: "string" } } } }).some((e) => e.includes("schema.type: must be object")));
  assert.ok(errors({ decision: { answers: ["a", "b"], maxInputChars: 0 } }).some((e) => e.startsWith("decision.maxInputChars:")));
  assert.ok(errors({ decision: { answers: ["a", "b"], retries: 5 } }).some((e) => e === "decision.retries: not a setting"));
  // A price per decision without the decision block is refused, and other providers are untouched.
  const plain = parseProviderConfig(configFile({ price: { currency: "USDC", inputPerMillion: "3", outputPerMillion: "15", perDecision: "0.1" } } as never), {});
  assert.ok(!plain.ok && plain.errors.some((e) => e.startsWith("price.perDecision: needs a decision block")));
  assert.equal(config().decision, undefined);
  assert.equal(priceSummary(config(spamCheck as never)), "0.0002 USDC a decision, from Budgets only");
  assert.equal(priceSummary(config()), "3 in / 15 out USDC per million tokens");
  // The smallest price is one base unit a decision; SOL decisions work the same.
  assert.equal(config({ ...spamCheck, price: { currency: "USDC", perDecision: "0.000001" } } as never).terms.price.outputPerMillion, "0.001");
  assert.equal(config({ ...spamCheck, price: { currency: "SOL", perDecision: "0.00001" }, budgets: { enabled: true, minReservation: "0.001" } } as never).terms.price.outputPerMillion, "0.01");
});

test("a price per decision becomes the per-million price that charges exactly it", () => {
  assert.equal(perDecisionToOutputPerMillion("0.0002"), "0.2");
  assert.equal(perDecisionToOutputPerMillion("0.000001"), "0.001");
  assert.equal(perDecisionToOutputPerMillion("1"), "1000");
  assert.equal(perDecisionToOutputPerMillion("0.01"), "10");
  assert.equal(perDecisionToOutputPerMillion("12.3456"), "12345.6");
  assert.equal(perDecisionToOutputPerMillion("-1"), undefined);
  assert.equal(perDecisionToOutputPerMillion("abc"), undefined);
});

test("reading an answer: only the declared shape counts", () => {
  const of = (answers: unknown): DecisionConfig => {
    const errors: string[] = [];
    const parsed = parseDecisionConfig({ answers }, errors);
    assert.deepEqual(errors, []);
    return parsed!;
  };
  const labels = of(["billing", "tech support", "other"]);
  const read = (d: DecisionConfig, content: string) => { const r = readDecision(d, content); return r.ok ? r.answer : undefined; };
  assert.equal(read(labels, "Tech Support"), "tech support");
  assert.equal(read(labels, '{"answer":"billing"}'), "billing");
  assert.equal(read(labels, '{"answer":"billing","reason":"invoice"}'), undefined);
  assert.equal(read(labels, "billing or other"), undefined);
  assert.equal(read(labels, "I think billing"), undefined);
  assert.equal(read(labels, ""), undefined);
  assert.equal(read(labels, "<think>billing</think>"), undefined);
  assert.equal(read(of(["1", "2", "3"]), "2"), "2");
  assert.equal(read(of(["1", "2", "3"]), "4"), undefined);
  const yesNo = of("boolean");
  assert.equal(read(yesNo, "No."), false);
  assert.equal(read(yesNo, '{"answer":true}'), true);
  assert.equal(read(yesNo, "1"), undefined);
  const score = of({ min: -1, max: 1 });
  assert.equal(read(score, "-0.5"), -0.5);
  assert.equal(read(score, '{"answer":"0.25"}'), 0.25);
  assert.equal(read(score, "2"), undefined);
  assert.equal(read(score, "NaN"), undefined);
  assert.equal(meetsDecisionSchema({ type: "array", items: { type: "integer" }, maxItems: 2 }, [1, 2]), true);
  assert.equal(meetsDecisionSchema({ type: "array", items: { type: "integer" }, maxItems: 2 }, [1, 2.5]), false);
  assert.deepEqual(decisionSchemaProblems({ type: "object", properties: { a: { $ref: "#/x" } } }).length, 1);
});
