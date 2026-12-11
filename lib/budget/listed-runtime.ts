import "server-only";

/**
 * Server only. The app's wiring of the independent-provider directory
 * (`./listed-providers`, #1373): the listings come from the app's database,
 * the agent records from the Budget network's RPC. Routes that read the
 * Budget directory await `ensureListedProviders()` first; it does nothing
 * unless `BUDGET_LISTED_PROVIDERS=devnet` on a devnet build.
 */

import { readPublicListings } from "@/lib/listings/listing-store";
import { listedProvidersOn, refreshListedProviders } from "./listed-providers";
import { BUDGET_NETWORK, BUDGET_PROGRAM_ID, budgetConnection } from "./runtime";

const CHAIN_READ_TIMEOUT_MS = 4_000;

export async function ensureListedProviders(): Promise<void> {
  if (!listedProvidersOn(process.env)) return;
  await refreshListedProviders({
    network: BUDGET_NETWORK,
    programId: BUDGET_PROGRAM_ID,
    judge: process.env.BUDGET_DEFAULT_JUDGE?.trim() || null,
    listings: async () => {
      const read = await readPublicListings("solana-devnet");
      return read.ok ? read.listings : undefined;
    },
    // A chain read that hangs must not hold up a paid call: after a few seconds the old list stands.
    accounts: async (addresses) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), CHAIN_READ_TIMEOUT_MS);
      });
      try {
        const found = await Promise.race([budgetConnection().getMultipleAccountsInfo(addresses, "confirmed"), late]);
        return found.map((a) => (a ? { owner: a.owner, data: a.data } : null));
      } finally {
        clearTimeout(timer);
      }
    },
  });
}
