import "server-only";

/**
 * Server only. The app's wiring of the Budget relay (`./relay`): how it calls
 * a provider, reads a slice on chain, and reaches the signer. Shared by the
 * agent endpoint (`/api/budget/v1/chat/completions`) and the chat-app
 * connector (`/api/mcp`, #1378), so both spend through the same checks.
 */

import { PublicKey } from "@solana/web3.js";
import { decodeReservation, reservationAddress } from "@redditech/x402-solana/budget";
import { BUDGET_PAYMENT_HEADER, BUDGET_RESERVE_HEADER, BUDGET_SIGNATURE_HEADER } from "@/lib/sandbox/budget-desk";
import { handleSandboxChatCompletion } from "@/lib/sandbox/gateway";
import { sandboxGatewayDeps } from "@/lib/sandbox/runtime";
import type { JudgeStore } from "./judge/store";
import type { BudgetProvider } from "./providers";
import { PROVIDER_MAX_ANSWER_BYTES, type ProviderAnswer, type RelayDeps } from "./relay";
import { BUDGET_PROGRAM_ID, budgetConnection } from "./runtime";
import { approveViaSigner, signCallViaSigner } from "./signer-client";
import type { BudgetCustodyStore } from "./store";

/** The relay's dependencies on this app. `receipts` is the judge store of this network, when there is one. */
export function appRelayDeps(origin: string, store: BudgetCustodyStore, receipts: JudgeStore | undefined): RelayDeps {
  return {
    store,
    programId: BUDGET_PROGRAM_ID,
    callProvider: (provider, text, headers, timeoutMs) => callProvider(provider, text, headers, origin, timeoutMs),
    reservedOnChain: async (budget, createdSlot, payee) => {
      const account = await budgetConnection().getAccountInfo(reservationAddress(new PublicKey(budget), new PublicKey(payee), BUDGET_PROGRAM_ID), "confirmed");
      if (!account || !account.owner.equals(BUDGET_PROGRAM_ID)) return BigInt(0);
      const slice = decodeReservation(account.data);
      return slice.budgetCreatedSlot === createdSlot ? slice.reserved : BigInt(0);
    },
    signCall: (input) => signCallViaSigner(input),
    approve: (input) => approveViaSigner(input, { programId: BUDGET_PROGRAM_ID }),
    blockhash: async () => (await budgetConnection().getLatestBlockhash("confirmed")).blockhash,
    ...(receipts ? { saveReceipt: ({ budget, createdSlot, payee, receipt }) => receipts.addReceipt({ budget, createdSlot, payee }, "relay", receipt) } : {}),
  };
}

async function callProvider(provider: BudgetProvider, bodyText: string, headers: Record<string, string>, origin: string, timeoutMs: number): Promise<ProviderAnswer> {
  if (provider.endpoint.kind === "sandbox") {
    const answer = await handleSandboxChatCompletion(
      {
        body: JSON.parse(bodyText),
        rawBody: bodyText,
        origin,
        budget: { budget: headers[BUDGET_PAYMENT_HEADER], signature: headers[BUDGET_SIGNATURE_HEADER], reserve: headers[BUDGET_RESERVE_HEADER] ?? null },
      },
      sandboxGatewayDeps(),
    );
    return { status: answer.status, headers: answer.headers, bodyText: answer.bodyText };
  }
  const response = await fetch(provider.endpoint.url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: bodyText,
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const out: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    out[name] = value;
  });
  return { status: response.status, headers: out, bodyText: await readCapped(response) };
}

/** The answer's text, read no further than the relay passes on (one byte over, so the relay can tell). */
async function readCapped(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size <= PROVIDER_MAX_ANSWER_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
  }
  if (size > PROVIDER_MAX_ANSWER_BYTES) await reader.cancel().catch(() => undefined);
  return Buffer.concat(chunks).toString("utf8");
}
