/**
 * `rap-provider doctor`: a read-only preflight. It sends nothing and spends
 * nothing. Each line says what was checked and, when it failed, what to do.
 */
import { accessSync, constants, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { PublicKey } from "@solana/web3.js";
import { checkProviderCluster, checkTokenAccount, checkTreasuryReadiness, ESCROW_PROTOCOL_TREASURY, token2022MintPosture, treasuryTokenAccount } from "@redditech/x402-solana";
import type { ProviderChain } from "./chain.js";
import { isSolTerms, SOLANA_CLI_DEFAULT_KEY, type ProviderConfig } from "./config.js";
import type { ProviderKeyResult } from "./keys.js";
import { agentAddress, readAgentRecord } from "./registry.js";
import { ADL_PATH, maxPerCall, providerAdlText } from "./adl.js";

export type CheckStatus = "pass" | "warn" | "fail";
export interface DoctorCheck {
  name: string;
  status: CheckStatus;
  detail: string;
  /** What to do about a warning or failure. */
  fix?: string;
}

/** Enough for transaction fees, with room for the rent of a token account. */
export const WALLET_MIN_LAMPORTS = 10_000_000n;
/** The rent an empty system account must hold before it can take a transfer. */
const RENT_EXEMPT_EMPTY_LAMPORTS = 890_880n;
const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number }>;

export interface DoctorInput {
  config: ProviderConfig;
  chain: ProviderChain;
  key: ProviderKeyResult;
  fetchImpl?: FetchLike;
  /** Stands in for the network under the Anthropic client, for tests. */
  anthropicFetch?: typeof fetch;
  /** True when the directory can be written. Defaults to a real check. */
  canWrite?: (directory: string) => boolean;
}

const sol = (lamports: bigint) => `${(Number(lamports) / 1e9).toFixed(4)} SOL`;

function defaultCanWrite(directory: string): boolean {
  let current = resolve(directory);
  // The directory may not exist yet: the nearest existing parent must be writable.
  while (!existsSync(current) && dirname(current) !== current) current = dirname(current);
  try {
    accessSync(current, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export async function runDoctor(input: DoctorInput): Promise<{ ok: boolean; checks: DoctorCheck[] }> {
  const { config, chain } = input;
  const { terms } = config;
  const fetchImpl = input.fetchImpl ?? (fetch as unknown as FetchLike);
  const checks: DoctorCheck[] = [];
  const add = (check: DoctorCheck) => checks.push(check);
  const done = () => ({ ok: checks.every((c) => c.status !== "fail"), checks });

  add({ name: "Configuration", status: "pass", detail: `${config.name}: ${config.model}, ${terms.price.inputPerMillion} in / ${terms.price.outputPerMillion} out ${terms.price.currency} per million tokens, at most ${terms.maxOutputTokens} output tokens a call` });

  const adl = providerAdlText(config).report;
  add(
    adl.status === "pass"
      ? { name: "ADL", status: "pass", detail: `ADL v0.3 Level 3, served at ${ADL_PATH}; at most ${maxPerCall(config)} ${terms.price.currency} a call` }
      : { name: "ADL", status: "fail", detail: `the ADL document does not pass Level 3 (${adl.schemaDiagnostics.length} schema problems)`, fix: "Run rap-provider adl --json to see each problem." },
  );

  if (config.paused) {
    add({ name: "Payments", status: "warn", detail: `paused for ${terms.price.currency}: no new locks are taken`, fix: `Remove ${terms.price.currency} from pausedCurrencies (and RAP_PROVIDER_PAUSED_CURRENCIES) and restart to take payments again.` });
  }

  // Nothing else read from this endpoint means anything until it is the right cluster.
  const cluster = await checkProviderCluster(() => chain.readGenesisHash(), config.network, config.genesisHash);
  if (!cluster.ok) {
    add({
      name: "RPC endpoint",
      status: "fail",
      detail: cluster.reason === "wrong_cluster" ? `the endpoint is not ${config.network}` : "the endpoint could not be read",
      fix: cluster.reason === "wrong_cluster" ? `Point SOLANA_RPC_URL (or rpcUrl) at a ${config.network} endpoint.` : "Check SOLANA_RPC_URL (or rpcUrl) and your network connection.",
    });
    return done();
  }
  add({ name: "RPC endpoint", status: "pass", detail: `serves ${config.network}` });

  try {
    const program = await chain.readAccount(terms.programId);
    add(program?.executable
      ? { name: "Escrow program", status: "pass", detail: `deployed at ${terms.programId.toBase58()}` }
      : { name: "Escrow program", status: "fail", detail: `no program at ${terms.programId.toBase58()} on ${config.network}`, fix: "The V1 program may not be deployed on this network yet. Use solana-devnet until the mainnet release." });

    const wallet = await chain.readAccount(new PublicKey(config.wallet));
    const lamports = wallet?.lamports ?? 0n;
    add(lamports >= WALLET_MIN_LAMPORTS
      ? { name: "Wallet balance", status: "pass", detail: `${sol(lamports)} for fees` }
      : { name: "Wallet balance", status: "fail", detail: `${sol(lamports)} held, at least ${sol(WALLET_MIN_LAMPORTS)} needed for fees and account rent`, fix: config.network === "solana-devnet" ? `Fund ${config.wallet} at https://faucet.solana.com (devnet).` : `Send SOL to ${config.wallet}.` });

    if (isSolTerms(terms)) {
      // SOL is paid to the wallet itself, and the fee goes to the treasury's own account, which must already hold its rent.
      const treasury = await chain.readAccount(ESCROW_PROTOCOL_TREASURY);
      add((treasury?.lamports ?? 0n) >= RENT_EXEMPT_EMPTY_LAMPORTS
        ? { name: "Protocol treasury", status: "pass", detail: "ready to receive the protocol fee in SOL" }
        : { name: "Protocol treasury", status: "fail", detail: "the protocol treasury holds too little SOL to receive a small fee", fix: "Report it to the Reddi Agent Protocol team." });
    } else {
      const token = terms;
      const tokenAccount = treasuryTokenAccount({ mint: token.mint, tokenProgram: token.tokenProgram }, token.payee);
      const held = await chain.readAccount(tokenAccount);
      const createCommand = `spl-token create-account ${token.mint.toBase58()} --owner ${config.wallet}${token.tokenProgram.toBase58() === TOKEN_2022_PROGRAM ? ` --program-id ${TOKEN_2022_PROGRAM}` : ""} --fee-payer ${config.keypairPath?.trim() || "<your keypair file>"} --url ${config.network === "solana-devnet" ? "devnet" : "mainnet-beta"}`;
      const heldCheck = checkTokenAccount(tokenAccount, held, { mint: token.mint, tokenProgram: token.tokenProgram, owner: token.payee });
      let recoveryReady = false;
      if (token.payoutAccount) {
        const recovery = checkTokenAccount(token.payoutAccount, await chain.readAccount(token.payoutAccount), { mint: token.mint, tokenProgram: token.tokenProgram, owner: token.payee });
        recoveryReady = recovery.ok;
        add(recovery.ok
          ? { name: "Recovery payout account", status: "pass", detail: `${token.payoutAccount.toBase58()} can receive payouts if the usual account cannot` }
          : { name: "Recovery payout account", status: "fail", detail: `${token.payoutAccount.toBase58()}: ${recovery.detail}`, fix: `Set payoutAccount to a ${token.price.currency} token account this wallet owns, or remove the setting.` });
      }
      if (heldCheck.ok) {
        add({ name: `${token.price.currency} token account`, status: "pass", detail: `${tokenAccount.toBase58()} receives payouts` });
      } else if (heldCheck.problem === "missing") {
        add({ name: `${token.price.currency} token account`, status: "fail", detail: `${tokenAccount.toBase58()} does not exist, so no payout can land`, fix: `Create it: ${createCommand}` });
      } else if (heldCheck.problem === "frozen" || heldCheck.problem === "memo_required") {
        add({
          name: `${token.price.currency} token account`,
          status: recoveryReady ? "warn" : "fail",
          detail: `${tokenAccount.toBase58()} is ${heldCheck.detail}, so payouts to it fail`,
          fix: recoveryReady ? "Payouts go to your recovery payout account until this is resolved." : heldCheck.problem === "frozen" ? `Ask the issuer to unfreeze it, or set payoutAccount to another ${token.price.currency} token account this wallet owns.` : "Turn off required memos on it (spl-token disable-required-transfer-memos).",
        });
      } else {
        add({ name: `${token.price.currency} token account`, status: "fail", detail: `${tokenAccount.toBase58()} is not this wallet's token account for the mint (${heldCheck.detail})`, fix: `Create it: ${createCommand}` });
      }

      const treasury = await checkTreasuryReadiness((address) => chain.readAccount(address), [{ symbol: token.price.currency, mint: token.mint, tokenProgram: token.tokenProgram }], ESCROW_PROTOCOL_TREASURY);
      const notReady = treasury.items.find((item) => !item.ok);
      add(notReady
        ? { name: "Protocol treasury", status: "fail", detail: `${notReady.name}: ${notReady.detail}`, fix: `The protocol treasury cannot receive ${token.price.currency} fees on this network yet, and a settle does not create its account. This provider refuses calls in ${token.price.currency} until it is ready. ${config.network === "solana-devnet" && notReady.detail.startsWith("missing") ? `On devnet anyone can create it once: spl-token create-account ${token.mint.toBase58()} --owner ${ESCROW_PROTOCOL_TREASURY.toBase58()} --fee-payer <your keypair> --url devnet` : "Report it to the Reddi Agent Protocol team."}` }
        : { name: "Protocol treasury", status: "pass", detail: `ready to receive the protocol fee in ${token.price.currency}` });

      if (token.tokenProgram.toBase58() === TOKEN_2022_PROGRAM) {
        const mint = await chain.readAccount(token.mint);
        if (!mint) {
          add({ name: `${token.price.currency} mint`, status: "fail", detail: "the mint account does not exist", fix: "Check the mint address in the config." });
        } else {
          const posture = token2022MintPosture(mint.data, token.mint);
          add(posture.pausable?.paused
            ? { name: `${token.price.currency} mint`, status: "fail", detail: "the issuer has paused transfers", fix: "Wait until transfers resume, or price in another currency." }
            : posture.transferHookProgram
              ? { name: `${token.price.currency} mint`, status: "warn", detail: `transfers run the issuer's hook program ${posture.transferHookProgram}`, fix: "Read docs/ESCROW-PAYOUT-SAFETY.md before taking payment in this currency." }
              : { name: `${token.price.currency} mint`, status: "pass", detail: "transfers are not paused and no transfer hook is set" });
        }
      }
    }
    if (config.budgets.enabled) {
      // The program pays a budget only to a registered agent: a reserve for an unregistered wallet cannot land.
      const record = await chain.readAccount(agentAddress(terms.programId, terms.payee));
      add(record && record.owner.equals(terms.programId) && readAgentRecord(record.data)
        ? { name: "Pooled budgets", status: "pass", detail: "this wallet is a registered agent, so budgets can reserve slices for it" }
        : { name: "Pooled budgets", status: "warn", detail: "budgets are on, but this wallet is not a registered agent, so no budget can reserve a slice for it", fix: "Run rap-provider register (it needs a public https address), or leave budgets off until you list." });
    }
  } catch {
    add({ name: "Chain accounts", status: "fail", detail: "an account could not be read", fix: "Check the RPC endpoint and try again." });
    return done();
  }

  // Say which file was read, so reading the Solana CLI's default key never comes as a surprise.
  const keyFile = config.keypairPath?.trim();
  const keyNote = keyFile ? ` (read ${keyFile} to compare its public key; nothing from it is printed or sent${keyFile === SOLANA_CLI_DEFAULT_KEY ? ". This is the Solana CLI's default key: set keypairPath to use a dedicated provider wallet" : ""})` : "";
  add(input.key.ok
    ? { name: "Signing key", status: "pass", detail: `the key file belongs to the configured wallet${keyNote}` }
    : { name: "Signing key", status: "fail", detail: `${input.key.message}${keyNote}`, fix: "Point keypairPath (or RAP_PROVIDER_KEYPAIR_PATH) at the wallet's keypair file." });

  if (config.upstream.mock) {
    add({ name: "Model", status: config.network === "solana-mainnet-beta" ? "fail" : "warn", detail: "mock answers are on, so buyers would pay for canned text", fix: "Set upstream.mock to false and upstream.baseUrl to your model before you list." });
  } else if (config.upstream.provider === "anthropic") {
    const model = config.upstream.model;
    if (!config.upstream.apiKey) {
      add({ name: "Model", status: "fail", detail: `${config.upstream.apiKeyEnv} is not set, so Claude cannot be called`, fix: `Set ${config.upstream.apiKeyEnv} to an Anthropic API key in the environment.` });
    } else try {
      const client = new Anthropic({ apiKey: config.upstream.apiKey, maxRetries: 0, timeout: 10_000, ...(input.anthropicFetch ? { fetch: input.anthropicFetch } : {}) });
      await client.models.retrieve(model);
      add({ name: "Model", status: "pass", detail: `the Anthropic API serves ${model}` });
    } catch (error) {
      const status = error instanceof Anthropic.APIError ? error.status : undefined;
      add(typeof status === "number"
        ? { name: "Model", status: "fail", detail: `the Anthropic API answered ${model} with status ${status}`, fix: status === 401 || status === 403 ? `Set ${config.upstream.apiKeyEnv} to a valid Anthropic API key.` : "Check upstream.model is a current Claude model id." }
        : { name: "Model", status: "fail", detail: "the Anthropic API could not be reached", fix: `Check the network can reach api.anthropic.com and that ${config.upstream.apiKeyEnv} is set.` });
    }
  } else {
    try {
      const response = await fetchImpl(`${config.upstream.baseUrl}/models`, { method: "GET", headers: config.upstream.apiKey ? { authorization: `Bearer ${config.upstream.apiKey}` } : {}, signal: AbortSignal.timeout(10_000) });
      add(response.ok
        ? { name: "Model", status: "pass", detail: `${config.upstream.baseUrl} answers` }
        : { name: "Model", status: "fail", detail: `${config.upstream.baseUrl}/models answered with status ${response.status}`, fix: response.status === 401 || response.status === 403 ? `Set ${config.upstream.apiKeyEnv} to a valid API key.` : "Check upstream.baseUrl." });
    } catch {
      add({ name: "Model", status: "fail", detail: `${config.upstream.baseUrl} could not be reached`, fix: "Check upstream.baseUrl and that the model server is running." });
    }
  }

  const host = new URL(config.publicUrl).hostname;
  const local = host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  if (local) {
    add({ name: "Public address", status: config.network === "solana-mainnet-beta" ? "fail" : "warn", detail: `${config.publicUrl} is only reachable from this machine`, fix: "Set publicUrl to the https address buyers will use before you list." });
  } else {
    try {
      const response = await fetchImpl(`${config.publicUrl}/healthz`, { method: "GET", signal: AbortSignal.timeout(10_000) });
      add(response.ok
        ? { name: "Public address", status: "pass", detail: `${config.publicUrl} answers` }
        : { name: "Public address", status: "warn", detail: `${config.publicUrl}/healthz answered with status ${response.status}`, fix: "Start the provider (rap-provider start) and check the address routes to it." });
    } catch {
      add({ name: "Public address", status: "warn", detail: `${config.publicUrl} did not answer`, fix: "Start the provider (rap-provider start) and check the address routes to it." });
    }
  }

  const replayDirectory = dirname(resolve(config.replayFile));
  add((input.canWrite ?? defaultCanWrite)(replayDirectory)
    ? { name: "Payment memory", status: "pass", detail: `accepted escrows are remembered in ${config.replayFile}` }
    : { name: "Payment memory", status: "fail", detail: `${replayDirectory} cannot be written`, fix: "Set replayFile to a path this process can write, on a disk that survives restarts." });

  return done();
}

const MARK: Record<CheckStatus, string> = { pass: "ok  ", warn: "warn", fail: "FAIL" };

export function formatDoctor(result: { ok: boolean; checks: DoctorCheck[] }): string {
  const lines = result.checks.flatMap((c) => [`${MARK[c.status]}  ${c.name}: ${c.detail}`, ...(c.fix && c.status !== "pass" ? [`      ${c.fix}`] : [])]);
  const failed = result.checks.filter((c) => c.status === "fail").length;
  const warned = result.checks.filter((c) => c.status === "warn").length;
  lines.push("", failed > 0 ? `${failed} to fix before taking payments.` : warned > 0 ? `Ready, with ${warned} to look at.` : "Ready.");
  return lines.join("\n");
}
