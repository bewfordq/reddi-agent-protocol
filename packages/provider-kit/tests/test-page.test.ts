import assert from "node:assert/strict";
import { createHash, createPrivateKey, sign as edSign } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import { signReddiReceiptV2, type ReddiReceiptV2 } from "@redditech/agent-protocol/receipt-v2";
import budgetProvider from "@redditech/x402-solana/budget-provider";
import budgets from "@redditech/x402-solana/budget";
import x402 from "@redditech/x402-solana";
import { budgetCallHeaders, checkFile, checkReceipt, describeUnits, mediaCallBody, mediaWorstUnits, practiceUnits, readMedia, readMediaAnswer, closeForPayer, DEVNET_GENESIS, formatUnits, MAINNET_GENESIS, newSpender, openForProvider, parseUnits, readAnswer, readQuote, readDecisionAnswer, readDecisionTerms, spenderSignedReserve, tokenAccountOf, type BudgetOffer } from "../test-page/src/protocol.js";
import { serveTestPage, TEST_PAGE_CSP, testPageAdvice } from "../src/test-page.js";
import { config, PROGRAM, provider, TOKEN_PROGRAM, USDC } from "./helpers.js";

const { budgetRequestHeaders, checkReserveTransaction, spenderSignedReserve: kitReserve, verifyPooledBudgetRequest } = budgetProvider;

const payer = Keypair.generate().publicKey;
const offer: BudgetOffer = {
  scheme: "budget",
  network: DEVNET_GENESIS,
  programId: PROGRAM.toBase58(),
  payee: provider.publicKey.toBase58(),
  payoutAccount: tokenAccountOf(provider.publicKey, USDC, TOKEN_PROGRAM).toBase58(),
  mint: USDC.toBase58(),
  reservation: "100000",
  minReservation: "100000",
  acceptedJudges: [],
  minOpenSlotsLeft: "9000",
};
const open = { budget: Keypair.generate().publicKey, createdSlot: 123_456n, payee: provider.publicKey };
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

test("the page signs Budget calls exactly as the x402-solana buyer does, and the provider's check accepts them", async () => {
  const spender = newSpender();
  const body = JSON.stringify({ messages: [{ role: "user", content: "hello" }] });
  const page = await budgetCallHeaders(open, 3, body, spender);
  const kit = await budgetRequestHeaders({ genesisHash: DEVNET_GENESIS, action: "call", budget: open.budget, createdSlot: open.createdSlot, provider: open.payee, sequence: 3, body }, spender.sign);
  assert.deepEqual(page, kit);
  const checked = verifyPooledBudgetRequest({ genesisHash: DEVNET_GENESIS, action: "call", budget: open.budget, createdSlot: open.createdSlot, provider: open.payee, sequence: 3, body, spender: spender.publicKey, signatureHeader: page["x402-budget-signature"] });
  assert.equal(checked.ok, true);
  const other = verifyPooledBudgetRequest({ genesisHash: DEVNET_GENESIS, action: "call", budget: open.budget, createdSlot: open.createdSlot, provider: open.payee, sequence: 3, body: `${body} `, spender: spender.publicKey, signatureHeader: page["x402-budget-signature"] });
  assert.equal(other.ok, false, "a changed body does not verify");
});

test("the page's reserve is the kit's reserve, and the provider's reserve check takes it", async () => {
  const spender = newSpender();
  const blockhash = Keypair.generate().publicKey.toBase58();
  const page = spenderSignedReserve(offer, open, 100_000n, blockhash, spender);
  const kit = await kitReserve({ offer, budget: open.budget, createdSlot: open.createdSlot, spender: spender.publicKey, amount: 100_000n, recentBlockhash: blockhash, signWithSpender: spender.sign });
  assert.equal(page, kit);
  const checked = checkReserveTransaction({ transactionBase64: page, programId: PROGRAM, budget: open.budget, createdSlot: open.createdSlot, spender: spender.publicKey, payee: provider.publicKey, payoutAccount: new PublicKey(offer.payoutAccount), minAmount: 100_000n, maxAmount: 100_000n });
  assert.equal(checked.ok, true, checked.ok ? "" : checked.message);
});

test("the open names only this provider, no judge, the payer's own token account, and the Budget's address", () => {
  const spender = newSpender();
  const nonce = new Uint8Array(16).fill(7);
  const { instruction, budget } = openForProvider({ offer, payer, spender: spender.publicKey, total: 300_000n, tokenProgram: TOKEN_PROGRAM, nonce });
  assert.ok(budget.equals(budgets.budgetAddress(payer, nonce, PROGRAM)));
  const expected = budgets.openBudgetInstruction({ programId: PROGRAM, payer, nonce, spender: spender.publicKey, judge: null, allowlist: [provider.publicKey], openSlots: 18_000n, disputeSlots: 9_000n, judgeSlots: 1_500n, total: 300_000n, token: { mint: USDC, source: x402.treasuryTokenAccount({ mint: USDC, tokenProgram: TOKEN_PROGRAM }, payer), tokenProgram: TOKEN_PROGRAM } });
  assert.deepEqual(instruction.data, expected.data);
  assert.deepEqual(instruction.keys.map((k) => k.pubkey.toBase58()), expected.keys.map((k) => k.pubkey.toBase58()));
  const close = closeForPayer({ ...open, programId: PROGRAM, mint: USDC, tokenProgram: TOKEN_PROGRAM }, payer);
  assert.ok(close.keys.some((k) => k.pubkey.equals(x402.treasuryTokenAccount({ mint: USDC, tokenProgram: TOKEN_PROGRAM }, payer))), "the refund goes to the payer's own token account");
});

test("the page stops before signing for a mainnet offer, no Budget offer, a SOL provider, or no 402 (S2)", () => {
  const ok = readQuote(402, { budget: offer, metered: { currency: "USDC" } });
  assert.ok(ok.ok && ok.quote.currency === "USDC");
  const refused = (status: number, body: unknown) => {
    const read = readQuote(status, body);
    assert.equal(read.ok, false);
    return (read as { reason: string }).reason;
  };
  assert.match(refused(402, { budget: { ...offer, network: MAINNET_GENESIS } }), /mainnet\. The test page pays on devnet only, so nothing was signed/);
  assert.match(refused(402, { budget: { ...offer, network: "other" } }), /not for devnet/);
  assert.match(refused(402, { metered: { currency: "USDC" } }), /takes no Budgets.*budgets/);
  assert.match(refused(402, { budget: { ...offer, mint: null } }), /priced in SOL/);
  assert.match(refused(200, {}), /answered 200/);
  assert.match(refused(402, { budget: { ...offer, payee: '<img src=x onerror=alert(1)>' } }), /payee that is not an address/);
  assert.match(refused(402, { budget: { ...offer, reservation: "1e9" } }), /reservation that is not a whole number/);
});

test("a receipt verifies only when the provider paid signed it over this request, this answer and this Budget", async () => {
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(provider.secretKey.subarray(0, 32))]), format: "der", type: "pkcs8" });
  const requestBody = '{"messages":[]}';
  const responseText = '{"choices":[]}';
  const reservation = Keypair.generate().publicKey.toBase58();
  const receipt = {
    schemaVersion: "reddi.receipt.v2",
    providerId: provider.publicKey.toBase58(),
    declaredModel: "test/model-1",
    requestHash: sha(requestBody),
    responseHash: sha(responseText),
    session: { escrow: reservation, payer: payer.toBase58(), network: "solana-devnet", currency: "USDC", mint: USDC.toBase58(), maxAmount: "100000", sequence: "1", inputTokens: "3", outputTokens: "5", cumulativeInputTokens: "3", cumulativeOutputTokens: "5", cumulativeCost: "84", closed: false },
    budget: { address: open.budget.toBase58(), createdSlot: "123456", reservation },
    issuedAt: "2026-12-10T00:00:00.000Z",
  } as unknown as ReddiReceiptV2;
  const signed = await signReddiReceiptV2(receipt, (m) => edSign(null, m, key));
  const header = Buffer.from(JSON.stringify(signed)).toString("base64url");
  const expected = { provider: provider.publicKey.toBase58(), requestBody, responseText, budget: open.budget.toBase58() };
  assert.deepEqual((await checkReceipt(header, expected)).ok, true);
  assert.match(((await checkReceipt(header, { ...expected, responseText: "{}" })) as { reason: string }).reason, /another answer/);
  assert.match(((await checkReceipt(header, { ...expected, requestBody: "{}" })) as { reason: string }).reason, /another request/);
  assert.match(((await checkReceipt(header, { ...expected, budget: payer.toBase58() })) as { reason: string }).reason, /another Budget/);
  assert.match(((await checkReceipt(header, { ...expected, provider: payer.toBase58() })) as { reason: string }).reason, /another provider/);
  const forged = Buffer.from(JSON.stringify({ ...signed, receipt: { ...signed.receipt, declaredModel: "other" } })).toString("base64url");
  assert.match(((await checkReceipt(forged, expected)) as { reason: string }).reason, /does not verify/);
  assert.match(((await checkReceipt(null, expected)) as { reason: string }).reason, /no receipt/);
});

test("amounts read and print in base units without rounding", () => {
  assert.equal(parseUnits("0.30", 6), 300_000n);
  assert.equal(parseUnits("1", 6), 1_000_000n);
  assert.equal(parseUnits("0.0000001", 6), undefined);
  assert.equal(parseUnits("-1", 6), undefined);
  assert.equal(formatUnits(300_000n, 6), "0.3");
  assert.equal(formatUnits("1000000", 6), "1");
});

test("test-page advice: devnet only, and it says what to add to provider.json", () => {
  const origin = "http://localhost:5173";
  assert.equal(testPageAdvice(config({ network: "solana-mainnet-beta", publicUrl: "https://p.example", upstream: { baseUrl: "https://openrouter.ai/api/v1" } }, { SOLANA_RPC_URL: "https://rpc.example" }), origin).ok, false);
  const missing = testPageAdvice(config(), origin);
  assert.ok(missing.ok);
  assert.match(missing.lines.join("\n"), /"budgets": \{ "enabled": true \}/);
  assert.match(missing.lines.join("\n"), /"cors": \{ "allowOrigins": \["http:\/\/localhost:5173"\] \}/);
  const ready = testPageAdvice(config({ budgets: { enabled: true }, cors: { allowOrigins: [origin] }, upstream: { baseUrl: "http://localhost:11434/v1" } }), origin);
  assert.deepEqual(ready.lines, []);
});

test("the test page server serves the page on loopback with a CSP, and nothing outside its folder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rap-page-"));
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>t</title>");
  const outside = mkdtempSync(join(tmpdir(), "rap-secret-"));
  writeFileSync(join(outside, "secret.txt"), "no");
  const server = await serveTestPage({ port: 0, dir });
  try {
    const address = server.address() as { address: string; port: number };
    assert.equal(address.address, "127.0.0.1");
    const base = `http://127.0.0.1:${address.port}`;
    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(page.headers.get("content-security-policy"), TEST_PAGE_CSP);
    assert.equal((await fetch(`${base}/..%2F${basename(outside)}%2Fsecret.txt`)).status, 404);
    assert.equal((await fetch(`${base}/nope.js`)).status, 404);
    assert.equal((await fetch(`${base}/`, { method: "POST" })).status, 405);
  } finally {
    server.close();
  }
});

test("an answer shows its text; an empty one from a thinking model is told apart, with the thinking kept", () => {
  assert.deepEqual(readAnswer({ choices: [{ message: { content: " Hello. " }, finish_reason: "stop" }] }), { text: "Hello.", thinking: "", finish: "stop" });
  assert.deepEqual(readAnswer({ choices: [{ message: { content: "", reasoning: "Let me think" }, finish_reason: "length" }] }), { text: "", thinking: "Let me think", finish: "length" });
  assert.deepEqual(readAnswer({ choices: [{ message: { content: null, reasoning_content: "hmm" } }] }), { text: "", thinking: "hmm", finish: "" });
  assert.deepEqual(readAnswer({}), { text: "", thinking: "", finish: "" });
});

test("a decision provider's offer is read as a decision form: answers, the price of one and its input limit", () => {
  const decision = { unit: "decision", pricePerDecision: "0.0002", currency: "USDC", answers: { type: "labels", labels: ["spam", "not_spam"] }, maxInputChars: 2000, typicalLatencyMs: 300, decisionsPerMinute: 600 };
  // A decision provider offers no lock, so its 402 has no metered block: the currency comes from the decision terms.
  const read = readQuote(402, { budget: offer, decision });
  assert.ok(read.ok);
  assert.equal(read.quote.currency, "USDC");
  assert.deepEqual(read.quote.decision, { pricePerDecision: "0.0002", currency: "USDC", answers: "spam, not_spam", labels: ["spam", "not_spam"], maxInputChars: 2000, typicalLatencyMs: 300, decisionsPerMinute: 600 });
  assert.equal(readDecisionTerms({ ...decision, answers: { type: "boolean" } })?.answers, "true or false");
  assert.equal(readDecisionTerms({ ...decision, answers: { type: "number", min: 0, max: 1 } })?.answers, "a number from 0 to 1");
  assert.equal(readDecisionTerms({ ...decision, answers: { type: "schema" } })?.answers, "a fixed JSON shape");
  // Malformed terms are not shown: the page falls back to the plain chat form.
  for (const bad of [undefined, {}, { ...decision, unit: "second" }, { ...decision, pricePerDecision: "<b>1</b>" }, { ...decision, currency: "usdc<script>" }, { ...decision, maxInputChars: 0 }, { ...decision, answers: { type: "labels", labels: [] } }]) assert.equal(readDecisionTerms(bad), undefined);
  const plain = readQuote(402, { budget: offer, metered: { currency: "USDC" } });
  assert.ok(plain.ok && plain.quote.decision === undefined);
});

test("a paid decision is read from the answer's reddi block", () => {
  assert.deepEqual(readDecisionAnswer({ reddi: { decision: { answer: "spam", attempts: 1, latencyMs: 41.6 } } }), { answer: "spam", attempts: 1, latencyMs: 42 });
  assert.deepEqual(readDecisionAnswer({ reddi: { decision: { answer: false, attempts: 2 } } }), { answer: "false", attempts: 2 });
  assert.equal(readDecisionAnswer({ reddi: { decision: { answer: { tool: "search" } } } })?.answer, '{"tool":"search"}');
  assert.equal(readDecisionAnswer({ reddi: {} }), undefined);
  assert.equal(readDecisionAnswer({}), undefined);
});

// ---- media jobs (#1419) -------------------------------------------------------

const speechMeta = {
  pricing: { outputPerMillion: "20", outputUnit: { unit: "second", tokensPerUnit: 1000 } },
  media: { kind: "speech", job: { voice: ["af_heart", "bm_george"] }, maximum: { maxUnits: 60_000, minCharsPerSecond: 8 }, limits: { maxSeconds: 60, maxPromptChars: 2000, jobTimeoutSeconds: 300 } },
};

test("the page reads what a media provider sells from its metadata, and a chat provider has none", () => {
  const speech = readMedia(speechMeta);
  assert.equal(speech?.kind, "speech");
  assert.equal(speech?.maxUnits, 60_000);
  assert.deepEqual(speech?.voices, ["af_heart", "bm_george"]);
  assert.equal(speech?.unitPrice, 0.02);
  assert.equal(readMedia({ model: "qwen3:4b" }), undefined);
  assert.equal(readMedia({ media: { kind: "hologram", maximum: { maxUnits: 5 } } }), undefined);
  assert.equal(readMedia({ media: { kind: "image" } }), undefined, "no stated maximum: the page cannot size a job");
});

test("a job's maximum is its worst case in output units, never above the provider's most", () => {
  const speech = readMedia(speechMeta)!;
  assert.equal(mediaWorstUnits(speech, { prompt: "x".repeat(20) }), 3000, "20 characters at 8 a second is 3 seconds");
  assert.equal(mediaWorstUnits(speech, { prompt: "x".repeat(2000) }), 60_000, "capped at the provider's most");
  const image = readMedia({ media: { kind: "image", maximum: { maxUnits: 4 }, limits: { maxCount: 4 } } })!;
  assert.equal(mediaWorstUnits(image, { prompt: "a cat", count: 3 }), 3);
  assert.equal(practiceUnits(speech), 20_000, "the practice page sizes the slice for 20 seconds of speech");
  assert.equal(practiceUnits(image), 2);
  const video = readMedia({ media: { kind: "video", maximum: { maxUnits: 5100, lengthTolerance: 1.02 }, limits: { maxSeconds: 5 } } })!;
  assert.equal(mediaWorstUnits(video, { prompt: "a boat", seconds: 3 }), 3060);
  assert.equal(practiceUnits(video), 5100);
  assert.deepEqual(JSON.parse(mediaCallBody({ action: "status", task: "t_1" }, 1)), { messages: [{ role: "user", content: '{"action":"status","task":"t_1"}' }], max_tokens: 1 });
});

test("a media answer keeps only files on the provider's own media route that the page can play", () => {
  const sha = "a".repeat(64);
  const file = (over: Record<string, unknown>) => ({ name: "speech.wav", type: "audio/wav", bytes: 10, sha256: sha, seconds: 1.5, url: "https://p.example/v1/media/t_1/speech.wav?exp=1&sig=2", ...over });
  const answer = (content: unknown) => ({ choices: [{ message: { content: JSON.stringify(content) } }] });
  const read = readMediaAnswer(answer({ task: "t_1", status: "ready", billed: { unit: "millisecond", units: 1500 }, files: [file({}), file({ url: "https://evil.example/v1/media/t_1/x.wav" }), file({ url: "https://p.example/other/x.wav" }), file({ type: "text/html" }), file({ sha256: "nope" }), file({ url: "javascript:alert(1)" })] }), "https://p.example");
  assert.equal(read?.files.length, 1);
  assert.equal(read?.files[0]?.seconds, 1.5);
  assert.equal(read?.billedUnits, 1500);
  assert.equal(readMediaAnswer(answer({ task: "t_1", status: "failed", error: "model fell over" }), "https://p.example")?.error, "model fell over");
  assert.equal(readMediaAnswer({ choices: [{ message: { content: "Hello there" } }] }, "https://p.example"), undefined, "a chat answer is not a media answer");
  assert.equal(readMediaAnswer(answer({ task: "<img src=x>", status: "ready" }), "https://p.example"), undefined);
});

test("RAP-TUT-MEDIAPAGE-S3: a download whose bytes or SHA-256 differ from the signed answer is not accepted", async () => {
  const bytes = new TextEncoder().encode("the real file");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  assert.deepEqual(await checkFile(bytes, { bytes: bytes.length, sha256 }), { ok: true });
  const swapped = new TextEncoder().encode("the fake file");
  assert.equal((await checkFile(swapped, { bytes: bytes.length, sha256 })).ok, false, "same size, other content");
  assert.equal((await checkFile(bytes.slice(1), { bytes: bytes.length, sha256 })).ok, false, "cut short");
  assert.equal(describeUnits("speech", 1500), "1.5 seconds");
  assert.equal(describeUnits("image", 1), "1 image");
  assert.equal(describeUnits("video", 3000), "3 seconds");
});

test("the test page may show and play results it holds in memory, and still loads nothing from elsewhere", () => {
  assert.match(TEST_PAGE_CSP, /img-src 'self' data: blob:;/);
  assert.match(TEST_PAGE_CSP, /media-src blob:;/);
  assert.match(TEST_PAGE_CSP, /script-src 'self';/);
});
