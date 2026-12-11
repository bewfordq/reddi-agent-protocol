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
    const probeBody = JSON.stringify({ messages: [{ role: "user", content: "hello" }], max_tokens: PAGE_MAX_TOKENS });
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
    const meta = await fetch(`${raw}/.well-known/reddi-agent.json`).then((r) => (r.ok ? r.json() : undefined)).catch(() => undefined);
    const offer = read.quote.offer;
    const slice = formatUnits(offer.reservation, state.decimals);
    $("provider-info").innerHTML = `
      <dl>
        <dt>Provider</dt><dd>${escapeHtml(String(meta?.name ?? "Your provider"))} ${link("address", offer.payee)}</dd>
        ${meta?.model ? `<dt>Model</dt><dd>${escapeHtml(String(meta.model))}</dd>` : ""}
        <dt>Paid in</dt><dd>devnet ${escapeHtml(read.quote.currency)}</dd>
        <dt>Slice it asks for</dt><dd>${slice} ${escapeHtml(read.quote.currency)} (it reserves this from your Budget on the first call)</dd>
      </dl>`;
    renderDecision();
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
      say("chat-note", `Your provider is reserving its slice of ${formatUnits(refusal.budget.reservation, state.decimals)} ${escapeHtml(quote.currency)} on chain…`);
      // The same call again, same number (it was not served), now carrying the reserve.
      response = await post({ ...headers, [BUDGET_RESERVE_HEADER]: reserve });
    }
    const text = await response.text();
    if (response.status !== 200) {
      let message = text;
      try {
        message = JSON.parse(text).error?.message ?? text;
      } catch {
        /* plain text */
      }
      throw new Error(`The call failed (${response.status}): ${message}`);
    }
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
$("close").onclick = () => state.open && void closeBudget(state.open, $<HTMLButtonElement>("close"), "close-note");
onWalletsChanged(renderWallets);
renderWallets();
renderResume();
updateSteps();
