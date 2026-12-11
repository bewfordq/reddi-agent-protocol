#!/usr/bin/env node
// rap-call: pay a Reddi Agent Protocol provider from a Budget key, for a buying agent.
//
// The agent runs this script; the script reads the key. The key is never printed, never
// written to the receipts file and never passed on the command line, so it stays out of
// the agent's transcript.
//
//   node rap-call.mjs call <model> "<prompt>"      one user message
//   node rap-call.mjs call <model> --messages <file.json>   an OpenAI-style messages array
//   node rap-call.mjs total                         running total and receipts so far
//   node rap-call.mjs check                         is a key set, and for which network
//
// Key:     RAP_BUDGET_KEY in the environment, else RAP_BUDGET_KEY= in the config file.
// Network: RAP_BUDGET_NETWORK (devnet | mainnet), else the config file, else devnet.
// Config:  $RAP_CONFIG_DIR/buyer.env, default ~/.config/reddi-agent-protocol/buyer.env (mode 600).
//
// Exit codes: 0 answered; 2 stop and tell your person; 3 nothing charged, safe to retry
// after the wait shown; 4 charged "unknown", do not retry without asking; 1 usage error.
// Needs Node 18 or newer. No packages to install.

import { createHash } from "node:crypto";
import { readFileSync, appendFileSync, mkdirSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const RELAYS = {
  devnet: "https://devnet.agent-protocol.reddi.tech/api/budget/v1/chat/completions",
  mainnet: "https://app.agent-protocol.reddi.tech/api/budget/v1/chat/completions",
};
/** The key the Budget page shows: the agent secret, a dot, and the Budget record id. */
const KEY_PATTERN = /^rap_budget_[A-Za-z0-9_-]{20,100}\.[0-9a-f]{32}$/;
const RECEIPT_HEADERS = ["x-reddi-provider-receipt", "x-reddi-budget-receipt"];
const TIMEOUT_MS = 120_000;

const configDir = process.env.RAP_CONFIG_DIR || join(homedir(), ".config", "reddi-agent-protocol");
const configFile = join(configDir, "buyer.env");

// Codes that mean: nothing was charged, wait and retry.
const RETRY = new Set(["reserve_backoff", "global_overuse", "payer_overuse", "key_overuse", "rate_limited", "relay_timeout", "store_unavailable", "chain_unavailable", "signer_unavailable"]);

function readConfig() {
  const out = {};
  if (!existsSync(configFile)) return out;
  for (const line of readFileSync(configFile, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z_]+)\s*=\s*"?([^"]*)"?\s*$/.exec(line);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

/** Never let the key reach anything this script prints. */
function scrub(text, key) {
  let s = String(text);
  if (key) s = s.split(key).join("[budget key]");
  return s.replace(/rap_budget_[A-Za-z0-9_-]{8,}(\.[0-9a-f]{32})?/g, "[budget key]");
}

function settings() {
  const cfg = readConfig();
  const key = (process.env.RAP_BUDGET_KEY || cfg.RAP_BUDGET_KEY || "").trim();
  const network = (process.env.RAP_BUDGET_NETWORK || cfg.RAP_BUDGET_NETWORK || "devnet").trim().toLowerCase();
  return { key, network };
}

function ledgerPath(network) {
  return join(configDir, `receipts-${network}.jsonl`);
}

/** A short label for the Budget a key belongs to: a hash of the key, so receipts of two Budgets never mix and the key is not stored. */
function budgetTag(key) {
  return createHash("sha256").update(`rap-buyer-ledger:${key}`).digest("hex").slice(0, 12);
}

/** This Budget's receipts only. Receipts saved before entries carried a Budget label are left out. */
function readLedger(network, key) {
  const p = ledgerPath(network);
  if (!existsSync(p)) return [];
  const tag = budgetTag(key);
  return readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((e) => e && e.budget === tag);
}

/** The provider's shares (slices) seen so far, oldest first: a new one starts when its call count or cost goes back. */
function slices(entries, provider) {
  const out = [];
  let last = null;
  for (const e of entries) {
    if (e.provider !== provider || e.sliceCost == null) continue;
    const cost = BigInt(e.sliceCost);
    const calls = e.sliceCalls == null ? null : Number(e.sliceCalls);
    const fresh = !last || cost < last.cost || (calls != null && last.calls != null && calls <= last.calls);
    if (fresh) { last = { cost, calls }; out.push(last); } else { last.cost = cost; last.calls = calls; }
  }
  return out;
}

/**
 * What one call cost: the rise in the provider's share since this script's last call on it.
 * Known only when no call was missed in between (the share's call count went up by exactly one).
 */
function callCost(before, provider, sliceCost, sliceCalls) {
  if (sliceCost == null || sliceCalls == null) return null;
  const cost = BigInt(sliceCost);
  const calls = Number(sliceCalls);
  if (calls === 1) return cost.toString();
  const prev = slices(before, provider).at(-1);
  if (prev && prev.calls === calls - 1 && cost >= prev.cost) return (cost - prev.cost).toString();
  return null;
}

/** Running total: every share each provider has had, summed. */
function totals(entries) {
  let total = 0n;
  const perProvider = [];
  for (const provider of new Set(entries.filter((e) => e.provider && e.sliceCost != null).map((e) => e.provider))) {
    const owed = slices(entries, provider).reduce((sum, s) => sum + s.cost, 0n);
    total += owed;
    perProvider.push({ provider, owedBaseUnits: owed.toString(), calls: entries.filter((e) => e.provider === provider && e.charged === "true").length });
  }
  return { totalBaseUnits: total.toString(), perProvider, paidCalls: entries.filter((e) => e.charged === "true").length };
}

/** Base units with the USDC reading beside them (6 decimals), e.g. "122 (0.000122 if this Budget is in USDC)". */
function amount(units) {
  if (units == null || !/^\d+$/.test(String(units))) return null;
  const padded = String(units).padStart(7, "0");
  const usdc = `${padded.slice(0, -6)}.${padded.slice(-6)}`.replace(/0+$/, "").replace(/\.$/, "");
  return `${units} (${usdc} if this Budget is in USDC)`;
}

function stop(code, lines) {
  for (const l of lines) console.log(l);
  process.exit(code);
}

function usage() {
  stop(1, [
    "Usage:",
    '  rap-call call <model> "<prompt>"',
    "  rap-call call <model> --messages <file.json>",
    "  rap-call total",
    "  rap-call check",
  ]);
}

/** Tests point this at a local mock relay; only loopback http or https is accepted. */
function relayUrl(network) {
  const o = process.env.RAP_BUDGET_RELAY_URL;
  if (!o) return RELAYS[network];
  const u = new URL(o);
  const loopback = u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost");
  if (u.protocol !== "https:" && !loopback) stop(1, ["RAP_BUDGET_RELAY_URL must be https (or loopback http for tests)."]);
  return u.toString();
}

async function call(model, rest, key, network) {
  let messages;
  if (rest[0] === "--messages") {
    if (!rest[1]) usage();
    messages = JSON.parse(readFileSync(rest[1], "utf8"));
  } else {
    const prompt = rest.join(" ").trim();
    if (!prompt) usage();
    messages = [{ role: "user", content: prompt }];
  }
  const body = JSON.stringify({ model, messages });

  let res;
  try {
    res = await fetch(relayUrl(network), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    // The request may or may not have reached the provider.
    stop(4, [
      "STATUS: charged unknown",
      `The call did not come back (${scrub(e?.name || "network error", key)}). It may have been served and charged.`,
      "Do not retry on your own. Tell your person and ask before trying again.",
    ]);
  }

  const text = await res.text();
  const h = (n) => res.headers.get(n);
  const charged = h("x-rap-budget-charged") ?? "unknown";
  const provider = h("x-rap-budget-provider");
  let receipt = null;
  for (const n of RECEIPT_HEADERS) if (h(n)) { receipt = { header: n, value: h(n) }; break; }

  if (res.ok) {
    let data;
    try { data = JSON.parse(text); } catch { data = null; }
    const answer = data?.choices?.[0]?.message?.content ?? text;
    const sliceCost = h("x-rap-budget-slice-cost");
    const sliceCalls = h("x-rap-budget-slice-calls");
    const thisCall = callCost(readLedger(network, key), provider, sliceCost, sliceCalls);
    const entry = { at: new Date().toISOString(), network, budget: budgetTag(key), model, provider, charged, callCost: thisCall, sliceCost, sliceCalls, usage: data?.usage ?? null, receipt };
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    appendFileSync(ledgerPath(network), JSON.stringify(entry) + "\n", { mode: 0o600 });
    const t = totals(readLedger(network, key));
    stop(0, [
      "STATUS: answered",
      `PROVIDER: ${provider ?? "unknown"}`,
      `CHARGED: ${charged}`,
      `THIS CALL COST (base units): ${amount(thisCall) ?? "not known (report the running total instead)"}`,
      `THIS PROVIDER'S SHARE SO FAR (base units): ${amount(entry.sliceCost) ?? "not reported"}`,
      `RUNNING TOTAL FOR THIS BUDGET (base units, all providers): ${amount(t.totalBaseUnits)}`,
      `RECEIPT: ${receipt ? `${receipt.header} saved to ${ledgerPath(network)}` : "none returned"}`,
      "ANSWER:",
      scrub(answer, key),
    ]);
  }

  let err = {};
  try { err = JSON.parse(text)?.error ?? {}; } catch { /* not JSON */ }
  const code = err.code || `http_${res.status}`;
  const message = scrub(err.message || text.slice(0, 300), key);
  const head = [`STATUS: refused (${code})`, `CHARGED: ${charged}`, `MESSAGE: ${message}`];

  if (charged === "unknown") stop(4, [...head, "It may have been served and charged. Do not retry on your own. Tell your person and ask first."]);
  if (code === "budget_not_open" && /confirm/i.test(message)) stop(3, [...head, "The Budget is still confirming. Wait a minute, then retry once."]);
  if (RETRY.has(code) || res.status === 429) {
    const wait = h("retry-after") || "30";
    stop(3, [...head, `Nothing was charged. Wait ${wait} seconds, then retry once. If it fails again, tell your person.`]);
  }
  if (code === "provider_not_in_budget") stop(2, [...head, "Do not run this call again. Nothing was charged. If one of the models the message lists fits the task, ask your person before using it; otherwise tell your person."]);
  if (code === "budget_share_used" || code === "budget_share_too_small" || code === "provider_not_reserving") stop(2, [...head, "Do not run this call again. This provider can take no more. Tell your person; they may pick another model on this Budget."]);
  if (code === "budget_key_required" || code === "budget_key_invalid") stop(2, [...head, `The key is missing or not valid on ${network}. Tell your person to run the installer again (it asks for the key and the network). Never ask them to paste the key into chat.`]);
  stop(2, [...head, "Stop and tell your person. Do not retry in a loop."]);
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  const { key, network } = settings();
  if (!RELAYS[network]) stop(1, [`RAP_BUDGET_NETWORK must be devnet or mainnet, not "${scrub(network, key)}".`]);

  if (cmd === "check") {
    if (!key) stop(2, ["STATUS: no key", "No Budget key is set. Ask your person to run the installer, which asks for the key without showing it. Never ask for the key in chat."]);
    if (!KEY_PATTERN.test(key)) stop(2, ["STATUS: bad key", "The Budget key set does not look like a rap_budget_ key. Ask your person to run the installer again."]);
    stop(0, ["STATUS: ready", `NETWORK: ${network}`, `RELAY: ${relayUrl(network)}`]);
  }
  if (cmd === "total") {
    if (!key) stop(2, ["STATUS: no key", "No Budget key is set, so there is no Budget to total. Ask your person to run the installer."]);
    const t = totals(readLedger(network, key));
    console.log(JSON.stringify({ network, ...t, receiptsFile: ledgerPath(network) }, null, 2));
    process.exit(0);
  }
  if (cmd === "call") {
    const [model, ...rest] = args;
    if (!model) usage();
    if (!key) stop(2, ["STATUS: no key", "No Budget key is set. Ask your person to run the installer, which asks for the key without showing it. Never ask for the key in chat."]);
    return call(model, rest, key, network);
  }
  usage();
}

main().catch((e) => stop(1, [`rap-call failed: ${scrub(e?.message ?? e, settings().key)}`]));
