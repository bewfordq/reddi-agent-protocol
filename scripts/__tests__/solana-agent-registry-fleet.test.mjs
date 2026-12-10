import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { assetEnvName, collectionBytes, collectionDocument, collectionPointer, FLEET, loadSdk, main, payToFromRegistration, rawCid, registrationUrl } from "../solana-agent-registry-fleet.mjs";

test("the CID is IPFS's CIDv1 raw sha-256", () => {
  assert.equal(rawCid(Buffer.alloc(0)), "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku");
  assert.match(collectionPointer(), /^c1:bafkrei[a-z2-7]{52}$/);
  assert.ok(collectionPointer().length <= 128);
});

test("the collection is named Reddi Agent Protocol and is pinned as 8004-solana writes JSON", () => {
  assert.equal(collectionDocument().name, "Reddi Agent Protocol");
  assert.equal(collectionBytes().toString("utf8"), JSON.stringify(collectionDocument(), null, 2));
});

test("the fleet is 3 devnet and 9 mainnet providers, each with its own Vercel setting", () => {
  assert.equal(FLEET.devnet.names.length, 3);
  assert.equal(FLEET.mainnet.names.length, 9);
  assert.equal(assetEnvName("writing-style-audd"), "WRITING_STYLE_AUDD_SOLANA_AGENT_ASSET");
  assert.equal(registrationUrl("devnet", "humaniser"), "https://devnet-providers.agent-protocol.reddi.tech/humaniser/.well-known/agent-registration.json");
});

test("payTo comes from the wallet service on the right chain only", () => {
  const payTo = "7cpn7k1EeaM2KsGXWiG2hmNkEWczRsyBD7WaDvRTttb6";
  const file = (chain) => ({ services: [{ name: "agentWallet", endpoint: `${chain}:${payTo}` }] });
  assert.equal(payToFromRegistration("devnet", file(FLEET.devnet.chain)), payTo);
  assert.equal(payToFromRegistration("mainnet", file(FLEET.devnet.chain)), null);
  assert.equal(payToFromRegistration("devnet", {}), null);
});

test("mainnet register refuses without --mainnet and sends nothing", async () => {
  const errors = [];
  assert.equal(await main(["register", "--network", "mainnet"], () => {}, (m) => errors.push(m)), 1);
  assert.match(errors[0], /--mainnet/);
});

test("the SDK and web3.js load when provider-kit is installed", { skip: !existsSync(new URL("../../packages/provider-kit/node_modules/8004-solana/dist/index.js", import.meta.url)) }, async () => {
  const { SolanaSDK, web3 } = await loadSdk();
  assert.equal(typeof SolanaSDK, "function");
  assert.equal(typeof web3.Keypair.generate, "function");
});
