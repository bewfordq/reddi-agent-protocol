import "./polyfill";
import "./style.css";
import { Connection, PublicKey, Transaction, type TransactionInstruction } from "@solana/web3.js";
import {
  BUDGET_RESERVE_HEADER,
  RECEIPT_HEADER,
  DEVNET_GENESIS,
  DEVNET_RPC,
  TOKEN_PROGRAMS,
  budgetCallHeaders,
  checkFile,
  checkReceipt,
  closeForPayer,
  createdSlotOf,
  formatUnits,
  newSpender,
  openForProvider,
  PAGE_MAX_TOKENS,
  parseUnits,
  readAnswer,
  readDecisionAnswer,
  readQuote,
  spenderSignedReserve,
  tokenAccountOf,
  type OpenBudget,
  type ProviderQuote,
  type Spender,
  describeUnits,
  mediaCallBody,
  mediaWorstUnits,
  practiceUnits,
  readMedia,
  readMediaAnswer,
  type MediaAnswer,
  type MediaFile,
  type MediaJob,
  type MediaTerms,
} from "./protocol";
import { connect, onWalletsChanged, solanaWallets, type ConnectedWallet } from "./wallet";

const STORE_KEY = "rap-test-page:open-budget";
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const connection = new Connection(DEVNET_RPC, "confirmed");

interface Stored {
  budget: string;
  createdSlot: string;
  programId: string;
  payee: string;
  mint: string;
  tokenProgram: string;
  payer: string;
  provider: string;
  currency: string;
  decimals: number;
}

const state: {
  wallet?: ConnectedWallet;
  providerUrl?: string;
  quote?: ProviderQuote;
  tokenProgram?: PublicKey;
  decimals: number;
  open?: OpenBudget;
  spender?: Spender;
  sequence: number;
  /** Set when the provider sells speech, images or video rather than chat. */
  media?: MediaTerms;
} = { decimals: 6, sequence: 0 };

// ---- small helpers --------------------------------------------------------

function say(id: string, html: string, tone: "info" | "ok" | "warn" | "error" = "info") {
  const el = $(id);
  el.className = `note ${tone}`;
  el.innerHTML = html;
  el.hidden = !html;
}
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
const short = (key: PublicKey | string) => {
  const text = typeof key === "string" ? key : key.toBase58();
  return `${text.slice(0, 4)}…${text.slice(-4)}`;
};
const explorer = (kind: "tx" | "address", value: string) => `https://explorer.solana.com/${kind}/${value}?cluster=devnet`;
const link = (kind: "tx" | "address", value: string, label = short(value)) => `<a href="${explorer(kind, value)}" target="_blank" rel="noopener">${label}</a>`;
function busy(button: HTMLButtonElement, on: boolean, label?: string) {
  if (on) {
    button.dataset.label = button.textContent ?? "";
    button.textContent = label ?? "Working…";
  } else if (button.dataset.label) button.textContent = button.dataset.label;
  button.disabled = on;
}

async function sendWithWallet(instructions: TransactionInstruction[]): Promise<string> {
  const wallet = state.wallet;
  if (!wallet) throw new Error("Connect a wallet first.");
  const latest = await connection.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: wallet.address, blockhash: latest.blockhash, lastValidBlockHeight: latest.lastValidBlockHeight }).add(...instructions);
  const signed = await wallet.signTransaction(tx);
  const signature = await connection.sendRawTransaction(signed.serialize());
  await connection.confirmTransaction({ signature, ...latest }, "confirmed");
  return signature;
}

function friendlyChainError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  if (/rejected|declined|denied/i.test(text)) return "You declined in the wallet. Nothing was sent.";
  if (/\b3012\b|AccountNotInitialized|not registered/i.test(text)) return `${escapeHtml(text)}<br>Your provider needs a devnet registry record before it can take a Budget: run <code>rap-provider register</code> with its devnet config, then try again.`;
  if (/insufficient lamports|no record of a prior credit|0x1\b/i.test(text)) return `The wallet needs a little devnet SOL for fees (0.01 is plenty). Get some free at <a href="https://faucet.solana.com" target="_blank" rel="noopener">faucet.solana.com</a>, then try again.`;
  return escapeHtml(text);
}

// ---- step 1: wallet -------------------------------------------------------

function renderWallets() {
  const list = $("wallets");
  list.innerHTML = "";
  if (state.wallet) {
    list.innerHTML = `<p>Connected: <strong>${escapeHtml(state.wallet.name)}</strong> ${link("address", state.wallet.address.toBase58())}</p>`;
    return;
  }
  const wallets = solanaWallets();
  if (wallets.length === 0) {
    list.innerHTML = `<p>No Solana wallet found in this browser. Install <a href="https://phantom.com" target="_blank" rel="noopener">Phantom</a> or <a href="https://solflare.com" target="_blank" rel="noopener">Solflare</a>, switch it to devnet, then reload this page.</p>`;
    return;
  }
  for (const wallet of wallets) {
    const button = document.createElement("button");
    button.textContent = `Connect ${wallet.name}`;
    button.onclick = async () => {
      busy(button, true, "Check your wallet…");
      try {
        state.wallet = await connect(wallet);
        say("wallet-note", "");
        renderWallets();
        await refreshBalances();
        renderResume();
        updateSteps();
      } catch (error) {
        say("wallet-note", friendlyChainError(error), "error");
      } finally {
        busy(button, false);
      }
    };
    list.append(button);
  }
}

async function refreshBalances() {
  const wallet = state.wallet;
  if (!wallet) return;
  const lamports = await connection.getBalance(wallet.address).catch(() => undefined);
  const sol = lamports === undefined ? "?" : formatUnits(BigInt(lamports), 9);
  let token = "";
  if (state.quote && state.tokenProgram) {
    const account = tokenAccountOf(wallet.address, new PublicKey(state.quote.offer.mint as string), state.tokenProgram);
    const balance = await connection.getTokenAccountBalance(account).catch(() => undefined);
    token = balance
      ? ` · ${balance.value.uiAmountString} devnet ${escapeHtml(state.quote.currency)}`
      : ` · no devnet ${escapeHtml(state.quote.currency)} yet: get some free at <a href="https://faucet.circle.com" target="_blank" rel="noopener">faucet.circle.com</a> (pick Solana Devnet)`;
  }
  $("balances").innerHTML = `Devnet balance: ${sol} SOL${token}`;
  if (lamports === 0) say("wallet-note", `This wallet has no devnet SOL for fees. Get some free at <a href="https://faucet.solana.com" target="_blank" rel="noopener">faucet.solana.com</a>.`, "warn");
}

// ---- step 2: provider -----------------------------------------------------

async function checkProvider() {
  const button = $<HTMLButtonElement>("check");
  const raw = $<HTMLInputElement>("provider-url").value.trim().replace(/\/+$/, "");
  say("provider-note", "");
  $("provider-info").innerHTML = "";
  state.quote = undefined;
  state.media = undefined;
  let url: URL;
  try {
    url = new URL(raw);
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("protocol");
  } catch {
    say("provider-note", "Paste your provider's address, such as <code>http://localhost:8787</code> or your public <code>https://</code> address.", "error");
    return;
  }
  busy(button, true, "Checking…");
  try {
    // A media provider says so in its metadata. Its slice is sized for the largest job this page offers.
    const meta = await fetch(`${raw}/.well-known/reddi-agent.json`).then((r) => (r.ok ? r.json() : undefined)).catch(() => undefined);
    const media = readMedia(meta);
    const probeBody = JSON.stringify({ messages: [{ role: "user", content: "hello" }], max_tokens: media ? practiceUnits(media) : PAGE_MAX_TOKENS });
    let response: Response;
    try {
      response = await fetch(`${raw}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: probeBody });
    } catch {
      say("provider-note", await whyUnreachable(raw), "error");
      return;
    }
    const body = await response.json().catch(() => undefined);
    const read = readQuote(response.status, body);
    if (!read.ok) {
      say("provider-note", escapeHtml(read.reason), "error");
      return;
    }
    const mintInfo = await connection.getAccountInfo(new PublicKey(read.quote.offer.mint as string));
    if (!mintInfo || !TOKEN_PROGRAMS.includes(mintInfo.owner.toBase58())) {
      say("provider-note", "The provider's currency is not a token on devnet. Check its provider.json.", "error");
      return;
    }
    state.tokenProgram = mintInfo.owner;
    state.decimals = mintInfo.data[44] ?? 6;
    state.quote = read.quote;
    state.providerUrl = raw;
    state.media = media;
    const offer = read.quote.offer;
    const slice = formatUnits(offer.reservation, state.decimals);
    $("provider-info").innerHTML = `
      <dl>
        <dt>Provider</dt><dd>${escapeHtml(String(meta?.name ?? "Your provider"))} ${link("address", offer.payee)}</dd>
        ${meta?.model ? `<dt>Model</dt><dd>${escapeHtml(String(meta.model))}</dd>` : ""}
        ${media ? `<dt>Sells</dt><dd>${SELLS[media.kind]}${media.unitPrice === undefined ? "" : `, ${trimPrice(media.unitPrice)} ${escapeHtml(read.quote.currency)} per ${media.kind === "image" ? "image" : "second"}`}</dd>` : ""}
        <dt>Paid in</dt><dd>devnet ${escapeHtml(read.quote.currency)}</dd>
        <dt>Slice it asks for</dt><dd>${slice} ${escapeHtml(read.quote.currency)} (it reserves this from your Budget on the first call)</dd>
      </dl>`;
    renderDecision();
    showStepFour();
    $<HTMLInputElement>("amount").value = formatUnits(BigInt(offer.reservation) * 3n, state.decimals);
    $("amount-currency").textContent = read.quote.currency;
    say("provider-note", "Your provider is reachable from this page and takes devnet Budgets.", "ok");
    await refreshBalances();
  } finally {
    busy(button, false);
    updateSteps();
  }
}

/** Tells a CORS block from an address that does not answer at all. */
async function whyUnreachable(raw: string): Promise<string> {
  const reachable = await fetch(`${raw}/healthz`, { mode: "no-cors" }).then(() => true, () => false);
  const origin = escapeHtml(location.origin);
  if (reachable) {
    return `Your provider answered, but it does not let this page read its answers yet. Add this page's address to <code>provider.json</code> and restart the provider:
      <pre>"cors": { "allowOrigins": ["${origin}"] }</pre>
      Browsers keep pages from reading other sites unless the site allows it. Agents and servers are not affected.`;
  }
  return `Nothing answered at <code>${escapeHtml(raw)}</code>. Is the provider running (<code>rap-provider start</code>)? If it is on another machine, use its public address.`;
}

// ---- step 3: open a Budget --------------------------------------------------

async function openBudget() {
  const button = $<HTMLButtonElement>("open");
  const { wallet, quote, tokenProgram } = state;
  if (!wallet || !quote || !tokenProgram) return;
  const total = parseUnits($<HTMLInputElement>("amount").value, state.decimals);
  const slice = BigInt(quote.offer.reservation);
  if (total === undefined || total < slice * 2n) {
    say("open-note", `Put at least ${formatUnits(slice * 2n, state.decimals)} ${escapeHtml(quote.currency)} in: a provider may take at most half of a Budget, and it asks for ${formatUnits(slice, state.decimals)}.`, "error");
    return;
  }
  busy(button, true, "Confirm in your wallet…");
  say("open-note", "");
  try {
    if ((await connection.getGenesisHash()) !== DEVNET_GENESIS) throw new Error("The RPC endpoint is not devnet. Nothing was signed.");
    const spender = newSpender();
    const nonce = crypto.getRandomValues(new Uint8Array(16));
    const { instruction, budget } = openForProvider({ offer: quote.offer, payer: wallet.address, spender: spender.publicKey, total, tokenProgram, nonce });
    const signature = await sendWithWallet([instruction]);
    const account = await connection.getAccountInfo(budget, "confirmed");
    if (!account) throw new Error("The Budget was not found after it opened. Check the transaction in the explorer.");
    state.open = { budget, createdSlot: createdSlotOf(account.data), programId: new PublicKey(quote.offer.programId), payee: new PublicKey(quote.offer.payee), mint: new PublicKey(quote.offer.mint as string), tokenProgram };
    state.spender = spender;
    state.sequence = 0;
    remember();
    say("open-note", `Budget ${link("address", budget.toBase58())} is open with ${formatUnits(total, state.decimals)} ${escapeHtml(quote.currency)} (${link("tx", signature, "transaction")}). Only your provider may take from it. The key that signs each call lives in this tab only.`, "ok");
    await refreshBalances();
  } catch (error) {
    say("open-note", friendlyChainError(error), "error");
  } finally {
    busy(button, false);
    updateSteps();
  }
}

function remember() {
  const { open, wallet, quote, providerUrl } = state;
  if (!open || !wallet || !quote || !providerUrl) return;
  const stored: Stored = { budget: open.budget.toBase58(), createdSlot: open.createdSlot.toString(), programId: open.programId.toBase58(), payee: open.payee.toBase58(), mint: open.mint.toBase58(), tokenProgram: open.tokenProgram.toBase58(), payer: wallet.address.toBase58(), provider: providerUrl, currency: quote.currency, decimals: state.decimals };
  localStorage.setItem(STORE_KEY, JSON.stringify(stored));
}

/**
 * One call paid from the open Budget: signs it with the tab's key, and on the
 * provider's first ask reserves its slice and sends the same call again.
 * Throws with the provider's own words when the call is not served.
 */
async function paidCall(body: string, noteId: string): Promise<{ response: Response; text: string }> {
  const { open, spender, quote, providerUrl } = state;
  if (!open || !spender || !quote || !providerUrl) throw new Error("Open a Budget first.");
  const endpoint = `${providerUrl}/v1/chat/completions`;
  const post = (headers: Record<string, string>) => fetch(endpoint, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
  state.sequence += 1;
  const headers = await budgetCallHeaders(open, state.sequence, body, spender);
  let response = await post(headers);
  if (response.status === 402) {
    const refusal = await response.json().catch(() => undefined);
    const code = refusal?.error?.code;
    if (code !== "budget_reservation_required" && code !== "reservation_low") throw new Error(refusal?.error?.message ?? `The provider refused the call (${code ?? response.status}).`);
    const { blockhash } = await connection.getLatestBlockhash("confirmed");
    const reserve = spenderSignedReserve(refusal.budget, open, BigInt(refusal.budget.reservation), blockhash, spender);
    say(noteId, `Your provider is reserving its slice of ${formatUnits(refusal.budget.reservation, state.decimals)} ${escapeHtml(quote.currency)} on chain…`);
    // The same call again, same number (it was not served), now carrying the reserve.
    response = await post({ ...headers, [BUDGET_RESERVE_HEADER]: reserve });
    say(noteId, "");
  }
  const text = await response.text();
  if (response.status !== 200) {
    let message = text;
    let code = "";
    try {
      const parsed = JSON.parse(text);
      message = parsed.error?.message ?? text;
      code = String(parsed.error?.code ?? "");
    } catch {
      /* plain text */
    }
    throw Object.assign(new Error(`The call failed (${response.status}): ${message}`), { status: response.status, code });
  }
  return { response, text };
}

// ---- step 4: chat -----------------------------------------------------------

/** A decision provider gets a decision form: the answers it gives, the price of one, and an input box held to its limit. */
function renderDecision() {
  const d = state.quote?.decision;
  $("chat-title").textContent = d ? "Ask your provider for a decision" : "Ask your provider something";
  const info = $("decision-info");
  info.hidden = !d;
  const prompt = $<HTMLTextAreaElement>("prompt");
  const count = $("input-count");
  count.hidden = !d;
  $<HTMLButtonElement>("send").dataset.label = "";
  $("send").textContent = d ? "Decide" : "Send";
  if (!d) {
    prompt.placeholder = "Say hello in one sentence.";
    prompt.removeAttribute("maxlength");
    return;
  }
  const speed = [d.typicalLatencyMs ? `usually ${d.typicalLatencyMs} ms` : "", d.decisionsPerMinute ? `up to ${d.decisionsPerMinute} a minute` : ""].filter(Boolean).join(", ");
  info.innerHTML = `
    <dl>
      <dt>Answers it gives</dt><dd>${d.labels.length > 0 ? d.labels.map((label) => `<span class="badge">${escapeHtml(label)}</span>`).join(" ") : escapeHtml(d.answers)}</dd>
      <dt>Price</dt><dd>${escapeHtml(d.pricePerDecision)} ${escapeHtml(d.currency)} a decision, whatever the input's length. An answer that does not fit is not charged.</dd>
      ${speed ? `<dt>Speed</dt><dd>${escapeHtml(speed)}, as the provider states it</dd>` : ""}
    </dl>
    <p class="muted">The provider promises the shape of an answer, not that it is right.</p>`;
  prompt.placeholder = "Paste the text to decide on.";
  prompt.maxLength = d.maxInputChars;
  const update = () => (count.textContent = `${prompt.value.length} of ${d.maxInputChars} characters`);
  prompt.oninput = update;
  update();
}

async function sendPrompt() {
  const button = $<HTMLButtonElement>("send");
  const { open, spender, quote, providerUrl } = state;
  const prompt = $<HTMLTextAreaElement>("prompt").value.trim();
  if (!open || !spender || !quote || !providerUrl || !prompt) return;
  busy(button, true, "Waiting for your provider…");
  say("chat-note", "");
  // The question shows at once, with a line that says the answer is on its way.
  const turn = document.createElement("article");
  turn.className = "turn";
  turn.innerHTML = `<p class="you"><strong>You:</strong> ${escapeHtml(prompt)}</p><p class="answer pending">Waiting for your provider's answer… a home GPU can take a minute.</p>`;
  $("log").prepend(turn);
  const started = performance.now();
  try {
    const body = quote.decision ? JSON.stringify({ input: prompt }) : JSON.stringify({ messages: [{ role: "user", content: prompt }], max_tokens: PAGE_MAX_TOKENS });
    const { response, text } = await paidCall(body, "chat-note");
    const answer = JSON.parse(text);
    const m = answer.reddi?.metered;
    const check = await checkReceipt(response.headers.get(RECEIPT_HEADER), { provider: open.payee.toBase58(), requestBody: body, responseText: text, budget: open.budget.toBase58() });
    const decided = quote.decision ? readDecisionAnswer(answer) : undefined;
    if (quote.decision) {
      // A decision: the answer, how long it took from this page, and the one price it cost.
      const elapsed = Math.round(performance.now() - started);
      turn.innerHTML = `
        <p class="you"><strong>You:</strong> ${escapeHtml(prompt)}</p>
        <p class="answer">${decided ? `<span class="badge ok decision">${escapeHtml(decided.answer)}</span>` : "Your provider was paid but sent no decision. Check it runs a provider kit version with decision mode."}</p>
        <p class="meta">${elapsed} ms from this page${decided?.latencyMs !== undefined ? ` (${decided.latencyMs} ms at the model${decided.attempts > 1 ? `, asked ${decided.attempts} times` : ""})` : ""}
        ${m ? ` · this decision ${m.budget.cost} ${escapeHtml(m.currency)} · used ${m.budget.cumulativeCost} of the ${m.budget.reserved} slice` : ""}
        ${check.ok ? `<span class="badge ok">Receipt verified</span>` : `<span class="badge error">Receipt not verified: ${escapeHtml(check.reason)}</span>`}</p>`;
      say("chat-note", "");
      $<HTMLTextAreaElement>("prompt").value = "";
      $<HTMLTextAreaElement>("prompt").dispatchEvent(new Event("input"));
      return;
    }
    const shown = readAnswer(answer);
    const thinking = shown.thinking ? `<details class="thinking"><summary>Show the model's thinking</summary><p>${escapeHtml(shown.thinking)}</p></details>` : "";
    const answerHtml = shown.text
      ? `<p class="answer">${escapeHtml(shown.text)}</p>${thinking}`
      : `<p class="answer empty">Your provider answered and was paid, but the answer text is empty. ${shown.thinking || shown.finish === "length" ? `The model used all ${m?.outputTokens ?? "its"} output tokens thinking before it got to the answer.` : "The model returned no text."} Ask a shorter question, raise <code>price.maxOutputTokens</code> in provider.json, or use a model that does not think first.</p>${thinking}`;
    turn.innerHTML = `
      <p class="you"><strong>You:</strong> ${escapeHtml(prompt)}</p>
      ${answerHtml}
      <p class="meta">${m ? `${m.inputTokens} tokens in, ${m.outputTokens} out · this call ${m.budget.cost} ${escapeHtml(m.currency)} · used ${m.budget.cumulativeCost} of the ${m.budget.reserved} slice` : ""}
      ${check.ok ? `<span class="badge ok">Receipt verified</span>` : `<span class="badge error">Receipt not verified: ${escapeHtml(check.reason)}</span>`}</p>`;
    say("chat-note", "");
    $<HTMLTextAreaElement>("prompt").value = "";
  } catch (error) {
    turn.remove();
    say("chat-note", friendlyChainError(error), "error");
  } finally {
    busy(button, false);
  }
}

// ---- step 4, for a provider that sells speech, images or video ---------------

const SELLS = { speech: "speech", image: "images", video: "video" } as const;
const POLL_MS = 4_000;
/** The page holds a result in memory to check and play it, so it stops at a size a tab can take. */
const MAX_DOWNLOAD_BYTES = 210 * 1024 * 1024;

function trimPrice(value: number): string {
  return value.toFixed(6).replace(/\.?0+$/, "");
}

/** Shows the chat box or the media form, whichever the checked provider sells. */
function showStepFour() {
  const media = state.media;
  $("chat-form").hidden = Boolean(media);
  $("media-form").hidden = !media;
  // The chat and decision titles are set where that form is drawn; a media provider has its own.
  if (!media) return;
  $("chat-title").textContent = { speech: "Have your provider say something", image: "Have your provider make an image", video: "Have your provider make a short video" }[media.kind];
  const prompt = $<HTMLTextAreaElement>("media-prompt");
  const cap = practiceUnits(media);
  const maxChars = media.kind === "speech" ? Math.min(media.maxPromptChars, Math.floor((cap / 1000) * media.minCharsPerSecond)) : media.maxPromptChars;
  const maxCount = Math.min(media.maxCount, cap);
  prompt.maxLength = maxChars;
  $("media-limit").textContent = media.kind === "speech" ? `Up to ${maxChars} characters on this practice page (about ${cap / 1000} seconds).` : media.kind === "image" ? `Up to ${maxCount} image${maxCount === 1 ? "" : "s"} a job on this practice page.` : `Up to ${media.maxSeconds} seconds, your provider's limit.`;
  prompt.placeholder = { speech: "The sentence to speak.", image: "A lighthouse at dawn, watercolour.", video: "A paper boat drifting down a stream." }[media.kind];
  const options = (values: string[]) => values.map((v) => `<option>${escapeHtml(v)}</option>`).join("");
  $("media-options").innerHTML =
    media.kind === "speech"
      ? media.voices.length
        ? `<label>Voice <select id="media-voice">${options(media.voices)}</select></label>`
        : ""
      : media.kind === "image"
        ? `<label>How many <input id="media-count" type="number" min="1" max="${maxCount}" value="1" /></label>${media.sizes.length ? `<label>Size <select id="media-size">${options(media.sizes)}</select></label>` : ""}`
        : `<label>Seconds <input id="media-seconds" type="number" min="1" max="${media.maxSeconds}" value="${Math.min(3, media.maxSeconds)}" /></label>`;
}

function readJobForm(media: MediaTerms): MediaJob | string {
  const prompt = $<HTMLTextAreaElement>("media-prompt").value.trim();
  if (!prompt) return "Write what you want made first.";
  if (prompt.length > media.maxPromptChars) return `Keep it to ${media.maxPromptChars} characters; that is this provider's limit.`;
  const cap = practiceUnits(media);
  const fits = (job: MediaJob): MediaJob | string => (mediaWorstUnits(media, job) > cap || (media.kind === "speech" && Math.ceil(job.prompt.length / media.minCharsPerSecond) * 1000 > cap) ? "That job is larger than this practice page offers. Make it shorter." : job);
  const field = (id: string) => document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null;
  if (media.kind === "speech") {
    const voice = field("media-voice")?.value;
    return fits({ prompt, ...(voice ? { voice } : {}) });
  }
  if (media.kind === "image") {
    const count = Number(field("media-count")?.value ?? 1);
    if (!Number.isSafeInteger(count) || count < 1 || count > media.maxCount) return `Ask for 1 to ${media.maxCount} images.`;
    const size = field("media-size")?.value;
    return fits({ prompt, count, ...(size ? { size } : {}) });
  }
  const seconds = Number(field("media-seconds")?.value ?? 1);
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > media.maxSeconds) return `Ask for 1 to ${media.maxSeconds} seconds.`;
  return fits({ prompt, seconds });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Downloads one result, checks it is the file the signed answer named, and returns a player for it. */
async function fetchAndCheck(file: MediaFile): Promise<{ ok: true; element: HTMLElement } | { ok: false; reason: string }> {
  if (file.bytes > MAX_DOWNLOAD_BYTES) return { ok: false, reason: "it is too large to check in a browser tab" };
  let bytes: Uint8Array;
  try {
    const response = await fetch(file.url);
    if (!response.ok) return { ok: false, reason: `the download answered ${response.status}` };
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch {
    return { ok: false, reason: "the download did not arrive. If your provider is older than this page, update the kit" };
  }
  const check = await checkFile(bytes, file);
  if (!check.ok) return check;
  // Played from memory, as the type the signed answer named: the bytes are the ones just checked.
  const blob = URL.createObjectURL(new Blob([bytes as BlobPart], { type: file.type }));
  const kind = file.type.split("/")[0];
  const element = document.createElement(kind === "image" ? "img" : kind === "audio" ? "audio" : "video");
  element.src = blob;
  if (element instanceof HTMLImageElement) element.alt = "The image your provider made";
  else element.controls = true;
  element.className = "result";
  return { ok: true, element };
}

async function runMediaJob() {
  const button = $<HTMLButtonElement>("make");
  const { open, quote, providerUrl, media } = state;
  if (!open || !quote || !providerUrl || !media) return;
  const job = readJobForm(media);
  if (typeof job === "string") {
    say("media-note", escapeHtml(job), "error");
    return;
  }
  say("media-note", "");
  busy(button, true, "Working…");
  const turn = document.createElement("article");
  turn.className = "turn";
  turn.innerHTML = `<p class="you"><strong>You asked for:</strong> ${escapeHtml(job.prompt)}</p><p class="answer pending">Sending the job to your provider…</p>`;
  $("log").prepend(turn);
  const line = (text: string) => {
    const el = turn.querySelector(".answer");
    if (el) el.textContent = text;
  };
  const maximum = mediaWorstUnits(media, job);
  let task = "";
  try {
    const read = (text: string): MediaAnswer => {
      const answer = readMediaAnswer(JSON.parse(text), providerUrl);
      if (!answer) throw new Error("Your provider answered, but not in the shape of a media job. Is its kit up to date?");
      return answer;
    };
    const started = read((await paidCall(mediaCallBody({ action: "start", job }, maximum), "media-note")).text);
    task = started.task;
    let status = started.status;
    let failure = started.error;
    const deadline = Date.now() + (media.jobTimeoutSeconds + 60) * 1000;
    // Starting and asking how it is going are free. The page asks every few seconds until the job is done.
    while (status === "queued" || status === "running") {
      line(`Job ${task} is ${status === "queued" ? "waiting its turn" : "being made"}. Nothing is charged until the result is collected.`);
      if (Date.now() > deadline) throw new Error(`Job ${task} is taking longer than your provider's own time limit. Check the provider's log.`);
      await sleep(POLL_MS);
      const now = read((await paidCall(mediaCallBody({ action: "status", task }, 1), "media-note")).text);
      status = now.status;
      failure = now.error;
    }
    if (status !== "ready") {
      turn.innerHTML = `<p class="you"><strong>You asked for:</strong> ${escapeHtml(job.prompt)}</p><p class="answer empty">Job ${escapeHtml(task)} failed, and a failed job is not charged.${failure ? ` Your provider said: ${escapeHtml(failure)}` : ""}</p>`;
      return;
    }
    line(`Job ${task} is ready. Collecting it, which is the one call that is charged…`);
    const body = mediaCallBody({ action: "collect", task }, maximum);
    const { response, text } = await paidCall(body, "media-note");
    const collected = read(text);
    const m = JSON.parse(text).reddi?.metered;
    const receipt = await checkReceipt(response.headers.get(RECEIPT_HEADER), { provider: open.payee.toBase58(), requestBody: body, responseText: text, budget: open.budget.toBase58() });
    line("Downloading the result and checking it is the file your provider signed for…");
    const results = await Promise.all(collected.files.map(fetchAndCheck));
    const bad = results.flatMap((r, i) => (r.ok ? [] : [`${collected.files[i]?.name ?? "A file"}: ${r.reason}`]));
    const none = collected.files.length === 0 ? "The answer named no file this page can play." : "";
    turn.innerHTML = `<p class="you"><strong>You asked for:</strong> ${escapeHtml(job.prompt)}</p><div class="results"></div>
      ${bad.length || none ? `<p class="answer empty">${escapeHtml([none, ...bad].filter(Boolean).join(" "))}${bad.length ? ". Do not trust this result: what arrived is not what the receipt covers." : ""}</p>` : ""}
      <p class="meta">${escapeHtml(describeUnits(media.kind, collected.billedUnits))} billed${m ? ` · this job ${escapeHtml(String(m.budget.cost))} ${escapeHtml(String(m.currency))} · used ${escapeHtml(String(m.budget.cumulativeCost))} of the ${escapeHtml(String(m.budget.reserved))} slice` : ""}${collected.note ? ` · ${escapeHtml(collected.note)}` : ""}
      ${!receipt.ok ? `<span class="badge error">Receipt not verified: ${escapeHtml(receipt.reason)}</span>` : bad.length || none ? `<span class="badge error">Not verified: the file does not match</span>` : `<span class="badge ok">Receipt verified</span> <span class="badge ok">File matches its SHA-256</span>`}</p>`;
    const holder = turn.querySelector(".results");
    for (const r of results) if (r.ok) holder?.append(r.element);
    $<HTMLTextAreaElement>("media-prompt").value = "";
  } catch (error) {
    if (task) turn.innerHTML = `<p class="you"><strong>You asked for:</strong> ${escapeHtml(job.prompt)}</p><p class="answer empty">The page lost track of job ${escapeHtml(task)}. Nothing is charged for a job that is not collected.</p>`;
    else turn.remove();
    say("media-note", friendlyChainError(error), "error");
  } finally {
    busy(button, false);
  }
}

// ---- step 5: close ----------------------------------------------------------

async function closeBudget(open: OpenBudget, button: HTMLButtonElement, noteId: string) {
  busy(button, true, "Confirm in your wallet…");
  try {
    const signature = await sendWithWallet([closeForPayer(open, state.wallet!.address)]);
    localStorage.removeItem(STORE_KEY);
    state.open = undefined;
    state.spender = undefined;
    say(noteId, `Budget closed (${link("tx", signature, "transaction")}). Everything your provider did not reserve is back in your wallet. Your provider now posts what it served; after the dispute window, about an hour, it is paid that and the rest of its slice comes back to you. You don't need to do anything.`, "ok");
    await refreshBalances();
  } catch (error) {
    say(noteId, friendlyChainError(error), "error");
  } finally {
    busy(button, false);
    updateSteps();
    renderResume();
  }
}

function storedBudget(): Stored | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(STORE_KEY) ?? "null");
    return value && typeof value.budget === "string" ? (value as Stored) : undefined;
  } catch {
    return undefined;
  }
}

/** After a reload the spender key is gone, but the payer's wallet can still close the Budget. */
function renderResume() {
  const stored = storedBudget();
  const box = $("resume");
  box.hidden = !stored || Boolean(state.open);
  if (!stored || state.open) return;
  const sameWallet = state.wallet?.address.toBase58() === stored.payer;
  $("resume-text").innerHTML = `You opened Budget ${link("address", stored.budget)} for <code>${escapeHtml(stored.provider)}</code> earlier. The key that signed its calls was in the old tab, so it can't take more calls. ${sameWallet ? "Close it to get back what the provider did not reserve." : `Connect the wallet that opened it (${short(stored.payer)}) to close it.`}`;
  const button = $<HTMLButtonElement>("resume-close");
  button.hidden = !sameWallet;
  button.onclick = () =>
    closeBudget({ budget: new PublicKey(stored.budget), createdSlot: BigInt(stored.createdSlot), programId: new PublicKey(stored.programId), payee: new PublicKey(stored.payee), mint: new PublicKey(stored.mint), tokenProgram: new PublicKey(stored.tokenProgram) }, button, "resume-note");
}

function updateSteps() {
  $<HTMLButtonElement>("check").disabled = false;
  $<HTMLButtonElement>("open").disabled = !(state.wallet && state.quote) || Boolean(state.open);
  $<HTMLButtonElement>("send").disabled = !state.open;
  $<HTMLButtonElement>("make").disabled = !state.open;
  $<HTMLButtonElement>("close").disabled = !state.open;
  $("step-chat").classList.toggle("dim", !state.open);
}

// ---- start ------------------------------------------------------------------

const preset = new URLSearchParams(location.search).get("provider");
if (preset) $<HTMLInputElement>("provider-url").value = preset;
$("origin").textContent = location.origin;
$("check").onclick = () => void checkProvider();
$("open").onclick = () => void openBudget();
$("send").onclick = () => void sendPrompt();
$("make").onclick = () => void runMediaJob();
$("close").onclick = () => state.open && void closeBudget(state.open, $<HTMLButtonElement>("close"), "close-note");
onWalletsChanged(renderWallets);
renderWallets();
renderResume();
updateSteps();
