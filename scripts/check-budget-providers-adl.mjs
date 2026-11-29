#!/usr/bin/env node
/**
 * Read-only check for the mainnet go/no-go (and any time the Budget page's providers change).
 *
 * The Budget page takes its USDC providers from BUDGET_USDC_PROVIDERS, a hand-typed JSON list with its
 * own payee wallets and prices. Each provider also publishes an ADL v0.3 document, which is the
 * statement of its terms. This fetches each provider's own document (/.well-known/adl.yaml) and
 * refuses any entry whose wallet, network, token, prices or model differ from it, or whose ADL states
 * no Budget terms or does not accept the judge.
 *
 *   BUDGET_USDC_PROVIDERS='[...]' node scripts/check-budget-providers-adl.mjs --network solana-mainnet-beta --judge <address>
 *   node scripts/check-budget-providers-adl.mjs --file providers.json --network solana-devnet
 *
 * It sends GET requests only: no keys, no signatures, no payments. Exit 0 when every entry agrees.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseAdlDocument, providerTermsFromAdl } from "../packages/agent-protocol/dist/adl.js";

const CHAT_PATH = /\/v1\/chat\/completions\/?$/;
const MAX_ADL_BYTES = 262_144;

/** "3", "3.0" and "3.00" are the same price. */
const sameDecimal = (a, b) => {
  const norm = (v) => {
    if (typeof v !== "string" || !/^[0-9]+(\.[0-9]+)?$/.test(v)) return undefined;
    const [whole, fraction = ""] = v.split(".");
    return `${whole.replace(/^0+(?=\d)/, "")}.${fraction.replace(/0+$/, "")}`;
  };
  return norm(a) !== undefined && norm(a) === norm(b);
};

/** Where a provider serves its ADL, from the chat endpoint the Budget page calls. */
export function adlUrlFor(chatUrl) {
  const url = new URL(chatUrl);
  if (url.protocol !== "https:") throw new Error("the provider url must be https");
  url.pathname = `${url.pathname.replace(CHAT_PATH, "").replace(/\/+$/, "")}/.well-known/adl.yaml`;
  url.search = "";
  return url.toString();
}

/** One entry against its provider's ADL terms: every difference, one line each. Empty when they agree. */
export function compareEntry(entry, terms, { network, judge }) {
  const problems = [];
  if (terms.mode !== "live") problems.push("the ADL is not in live mode");
  if (terms.network !== network) problems.push(`the ADL is for ${terms.network}, expected ${network}`);
  if (terms.payTo !== entry.payee) problems.push(`payee ${entry.payee} is not the ADL's payTo ${terms.payTo}`);
  if (terms.currency !== "USDC") problems.push(`the ADL is priced in ${terms.currency}, and this list is for USDC providers`);
  if (terms.price.per !== "token") problems.push("the ADL is not priced per token");
  else {
    if (!sameDecimal(entry.inputPerMillionUsd, terms.price.inputPerMillion)) problems.push(`inputPerMillionUsd ${entry.inputPerMillionUsd} is not the ADL's ${terms.price.inputPerMillion}`);
    if (!sameDecimal(entry.outputPerMillionUsd, terms.price.outputPerMillion)) problems.push(`outputPerMillionUsd ${entry.outputPerMillionUsd} is not the ADL's ${terms.price.outputPerMillion}`);
  }
  if (typeof entry.model === "string" && entry.model && terms.declaredModel !== entry.model) problems.push(`model ${entry.model} is not the ADL's declared model ${terms.declaredModel ?? "(none)"}`);
  if (terms.endpointUrl) {
    const listed = String(entry.url).replace(CHAT_PATH, "").replace(/\/+$/, "");
    if (listed !== terms.endpointUrl.replace(/\/+$/, "")) problems.push(`url ${entry.url} is not under the ADL's endpoint ${terms.endpointUrl}`);
  }
  if (!terms.budget) problems.push("the ADL states no Budget terms (provider kit 0.5.0 with budgets.enabled, then register again)");
  else if (judge && !terms.budget.acceptedJudges.includes(judge)) problems.push(`the ADL does not accept the judge ${judge}`);
  return problems;
}

/** Checks every entry. `fetchImpl` is injectable for tests. */
export async function checkBudgetProviders(entries, { network, judge, fetchImpl = fetch }) {
  if (!Array.isArray(entries)) throw new Error("BUDGET_USDC_PROVIDERS must be a JSON array");
  const results = [];
  for (const entry of entries) {
    const id = typeof entry?.id === "string" ? entry.id : "(no id)";
    try {
      const adlUrl = adlUrlFor(entry.url);
      const response = await fetchImpl(adlUrl, { redirect: "error", signal: AbortSignal.timeout(20_000) });
      if (!response.ok) throw new Error(`${adlUrl} answered ${response.status}`);
      const text = await response.text();
      if (text.length > MAX_ADL_BYTES) throw new Error("the ADL document is too large");
      const parsed = parseAdlDocument(text);
      if (!parsed.ok) throw new Error(`the ADL could not be read: ${parsed.message}`);
      const read = providerTermsFromAdl(parsed.document);
      if (!read.ok) throw new Error(`the ADL does not pass Level 3: ${read.problems.slice(0, 3).join("; ")}`);
      results.push({ id, adlUrl, problems: compareEntry(entry, read.terms, { network, judge }) });
    } catch (error) {
      results.push({ id, problems: [error instanceof Error ? error.message : String(error)] });
    }
  }
  return results;
}

function arg(name) {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? undefined : process.argv[at + 1];
}

async function main() {
  const network = arg("network");
  if (network !== "solana-devnet" && network !== "solana-mainnet-beta") throw new Error("--network must be solana-devnet or solana-mainnet-beta");
  const file = arg("file");
  const raw = file ? readFileSync(file, "utf8") : process.env.BUDGET_USDC_PROVIDERS;
  if (!raw?.trim()) throw new Error("give --file <json> or set BUDGET_USDC_PROVIDERS");
  const results = await checkBudgetProviders(JSON.parse(raw), { network, judge: arg("judge") });
  for (const r of results) console.log(r.problems.length ? `FAIL ${r.id}\n${r.problems.map((p) => `  - ${p}`).join("\n")}` : `ok   ${r.id}  ${r.adlUrl}`);
  const failed = results.filter((r) => r.problems.length).length;
  console.log(failed ? `${failed} of ${results.length} providers disagree with their ADL.` : `All ${results.length} providers agree with their ADL.`);
  process.exitCode = failed || results.length === 0 ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
