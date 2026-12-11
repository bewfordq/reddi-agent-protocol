/**
 * This provider's Agent Definition Language (ADL v0.3) document, made from
 * its config. The listing the app shows and the document the provider serves
 * at /.well-known/adl.yaml come from the same config, so they cannot say
 * different things, and the app refuses a listing whose ADL does not pass
 * Level 3 or does not match it.
 */
import { ADL_V03_LAUNCH_RATE, ADL_V03_PROTOCOL_FEE_BPS, buildProviderAdl, checkAdlConformance, formatAdlDocument, type AdlBudgetTerms, type AdlConformanceReport, type AdlDocument } from "@redditech/agent-protocol/adl";
import { baseUnitsToDecimal, directPaymentCurrency, inputTokenBound, LAUNCH_PROTOCOL_FEE_BPS, LAUNCH_RATE_ENDS_AT_MS, PROTOCOL_FEE_BPS, tokenCostBaseUnits } from "@redditech/x402-solana";
import { AGENT_REGISTRATION_PATH, buildAgentRegistrationFile, withAdlAgentRegistration, type AgentRegistrationFile } from "@redditech/agent-protocol/solana-agent-registry";
import { MAX_BODY_BYTES, type ProviderConfig } from "./config.js";

/** Where the provider serves its ADL document. */
export const ADL_PATH = "/.well-known/adl.yaml";

// The ADL fee rules and the payment library must name the same rates.
if (ADL_V03_PROTOCOL_FEE_BPS !== PROTOCOL_FEE_BPS || ADL_V03_LAUNCH_RATE.bps !== LAUNCH_PROTOCOL_FEE_BPS || Date.parse(ADL_V03_LAUNCH_RATE.endsAt) !== LAUNCH_RATE_ENDS_AT_MS) {
  throw new Error("The ADL protocol fee and @redditech/x402-solana disagree; update both packages together.");
}

/**
 * The most one call can cost: every input token a request body can hold (at
 * most one a UTF-8 byte, the bound the minimum lock uses, plus its system prompt) and
 * the full output limit, plus the input a web-searching provider counts for
 * its searches' results, at the listed price. A buyer never needs to
 * authorise more for a single call.
 */
export function maxPerCall(config: ProviderConfig): string {
  const { terms } = config;
  const inputTokens = MAX_BODY_BYTES + (config.systemPrompt ? inputTokenBound([{ content: config.systemPrompt }]) : 0)
    + (config.upstream.webSearch ? config.upstream.webSearch.maxUses * config.upstream.webSearch.inputTokensPerSearch : 0);
  const units = tokenCostBaseUnits(terms.price, { inputTokens, outputTokens: terms.maxOutputTokens });
  return baseUnitsToDecimal(units, directPaymentCurrency(terms.price.currency)!.decimals);
}

/**
 * The provider's pooled Budget terms as its ADL states them, or undefined when
 * it takes no Budgets: the judges it accepts (none listed: Budgets with no
 * judge only) and the least slice it reserves.
 */
export function budgetTerms(config: ProviderConfig): AdlBudgetTerms | undefined {
  if (!config.budgets.enabled) return undefined;
  return {
    acceptedJudges: config.budgets.acceptedJudges.map((j) => j.toBase58()),
    minReservation: baseUnitsToDecimal(config.budgets.minReservationBaseUnits, directPaymentCurrency(config.terms.price.currency)!.decimals),
  };
}

/** The provider's ADL v0.3 document. It names the provider's Solana Agent Registry asset, when one is set. */
export function providerAdl(config: ProviderConfig): AdlDocument {
  const document = baseProviderAdl(config);
  const asset = config.solanaAgentRegistry.asset;
  return asset ? withAdlAgentRegistration(document, config.network, asset) : document;
}

function baseProviderAdl(config: ProviderConfig): AdlDocument {
  const { terms } = config;
  const budget = budgetTerms(config);
  return buildProviderAdl({
    name: config.name,
    ...(config.description ? { description: config.description } : {}),
    model: config.model,
    network: config.network,
    currency: terms.price.currency,
    // SOL has no mint.
    ...(terms.mint ? { mint: terms.mint.toBase58() } : {}),
    payTo: config.wallet,
    price: { per: "token", inputPerMillion: terms.price.inputPerMillion, outputPerMillion: terms.price.outputPerMillion, maxPerCall: maxPerCall(config), ...(config.outputUnit ? { outputUnit: config.outputUnit } : {}) },
    endpointUrl: config.publicUrl,
    ...(budget ? { budget } : {}),
    ...(config.decision ? { decision: { answerSchema: config.decision.answerSchema, ...(config.decision.typicalLatencyMs !== undefined ? { latencyBudget: `${config.decision.typicalLatencyMs}ms` } : {}) } } : {}),
  });
}

/** The document as YAML, with its Level 3 check. */
export function providerAdlText(config: ProviderConfig): { text: string; report: AdlConformanceReport } {
  const document = providerAdl(config);
  return { text: formatAdlDocument(document), report: checkAdlConformance(document, { requestedLevel: 3 }) };
}

export { AGENT_REGISTRATION_PATH };

/** The provider's page in the app. */
export function providerListingUrl(config: ProviderConfig): string {
  return `${config.appUrl}/agents/${config.wallet}`;
}

/** Where this provider's registration file is served: the URI its Solana Agent Registry asset points at. */
export function agentRegistrationUrl(config: ProviderConfig): string {
  return `${config.publicUrl}${AGENT_REGISTRATION_PATH}`;
}

/**
 * The Solana Agent Registry (ERC-8004 registration-v1) file for this provider,
 * made from the same ADL it serves. Refused for a provider that is not live or
 * has no https public URL.
 */
export function providerAgentRegistration(config: ProviderConfig): { ok: true; file: AgentRegistrationFile } | { ok: false; problems: string[] } {
  return buildAgentRegistrationFile(providerAdl(config), {
    adlUrl: `${config.publicUrl}${ADL_PATH}`,
    listingUrl: providerListingUrl(config),
    displayName: config.name,
    ...(config.solanaAgentRegistry.image ? { image: config.solanaAgentRegistry.image } : {}),
  });
}
