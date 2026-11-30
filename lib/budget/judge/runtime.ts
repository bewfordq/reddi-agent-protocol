/**
 * Server only. The RAP judge project's wiring (`apps/budget-judge`): its
 * network, program, RPC, store, key and operator email, all from its own
 * environment, never from a request.
 *
 * One judge serves one network, with its own key and Vercel project:
 * `BUDGET_JUDGE_NETWORK` is `solana-devnet` (the default) or
 * `solana-mainnet-beta`. A mainnet judge rules for the program of the mainnet
 * release record and nothing else, and refuses to run on settings that belong
 * to devnet or to another project (`judgeProblems`).
 *
 * `BUDGET_JUDGE_APP_URL` is the origin of the app that lists this network's
 * providers (https, no path). With it the judge holds receipts to the
 * provider's listed price (rule version 2); without it no price is checked.
 */

import { Connection, PublicKey } from "@solana/web3.js";
import devnetProfile from "@/config/networks/devnet.json";
import mainnetRelease from "@/config/releases/v1-mainnet-83045ee.json";
import { defaultAlertSender } from "@/lib/budget/alerts";
import { judgeChainFor } from "./chain";
import { readJudgeAddress, readJudgeSigner } from "./kms";
import { judgeAppOrigin, priceSourceFromApp } from "./price";
import type { JudgeNetwork } from "./receipts";
import type { JudgeContext } from "./service";
import { MAINNET_JUDGE_ROLE, judgeStore } from "./store";
import { tokenRole } from "../store";

const DEFAULT_DEVNET_RPC = "https://api.devnet.solana.com";

export function judgeNetwork(env: Record<string, string | undefined>): JudgeNetwork | undefined {
  const value = env.BUDGET_JUDGE_NETWORK?.trim() || "solana-devnet";
  return value === "solana-devnet" || value === "solana-mainnet-beta" ? value : undefined;
}

/** Devnet's program is the devnet profile's unless set; mainnet's is always the release record's (`config/releases`), as the signer's is. */
function programFor(network: JudgeNetwork | undefined, env: Record<string, string | undefined>): PublicKey | undefined {
  if (!network) return undefined;
  const configured = env.BUDGET_JUDGE_PROGRAM_ID?.trim();
  try {
    if (network === "solana-devnet") return new PublicKey(configured || devnetProfile.programs.escrowProgramId);
    return new PublicKey(mainnetRelease.programId);
  } catch {
    return undefined;
  }
}

/** The devnet RAP judge's address (docs/BUDGET-JUDGE.md): never a mainnet judge's. */
export const DEVNET_JUDGE_ADDRESS = "9Zv4HWNRt5WzSjBkbmJnGPtAT7vrcG8NxTzcd2iGF576";

function httpsUrl(value: string | undefined): string | undefined {
  try {
    const url = new URL(value?.trim() ?? "");
    return url.protocol === "https:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Why this deployment must not judge, by setting name (never a value). Empty
 * when it may. The mainnet rules (security round at 934d6d0, S6-03): its own
 * database role and no other project's, its own https RPC, the program of the
 * release record, and a key that is not the devnet judge's.
 */
export function judgeProblems(env: Record<string, string | undefined>): string[] {
  const network = judgeNetwork(env);
  if (!network) return ["BUDGET_JUDGE_NETWORK is not solana-devnet or solana-mainnet-beta"];
  if (network !== "solana-mainnet-beta") return [];
  const problems: string[] = [];
  const token = env.BUDGET_JUDGE_ROLE_TOKEN?.trim();
  if (!token || tokenRole(token) !== MAINNET_JUDGE_ROLE) problems.push(`BUDGET_JUDGE_ROLE_TOKEN must be the ${MAINNET_JUDGE_ROLE} token`);
  if (env.BUDGET_CUSTODY_ROLE_TOKEN?.trim()) problems.push("BUDGET_CUSTODY_ROLE_TOKEN must not be set on the judge: it is the app's or the signer's database role");
  if (env.SUPABASE_SERVICE_ROLE_KEY?.trim()) problems.push("SUPABASE_SERVICE_ROLE_KEY must not be set on a mainnet judge");
  if (!httpsUrl(env.BUDGET_JUDGE_RPC_URL)) problems.push("BUDGET_JUDGE_RPC_URL must be this judge's own https mainnet RPC");
  const program = env.BUDGET_JUDGE_PROGRAM_ID?.trim();
  if (program && program !== mainnetRelease.programId) problems.push("BUDGET_JUDGE_PROGRAM_ID is not the program of the mainnet release record");
  if (env.BUDGET_JUDGE_ADDRESS?.trim() === DEVNET_JUDGE_ADDRESS) problems.push("BUDGET_JUDGE_ADDRESS is the devnet judge's key");
  return problems;
}

let context: JudgeContext | undefined;

export function judgeContext(env: Record<string, string | undefined> = process.env): JudgeContext {
  if (context) return context;
  const network = judgeNetwork(env);
  const problems = judgeProblems(env);
  const refused = problems.length > 0;
  const programId = programFor(network, env);
  const rpc = env.BUDGET_JUDGE_RPC_URL?.trim() || (network === "solana-devnet" ? DEFAULT_DEVNET_RPC : undefined);
  // A refused judge reads no chain, opens no store and holds no signer: no route can rule or keep evidence.
  const chain = !refused && programId && rpc ? judgeChainFor(new Connection(rpc, "confirmed"), programId) : undefined;
  const sender = defaultAlertSender(env);
  const opsEmail = env.BUDGET_OPS_EMAIL?.trim();
  const appOrigin = judgeAppOrigin(env);
  context = {
    ...(network && appOrigin ? { priceFor: priceSourceFromApp(appOrigin, network) } : {}),
    network,
    programId,
    chain,
    store: network && !refused ? judgeStore(env, network) : undefined,
    signer: refused ? undefined : readJudgeSigner(env),
    address: readJudgeAddress(env),
    problems,
    env,
    async notify(subject, text) {
      if (!opsEmail) return false;
      return (await sender.email(opsEmail, `[RAP judge] ${subject}`, text)) === "sent";
    },
  };
  return context;
}
