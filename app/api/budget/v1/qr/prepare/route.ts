import { budgetQrEnabled, prepareBudgetQr } from "@/lib/budget/qr";
import { ensureListedProviders } from "@/lib/budget/listed-runtime";
import { openBudgetRoom } from "@/lib/budget/open-limits";
import { BUDGET_NETWORK, BUDGET_PROGRAM_ID, budgetChain, budgetCustodyDeps, budgetGate, budgetJudgeNotReady, budgetStore } from "@/lib/budget/runtime";
import { rateLimited, readJsonBody, secretOrResponse, tryError, tryJson } from "@/lib/try/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * "Pay with your phone" (#1375), step 1: checks the terms and answers with
 * the Solana Pay link for the QR and the agent secret, for this page only.
 * Nothing is stored until a wallet scans.
 */
export async function POST(request: Request) {
  if (!budgetQrEnabled(BUDGET_NETWORK)) return tryError(404, "qr_off", "Paying with a phone QR is not switched on here.");
  const limited = rateLimited(request, "start");
  if (limited) return limited;
  const body = await readJsonBody(request);
  if (!body) return tryError(400, "invalid_request", "Send JSON with token, total, providerIds and email.");
  const gated = await budgetGate(request, "prepare");
  if (gated) return gated;
  const store = budgetStore();
  if (!store) return tryError(503, "custody_not_configured", "Budgets are not switched on for this server yet.");
  // The total ceiling only: the payer is not known until the scan.
  const full = await openBudgetRoom({ store, network: BUDGET_NETWORK, payer: "" });
  if (full) return tryError(full.status, full.code, full.message);
  const secret = secretOrResponse();
  if (!secret.ok) return secret.response;
  await ensureListedProviders();
  const prepared = prepareBudgetQr({ body, programId: BUDGET_PROGRAM_ID, secret: secret.secret, origin: new URL(request.url).origin });
  if (!prepared.ok) return tryError(prepared.status, prepared.code, prepared.message);
  const judged = body.judged !== false;
  const deps = budgetCustodyDeps();
  const judgeNotReady = judged && deps ? await budgetJudgeNotReady(budgetChain(), deps) : undefined;
  if (judgeNotReady) return judgeNotReady;
  return tryJson({ ticket: prepared.ticket, agentSecret: prepared.agentSecret, solanaPayUrl: prepared.solanaPayUrl, expiresAt: prepared.expiresAt });
}
