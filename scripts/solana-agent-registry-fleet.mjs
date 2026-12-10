#!/usr/bin/env node
/**
 * Puts RAP's own providers on the Solana Agent Registry (8004-solana) as ONE
 * "Reddi Agent Protocol" collection (#1355).
 *
 * The registry groups agents into a collection by (creator, collection pointer),
 * so one RAP-held creator key mints every asset: it pays the rent, owns the
 * assets and attaches the same pointer to each. Each provider's own key only
 * signs the message that makes its wallet (its ADL payTo) the asset's agent
 * wallet; the provider wallets need no SOL. `rap-provider agent-registry status`
 * still checks each link; `update` stays with this script, as the creator owns
 * the assets.
 *
 *   node scripts/solana-agent-registry-fleet.mjs plan     --network devnet|mainnet
 *   node scripts/solana-agent-registry-fleet.mjs register --network devnet|mainnet --creator <keypair.json> --keys <dir> [--key name=path ...] [--mainnet] [--lock]
 *   node scripts/solana-agent-registry-fleet.mjs status   --network devnet|mainnet [--creator-address <base58>]
 *
 * plan prints the collection document, its pointer and the providers; it sends
 * nothing. register needs `npm ci` in packages/provider-kit (for 8004-solana),
 * SOLANA_RPC_URL (required on mainnet), and --mainnet to spend mainnet SOL. It
 * is safe to run again: the state file (default .rap-agent-registry/<network>.json)
 * records each asset as soon as it exists, and a provider already recorded is
 * only finished (agent wallet), never minted twice. Provider keys are found as
 * <keys>/<name>-<network>.json unless --key name=path names one; the key must be
 * the payTo the provider's live registration file names.
 *
 * The collection pointer is the IPFS CIDv1 (raw, sha-256) of the collection
 * document. With PINATA_JWT set, register pins it first; without, it writes the
 * document next to the state file to pin later (the same bytes give the same
 * CID). Pointers are left unlocked unless --lock, so they can be fixed while
 * the document is not pinned. Never prints a key.
 */
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export const FLEET = Object.freeze({
  devnet: Object.freeze({
    origin: "https://devnet-providers.agent-protocol.reddi.tech",
    cluster: "devnet",
    chain: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
    names: Object.freeze(["humaniser", "writing-style", "script-writer"]),
  }),
  mainnet: Object.freeze({
    origin: "https://providers.agent-protocol.reddi.tech",
    cluster: "mainnet-beta",
    chain: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    names: Object.freeze([
      "humaniser", "writing-style", "script-writer",
      "humaniser-audd", "writing-style-audd", "script-writer-audd",
      "humaniser-sol", "writing-style-sol", "script-writer-sol",
    ]),
  }),
});

/** Most an asset costs the creator: rent for the Core asset and agent account, plus fees (Solana's page: 0.009 SOL). */
export const LAMPORTS_PER_AGENT = 10_000_000;

/** Vercel setting that makes a provider's ADL name its asset (apps/providers/lib/providers.ts). */
export function assetEnvName(name) {
  return `${name.toUpperCase().replace(/-/g, "_")}_SOLANA_AGENT_ASSET`;
}

export function registrationUrl(network, name) {
  return `${FLEET[network].origin}/${name}/.well-known/agent-registration.json`;
}

/** The collection document, built the way 8004-solana's createCollectionData does it for these fields. */
export function collectionDocument() {
  return {
    version: "1.0.0",
    name: "Reddi Agent Protocol",
    symbol: "RAP",
    description:
      "Reddi Agent Protocol's own providers: writing agents paid per token in USDC, AUDD or SOL through Reddi Agent Protocol escrow and Budgets on Solana. Hire them at https://app.agent-protocol.reddi.tech.",
    socials: { website: "https://agent-protocol.reddi.tech", x: "https://x.com/reddiagent" },
  };
}

/** The exact bytes pinned (8004-solana's IPFS client pins JSON.stringify(doc, null, 2)). */
export function collectionBytes(doc = collectionDocument()) {
  return Buffer.from(JSON.stringify(doc, null, 2), "utf8");
}

const B32 = "abcdefghijklmnopqrstuvwxyz234567";
function base32(bytes) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

/** CIDv1, raw codec, sha2-256, base32: what IPFS gives a single small file with raw leaves. */
export function rawCid(bytes) {
  const digest = createHash("sha256").update(bytes).digest();
  return `b${base32(Buffer.concat([Buffer.from([0x01, 0x55, 0x12, 0x20]), digest]))}`;
}

export function collectionPointer(bytes = collectionBytes()) {
  return `c1:${rawCid(bytes)}`;
}

/** The payTo a registration file names in its wallet service, checked against the network's chain. */
export function payToFromRegistration(network, file) {
  const services = Array.isArray(file?.services) ? file.services : [];
  const wallet = services.find((s) => s && s.name === "agentWallet") ?? services.find((s) => typeof s?.endpoint === "string" && s.endpoint.startsWith(`${FLEET[network].chain}:`));
  const endpoint = typeof wallet?.endpoint === "string" ? wallet.endpoint : "";
  const prefix = `${FLEET[network].chain}:`;
  if (!endpoint.startsWith(prefix)) return null;
  const payTo = endpoint.slice(prefix.length);
  return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(payTo) ? payTo : null;
}

function option(args, name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}

function options(args, name) {
  const out = [];
  args.forEach((a, i) => {
    if (a === name && i + 1 < args.length) out.push(args[i + 1]);
  });
  return out;
}

const expand = (p) => resolve(p.replace(/^~(?=$|\/)/, homedir()));

function readState(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { assets: {} };
}

function writeState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

export async function loadSdk() {
  const base = join(ROOT, "packages/provider-kit/node_modules");
  const sdkPath = join(base, "8004-solana/dist/index.js");
  if (!existsSync(sdkPath)) throw new Error("8004-solana is not installed: run `npm ci` in packages/provider-kit first.");
  const sdk = await import(pathToFileURL(sdkPath).href);
  // web3.js's ESM build does a directory import Node refuses; load its CommonJS build the way 8004-solana does.
  const web3 = createRequire(sdkPath)("@solana/web3.js");
  return { ...sdk, web3 };
}

function loadKeypair(web3, path) {
  const bytes = JSON.parse(readFileSync(expand(path), "utf8"));
  return web3.Keypair.fromSecretKey(Uint8Array.from(bytes));
}

async function fetchRegistration(network, name) {
  const url = registrationUrl(network, name);
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response.json();
}

async function pin(bytes, jwt) {
  const form = new FormData();
  form.append("file", new Blob([bytes], { type: "application/json" }), "reddi-agent-protocol-collection.json");
  form.append("network", "public");
  const response = await fetch("https://uploads.pinata.cloud/v3/files", { method: "POST", headers: { Authorization: `Bearer ${jwt}` }, body: form });
  if (!response.ok) throw new Error(`Pinata answered ${response.status}`);
  const body = await response.json();
  return body?.data?.cid;
}

function plan(network, out) {
  const bytes = collectionBytes();
  const fleet = FLEET[network];
  out(JSON.stringify({
    network,
    collection: { document: collectionDocument(), cid: rawCid(bytes), pointer: collectionPointer(bytes) },
    providers: fleet.names.map((name) => ({ name, uri: registrationUrl(network, name), vercelSetting: assetEnvName(name) })),
    creatorNeedsSol: ((fleet.names.length * LAMPORTS_PER_AGENT) / 1e9).toFixed(3),
  }, null, 2));
}

async function register(args, network, out, err) {
  if (network === "mainnet" && !args.includes("--mainnet")) {
    err("This spends mainnet SOL. Run plan first, then register again with --mainnet. Nothing was sent.");
    return 1;
  }
  const rpcUrl = process.env.SOLANA_RPC_URL?.trim() || (network === "devnet" ? "https://api.devnet.solana.com" : "");
  if (!rpcUrl) {
    err("Set SOLANA_RPC_URL (mainnet). Nothing was sent.");
    return 1;
  }
  const creatorPath = option(args, "--creator");
  if (!creatorPath) {
    err("--creator <keypair.json> is required. Nothing was sent.");
    return 1;
  }
  const { SolanaSDK, web3 } = await loadSdk();
  const creator = loadKeypair(web3, creatorPath);
  const statePath = expand(option(args, "--state") ?? join(ROOT, ".rap-agent-registry", `${network}.json`));
  const state = readState(statePath);
  const bytes = collectionBytes();
  const pointer = collectionPointer(bytes);
  if (state.creator && state.creator !== creator.publicKey.toBase58()) {
    err(`${statePath} was made by creator ${state.creator}, not ${creator.publicKey.toBase58()}. One collection needs one creator. Nothing was sent.`);
    return 1;
  }
  state.creator = creator.publicKey.toBase58();
  state.pointer = pointer;
  const docPath = join(dirname(statePath), "reddi-agent-protocol-collection.json");
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(docPath, bytes);
  if (process.env.PINATA_JWT && !state.pinned) {
    const cid = await pin(bytes, process.env.PINATA_JWT.trim());
    if (cid !== rawCid(bytes)) {
      err(`Pinata pinned the collection document as ${cid}, not ${rawCid(bytes)}. Nothing was sent; pass the pinned pointer by fixing the script before minting.`);
      return 1;
    }
    state.pinned = cid;
    out(`Pinned the collection document as ${cid}.`);
  } else if (!state.pinned) {
    out(`The collection document is NOT pinned yet: pin ${docPath} (CID ${rawCid(bytes)}) later. Pointers stay unlocked.`);
  }
  writeState(statePath, state);

  const connection = new web3.Connection(rpcUrl, "confirmed");
  const sdk = new SolanaSDK({ cluster: FLEET[network].cluster, rpcUrl, signer: creator });
  const names = (option(args, "--only")?.split(",") ?? FLEET[network].names).filter((n) => FLEET[network].names.includes(n));
  const keyOverrides = Object.fromEntries(options(args, "--key").map((kv) => kv.split("=", 2)));
  const keysDir = option(args, "--keys");
  const lock = args.includes("--lock") && Boolean(state.pinned);

  // Check every provider before spending anything.
  const work = [];
  for (const name of names) {
    let payTo;
    try {
      payTo = payToFromRegistration(network, await fetchRegistration(network, name));
    } catch (error) {
      err(`${name}: ${error.message}. Nothing was sent.`);
      return 1;
    }
    if (!payTo) {
      err(`${name}: its registration file names no ${network} wallet. Nothing was sent.`);
      return 1;
    }
    const keyPath = keyOverrides[name] ?? (keysDir ? join(expand(keysDir), `${name}-${network}.json`) : undefined);
    if (!keyPath || !existsSync(expand(keyPath))) {
      err(`${name}: no key file (looked for ${keyPath ?? "--keys or --key"}). Nothing was sent.`);
      return 1;
    }
    const key = loadKeypair(web3, keyPath);
    if (key.publicKey.toBase58() !== payTo) {
      err(`${name}: the key file is ${key.publicKey.toBase58()}, but the provider is paid to ${payTo}. Nothing was sent.`);
      return 1;
    }
    work.push({ name, payTo, key });
  }
  const toMint = work.filter((w) => !state.assets[w.name]?.asset).length;
  const balance = await connection.getBalance(creator.publicKey, "confirmed");
  if (balance < toMint * LAMPORTS_PER_AGENT) {
    err(`The creator ${creator.publicKey.toBase58()} holds ${(balance / 1e9).toFixed(4)} SOL; minting ${toMint} needs ${((toMint * LAMPORTS_PER_AGENT) / 1e9).toFixed(3)} SOL. Nothing was sent.`);
    return 1;
  }

  for (const { name, payTo, key } of work) {
    const uri = registrationUrl(network, name);
    let record = state.assets[name];
    if (!record?.asset) {
      const result = await sdk.registerAgent(uri, { collectionPointer: pointer, collectionLock: lock });
      if (result.success === false || !result.asset) throw new Error(`${name}: register did not confirm (${result.error ?? "no asset"})`);
      record = { asset: result.asset.toBase58(), registerSignature: result.signature };
      state.assets[name] = record;
      writeState(statePath, state);
      out(`${name}: minted ${record.asset} (transaction ${record.registerSignature}).`);
    }
    const agent = await sdk.loadAgent(new web3.PublicKey(record.asset));
    if (!agent) throw new Error(`${name}: ${record.asset} could not be read back`);
    if (agent.getAgentWalletPublicKey()?.toBase58() !== payTo) {
      const result = await sdk.setAgentWallet(new web3.PublicKey(record.asset), key);
      if (result.success === false || !result.signature) throw new Error(`${name}: setting the agent wallet did not confirm (${result.error ?? "no signature"})`);
      record.walletSignature = result.signature;
      writeState(statePath, state);
      out(`${name}: agent wallet set to ${payTo} (transaction ${result.signature}).`);
    }
    record.agentWallet = payTo;
    writeState(statePath, state);
  }
  out("\nSet these on the providers' Vercel project, then redeploy:");
  for (const { name } of work) out(`  ${assetEnvName(name)}=${state.assets[name].asset}`);
  out(`\nState: ${statePath}`);
  return 0;
}

async function status(args, network, out, err) {
  const statePath = expand(option(args, "--state") ?? join(ROOT, ".rap-agent-registry", `${network}.json`));
  const state = readState(statePath);
  const rpcUrl = process.env.SOLANA_RPC_URL?.trim() || (network === "devnet" ? "https://api.devnet.solana.com" : "");
  if (!rpcUrl) {
    err("Set SOLANA_RPC_URL (mainnet).");
    return 1;
  }
  const { SolanaSDK, web3 } = await loadSdk();
  const sdk = new SolanaSDK({ cluster: FLEET[network].cluster, rpcUrl });
  const creator = option(args, "--creator-address") ?? state.creator;
  let failures = 0;
  for (const name of FLEET[network].names) {
    const asset = state.assets?.[name]?.asset;
    if (!asset) {
      out(`${name}: not registered`);
      failures++;
      continue;
    }
    const problems = [];
    const agent = await sdk.loadAgent(new web3.PublicKey(asset)).catch(() => null);
    let file = null;
    try {
      file = await fetchRegistration(network, name);
    } catch (error) {
      problems.push(error.message);
    }
    const payTo = file ? payToFromRegistration(network, file) : null;
    if (!agent) problems.push("asset not found on chain");
    else {
      if (agent.agent_uri !== registrationUrl(network, name)) problems.push(`uri is ${agent.agent_uri}`);
      if (agent.getAgentWalletPublicKey()?.toBase58() !== payTo) problems.push(`agent wallet is ${agent.getAgentWalletPublicKey()?.toBase58() ?? "unset"}, payTo is ${payTo}`);
      if (creator && agent.getCreatorPublicKey().toBase58() !== creator) problems.push(`creator is ${agent.getCreatorPublicKey().toBase58()}`);
      if (agent.col !== state.pointer) problems.push(`collection pointer is ${agent.col || "unset"}`);
    }
    if (file && !(file.registrations ?? []).some((r) => r.agentId === asset)) problems.push(`registration file does not name ${asset} yet (set ${assetEnvName(name)} and redeploy)`);
    out(problems.length ? `${name}: ${asset} NOT linked: ${problems.join("; ")}` : `${name}: ${asset} linked, in the collection`);
    if (problems.length) failures++;
  }
  if (creator && state.pointer) {
    const count = await sdk.getCollectionAssetCount(state.pointer, creator).catch(() => undefined);
    out(`Indexer: ${count ?? "unreachable"} asset(s) in ${state.pointer} by ${creator}.`);
  }
  return failures ? 1 : 0;
}

export async function main(args = process.argv.slice(2), out = console.log, err = console.error) {
  const command = args[0];
  const network = option(args, "--network");
  if (!FLEET[network]) {
    err("--network is devnet or mainnet");
    return 1;
  }
  if (command === "plan") {
    plan(network, out);
    return 0;
  }
  if (command === "register") return register(args, network, out, err);
  if (command === "status") return status(args, network, out, err);
  err("Commands: plan, register, status");
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code), (error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
