// Finding the team: the app's public listings on devnet, filtered by the task type each role needs, then
// each pick's ADL document (what it declares: wallet, token, price, model, Budget terms), checked against
// the listing, and its own price offer (the 402 its paid endpoint answers with), checked against both.
import { providerTermsFromAdl } from "@redditech/agent-protocol/adl";
import { ROLES, ROLE_NAMES } from "./plan.mjs";

export const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
export const DEVNET_USDC = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";

/** Listed devnet providers per role, healthy first. */
export async function listCandidates(appUrl, fetchImpl = fetch) {
  const response = await fetchImpl(`${appUrl.replace(/\/+$/, "")}/api/listings`, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`the app's listings answered ${response.status}`);
  const body = await response.json();
  if (body?.network !== "solana-devnet" || !Array.isArray(body.listings)) throw new Error("the app did not return devnet listings");
  return candidatesFrom(body.listings);
}

export function candidatesFrom(listings) {
  const out = {};
  for (const role of ROLE_NAMES) {
    out[role] = listings
      .filter((l) => l?.status === "listed" && l.priceMint === DEVNET_USDC && typeof l.endpointUrl === "string" && l.endpointUrl.startsWith("https://"))
      .filter((l) => Array.isArray(l.capabilities?.taskTypes) && l.capabilities.taskTypes.includes(ROLES[role].taskType))
      .sort((a, b) => Number(b.healthStatus === "pass") - Number(a.healthStatus === "pass") || Number(BigInt(a.priceOutputPerMillionBaseUnits) - BigInt(b.priceOutputPerMillionBaseUnits)));
    if (!out[role].length) throw new Error(`no listed devnet provider does ${ROLES[role].taskType}`);
  }
  return out;
}

/** The provider's Budget offer, from the 402 to an unpaid call; refuses one that does not match its listing. */
export async function readOffer(listing, judge, fetchImpl = fetch) {
  const response = await fetchImpl(`${listing.endpointUrl.replace(/\/+$/, "")}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: '{"action":"status","task":"t_0000000000000000"}' }], max_tokens: 1 }),
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status !== 402) throw new Error(`${listing.displayName} answered ${response.status} to an unpaid call, not a price`);
  const quote = await response.json();
  return checkOffer(listing, quote, judge);
}

export function checkOffer(listing, quote, judge) {
  const offer = quote?.budget;
  const name = listing.displayName;
  if (offer?.scheme !== "budget") throw new Error(`${name} takes no Budgets`);
  if (offer.network !== DEVNET_GENESIS) throw new Error(`${name} is not on devnet`);
  if (offer.mint !== DEVNET_USDC) throw new Error(`${name} is not priced in devnet USDC`);
  if (offer.payee !== listing.wallet) throw new Error(`${name}'s offer pays ${offer.payee}, not its listed wallet`);
  if (!Array.isArray(offer.acceptedJudges) || !offer.acceptedJudges.includes(judge)) throw new Error(`${name} does not accept the RAP judge`);
  // The slices are planned from the listed price; the slice is also the most a provider can take.
  return { offer, outputPerMillion: BigInt(listing.priceOutputPerMillionBaseUnits) };
}

/**
 * The provider's ADL v0.3 document as the app holds it, checked: it passes Level 3 and says what the
 * listing says. Returns its terms: the model its receipts must declare and, when it states them, its
 * Budget terms and what one output unit is.
 */
export async function readAdl(listing, appUrl, judge, fetchImpl = fetch) {
  const response = await fetchImpl(`${appUrl.replace(/\/+$/, "")}/api/listings/${listing.wallet}/adl?format=json`, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`${listing.displayName} has no ADL document on the app (${response.status})`);
  const body = await response.json();
  return checkAdl(listing, body?.adl, judge);
}

const units = (decimal) => {
  const [whole, fraction = ""] = String(decimal).split(".");
  if (!/^[0-9]+$/.test(whole) || !/^[0-9]*$/.test(fraction) || fraction.length > 6) return undefined;
  return BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, "0") || "0");
};

export function checkAdl(listing, adl, judge) {
  const name = listing.displayName;
  const read = providerTermsFromAdl(adl ?? {});
  if (!read.ok) throw new Error(`${name}'s ADL does not pass Level 3: ${read.problems.slice(0, 3).join("; ")}`);
  const t = read.terms;
  if (t.mode !== "live" || t.network !== "solana-devnet") throw new Error(`${name}'s ADL is not for live devnet payments`);
  if (t.payTo !== listing.wallet) throw new Error(`${name}'s ADL pays ${t.payTo}, not its listed wallet`);
  if (t.mint !== DEVNET_USDC) throw new Error(`${name}'s ADL is not priced in devnet USDC`);
  if (t.price.per !== "token" || units(t.price.outputPerMillion) !== BigInt(listing.priceOutputPerMillionBaseUnits)) throw new Error(`${name}'s ADL price is not its listed price`);
  // A provider that states Budget terms must accept the judge there too. One that states none yet (listed
  // before ADL carried them) is still held to its offer, which checkOffer reads.
  if (t.budget && !t.budget.acceptedJudges.includes(judge)) throw new Error(`${name}'s ADL does not accept the RAP judge`);
  return { declaredModel: t.declaredModel, budget: t.budget ?? null, outputUnit: t.price.outputUnit ?? null, maxPerCall: t.price.maxPerCall };
}
