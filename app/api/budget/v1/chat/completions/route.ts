import { parseBudgetKey, relayBudgetCall, RELAY_MAX_BODY_BYTES } from "@/lib/budget/relay";
import { ensureListedProviders } from "@/lib/budget/listed-runtime";
import { appRelayDeps } from "@/lib/budget/relay-runtime";
import { BUDGET_NETWORK, budgetGate, budgetStore } from "@/lib/budget/runtime";
import { judgeStore } from "@/lib/budget/judge/store";
import { rateLimited, tryError } from "@/lib/try/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * The agent's end of a Budget: an OpenAI-style chat completion paid from the
 * Budget its key names (`Authorization: Bearer <Budget key>`). `model` picks
 * one of the providers the payer named. See `lib/budget/relay.ts`.
 */
export async function POST(request: Request) {
  const limited = rateLimited(request, "call");
  if (limited) return limited;
  const gated = await budgetGate(request, "chat", { key: parseBudgetKey(request.headers.get("authorization"))?.id });
  if (gated) return gated;
  const store = budgetStore();
  if (!store) return tryError(503, "custody_not_configured", "Budgets are not switched on for this server yet.");
  let bodyText: string;
  try {
    bodyText = await request.text();
  } catch {
    return tryError(400, "invalid_request", "Send a JSON body.");
  }
  if (Buffer.byteLength(bodyText, "utf8") > RELAY_MAX_BODY_BYTES) return tryError(413, "invalid_request", "The request body is too large.");
  // The receipts the relay saw go to the judge's tables of this network. On mainnet
  // the judge weighs disputes by them, so no call is relayed without a place to keep them.
  const receipts = judgeStore(process.env, BUDGET_NETWORK);
  if (!receipts && BUDGET_NETWORK === "solana-mainnet-beta") {
    console.error(JSON.stringify({ source: "budget-relay", event: "judge_store_not_configured", network: BUDGET_NETWORK }));
    return tryError(503, "judge_store_not_configured", "Budget calls are paused on this server while its receipt store is set up. Nothing was signed or spent.");
  }
  await ensureListedProviders();
  const result = await relayBudgetCall(
    { key: request.headers.get("authorization"), bodyText, caller: `relay:${request.headers.get("user-agent")?.slice(0, 80) ?? "agent"}` },
    appRelayDeps(new URL(request.url).origin, store, receipts),
  );
  return new Response(result.bodyText, { status: result.status, headers: result.headers });
}
