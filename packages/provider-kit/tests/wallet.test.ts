import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Keypair } from "@solana/web3.js";
import { runCli, type CliIo } from "../src/cli.js";
import { runDoctor } from "../src/doctor.js";
import { loadProviderKey } from "../src/keys.js";
import { createWalletFile, keyFileExposure, protectKeyFile, type WalletFs } from "../src/wallet.js";
import { ata, config, configFile, fakeChain, provider, type FakeChain } from "./helpers.js";

const isWindows = process.platform === "win32";

function base58(bytes: Uint8Array): string {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let value = 0n;
  for (const byte of bytes) value = value * 256n + BigInt(byte);
  let text = "";
  while (value > 0n) {
    text = alphabet[Number(value % 58n)] + text;
    value /= 58n;
  }
  return text;
}

/** Fails if any form of the secret in `keyFile` shows up in what a command printed. */
function assertNoSecret(keyFile: string, printed: string[]): void {
  const secret = Uint8Array.from(JSON.parse(readFileSync(keyFile, "utf8")) as number[]);
  const all = printed.join("\n");
  assert.ok(!all.includes(JSON.stringify(Array.from(secret))), "the key file's JSON was printed");
  assert.ok(!all.includes(Array.from(secret.subarray(0, 32)).join(",")), "the secret bytes were printed");
  assert.ok(!all.includes(base58(secret)), "the secret key in base58 was printed");
  assert.ok(!all.includes(base58(secret.subarray(0, 32))), "the seed in base58 was printed");
  assert.ok(!all.includes(Buffer.from(secret).toString("hex")), "the secret key in hex was printed");
  assert.ok(!all.includes(Buffer.from(secret).toString("base64")), "the secret key in base64 was printed");
}

function io(extra: Partial<CliIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (t: string) => out.push(t), err: (t: string) => err.push(t), env: {}, ...extra } satisfies CliIo };
}

test("RAP-TUT-WALLET-S1: init --new-wallet makes a private key file, points the config at it, and the key check passes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rap-wallet-"));
  const keyPath = join(dir, "home", ".config", "rap", "provider-wallet.json");
  const configPath = join(dir, "provider.json");
  const run = io({ defaultWalletPath: keyPath });
  assert.equal(await runCli(["init", "--new-wallet", "--config", configPath], run.io), 0, run.err.join("\n"));
  assert.ok(existsSync(keyPath));
  if (!isWindows) assert.equal(statSync(keyPath).mode & 0o777, 0o600);
  assert.equal(keyFileExposure(keyPath), undefined, "only the owner can read the key file");
  const file = JSON.parse(readFileSync(configPath, "utf8"));
  assert.equal(file.keypairPath, keyPath);
  const key = loadProviderKey({ keypairPath: file.keypairPath, wallet: file.wallet });
  assert.ok(key.ok, key.ok ? "" : key.message);
  assert.match(run.out.join("\n"), new RegExp(`New provider wallet: ${file.wallet}`));
  assert.match(run.out.join("\n"), /BACK IT UP NOW/);
  assertNoSecret(keyPath, [...run.out, ...run.err]);

  // doctor's signing-key line passes against this config.
  const parsed = (await import("../src/config.js")).parseProviderConfig(file, {});
  assert.ok(parsed.ok);
  const chain = fakeChain(null);
  const result = await runDoctor({ config: parsed.config, chain, key, fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }) as never, canWrite: () => true });
  assert.equal(result.checks.find((c) => c.name === "Signing key")?.status, "pass");

  // wallet address reads the configured key and prints its address only.
  const address = io();
  assert.equal(await runCli(["wallet", "address", "--config", configPath], address.io), 0, address.err.join("\n"));
  assert.deepEqual(address.out, [file.wallet]);
  assertNoSecret(keyPath, [...address.out, ...address.err]);
});

test("init refuses --wallet with --new-wallet, and an existing config before any key is made", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rap-wallet-"));
  const keyPath = join(dir, "key.json");
  const configPath = join(dir, "provider.json");
  const both = io({ defaultWalletPath: keyPath });
  assert.equal(await runCli(["init", "--new-wallet", "--wallet", provider.publicKey.toBase58(), "--config", configPath], both.io), 1);
  assert.ok(!existsSync(keyPath));
  writeFileSync(configPath, "{}");
  const again = io({ defaultWalletPath: keyPath });
  assert.equal(await runCli(["init", "--new-wallet", "--config", configPath], again.io), 1);
  assert.ok(!existsSync(keyPath), "no key is made when the config cannot be written");
});

test("RAP-TUT-WALLET-S4: wallet new refuses an existing file, overwrites nothing and names its address", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rap-wallet-"));
  const keyPath = join(dir, "provider-wallet.json");
  const existing = Keypair.generate();
  const text = JSON.stringify(Array.from(existing.secretKey));
  writeFileSync(keyPath, text, { mode: 0o600 });
  const run = io();
  assert.equal(await runCli(["wallet", "new", "--out", keyPath], run.io), 1);
  assert.equal(readFileSync(keyPath, "utf8"), text);
  assert.match(run.err.join("\n"), new RegExp(`already exists; nothing was overwritten\\. It holds the wallet ${existing.publicKey.toBase58()}`));
  assertNoSecret(keyPath, [...run.out, ...run.err]);
});

test("wallet new writes a new key at --out, never printing it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rap-wallet-"));
  const keyPath = join(dir, "nested", "buyer.json");
  const run = io();
  assert.equal(await runCli(["wallet", "new", "--out", keyPath], run.io), 0, run.err.join("\n"));
  const address = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(keyPath, "utf8")) as number[])).publicKey.toBase58();
  assert.match(run.out.join("\n"), new RegExp(address));
  assertNoSecret(keyPath, [...run.out, ...run.err]);
});

function tokenSetup(overrides: Parameters<typeof configFile>[0] = {}, ask?: (q: string) => Promise<string>) {
  const dir = mkdtempSync(join(tmpdir(), "rap-token-"));
  const keypairPath = join(dir, "key.json");
  writeFileSync(keypairPath, JSON.stringify(Array.from(provider.secretKey)), { mode: 0o600 });
  const configPath = join(dir, "provider.json");
  writeFileSync(configPath, JSON.stringify({ ...configFile(overrides), keypairPath }));
  const chain: FakeChain = fakeChain(null);
  chain.accounts.delete(ata(provider.publicKey).toBase58());
  let chainMade = 0;
  const run = io({ chain: () => (chainMade++, chain), ...(ask ? { ask } : {}) });
  return { ...run, chain, keypairPath, configPath, chainMade: () => chainMade, cli: (args: string[]) => runCli(["token-account", ...args, "--config", configPath], run.io) };
}

test("RAP-TUT-WALLET-S2: token-account states the cost, asks, creates the account once, and doctor then passes", async () => {
  const questions: string[] = [];
  const t = tokenSetup({}, async (q) => (questions.push(q), "y"));
  assert.equal(await t.cli([]), 0, t.err.join("\n"));
  assert.match(t.out.join("\n"), /Cost: about 0\.002 SOL \(0\.002 rent kept in the account, plus the network fee\)/);
  assert.deepEqual(questions, ["Create it? [y/N] "]);
  assert.equal(t.chain.sent.length, 1);
  const [ix] = t.chain.sent[0];
  assert.equal(ix.programId.toBase58(), "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
  assert.equal(ix.keys[1].pubkey.toBase58(), ata(provider.publicKey).toBase58());
  assert.equal(ix.keys[2].pubkey.toBase58(), provider.publicKey.toBase58());
  assertNoSecret(t.keypairPath, [...t.out, ...t.err]);

  // The account now exists: a second run sends nothing.
  t.chain.accounts.set(ata(provider.publicKey).toBase58(), fakeChain(null).accounts.get(ata(provider.publicKey).toBase58())!);
  assert.equal(await t.cli([]), 0);
  assert.equal(t.chain.sent.length, 1);
  assert.match(t.out.join("\n"), /already exists\. Nothing was sent\./);
  const key = loadProviderKey({ keypairPath: t.keypairPath, wallet: provider.publicKey.toBase58() });
  const doctor = await runDoctor({ config: config({ keypairPath: t.keypairPath }), chain: t.chain, key, fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }) as never, canWrite: () => true });
  assert.equal(doctor.checks.find((c) => c.name === "USDC token account")?.status, "pass");
});

test("token-account sends nothing when the answer is no, with no prompt and no --yes, or when the wallet is short of SOL", async () => {
  const no = tokenSetup({}, async () => "n");
  assert.equal(await no.cli([]), 1);
  assert.equal(no.chain.sent.length, 0);

  const silent = tokenSetup();
  assert.equal(await silent.cli([]), 1);
  assert.match(silent.err.join("\n"), /--yes/);
  assert.equal(silent.chain.sent.length, 0);
  assert.equal(await silent.cli(["--yes"]), 0, silent.err.join("\n"));
  assert.equal(silent.chain.sent.length, 1);

  const poor = tokenSetup({}, async () => "y");
  poor.chain.accounts.get(provider.publicKey.toBase58())!.lamports = 1_000n;
  assert.equal(await poor.cli([]), 1);
  assert.match(poor.err.join("\n"), /faucet\.solana\.com/);
  assert.equal(poor.chain.sent.length, 0);
});

test("RAP-TUT-WALLET-S6: token-account on mainnet refuses without --mainnet before reading or sending anything", async () => {
  const t = tokenSetup({ network: "solana-mainnet-beta", rpcUrl: "https://rpc.example.org", upstream: { baseUrl: "https://api.example.org/v1", apiKeyEnv: "X" } } as never, async () => "y");
  assert.equal(await t.cli([]), 1);
  assert.match(t.err.join("\n"), /--mainnet/);
  assert.equal(t.chainMade(), 0);
});

test("token-account: a SOL-paid provider needs none", async () => {
  const t = tokenSetup({ price: { currency: "SOL", inputPerMillion: "0.01", outputPerMillion: "0.05", maxOutputTokens: 500 }, budgets: { enabled: true } } as never);
  assert.equal(await t.cli([]), 0, t.err.join("\n"));
  assert.match(t.out.join("\n"), /needs no token account/);
  assert.equal(t.chainMade(), 0);
});

// Windows: permissions are an access list read and set with PowerShell and icacls. These run on any OS with
// a stand-in for those programs; the real ones run in the windows-latest CI job (S1 above, on that runner).
const ME = "S-1-5-21-1-2-3-1001";
const USERS = "S-1-5-32-545";
function fakeWindows(initial: string[]) {
  const allowed = [...initial];
  const calls: string[][] = [];
  const fs: WalletFs = {
    platform: "win32",
    run: (file, args) => {
      calls.push([file, ...args]);
      if (file === "powershell.exe") return [...allowed.map((sid) => `ALLOW ${sid}`), `ME ${ME}`].join("\r\n");
      if (file === "icacls.exe") {
        if (args.includes("/inheritance:r")) allowed.splice(0, allowed.length, ME);
        const removed = args.indexOf("/remove:g");
        if (removed >= 0) allowed.splice(0, allowed.length, ...allowed.filter((sid) => `*${sid}` !== args[removed + 1]));
        return "processed file";
      }
      throw new Error(`unexpected ${file}`);
    },
  };
  return { fs, calls, allowed };
}

test("RAP-TUT-WALLET-S7: on Windows a key file other accounts can read is refused, with the protect command as the fix", () => {
  const dir = mkdtempSync(join(tmpdir(), "rap-win-"));
  const keyPath = join(dir, "key.json");
  writeFileSync(keyPath, JSON.stringify(Array.from(provider.secretKey)));
  const open = fakeWindows([ME, "S-1-5-18", USERS]);
  const refused = loadProviderKey({ keypairPath: keyPath, wallet: provider.publicKey.toBase58(), walletFs: open.fs, fileMode: () => 0o666 });
  assert.equal(refused.ok, false);
  assert.match(refused.ok ? "" : refused.message, new RegExp(`other Windows accounts \\(${USERS}\\); run: rap-provider wallet protect --key`));

  // Mode bits mean nothing on Windows (every file reads as 666): a private access list passes.
  const closed = fakeWindows([ME, "S-1-5-18", "S-1-5-32-544"]);
  const loaded = loadProviderKey({ keypairPath: keyPath, wallet: provider.publicKey.toBase58(), walletFs: closed.fs, fileMode: () => 0o666 });
  assert.ok(loaded.ok, loaded.ok ? "" : loaded.message);

  // A failure to read the access list is not taken as private.
  const broken: WalletFs = { platform: "win32", run: () => { throw new Error("no powershell"); } };
  assert.match(keyFileExposure(keyPath, broken) ?? "", /permissions could not be read \(no powershell\); run: rap-provider wallet protect/);
});

test("on Windows, protect removes inheritance and grants the current user only, by SID", () => {
  const dir = mkdtempSync(join(tmpdir(), "rap-win-"));
  const keyPath = join(dir, "key.json");
  writeFileSync(keyPath, "[]");
  const win = fakeWindows([ME, USERS, "S-1-1-0"]);
  protectKeyFile(keyPath, win.fs);
  assert.deepEqual(win.calls.find((c) => c[0] === "icacls.exe"), ["icacls.exe", keyPath, "/inheritance:r", "/grant:r", `*${ME}:F`]);
  assert.deepEqual(win.allowed, [ME]);
  assert.equal(keyFileExposure(keyPath, win.fs), undefined);

  // A new wallet on Windows goes through the same protection.
  const fresh = fakeWindows([ME, USERS]);
  const made = createWalletFile(join(dir, "new.json"), fresh.fs);
  assert.ok(made.ok);
  assert.deepEqual(fresh.allowed, [ME]);
});

test("on Windows, a file that stays readable by others is reported, not called private", () => {
  const dir = mkdtempSync(join(tmpdir(), "rap-win-"));
  const keyPath = join(dir, "key.json");
  const stubborn: WalletFs = { platform: "win32", run: (file) => (file === "powershell.exe" ? `ALLOW ${ME}\r\nALLOW ${USERS}\r\nME ${ME}` : "ok") };
  const made = createWalletFile(keyPath, stubborn);
  assert.equal(made.ok, false);
  assert.match(made.ok ? "" : made.message, /could not be made private \(other accounts can still read the key file \(S-1-5-32-545\)\)\. Run: rap-provider wallet protect/);
  assert.ok(existsSync(keyPath), "the key is kept, so an address already shared is not lost");
});

test("wallet protect makes a readable key file private on this OS", { skip: isWindows }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "rap-wallet-"));
  const keyPath = join(dir, "key.json");
  writeFileSync(keyPath, JSON.stringify(Array.from(provider.secretKey)), { mode: 0o644 });
  assert.match(keyFileExposure(keyPath) ?? "", /wallet protect/);
  const run = io();
  assert.equal(await runCli(["wallet", "protect", "--key", keyPath], run.io), 0, run.err.join("\n"));
  assert.equal(statSync(keyPath).mode & 0o777, 0o600);
});
