/**
 * Client safe. The one place a Budget's cluster is chosen (#1204, audit 1079ce8
 * S2-claude-15 item 1): the network, the escrow program, the USDC mint, the
 * launch caps and the tokens a Budget may hold, per network, picked by the
 * build's network profile (`lib/config/network`). Nothing here reads a
 * runtime override: a mainnet build cannot be pointed at devnet constants, or
 * the other way round.
 *
 * The program id is the same on both clusters, so the RPC's genesis hash is
 * what tells them apart; the server checks it before serving a Budget route
 * (`./cluster-gate`).
 */

import { PublicKey } from "@solana/web3.js";
import devnetProfile from "@/config/networks/devnet.json";
import mainnetProfile from "@/config/networks/mainnet.json";
import { resolveNetworkProfileName } from "@/lib/config/network";
import { resolveNetworkProfileNameFromEnv } from "@/lib/config/network-profile-name";

export type BudgetNetwork = "solana-devnet" | "solana-mainnet-beta";
/**
 * Classic SPL tokens only (and SOL). A Token-2022 mint such as PYUSD or USDG
 * needs the program's finish to take the mint writable and the page's
 * `buildBudgetAction` to derive Token-2022 accounts first: both wait for the
 * post-V1 program release (#1303 item 3).
 */
export type BudgetTokenName = "SOL" | "USDC" | "AUDD";
/** Every token name, in the order the page lists them. */
export const BUDGET_TOKEN_NAMES: readonly BudgetTokenName[] = ["SOL", "USDC", "AUDD"];

/** The cluster this build serves Budgets on. Local profiles resolve to devnet, and the genesis check then refuses them. */
export function budgetNetwork(env?: Record<string, string | undefined>): BudgetNetwork {
  const profile = env ? resolveNetworkProfileNameFromEnv(env) : resolveNetworkProfileName();
  return profile === "mainnet" ? "solana-mainnet-beta" : "solana-devnet";
}

/** The escrow program from the committed network profile of that cluster. */
export function budgetProgramIdFor(network: BudgetNetwork): PublicKey {
  return new PublicKey(network === "solana-mainnet-beta" ? mainnetProfile.programs.escrowProgramId : devnetProfile.programs.escrowProgramId);
}

/** True once the committed mainnet profile records a deployment (runbook section 6). */
export function mainnetDeploymentRecorded(): boolean {
  return (mainnetProfile.programs as { mainnetDeploymentStatusNote?: string }).mainnetDeploymentStatusNote === "deployed";
}

/** Circle's USDC on each cluster: the one the program allowlists (`USDC_DEVNET_MINT` and the mainnet mint in the program's consts). */
export const BUDGET_USDC_MINT: Record<BudgetNetwork, PublicKey> = {
  "solana-devnet": new PublicKey("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU"),
  "solana-mainnet-beta": new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"),
};

/**
 * AUDD on mainnet (Novatti's, the mint the program allowlists as
 * `AUDD_MAINNET_MINT`; classic SPL token, 6 decimals). Devnet has no AUDD
 * mint, so devnet Budgets never hold it.
 */
export const BUDGET_AUDD_MINT: Partial<Record<BudgetNetwork, PublicKey>> = {
  "solana-mainnet-beta": new PublicKey("AUDDttiEpCydTm7joUMbYddm72jAWXZnCpPZtDoxqBSw"),
};

/** The mint of a token on a network: null for SOL, undefined where the network has none. */
export function budgetMintFor(network: BudgetNetwork, token: BudgetTokenName): PublicKey | null | undefined {
  if (token === "SOL") return null;
  return token === "USDC" ? BUDGET_USDC_MINT[network] : BUDGET_AUDD_MINT[network];
}

/** Which token a Budget's mint is (null: SOL), or undefined for a mint no Budget on this network may hold. */
export function budgetTokenForMint(network: BudgetNetwork, mint: PublicKey | string | null | undefined): BudgetTokenName | undefined {
  if (mint === null || mint === undefined) return "SOL";
  const text = typeof mint === "string" ? mint : mint.toBase58();
  return BUDGET_TOKEN_NAMES.find((t) => t !== "SOL" && budgetMintFor(network, t)?.toBase58() === text);
}

/**
 * The launch caps on mainnet, per Budget (Nissan, 1 Dec 2026): at most 1 SOL,
 * 100 USDC or 150 AUDD, and at least 0.01 SOL, 1 USDC or 1.5 AUDD, so Budget
 * churn is not free. Each provider's share is at most half a Budget everywhere
 * (`./page`). Devnet keeps the program's own ceilings.
 */
export const MAINNET_BUDGET_CAPS: Record<BudgetTokenName, { min: bigint; max: bigint }> = {
  SOL: { min: BigInt(10_000_000), max: BigInt(1_000_000_000) },
  USDC: { min: BigInt(1_000_000), max: BigInt(100_000_000) },
  AUDD: { min: BigInt(1_500_000), max: BigInt(150_000_000) },
};

/**
 * The tokens a Budget may ever hold on each network. Mainnet's list is the
 * most it can offer; each one is also switched on by `BUDGET_MAINNET_TOKENS`
 * (`budgetTokensOn`), so USDC can open alone. The provider kit takes SOL
 * Budgets (a SOL provider is paid from Budgets only, to its wallet), which is
 * what audit delta L-1297-01 waited for; a mainnet SOL Budget still needs a
 * SOL provider listed in `BUDGET_USDC_PROVIDERS` before anyone can spend it.
 */
export const BUDGET_NETWORK_TOKENS: Record<BudgetNetwork, readonly BudgetTokenName[]> = {
  "solana-devnet": ["SOL", "USDC"],
  "solana-mainnet-beta": ["USDC", "AUDD", "SOL"],
};

/**
 * The tokens Budgets may hold now. Devnet: all of its tokens. Mainnet: those
 * named in `BUDGET_MAINNET_TOKENS` (comma separated, such as "USDC,AUDD,SOL"),
 * USDC alone when it is unset. A value with any name that is not a mainnet
 * token is refused as a whole and leaves USDC alone, so a typo never opens a
 * token nobody chose.
 */
export function budgetTokensOn(network: BudgetNetwork, env: Record<string, string | undefined> = process.env): readonly BudgetTokenName[] {
  const possible = BUDGET_NETWORK_TOKENS[network];
  if (network !== "solana-mainnet-beta") return possible;
  const raw = env.BUDGET_MAINNET_TOKENS?.trim();
  if (!raw) return ["USDC"];
  const names = raw.split(",").map((x) => x.trim().toUpperCase()).filter(Boolean);
  if (names.length === 0 || names.some((n) => !possible.includes(n as BudgetTokenName))) return ["USDC"];
  return possible.filter((t) => names.includes(t));
}

/** How the page names the cluster. */
export const BUDGET_NETWORK_LABEL: Record<BudgetNetwork, string> = {
  "solana-devnet": "Solana devnet",
  "solana-mainnet-beta": "Solana mainnet",
};
