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
import { fetchOutbound } from "@/lib/http/outbound";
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
  if (provider.source === "listing") return callListedProvider(provider.endpoint.url, bodyText, headers, timeoutMs);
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

/**
 * Calls an independent provider's address (#1373), which a stranger typed into a listing: resolved and
 * checked first, connected only to the checked addresses, never redirected (`lib/http/outbound.ts`).
 * A refused address throws `OutboundRefusedError` before anything is sent; a redirect is never followed and throws too.
 */
async function callListedProvider(url: string, bodyText: string, headers: Record<string, string>, timeoutMs: number): Promise<ProviderAnswer> {
  const response = await fetchOutbound(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: bodyText,
    cache: "no-store",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    // The call reached the provider, so this is not a refused address: the relay reports the charge as unknown.
    throw new Error("The provider answered with a redirect, which the relay does not follow.");
  }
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
