import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Keypair } from "@solana/web3.js";
import { DEVNET_AGENT_REGISTRY_PROGRAM_ID, MAINNET_AGENT_REGISTRY_PROGRAM_ID } from "8004-solana";
import { SOLANA_AGENT_REGISTRY, agentRegistryId } from "@redditech/agent-protocol/solana-agent-registry";
import { runCli } from "../src/cli.js";
import { providerAdl, providerAgentRegistration } from "../src/adl.js";
import { createProviderHandler } from "../src/handler.js";
import { createMockUpstream } from "../src/upstream.js";
import { MemoryNonceReplayStore } from "@redditech/x402-solana";
import type { AgentRegistryAgent, AgentRegistryClient } from "../src/agent-registry.js";
import type { ListingFetch } from "../src/listing.js";
import { config, configFile, fakeChain, provider } from "./helpers.js";

const wallet = provider.publicKey.toBase58();
const PUBLIC = "https://provider.example.org";
const URI = `${PUBLIC}/.well-known/agent-registration.json`;
const ASSET = Keypair.generate().publicKey.toBase58();
const STRANGER = Keypair.generate().publicKey.toBase58();
const file = (overrides = {}) => configFile({ publicUrl: PUBLIC, listing: { appUrl: "https://app.example.org" }, ...overrides });

const handlerFor = (c: ReturnType<typeof config>) => createProviderHandler(c, { chain: fakeChain(null), upstream: createMockUpstream(), replayStore: new MemoryNonceReplayStore(), signMessage: () => new Uint8Array(64) });

class FakeRegistry implements AgentRegistryClient {
  agents = new Map<string, AgentRegistryAgent>();
  balance = 50_000_000n;
  calls: string[] = [];
  failRegister = false;
  async load(asset: string) { return this.agents.get(asset) ?? null; }
  async findByWallet(w: string) { return [...this.agents.values()].filter((a) => a.agentWallet === w || a.owner === w).map((a) => a.asset); }
  async balanceLamports() { return this.balance; }
  async register(uri: string) {
    this.calls.push(`register ${uri}`);
    if (this.failRegister) throw new Error("no");
    this.agents.set(ASSET, { asset: ASSET, owner: wallet, agentWallet: null, uri });
    return { asset: ASSET, signature: "sig-register" };
  }
  async setWallet(asset: string) { this.calls.push(`wallet ${asset}`); this.agents.get(asset)!.agentWallet = wallet; return "sig-wallet"; }
  async setUri(asset: string, uri: string) { this.calls.push(`uri ${asset}`); this.agents.get(asset)!.uri = uri; return "sig-uri"; }
}

/** Serves the registration file the provider at PUBLIC would serve for a given config file. */
function servingFetch(served: () => unknown, status = 200): ListingFetch {
  return async (url) => (url === URI ? { ok: status === 200, status, json: async () => served() } : { ok: false, status: 404, json: async () => ({}) });
}

function setup(fileValue = file()) {
  const dir = mkdtempSync(join(tmpdir(), "rap-agent-registry-"));
  const path = join(dir, "provider.json");
  const keypairPath = join(dir, "key.json");
  writeFileSync(keypairPath, JSON.stringify([...provider.secretKey]), { mode: 0o600 });
  writeFileSync(path, JSON.stringify({ ...fileValue, keypairPath }));
  const registry = new FakeRegistry();
  const out: string[] = [];
  const err: string[] = [];
  // The provider serves what its current config file makes.
  const current = () => {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    const made = providerAgentRegistration(config(raw));
    assert.ok(made.ok);
    return made.file;
  };
  const run = (args: string[], fetchImpl: ListingFetch = servingFetch(current)) =>
    runCli(["agent-registry", ...args, "--config", path], { out: (t) => out.push(t), err: (t) => err.push(t), env: {}, chain: () => fakeChain(null), fetchImpl, agentRegistry: async () => registry });
  return { path, registry, out, err, run, saved: () => JSON.parse(readFileSync(path, "utf8")) };
}

test("the kit's registry programs are the ones 8004-solana ships", () => {
  assert.equal(SOLANA_AGENT_REGISTRY["solana-mainnet-beta"].program, MAINNET_AGENT_REGISTRY_PROGRAM_ID.toBase58());
  assert.equal(SOLANA_AGENT_REGISTRY["solana-devnet"].program, DEVNET_AGENT_REGISTRY_PROGRAM_ID.toBase58());
});

test("the provider serves its registration file, and its ADL names the asset once one is set", async () => {
  const before = config(file());
  const handler = handlerFor(before);
  const response = await handler(new Request(URI));
  assert.equal(response.status, 200);
  const served = await response.json();
  assert.equal(served.type, "https://eips.ethereum.org/EIPS/eip-8004#registration-v1");
  assert.equal(served.x402Support, true);
  assert.deepEqual(served.services.map((s: { name: string }) => s.name), ["web", "RAP-ADL", "RAP-provider", "agentWallet"]);
  assert.equal(served.services[0].endpoint, `https://app.example.org/agents/${wallet}`);
  const after = config(file({ solanaAgentRegistry: { asset: ASSET } }));
  const identity = (providerAdl(after).extensions as { identity: { registrations: unknown } }).identity;
  assert.deepEqual(identity.registrations, [{ agentId: ASSET, agentRegistry: agentRegistryId("solana-devnet") }]);
  const withAsset = providerAgentRegistration(after);
  assert.ok(withAsset.ok && withAsset.file.registrations?.[0].agentId === ASSET);
});

test("a local provider has no registration file to serve", async () => {
  const handler = handlerFor(config(file({ publicUrl: "http://localhost:8787" })));
  assert.equal((await handler(new Request("http://localhost:8787/.well-known/agent-registration.json"))).status, 404);
});

test("the config takes the asset from the file or RAP_SOLANA_AGENT_ASSET and refuses a bad one", () => {
  assert.equal(config(file(), { RAP_SOLANA_AGENT_ASSET: ASSET }).solanaAgentRegistry.asset, ASSET);
  assert.throws(() => config(file({ solanaAgentRegistry: { asset: "nope" } })), /solanaAgentRegistry.asset/);
  assert.throws(() => config(file({ solanaAgentRegistry: { image: "http://example.org/a.png" } })), /solanaAgentRegistry.image/);
});

test("RAP-8004-KIT-S1: register creates one asset, sets the agent wallet to payTo and records it", async () => {
  const t = setup();
  assert.equal(await t.run(["register"]), 0, t.err.join("\n"));
  assert.deepEqual(t.registry.calls, [`register ${URI}`, `wallet ${ASSET}`]);
  assert.equal(t.saved().solanaAgentRegistry.asset, ASSET);
  const agent = t.registry.agents.get(ASSET)!;
  assert.equal(agent.agentWallet, wallet);
  assert.equal(agent.uri, URI);
  // Once the provider serves the new config, status reports the two-way link.
  t.out.length = 0;
  assert.equal(await t.run(["status"]), 0, t.out.join("\n"));
  assert.match(t.out.join("\n"), /linked/);
});

test("RAP-8004-KIT-S2: too little SOL stops before anything is signed", async () => {
  const t = setup();
  t.registry.balance = 4_000_000n;
  assert.equal(await t.run(["register"]), 1);
  assert.deepEqual(t.registry.calls, []);
  assert.match(t.err.join("\n"), /needs at least 0\.01 SOL .* holds 0\.004 SOL\. Nothing was sent\./);
  assert.equal(t.saved().solanaAgentRegistry, undefined);
});

test("RAP-8004-KIT-S3: a price change keeps one asset and the served file follows the config", async () => {
  const t = setup();
  assert.equal(await t.run(["register"]), 0);
  const saved = t.saved();
  writeFileSync(t.path, JSON.stringify({ ...saved, price: { ...saved.price, inputPerMillion: "4" } }));
  assert.equal(await t.run(["update"]), 0, t.err.join("\n"));
  assert.match(t.out.at(-1)!, /up to date/);
  assert.equal(await t.run(["register"]), 0);
  assert.match(t.out.at(-1)!, /Already on the Solana Agent Registry/);
  assert.deepEqual(t.registry.calls, [`register ${URI}`, `wallet ${ASSET}`], "nothing sent twice");
  assert.equal(t.registry.agents.size, 1);
});

test("register refuses while the provider does not serve the current file", async () => {
  const t = setup();
  assert.equal(await t.run(["register"], servingFetch(() => ({ stale: true }))), 1);
  assert.match(t.err.join("\n"), /does not serve the file this config makes/);
  assert.equal(await t.run(["register"], servingFetch(() => ({}), 404)), 1);
  assert.match(t.err.join("\n"), /answered 404/);
  assert.deepEqual(t.registry.calls, []);
});

test("register adopts an asset this wallet already owns instead of making a second", async () => {
  const t = setup();
  t.registry.agents.set(ASSET, { asset: ASSET, owner: wallet, agentWallet: null, uri: URI });
  assert.equal(await t.run(["register"]), 0);
  assert.deepEqual(t.registry.calls, []);
  assert.equal(t.saved().solanaAgentRegistry.asset, ASSET);
  // update then finishes the agent wallet.
  assert.equal(await t.run(["update"]), 0, t.err.join("\n"));
  assert.deepEqual(t.registry.calls, [`wallet ${ASSET}`]);
});

test("status names what is wrong when the record's agent wallet is someone else's", async () => {
  const t = setup(file({ solanaAgentRegistry: { asset: ASSET } }));
  t.registry.agents.set(ASSET, { asset: ASSET, owner: wallet, agentWallet: STRANGER, uri: URI });
  assert.equal(await t.run(["status"]), 1);
  assert.match(t.out.join("\n"), /NOT linked:\n  registry side: .* not the ADL payTo/);
});

test("update refuses an asset owned by another wallet", async () => {
  const t = setup(file({ solanaAgentRegistry: { asset: ASSET } }));
  t.registry.agents.set(ASSET, { asset: ASSET, owner: STRANGER, agentWallet: STRANGER, uri: "https://elsewhere.example" });
  assert.equal(await t.run(["update"]), 1);
  assert.match(t.err.join("\n"), /owned by .* not this wallet/);
  assert.deepEqual(t.registry.calls, []);
});

test("dry run sends nothing and records nothing", async () => {
  const t = setup();
  assert.equal(await t.run(["register", "--dry-run"]), 0);
  assert.deepEqual(t.registry.calls, []);
  assert.equal(t.saved().solanaAgentRegistry, undefined);
  assert.match(t.out.at(-1)!, /Dry run: nothing was signed or sent/);
});

test("a failed registration records nothing and says how to retry", async () => {
  const t = setup();
  t.registry.failRegister = true;
  assert.equal(await t.run(["register"]), 1);
  assert.equal(t.saved().solanaAgentRegistry, undefined);
  assert.match(t.err.join("\n"), /finds an asset this wallet already owns/);
});

test("on mainnet, writes need --mainnet and nothing is sent without it", async () => {
  const t = setup(file({ network: "solana-mainnet-beta", rpcUrl: "https://rpc.example.org" }));
  const code = await t.run(["register"]);
  assert.equal(code, 1);
  assert.deepEqual(t.registry.calls, []);
  assert.match(t.err.join("\n"), /again with --mainnet to confirm\. Nothing was sent\./);
});

test("agent-registry needs an action", async () => {
  const t = setup();
  assert.equal(await t.run([]), 1);
});
