import { budgetQrEnabled, buildBudgetQrTransaction } from "@/lib/budget/qr";
import { ensureListedProviders } from "@/lib/budget/listed-runtime";
import { openBudgetRoom } from "@/lib/budget/open-limits";
import { BUDGET_NETWORK, BUDGET_PROGRAM_ID, budgetChain, budgetCounter, budgetCustodyDeps, budgetGate, chainUnavailableMessage } from "@/lib/budget/runtime";
import { rateLimited, readJsonBody, secretOrResponse, SOLANA_PAY_CORS, tryError, tryJson } from "@/lib/try/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * "Pay with your phone" (#1375), step 2: the Solana Pay transaction request.
 * GET names the merchant; POST with `{ account }` answers the Budget's open
 * transaction for that wallet. The first wallet to ask claims the QR.
 */
export async function GET(request: Request) {
  if (!budgetQrEnabled(BUDGET_NETWORK)) return tryError(404, "qr_off", "Paying with a phone QR is not switched on here.", SOLANA_PAY_CORS);
  const origin = new URL(request.url).origin;
  return tryJson({ label: "Reddi Agent Protocol", icon: `${origin}/branding/reddiagent-x-profile-180.png` }, 200, SOLANA_PAY_CORS);
}

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: SOLANA_PAY_CORS });
}

export async function POST(request: Request) {
  if (!budgetQrEnabled(BUDGET_NETWORK)) return tryError(404, "qr_off", "Paying with a phone QR is not switched on here.", SOLANA_PAY_CORS);
  const limited = rateLimited(request, "start", SOLANA_PAY_CORS);
  if (limited) return limited;
  const body = await readJsonBody(request);
  if (!body || typeof body.account !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(body.account)) return tryError(400, "invalid_request", "Send JSON with the wallet's account.", SOLANA_PAY_CORS);
  const deps = budgetCustodyDeps();
  if (!deps) return tryError(503, "custody_not_configured", "Budgets are not switched on for this server yet.", SOLANA_PAY_CORS);
  const secret = secretOrResponse(SOLANA_PAY_CORS);
  if (!secret.ok) return secret.response;
  try {
    const chain = budgetChain();
    const gated = await budgetGate(request, "start", { chain, payer: body.account, headers: SOLANA_PAY_CORS });
    if (gated) return gated;
    const full = await openBudgetRoom({ store: deps.store, network: BUDGET_NETWORK, payer: body.account });
    if (full) return tryError(full.status, full.code, full.message, SOLANA_PAY_CORS);
    await ensureListedProviders();
    const built = await buildBudgetQrTransaction(
      { token: new URL(request.url).searchParams.get("t"), account: body.account, programId: BUDGET_PROGRAM_ID, secret: secret.secret, blockhash: () => chain.latestBlockhash(), counter: budgetCounter() },
      deps,
    );
    if (!built.ok) return tryError(built.status, built.code, built.message, SOLANA_PAY_CORS);
    return tryJson({ transaction: built.transaction, message: built.message }, 200, SOLANA_PAY_CORS);
  } catch {
    return tryError(503, "chain_unavailable", chainUnavailableMessage(), SOLANA_PAY_CORS);
  }
}
