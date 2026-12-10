import { PublicKey } from "@solana/web3.js";
import { budgetQrEnabled, findBudgetQr } from "@/lib/budget/qr";
import { BUDGET_NETWORK, BUDGET_PROGRAM_ID, budgetConnection, budgetGate } from "@/lib/budget/runtime";
import { rateLimited, readJsonBody, secretOrResponse, tryError, tryJson } from "@/lib/try/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * "Pay with your phone" (#1375), step 3: the page polls until the wallet's
 * open has landed, then activates the record it names, as the connect-wallet
 * path does.
 */
export async function POST(request: Request) {
  if (!budgetQrEnabled(BUDGET_NETWORK)) return tryError(404, "qr_off", "Paying with a phone QR is not switched on here.");
  const limited = rateLimited(request, "call");
  if (limited) return limited;
  const body = await readJsonBody(request);
  if (!body || typeof body.ticket !== "string") return tryError(400, "invalid_request", "Send JSON with the QR's ticket.");
  const gated = await budgetGate(request, "read");
  if (gated) return gated;
  const secret = secretOrResponse();
  if (!secret.ok) return secret.response;
  try {
    const connection = budgetConnection();
    const found = await findBudgetQr({
      token: body.ticket,
      programId: BUDGET_PROGRAM_ID,
      secret: secret.secret,
      chain: {
        getSignaturesForAddress: (address: PublicKey, options: { limit: number }, commitment: "confirmed") => connection.getSignaturesForAddress(address, options, commitment),
        async feePayerOf(signature: string) {
          const tx = await connection.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
          return tx?.transaction.message.staticAccountKeys[0]?.toBase58() ?? null;
        },
      },
    });
    if (!found.ok) return tryError(found.status, found.code, found.message);
    return tryJson(found);
  } catch {
    return tryError(503, "chain_unavailable", "The chain could not be read. The page keeps checking.");
  }
}
