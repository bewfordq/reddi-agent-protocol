#!/usr/bin/env node
/**
 * Registers a Budget judge's key as an attestation agent (agent type 1), the record
 * `open_budget` reads before any Budget may name that judge (docs/BUDGET-JUDGE.md, #1210).
 * Run by the owner on their own machine, with the judge's keypair file.
 *
 *   SOLANA_RPC_URL=https://... node scripts/budget-judge-register.mjs <keypair.json> [--network mainnet|devnet] [--send]
 *
 * Without --send it only reads: the judge's address, its SOL balance, its registry record and
 * what would be sent. With --send it asks you to type REGISTER, then sends `register_agent`
 * signed by the judge's key (it pays the 0.01 SOL registration fee and its own rent and fees)
 * and reads the record back. It sends nothing when the record already exists.
 *
 * The program is the release record's (mainnet: config/releases/v1-mainnet-83045ee.json;
 * devnet: config/networks/devnet.json). The RPC's genesis hash must be that network's.
 * Never prints the key.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const REGISTER_AGENT_DISCRIMINATOR = Uint8Array.of(135, 157, 66, 195, 2, 113, 175, 30);
export const BURN = new PublicKey("1nc1nerator11111111111111111111111111111111");
export const ATTESTATION_AGENT = 1;
export const JUDGE_MODEL = "rap-budget-judge";
export const GENESIS = {
  mainnet: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
  devnet: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
};
/** The registration fee, rent for the record and a few fees, with room to spare. */
export const NEEDED_LAMPORTS = 25_000_000;

export function programFor(network) {
  if (network === "mainnet") return new PublicKey(JSON.parse(readFileSync(join(ROOT, "config/releases/v1-mainnet-83045ee.json"), "utf8")).programId);
  if (network === "devnet") return new PublicKey(JSON.parse(readFileSync(join(ROOT, "config/networks/devnet.json"), "utf8")).programs.escrowProgramId);
  throw new Error("--network is mainnet or devnet");
}

export function agentOf(programId, owner) {
  return PublicKey.findProgramAddressSync([Buffer.from("agent"), owner.toBuffer()], programId)[0];
}

/** register_agent as an attestation agent: no rate, no minimum reputation. */
export function registerJudgeIx(programId, owner) {
  const name = Buffer.from(JUDGE_MODEL, "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32LE(name.length);
  return new TransactionInstruction({
    programId,
    data: Buffer.concat([Buffer.from(REGISTER_AGENT_DISCRIMINATOR), Buffer.from([ATTESTATION_AGENT]), len, name, Buffer.alloc(8), Buffer.from([0])]),
    keys: [
      { pubkey: agentOf(programId, owner), isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: true, isWritable: true },
      { pubkey: BURN, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
  });
}

/** The keypair `solana-keygen` writes: a JSON array of 64 bytes. */
export function loadKeypair(text) {
  const bytes = JSON.parse(text);
  if (!Array.isArray(bytes) || bytes.length !== 64 || bytes.some((b) => !Number.isInteger(b) || b < 0 || b > 255)) throw new Error("not a solana-keygen keypair file (a JSON array of 64 bytes)");
  return Keypair.fromSecretKey(Uint8Array.from(bytes));
}

function option(argv, name, fallback) {
  const at = argv.indexOf(name);
  return at >= 0 && argv[at + 1] ? argv[at + 1] : fallback;
}

export async function run(argv, log = console.log, env = process.env, ask) {
  const file = argv[0];
  if (!file || file.startsWith("--")) throw new Error("usage: budget-judge-register.mjs <keypair.json> [--network mainnet|devnet] [--send]");
  const network = option(argv, "--network", "mainnet");
  const programId = programFor(network);
  const rpc = env.SOLANA_RPC_URL?.trim();
  if (!rpc || !rpc.startsWith("https://")) throw new Error("set SOLANA_RPC_URL to an https RPC for that network");
  const judge = loadKeypair(readFileSync(file, "utf8"));
  const connection = new Connection(rpc, "confirmed");
  const genesis = await connection.getGenesisHash();
  if (genesis !== GENESIS[network]) throw new Error(`the RPC serves another cluster (genesis ${genesis}), not ${network}; nothing sent`);
  const program = await connection.getAccountInfo(programId);
  if (!program?.executable) throw new Error(`program ${programId.toBase58()} is not deployed on ${network}; nothing sent`);
  const agent = agentOf(programId, judge.publicKey);
  const balance = await connection.getBalance(judge.publicKey);
  log(`network: ${network}`);
  log(`program: ${programId.toBase58()}`);
  log(`judge (BUDGET_JUDGE_ADDRESS, BUDGET_DEFAULT_JUDGE): ${judge.publicKey.toBase58()}`);
  log(`balance: ${(balance / LAMPORTS_PER_SOL).toFixed(6)} SOL`);
  log(`agent record: ${agent.toBase58()}`);
  const existing = await connection.getAccountInfo(agent);
  if (existing) {
    log(`record exists (${existing.data.length} bytes, agent type ${existing.data.readUInt8(40)}). Nothing to send.`);
    return existing.data.readUInt8(40) === ATTESTATION_AGENT ? 0 : 1;
  }
  log("record: none yet");
  if (!argv.includes("--send")) {
    log(`would send register_agent (agent type ${ATTESTATION_AGENT}, model "${JUDGE_MODEL}", burns 0.01 SOL). Run again with --send.`);
    return 0;
  }
  if (balance < NEEDED_LAMPORTS) throw new Error(`fund the judge with at least ${NEEDED_LAMPORTS / LAMPORTS_PER_SOL} SOL first; nothing sent`);
  const answer = ask ? await ask() : await (async () => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try { return await rl.question(`Type REGISTER to register ${judge.publicKey.toBase58()} on ${network}: `); } finally { rl.close(); }
  })();
  if (answer.trim() !== "REGISTER") { log("Stopped. Nothing was sent."); return 1; }
  const tx = new Transaction().add(registerJudgeIx(programId, judge.publicKey));
  tx.feePayer = judge.publicKey;
  const latest = await connection.getLatestBlockhash("confirmed");
  tx.recentBlockhash = latest.blockhash;
  tx.sign(judge);
  const signature = await connection.sendRawTransaction(tx.serialize());
  await connection.confirmTransaction({ signature, ...latest }, "confirmed");
  log(`sent: ${signature}`);
  const after = await connection.getAccountInfo(agent);
  if (!after) throw new Error("the transaction confirmed but the record cannot be read yet; run again without --send to check");
  log(`record exists (${after.data.length} bytes, agent type ${after.data.readUInt8(40)}). Now set BUDGET_DEFAULT_JUDGE.`);
  return after.data.readUInt8(40) === ATTESTATION_AGENT ? 0 : 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  run(process.argv.slice(2)).then((code) => process.exit(code), (error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
