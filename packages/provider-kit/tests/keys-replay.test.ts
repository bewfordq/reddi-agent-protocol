import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import { loadProviderKey } from "../src/keys.js";
import { FileReplayStore } from "../src/replay.js";

const keypair = Keypair.generate();
const wallet = keypair.publicKey.toBase58();
const file = JSON.stringify([...keypair.secretKey]);
// These cases check mode bits, so they say so on every OS; Windows access lists are tested in wallet.test.ts.
const unixFs = { platform: "linux" as const, run: () => "" };
const load = (overrides: Partial<Parameters<typeof loadProviderKey>[0]> = {}) => loadProviderKey({ keypairPath: "/keys/id.json", wallet, readFile: () => file, fileMode: () => 0o100600, walletFs: unixFs, ...overrides });

test("a key file for the configured wallet loads and signs", () => {
  const result = load();
  assert.ok(result.ok);
  assert.equal(result.key.keypair.publicKey.toBase58(), wallet);
  assert.equal(result.key.signMessage(new Uint8Array([1, 2, 3])).length, 64);
});

test("a missing path, an open file, a wrong wallet and a malformed file are refused without echoing contents", () => {
  const cases = [
    load({ keypairPath: undefined }),
    load({ fileMode: () => 0o100644 }),
    load({ wallet: Keypair.generate().publicKey.toBase58() }),
    load({ readFile: () => "[1,2,3]" }),
    load({ readFile: () => { throw new Error(`ENOENT ${file}`); } }),
    load({ readFile: () => JSON.stringify([...keypair.secretKey.subarray(0, 32), ...Keypair.generate().publicKey.toBytes()]) }),
  ];
  for (const result of cases) {
    assert.equal(result.ok, false);
    assert.ok(!JSON.stringify(result).includes(String(keypair.secretKey[0]) + "," + String(keypair.secretKey[1]) + ","), "no key bytes in the message");
  }
});

test("accepted escrows are remembered across a restart", () => {
  const path = join(mkdtempSync(join(tmpdir(), "rap-replay-")), "nested", "accepted.log");
  const first = new FileReplayStore(path);
  assert.equal(first.checkAndStore("metered-escrow:abc"), true);
  assert.equal(first.checkAndStore("metered-escrow:abc"), false);
  assert.equal(readFileSync(path, "utf8"), "metered-escrow:abc\n");
  first.close();
  const second = new FileReplayStore(path);
  assert.equal(second.size, 1);
  assert.equal(second.checkAndStore("metered-escrow:abc"), false);
  assert.equal(second.checkAndStore("metered-escrow:def"), true);
  assert.throws(() => second.checkAndStore("has space"));
  second.close();
  assert.throws(() => second.checkAndStore("metered-escrow:ghi"), /closed/);
});

test("a batch of keys is written all together or not at all", () => {
  const path = join(mkdtempSync(join(tmpdir(), "rap-replay-")), "accepted.log");
  const store = new FileReplayStore(path);
  assert.equal(store.checkAndStore("x402:nonce:used"), true);
  assert.equal(store.checkAndStoreAll(["x402:tx:sig-1", "x402:nonce:used"]), false);
  assert.equal(readFileSync(path, "utf8"), "x402:nonce:used\n");
  assert.equal(store.checkAndStoreAll(["x402:tx:sig-1", "x402:nonce:new"]), true);
  assert.equal(readFileSync(path, "utf8"), "x402:nonce:used\nx402:tx:sig-1\nx402:nonce:new\n");
  assert.throws(() => store.checkAndStoreAll(["a", "a"]), /distinct/);
  assert.throws(() => store.checkAndStoreAll(["ok", "has space"]));
  store.close();
});

test("a second process cannot share the file, and a dead owner's lock is taken over", () => {
  const path = join(mkdtempSync(join(tmpdir(), "rap-replay-")), "accepted.log");
  // The parent (the test runner) is alive on every OS and is never this process. (pid 1 does not exist on Windows.)
  writeFileSync(`${path}.lock`, String(process.ppid));
  assert.throws(() => new FileReplayStore(path), /another provider process/);
  writeFileSync(`${path}.lock`, "2147483646");
  const store = new FileReplayStore(path);
  assert.equal(store.checkAndStore("k"), true);
  store.close();
});

test("transaction signatures are named in base58 as the cluster names them", async () => {
  const { base58 } = await import("../src/chain.js");
  // Public keys are 32 bytes in the same base58; leading zero bytes become leading 1s.
  for (const bytes of [new Uint8Array(32).fill(7), Uint8Array.from([0, 0, ...new Uint8Array(30).fill(255)]), Keypair.generate().publicKey.toBytes(), new Uint8Array(32)]) {
    assert.equal(base58(bytes), new PublicKey(bytes).toBase58());
  }
});
