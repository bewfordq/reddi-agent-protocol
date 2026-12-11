#!/usr/bin/env node
/**
 * rap-provider: run your own paid provider on Reddi Agent Protocol.
 *
 *   rap-provider init [--wallet <address> | --new-wallet [--out <file>]] [--media speech|image|video] [--config provider.json]
 *   rap-provider wallet new [--out <file>] | address [--key <file>] | protect [--key <file>]
 *   rap-provider token-account [--config provider.json] [--yes] [--mainnet]
 *   rap-provider doctor [--config provider.json] [--json]
 *   rap-provider start [--config provider.json]
 *   rap-provider register [--config provider.json] [--dry-run]
 *   rap-provider status [--config provider.json]
 *   rap-provider adl [--config provider.json] [--json]
 *   rap-provider agent-registry register|update|status [--config provider.json] [--dry-run] [--mainnet]
 *   rap-provider test-page [--config provider.json] [--port 5173]
 */
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { PublicKey } from "@solana/web3.js";
import { createProviderChain, type ProviderChain } from "./chain.js";
import { listingBody, publishListing, readListings, type ListingFetch } from "./listing.js";
import { AGENT_REGISTRATION_FEE_LAMPORTS, agentAddress, buildRegisterAgentInstruction, readAgentRecord } from "./registry.js";
import { checkProviderCluster, checkTokenAccount, treasuryTokenAccount } from "@redditech/x402-solana";
import { createAssociatedTokenAccountIdempotent } from "./budgets.js";
import { DEFAULT_CONFIG_FILE, exampleConfig, exampleMediaConfig, isSolTerms, parseProviderConfig, SOLANA_CLI_DEFAULT_KEY, type ProviderConfig } from "./config.js";
import { formatDoctor, runDoctor } from "./doctor.js";
import { ADL_PATH, agentRegistrationUrl, providerAdl, providerAdlText, providerAgentRegistration } from "./adl.js";
import { AGENT_REGISTRY_MIN_LAMPORTS, createAgentRegistryClient, type AgentRegistryClient } from "./agent-registry.js";
import { AGENT_REGISTRATION_PATH, checkAgentRegistryLink } from "@redditech/agent-protocol/solana-agent-registry";
import { expandHome, loadProviderKey } from "./keys.js";
import { createWalletFile, defaultWalletPath, keyFileAddress, keyFileExposure, protectKeyFile, type WalletFs } from "./wallet.js";
import { startProvider } from "./server.js";
import { DEFAULT_TEST_PAGE_PORT, serveTestPage, TEST_PAGE_DIR, testPageAdvice } from "./test-page.js";

const HELP = `rap-provider: run your own paid provider on Reddi Agent Protocol

Commands
  init     Write a starting provider.json (devnet, USDC, mock answers).
           With --new-wallet it also makes the provider wallet. With
           --media speech|image|video it is a media provider's config.
  wallet new
           Make a new provider wallet: a key file only you can read. No
           Solana CLI needed. Prints the address, never the secret.
  wallet address
           Print the address of the configured key file (or --key <file>).
  wallet protect
           Make the key file readable by you only (chmod 600, or on Windows
           an access list naming only you).
  token-account  Make the wallet's token account for the price currency,
           so payouts can land. Costs about 0.002 SOL rent; asks first.
  doctor   Check the setup without spending anything (sends nothing on chain).
  start    Serve the paid endpoint.
  register Put the provider in the on-chain registry and list it in the app
           with its per-token price. Run it again to update the listing.
  status   Show the registry record and the listing.
  adl      Print this provider's ADL v0.3 document (also served at
           ${ADL_PATH}) and check it passes Level 3.
  agent-registry register|update|status
           Opt in to the Solana Agent Registry (ERC-8004 on Solana):
           register the provider there with the file it serves at
           ${AGENT_REGISTRATION_PATH}, set the registry's agent wallet to
           this wallet and record the asset in the config, so the ADL and the
           registry point at each other. update fixes a record that drifted;
           status checks the link. About 0.01 SOL; nothing is sent twice.
  test-page Serve the starter test page on this machine (devnet only): your
           browser wallet opens a devnet Budget, pays your provider and checks
           each receipt. Needs budgets.enabled and the page's address in
           cors.allowOrigins.

Options
  --config <file>    Config file. Default: provider.json
  --wallet <address> With init: the provider wallet's address.
  --new-wallet       With init: make a new provider wallet and use it.
  --media <kind>     With init: sell speech, image or video jobs, priced by
                     the second or the image, instead of chat.
  --out <file>       With wallet new or init --new-wallet: where to write the
                     key file. Default: ~/.config/rap/provider-wallet.json
                     (on Windows, under your user folder)
  --key <file>       With wallet address or protect: the key file.
  --yes              With token-account: do not ask before sending.
  --force            With init: overwrite an existing config.
  --json             With doctor: print the checks as JSON. With adl: print the
                     Level 3 report as JSON.
  --dry-run          With register or agent-registry: print what would be sent
                     and send nothing.
  --mainnet          With agent-registry or token-account on mainnet: confirm
                     it may spend SOL.
  --port <number>    With test-page: the port to serve it on. Default: 5173

Environment
  SOLANA_RPC_URL             RPC endpoint. Required on mainnet.
  RAP_PROVIDER_KEYPAIR_PATH  The wallet's keypair file, if not in the config.
  UPSTREAM_API_KEY           API key for the model (name set by upstream.apiKeyEnv).
  PORT                       Port to listen on. Default: 8787
  RAP_APP_URL                The app to list in. Default: https://app.agent-protocol.reddi.tech
`;

export interface CliIo {
  out: (text: string) => void;
  err: (text: string) => void;
  env: Record<string, string | undefined>;
  /** Replaced in tests. */
  chain?: (config: ProviderConfig, keypair?: import("@solana/web3.js").Keypair) => ProviderChain;
  fetchImpl?: ListingFetch;
  /** Replaced in tests. */
  agentRegistry?: (config: ProviderConfig, keypair?: import("@solana/web3.js").Keypair) => Promise<AgentRegistryClient>;
  /** Asks a yes/no question and resolves with the answer. Without it, a command that must ask refuses unless --yes is passed. */
  ask?: (question: string) => Promise<string>;
  /** Replaced in tests: the platform and the programs that set Windows file permissions. */
  walletFs?: WalletFs;
  /** Replaced in tests: where the default key file lives. */
  defaultWalletPath?: string;
}

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : undefined;
}

function loadConfig(args: string[], io: CliIo): ProviderConfig | undefined {
  const path = option(args, "--config") ?? DEFAULT_CONFIG_FILE;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    io.err(`${path} could not be read as JSON. Run "rap-provider init" to write one.`);
    return undefined;
  }
  const promptFile = (raw as { systemPromptFile?: unknown } | null)?.systemPromptFile;
  if (typeof promptFile === "string" && promptFile.trim()) {
    try {
      raw = { ...(raw as object), systemPrompt: readFileSync(resolve(dirname(path), promptFile.trim()), "utf8") };
    } catch {
      io.err(`systemPromptFile: ${promptFile} could not be read.`);
      return undefined;
    }
  }
  // A ComfyUI media provider keeps its workflow in a file next to the config.
  const comfy = (raw as { media?: { adapter?: { workflowFile?: unknown } } } | null)?.media?.adapter;
  if (comfy && typeof comfy === "object" && typeof comfy.workflowFile === "string" && comfy.workflowFile.trim()) {
    try {
      const { workflowFile, ...rest } = comfy as { workflowFile: string };
      const workflow: unknown = JSON.parse(readFileSync(resolve(dirname(path), workflowFile.trim()), "utf8"));
      raw = { ...(raw as object), media: { ...(raw as { media: object }).media, adapter: { ...rest, workflow } } };
    } catch {
      io.err(`media.adapter.workflowFile: ${comfy.workflowFile} could not be read as JSON. Export the workflow from ComfyUI with "Export (API)" and put it next to ${path}.`);
      return undefined;
    }
  }
  const parsed = parseProviderConfig(raw, io.env);
  if (!parsed.ok) {
    io.err(`${path} has ${parsed.errors.length} problem${parsed.errors.length === 1 ? "" : "s"}:\n${parsed.errors.map((e) => `  ${e}`).join("\n")}`);
    return undefined;
  }
  return parsed.config;
}

/** Runs one command. Resolves with the exit code; `start` resolves only when it fails to start. */
export async function runCli(args: string[], io: CliIo): Promise<number> {
  const command = args[0];
  if (!command || command === "help" || command === "--help" || command === "-h") {
    io.out(HELP);
    return command ? 0 : 1;
  }

  if (command === "init") {
    const path = option(args, "--config") ?? DEFAULT_CONFIG_FILE;
    if (existsSync(path) && !args.includes("--force")) {
      io.err(`${path} already exists. Pass --force to overwrite it.`);
      return 1;
    }
    const newWallet = args.includes("--new-wallet");
    if (newWallet && option(args, "--wallet")) {
      io.err("Pass --wallet or --new-wallet, not both.");
      return 1;
    }
    const mediaKind = option(args, "--media");
    if (args.includes("--media") && mediaKind !== "speech" && mediaKind !== "image" && mediaKind !== "video") {
      io.err("--media must be speech, image or video.");
      return 1;
    }
    let wallet = option(args, "--wallet") ?? "";
    let keypairPath: string | undefined;
    if (newWallet) {
      const made = makeWallet(args, io);
      if (!made) return 1;
      wallet = made.address;
      keypairPath = made.path;
    }
    const example = mediaKind ? exampleMediaConfig(wallet || "YOUR_WALLET_ADDRESS", mediaKind as "speech" | "image" | "video") : exampleConfig(wallet || "YOUR_WALLET_ADDRESS");
    const file = { ...example, ...(keypairPath ? { keypairPath } : {}) };
    if (wallet && !parseProviderConfig(file, {}).ok) {
      io.err("--wallet must be a Solana address.");
      return 1;
    }
    writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
    io.out(keypairPath
      ? `Wrote ${path} for the wallet ${wallet}, signing with ${keypairPath}.\nNext: fund the wallet with a little devnet SOL (https://faucet.solana.com), then run rap-provider token-account and rap-provider doctor`
      : `Wrote ${path}.${wallet ? "" : " Set wallet to your provider wallet's address."}\nIts keypairPath is the Solana CLI default, ${SOLANA_CLI_DEFAULT_KEY}: point it at your provider wallet's key file, or run init --new-wallet --force to make one. doctor reads that file only to check it matches the wallet.\nNext: rap-provider doctor`);
    return 0;
  }

  if (command === "wallet") return runWallet(args, io);
  if (command === "token-account") return runTokenAccount(args, io);

  if (command === "doctor") {
    const config = loadConfig(args, io);
    if (!config) return 1;
    const key = loadProviderKey({ keypairPath: config.keypairPath, wallet: config.wallet });
    const result = await runDoctor({ config, chain: createProviderChain(config.rpcUrl), key });
    io.out(args.includes("--json") ? JSON.stringify(result, null, 2) : formatDoctor(result));
    return result.ok ? 0 : 1;
  }

  if (command === "adl") {
    const config = loadConfig(args, io);
    if (!config) return 1;
    const { text, report } = providerAdlText(config);
    io.out(args.includes("--json") ? JSON.stringify(report, null, 2) : text);
    if (report.status !== "pass") io.err("This ADL document does not pass Level 3. Run with --json to see why.");
    return report.status === "pass" ? 0 : 1;
  }

  if (command === "start") {
    const config = loadConfig(args, io);
    if (!config) return 1;
    const started = await startProvider(config, { log: (event) => io.out(JSON.stringify({ time: new Date().toISOString(), ...event })) });
    if (!started.ok) {
      io.err(`rap-provider cannot start: ${started.message}`);
      return 1;
    }
    const { terms } = config;
    io.out(config.media
      ? `${config.name} is listening on :${config.port} (${config.network}). Selling ${config.media.kind}, ${terms.price.outputPerMillion} ${terms.price.currency} per million ${config.media.kind === "image" ? "images" : "milliseconds"}; results kept in ${config.media.results.dir}.${config.media.adapter.type === "mock" ? " The mock adapter is ON." : ""}`
      : `${config.name} is listening on :${config.port} (${config.network}). ${terms.price.inputPerMillion} in / ${terms.price.outputPerMillion} out ${terms.price.currency} per million tokens.${config.upstream.mock ? " Mock answers are ON." : ""}`);
    const stop = () => void started.close().then(() => process.exit(0));
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    return new Promise<number>(() => undefined);
  }

  if (command === "test-page") {
    const port = Number(option(args, "--port") ?? DEFAULT_TEST_PAGE_PORT);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
      io.err("--port must be a port number.");
      return 1;
    }
    const path = option(args, "--config") ?? DEFAULT_CONFIG_FILE;
    const config = existsSync(path) ? loadConfig(args, io) : undefined;
    if (existsSync(path) && !config) return 1;
    const origin = `http://localhost:${port}`;
    const advice = testPageAdvice(config, origin);
    if (!advice.ok) {
      io.err(advice.lines.join("\n"));
      return 1;
    }
    if (!existsSync(join(TEST_PAGE_DIR, "index.html"))) {
      io.err("The test page is not built in this install. Run npm run build in packages/provider-kit, or reinstall @redditech/provider-kit.");
      return 1;
    }
    let server: import("node:http").Server;
    try {
      server = await serveTestPage({ port });
    } catch (error) {
      io.err(`The test page cannot listen on port ${port}: ${error instanceof Error ? error.message : String(error)}. Try --port 5174 (and list http://localhost:5174 in cors.allowOrigins).`);
      return 1;
    }
    for (const line of advice.lines) io.out(line);
    const query = config ? `?provider=${encodeURIComponent(config.publicUrl)}` : "";
    io.out(`Test page: ${origin}/${query}\nDevnet only. Open it in the browser with your wallet. Ctrl+C to stop.`);
    const stop = () => server.close(() => process.exit(0));
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    return new Promise<number>(() => undefined);
  }

  if (command === "register" || command === "status") {
    const config = loadConfig(args, io);
    if (!config) return 1;
    const dryRun = args.includes("--dry-run");
    const owner = new PublicKey(config.wallet);
    const agent = agentAddress(config.terms.programId, owner);
    const body = listingBody(config);
    const makeChain = io.chain ?? ((c: ProviderConfig, keypair?: import("@solana/web3.js").Keypair) => createProviderChain(c.rpcUrl, keypair));

    if (command === "status") {
      const chain = makeChain(config);
      const cluster = await checkProviderCluster(() => chain.readGenesisHash(), config.network, config.genesisHash);
      if (!cluster.ok) {
        io.err(`The RPC endpoint is not ${config.network}, or could not be read.`);
        return 1;
      }
      const record = await chain.readAccount(agent).catch(() => undefined);
      const held = record && record.owner.equals(config.terms.programId) ? readAgentRecord(record.data) : undefined;
      io.out(record === undefined ? "Registry: could not be read." : held ? `Registry: registered at ${agent.toBase58()} (model ${held.model}).` : `Registry: not registered (${agent.toBase58()} does not exist).`);
      const listed = await readListings({ config, ...(io.fetchImpl ? { fetchImpl: io.fetchImpl } : {}) });
      if (!listed.ok) {
        io.err(`Listing: ${listed.message}`);
        return 1;
      }
      io.out(listed.listing ? `Listing: shown in ${config.appUrl} as ${JSON.stringify(listed.listing)}` : `Listing: not shown in ${config.appUrl}. A paused or draft listing is not public.`);
      return held && listed.listing ? 0 : 1;
    }

    if (!body.ok) {
      io.err(body.message);
      return 1;
    }
    // The key must be the configured wallet's before anything is read or sent.
    const key = loadProviderKey({ keypairPath: config.keypairPath, wallet: config.wallet });
    if (!key.ok && !dryRun) {
      io.err(`rap-provider cannot register: ${key.message}`);
      return 1;
    }
    const chain = makeChain(config, key.ok ? key.key.keypair : undefined);
    const cluster = await checkProviderCluster(() => chain.readGenesisHash(), config.network, config.genesisHash);
    if (!cluster.ok) {
      io.err(`The RPC endpoint is not ${config.network}, or could not be read. Nothing was sent.`);
      return 1;
    }
    let existing: Awaited<ReturnType<ProviderChain["readAccount"]>>;
    try {
      existing = await chain.readAccount(agent);
    } catch {
      io.err("The registry could not be read. Nothing was sent.");
      return 1;
    }
    if (existing && (!existing.owner.equals(config.terms.programId) || !readAgentRecord(existing.data)?.owner.equals(owner))) {
      io.err(`${agent.toBase58()} exists but is not this wallet's registry record. Nothing was sent.`);
      return 1;
    }
    let instruction: ReturnType<typeof buildRegisterAgentInstruction> | undefined;
    if (!existing) {
      try {
        instruction = buildRegisterAgentInstruction(config.terms.programId, owner, config.model);
      } catch (error) {
        io.err(`model: ${error instanceof Error ? error.message : "cannot be registered"}.`);
        return 1;
      }
    }

    if (dryRun) {
      io.out(JSON.stringify({
        dryRun: true,
        network: config.network,
        registry: existing
          ? { alreadyRegistered: true, account: agent.toBase58() }
          : { instruction: "register_agent", program: config.terms.programId.toBase58(), accounts: instruction!.keys.map((k) => ({ address: k.pubkey.toBase58(), signer: k.isSigner, writable: k.isWritable })), model: config.model, burnsLamports: AGENT_REGISTRATION_FEE_LAMPORTS.toString() },
        listing: { app: config.appUrl, request: "PUT /api/listings", body: body.body },
      }, null, 2));
      io.out(key.ok ? "Dry run: nothing was signed or sent." : `Dry run: nothing was signed or sent. Before a real run: ${key.message}`);
      return 0;
    }
    if (!key.ok) return 1;

    if (instruction) {
      try {
        const signature = await chain.sendInstructions([instruction]);
        io.out(`Registered on chain at ${agent.toBase58()} (transaction ${signature}). 0.01 SOL was burned as the registration fee.`);
      } catch {
        io.err("The registration transaction did not confirm. Check the wallet's SOL balance (rap-provider doctor) and run register again; it sends nothing twice.");
        return 1;
      }
    } else {
      io.out(`Already registered on chain at ${agent.toBase58()}.`);
    }
    const published = await publishListing({ config, body: body.body, signMessage: key.key.signMessage, ...(io.fetchImpl ? { fetchImpl: io.fetchImpl } : {}) });
    if (!published.ok) {
      io.err(`${published.message}\nThe on-chain registration stands. Run register again to retry the listing.`);
      return 1;
    }
    io.out(`Listed in ${config.appUrl} as "${body.body.displayName}" (${body.body.status}): ${config.terms.price.inputPerMillion} in / ${config.terms.price.outputPerMillion} out ${config.terms.price.currency} per million tokens.`);
    return 0;
  }

  if (command === "agent-registry") return runAgentRegistry(args, io);

  io.err(`Unknown command "${command}".\n\n${HELP}`);
  return 1;
}

/** Writes a new key file for `wallet new` and `init --new-wallet`; reports and returns undefined when it could not. */
function makeWallet(args: string[], io: CliIo): { path: string; address: string } | undefined {
  const out = option(args, "--out");
  const path = resolve(out ? expandHome(out) : (io.defaultWalletPath ?? defaultWalletPath()));
  const made = createWalletFile(path, io.walletFs);
  if (!made.ok) {
    io.err(made.message);
    return undefined;
  }
  io.out([
    `New provider wallet: ${made.address}`,
    `Key file: ${made.path} (only you can read it)`,
    "",
    "BACK IT UP NOW. This file is the only way to spend what the wallet earns. Copy it to a password",
    "manager or an encrypted drive. Anyone with a copy can take the funds; nobody can recover it for you.",
    "It is never printed or sent anywhere by rap-provider.",
  ].join("\n"));
  return made;
}

async function runWallet(args: string[], io: CliIo): Promise<number> {
  const action = args[1];
  if (action === "new") {
    const made = makeWallet(args, io);
    if (!made) return 1;
    io.out(`Next: rap-provider init --wallet ${made.address} and set keypairPath to ${made.path}, or run rap-provider init --new-wallet next time to do both.\nDevnet SOL for fees: https://faucet.solana.com`);
    return 0;
  }
  if (action === "address" || action === "protect") {
    let path = option(args, "--key");
    if (!path) {
      const config = loadConfig(args, io);
      if (!config) return 1;
      path = config.keypairPath;
      if (!path) {
        io.err("No key file is configured: pass --key <file> or set keypairPath in the config.");
        return 1;
      }
    }
    path = expandHome(path);
    if (!existsSync(path)) {
      io.err(`${path} does not exist.`);
      return 1;
    }
    if (action === "protect") {
      try {
        protectKeyFile(path, io.walletFs);
      } catch (error) {
        io.err(`${path} could not be made private (${error instanceof Error ? error.message : "unknown error"}). Check that you own the file.`);
        return 1;
      }
      const left = keyFileExposure(path, io.walletFs);
      if (left) {
        io.err(left);
        return 1;
      }
      io.out(`${path} is now readable by you only.`);
      return 0;
    }
    const read = keyFileAddress(path);
    if (!read.ok) {
      io.err(read.message);
      return 1;
    }
    io.out(read.address);
    return 0;
  }
  io.err('Usage: rap-provider wallet new [--out <file>] | address [--key <file>] | protect [--key <file>]');
  return 1;
}

/** The ATA program's account size for a token account: 165 bytes, plus the immutable-owner extension on Token-2022. */
const TOKEN_ACCOUNT_BYTES = 165;
const TOKEN_2022_ACCOUNT_BYTES = 170;
const TOKEN_2022_PROGRAM_ID = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const FEE_LAMPORTS = 5_000n;

async function runTokenAccount(args: string[], io: CliIo): Promise<number> {
  const config = loadConfig(args, io);
  if (!config) return 1;
  const { terms } = config;
  if (isSolTerms(terms)) {
    io.out("This provider is paid in SOL, straight to its wallet: it needs no token account.");
    return 0;
  }
  const mainnet = config.network === "solana-mainnet-beta";
  if (mainnet && !args.includes("--mainnet")) {
    io.err("This config is for mainnet, where the account costs real SOL. Run again with --mainnet to confirm. Nothing was sent.");
    return 1;
  }
  const key = loadProviderKey({ keypairPath: config.keypairPath, wallet: config.wallet, ...(io.walletFs ? { walletFs: io.walletFs } : {}) });
  if (!key.ok) {
    io.err(`rap-provider cannot make the token account: ${key.message}`);
    return 1;
  }
  const makeChain = io.chain ?? ((c: ProviderConfig, keypair?: import("@solana/web3.js").Keypair) => createProviderChain(c.rpcUrl, keypair));
  const chain = makeChain(config, key.key.keypair);
  const cluster = await checkProviderCluster(() => chain.readGenesisHash(), config.network, config.genesisHash);
  if (!cluster.ok) {
    io.err(`The RPC endpoint is not ${config.network}, or could not be read. Nothing was sent.`);
    return 1;
  }
  const currency = terms.price.currency;
  const owner = new PublicKey(config.wallet);
  const account = treasuryTokenAccount({ mint: terms.mint, tokenProgram: terms.tokenProgram }, owner);
  let held: Awaited<ReturnType<ProviderChain["readAccount"]>>;
  let wallet: Awaited<ReturnType<ProviderChain["readAccount"]>>;
  try {
    [held, wallet] = await Promise.all([chain.readAccount(account), chain.readAccount(owner)]);
  } catch {
    io.err("The chain could not be read. Nothing was sent.");
    return 1;
  }
  if (held) {
    const check = checkTokenAccount(account, held, { mint: terms.mint, tokenProgram: terms.tokenProgram, owner });
    if (check.ok) {
      io.out(`The ${currency} token account ${account.toBase58()} already exists. Nothing was sent.`);
      return 0;
    }
    io.err(`${account.toBase58()} exists but cannot take payouts (${check.detail}). Nothing was sent. Run rap-provider doctor for the fix.`);
    return 1;
  }
  const bytes = terms.tokenProgram.toBase58() === TOKEN_2022_PROGRAM_ID ? TOKEN_2022_ACCOUNT_BYTES : TOKEN_ACCOUNT_BYTES;
  let rent: bigint;
  try {
    rent = chain.readRentExempt ? await chain.readRentExempt(bytes) : 2_039_280n;
  } catch {
    io.err("The rent could not be read. Nothing was sent.");
    return 1;
  }
  const cost = rent + FEE_LAMPORTS;
  const balance = wallet?.lamports ?? 0n;
  io.out(`This makes the ${currency} token account ${account.toBase58()} for ${config.wallet} on ${mainnet ? "mainnet" : "devnet"}.\nCost: about ${sol(cost)} SOL (${sol(rent)} rent kept in the account, plus the network fee), paid from the wallet, which holds ${sol(balance)} SOL.`);
  if (balance < cost) {
    io.err(`The wallet needs at least ${sol(cost)} SOL. ${mainnet ? `Send SOL to ${config.wallet}` : `Fund ${config.wallet} at https://faucet.solana.com (devnet)`}, then run this again. Nothing was sent.`);
    return 1;
  }
  if (!args.includes("--yes")) {
    if (!io.ask) {
      io.err("Run again with --yes to confirm. Nothing was sent.");
      return 1;
    }
    const answer = (await io.ask("Create it? [y/N] ")).trim().toLowerCase();
    if (answer !== "y" && answer !== "yes") {
      io.out("Nothing was sent.");
      return 1;
    }
  }
  try {
    const signature = await chain.sendInstructions([createAssociatedTokenAccountIdempotent(owner, owner, terms.mint, terms.tokenProgram)]);
    io.out(`Created ${account.toBase58()} (transaction ${signature}). Payouts in ${currency} can now land.\nNext: rap-provider doctor`);
    return 0;
  } catch {
    io.err("The transaction did not confirm. Run rap-provider token-account again; it sends nothing twice.");
    return 1;
  }
}

const sol = (lamports: bigint) => (Number(lamports) / 1e9).toFixed(4).replace(/0+$/, "").replace(/\.$/, "");

/** The registration file the provider serves now, compared with the one this config makes. */
async function servedRegistration(config: ProviderConfig, io: CliIo, expected: unknown): Promise<{ ok: true } | { ok: false; message: string }> {
  const url = agentRegistrationUrl(config);
  const fetchImpl: ListingFetch = io.fetchImpl ?? ((u, init) => fetch(u, init));
  let served: unknown;
  try {
    const response = await fetchImpl(url, { method: "GET", signal: AbortSignal.timeout(10_000) });
    if (!response.ok) return { ok: false, message: `${url} answered ${response.status}. Start or redeploy the provider with this kit version first.` };
    served = await response.json();
  } catch {
    return { ok: false, message: `${url} could not be read. Start or redeploy the provider with this kit version first.` };
  }
  if (JSON.stringify(served) !== JSON.stringify(expected)) return { ok: false, message: `${url} does not serve the file this config makes. Restart or redeploy the provider so it serves the current config.` };
  return { ok: true };
}

/** Records the asset in the config file, keeping everything else as it was. */
function recordAsset(path: string, asset: string): void {
  const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  const current = raw.solanaAgentRegistry && typeof raw.solanaAgentRegistry === "object" ? (raw.solanaAgentRegistry as Record<string, unknown>) : {};
  raw.solanaAgentRegistry = { ...current, asset };
  writeFileSync(path, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
}

async function runAgentRegistry(args: string[], io: CliIo): Promise<number> {
  const action = args[1];
  if (action !== "register" && action !== "update" && action !== "status") {
    io.err('agent-registry needs one of: register, update, status.');
    return 1;
  }
  const config = loadConfig(args, io);
  if (!config) return 1;
  const path = option(args, "--config") ?? DEFAULT_CONFIG_FILE;
  const dryRun = args.includes("--dry-run");
  const uri = agentRegistrationUrl(config);
  const built = providerAgentRegistration(config);
  if (!built.ok) {
    io.err(`This provider cannot be put on the Solana Agent Registry:\n${built.problems.map((p) => `  ${p}`).join("\n")}`);
    return 1;
  }
  if (action !== "status" && !dryRun && config.network === "solana-mainnet-beta" && !args.includes("--mainnet")) {
    io.err(`This spends mainnet SOL. Run with --dry-run first, then again with --mainnet to confirm. Nothing was sent.`);
    return 1;
  }
  const makeChain = io.chain ?? ((c: ProviderConfig) => createProviderChain(c.rpcUrl));
  const cluster = await checkProviderCluster(() => makeChain(config).readGenesisHash(), config.network, config.genesisHash);
  if (!cluster.ok) {
    io.err(`The RPC endpoint is not ${config.network}, or could not be read. Nothing was sent.`);
    return 1;
  }
  const writes = action !== "status" && !dryRun;
  const key = writes ? loadProviderKey({ keypairPath: config.keypairPath, wallet: config.wallet }) : undefined;
  if (key && !key.ok) {
    io.err(`rap-provider cannot sign: ${key.message}`);
    return 1;
  }
  let client: AgentRegistryClient;
  try {
    client = await (io.agentRegistry ?? createAgentRegistryClient)(config, key?.ok ? key.key.keypair : undefined);
  } catch (error) {
    io.err(`The Solana Agent Registry client could not start: ${error instanceof Error ? error.message : "unknown error"}`);
    return 1;
  }
  const asset = config.solanaAgentRegistry.asset;

  if (action === "status") {
    if (!asset) {
      io.out(`Solana Agent Registry: not registered. Run "rap-provider agent-registry register".`);
      return 1;
    }
    const agent = await client.load(asset).catch(() => undefined);
    if (agent === undefined) {
      io.err(`Solana Agent Registry: ${asset} could not be read.`);
      return 1;
    }
    if (!agent) {
      io.err(`Solana Agent Registry: ${asset} does not exist on ${config.network}.`);
      return 1;
    }
    const link = checkAgentRegistryLink(providerAdl(config), { asset, network: config.network, agentWallet: agent.agentWallet });
    const served = await servedRegistration(config, io, built.file);
    const problems = [...link.problems, ...(agent.uri === uri ? [] : [`registry side: ${asset} points at ${agent.uri || "nothing"}, not ${uri}`]), ...(served.ok ? [] : [served.message])];
    if (problems.length) {
      io.out(`Solana Agent Registry: ${asset} is NOT linked:\n${problems.map((p) => `  ${p}`).join("\n")}\nRun "rap-provider agent-registry update" to fix the registry side.`);
      return 1;
    }
    io.out(`Solana Agent Registry: linked. ${asset} on ${config.network} points at ${uri}, its agent wallet is ${config.wallet}, and the ADL names it.`);
    return 0;
  }

  if (action === "register") {
    if (asset) {
      io.out(`Already on the Solana Agent Registry as ${asset}. Nothing was sent. Run "rap-provider agent-registry status" to check the link.`);
      return 0;
    }
    let found: string[];
    try {
      found = await client.findByWallet(config.wallet);
    } catch {
      io.err("The Solana Agent Registry could not be searched. Nothing was sent.");
      return 1;
    }
    for (const candidate of found) {
      const agent = await client.load(candidate).catch(() => null);
      if (agent && agent.owner === config.wallet) {
        if (!dryRun) recordAsset(path, candidate);
        io.out(`This wallet already owns ${candidate} on the Solana Agent Registry. ${dryRun ? "A real run records it" : `Recorded it in ${path}`}; nothing was sent. Restart or redeploy the provider, then run "rap-provider agent-registry update".`);
        return 0;
      }
    }
    const served = await servedRegistration(config, io, built.file);
    if (!served.ok) {
      io.err(`${served.message} Nothing was sent.`);
      return 1;
    }
    const balance = await client.balanceLamports(config.wallet).catch(() => undefined);
    if (balance === undefined) {
      io.err("The wallet's SOL balance could not be read. Nothing was sent.");
      return 1;
    }
    if (balance < AGENT_REGISTRY_MIN_LAMPORTS) {
      io.err(`Registering needs at least ${sol(AGENT_REGISTRY_MIN_LAMPORTS)} SOL in ${config.wallet}; it holds ${sol(balance)} SOL. Nothing was sent.`);
      return 1;
    }
    if (dryRun) {
      io.out(JSON.stringify({ dryRun: true, network: config.network, registry: "Solana Agent Registry (8004-solana)", uri, agentWallet: config.wallet, costAboutSol: sol(AGENT_REGISTRY_MIN_LAMPORTS), file: built.file }, null, 2));
      io.out("Dry run: nothing was signed or sent.");
      return 0;
    }
    io.out(`Registering on the Solana Agent Registry (${config.network}): about ${sol(AGENT_REGISTRY_MIN_LAMPORTS)} SOL from ${config.wallet}.`);
    let registered: { asset: string; signature: string };
    try {
      registered = await client.register(uri);
    } catch {
      io.err('The registration did not confirm. Run "rap-provider agent-registry register" again; it finds an asset this wallet already owns before sending anything.');
      return 1;
    }
    recordAsset(path, registered.asset);
    io.out(`Registered ${registered.asset} (transaction ${registered.signature}). Recorded it in ${path}.`);
    try {
      const signature = await client.setWallet(registered.asset);
      io.out(`Set its agent wallet to ${config.wallet} (transaction ${signature}).`);
    } catch {
      io.err('Setting the agent wallet did not confirm. Run "rap-provider agent-registry update" to finish.');
      return 1;
    }
    io.out(`Next: restart or redeploy the provider so its ADL names ${registered.asset} (on a host that does not read ${path}, set RAP_SOLANA_AGENT_ASSET=${registered.asset}), run "rap-provider register" to send the listing again, then "rap-provider agent-registry status".`);
    return 0;
  }

  // update
  if (!asset) {
    io.err('This provider is not on the Solana Agent Registry yet. Run "rap-provider agent-registry register".');
    return 1;
  }
  const agent = await client.load(asset).catch(() => undefined);
  if (!agent) {
    io.err(`${asset} ${agent === null ? `does not exist on ${config.network}` : "could not be read"}. Nothing was sent.`);
    return 1;
  }
  if (agent.owner !== config.wallet) {
    io.err(`${asset} is owned by ${agent.owner}, not this wallet. Nothing was sent.`);
    return 1;
  }
  const served = await servedRegistration(config, io, built.file);
  if (!served.ok) {
    io.err(`${served.message} Nothing was sent.`);
    return 1;
  }
  const steps = [...(agent.uri === uri ? [] : ["uri" as const]), ...(agent.agentWallet === config.wallet ? [] : ["wallet" as const])];
  if (!steps.length) {
    io.out(`${asset} is up to date: it points at ${uri}, which serves the current file. Nothing was sent.`);
    return 0;
  }
  if (dryRun) {
    io.out(JSON.stringify({ dryRun: true, asset, ...(steps.includes("uri") ? { setUri: uri } : {}), ...(steps.includes("wallet") ? { setAgentWallet: config.wallet } : {}) }, null, 2));
    io.out("Dry run: nothing was signed or sent.");
    return 0;
  }
  try {
    if (steps.includes("uri")) io.out(`Pointed ${asset} at ${uri} (transaction ${await client.setUri(asset, uri)}).`);
    if (steps.includes("wallet")) io.out(`Set its agent wallet to ${config.wallet} (transaction ${await client.setWallet(asset)}).`);
  } catch {
    io.err('The update did not confirm. Run "rap-provider agent-registry update" again.');
    return 1;
  }
  return 0;
}

function invokedDirectly(): boolean {
  if (!process.argv[1]) return false;
  try {
    // npm runs the command through a symlink, so compare real paths.
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  const ask = process.stdin.isTTY
    ? async (question: string) => {
        const { createInterface } = await import("node:readline/promises");
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        try {
          return await rl.question(question);
        } finally {
          rl.close();
        }
      }
    : undefined;
  runCli(process.argv.slice(2), { out: (t) => console.log(t), err: (t) => console.error(t), env: process.env, ...(ask ? { ask } : {}) }).then((code) => process.exit(code));
}
