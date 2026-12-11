import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import type { PgPool } from "@redditech/provider-kit";
import { authorised } from "../lib/cron.ts";
import { isProviderName, loadProvider, PROVIDERS, type ProviderName } from "../lib/providers.ts";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(bytes: Uint8Array): string {
  let n = BigInt(`0x${Buffer.from(bytes).toString("hex")}`);
  let out = "";
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    out = `1${out}`;
  }
  return out;
}

function wallet() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
  const pub = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return { address: base58(pub), keypair: JSON.stringify([...seed, ...pub]) };
}

const pool: PgPool = {
  query: async () => ({ rows: [] }),
  connect: async () => {
    throw new Error("not in this test");
  },
};

function env(name: ProviderName, overrides: Record<string, string | undefined> = {}) {
  const entry: { prefix: string; promptPrefix?: string } = PROVIDERS[name];
  const prefix = entry.prefix;
  const w = wallet();
  return {
    PROVIDERS_PUBLIC_ORIGIN: "https://providers.example.com",
    OPENROUTER_API_KEY: "test",
    OPENAI_API_KEY: "test",
    ANTHROPIC_API_KEY: "test",
    SOLANA_RPC_URL: "https://rpc.example.com",
    [`${prefix}_WALLET`]: w.address,
    [`${prefix}_KEYPAIR`]: w.keypair,
    [`${entry.promptPrefix ?? prefix}_PROMPT`]: "Private instructions.",
    ...overrides,
  };
}

const refusal = (name: ProviderName, e: Record<string, string | undefined>, p: () => PgPool | undefined = () => pool) => {
  const loaded = loadProvider(name, e, p);
  assert.equal(loaded.ok, false);
  return (loaded as { message: string }).message;
};

const AUDD_NAMES = ["humaniser-audd", "writing-style-audd", "script-writer-audd"] as const;
const SOL_NAMES = ["humaniser-sol", "writing-style-sol", "script-writer-sol"] as const;
const isAudd = (name: ProviderName) => (AUDD_NAMES as readonly string[]).includes(name);
const isSol = (name: ProviderName) => (SOL_NAMES as readonly string[]).includes(name);

test("only the first-party providers and their AUDD and SOL instances are providers", () => {
  assert.deepEqual(Object.keys(PROVIDERS), ["humaniser", "writing-style", "script-writer", ...AUDD_NAMES, ...SOL_NAMES, "code-review", "build-plan", "research", "cost-estimate"]);
  assert.equal(isProviderName("humaniser"), true);
  assert.equal(isProviderName("api"), false);
  assert.equal(isProviderName("constructor"), false);
  assert.equal(isProviderName("__proto__"), false);
});

for (const name of (Object.keys(PROVIDERS) as ProviderName[]).filter((n) => !isAudd(n) && !isSol(n))) {
  test(`${name} starts on devnet by default, at its own path, and on mainnet only when asked`, () => {
    const devnet = loadProvider(name, env(name), () => pool);
    assert.ok(devnet.ok, devnet.ok ? "" : devnet.message);
    assert.equal(devnet.provider.config.network, "solana-devnet");
    assert.equal(devnet.provider.config.publicUrl, `https://providers.example.com/${name}`);
    const mainnet = loadProvider(name, env(name, { PROVIDERS_NETWORK: "mainnet" }), () => pool);
    assert.ok(mainnet.ok, mainnet.ok ? "" : mainnet.message);
    assert.equal(mainnet.provider.config.network, "solana-mainnet-beta");
  });

  test(`${name} takes Budget calls on devnet with the RAP judge, and judge-free Budget calls on mainnet`, () => {
    const devnet = loadProvider(name, env(name), () => pool);
    assert.ok(devnet.ok, devnet.ok ? "" : devnet.message);
    assert.equal(devnet.provider.config.budgets.enabled, true);
    assert.deepEqual(devnet.provider.config.budgets.acceptedJudges.map((judge) => judge.toBase58()), ["9Zv4HWNRt5WzSjBkbmJnGPtAT7vrcG8NxTzcd2iGF576"]);
    assert.match(devnet.provider.config.name, /^RAP /);
    const mainnet = loadProvider(name, env(name, { PROVIDERS_NETWORK: "mainnet" }), () => pool);
    assert.ok(mainnet.ok, mainnet.ok ? "" : mainnet.message);
    assert.equal(mainnet.provider.config.budgets.enabled, true);
    assert.deepEqual(mainnet.provider.config.budgets.acceptedJudges, []);
  });
}

for (const name of AUDD_NAMES) {
  const usdcName = name.replace(/-audd$/, "") as ProviderName;
  test(`${name} serves mainnet only, priced in AUDD, with its own wallet and the ${usdcName} prompt`, () => {
    assert.match(refusal(name, env(name)), /mainnet only/);
    const mainnet = loadProvider(name, env(name, { PROVIDERS_NETWORK: "mainnet" }), () => pool);
    assert.ok(mainnet.ok, mainnet.ok ? "" : mainnet.message);
    const c = mainnet.provider.config;
    assert.equal(c.network, "solana-mainnet-beta");
    assert.equal(c.publicUrl, `https://providers.example.com/${name}`);
    assert.equal(c.terms.price.currency, "AUDD");
    assert.equal(c.terms.mint!.toBase58(), "AUDDttiEpCydTm7joUMbYddm72jAWXZnCpPZtDoxqBSw");
    assert.match(c.name, /^RAP .* \(AUDD\)$/);
    assert.equal(c.budgets.enabled, true);
    assert.deepEqual(c.budgets.acceptedJudges, []);
    // Same model and limits as the USDC provider it prices in AUDD.
    const usdc = loadProvider(usdcName, env(usdcName, { PROVIDERS_NETWORK: "mainnet" }), () => pool);
    assert.ok(usdc.ok);
    assert.equal(c.model, usdc.provider.config.model);
    assert.deepEqual(c.capacity, usdc.provider.config.capacity);
    assert.notEqual(c.wallet, usdc.provider.config.wallet);
    assert.ok(Number(c.terms.price.inputPerMillion) > Number(usdc.provider.config.terms.price.inputPerMillion));
  });
}

for (const name of SOL_NAMES) {
  const usdcName = name.replace(/-sol$/, "") as ProviderName;
  test(`${name} serves mainnet only, priced in SOL and paid from Budgets only, with its own wallet and the ${usdcName} prompt`, () => {
    assert.match(refusal(name, env(name)), /mainnet only/);
    const mainnet = loadProvider(name, env(name, { PROVIDERS_NETWORK: "mainnet" }), () => pool);
    assert.ok(mainnet.ok, mainnet.ok ? "" : mainnet.message);
    const c = mainnet.provider.config;
    assert.equal(c.network, "solana-mainnet-beta");
    assert.equal(c.publicUrl, `https://providers.example.com/${name}`);
    assert.equal(c.terms.price.currency, "SOL");
    assert.equal(c.terms.mint, null);
    assert.equal(c.sessions.enabled, false);
    assert.match(c.name, /^RAP .* \(SOL\)$/);
    assert.equal(c.budgets.enabled, true);
    assert.deepEqual(c.budgets.acceptedJudges, []);
    // A slice of at least 0.001 SOL, not the default 0.10.
    assert.equal(c.budgets.minReservationBaseUnits, 1_000_000n);
    const usdc = loadProvider(usdcName, env(usdcName, { PROVIDERS_NETWORK: "mainnet" }), () => pool);
    assert.ok(usdc.ok);
    assert.equal(c.model, usdc.provider.config.model);
    assert.deepEqual(c.capacity, usdc.provider.config.capacity);
    assert.notEqual(c.wallet, usdc.provider.config.wallet);
  });
}

test("an AUDD provider needs its own wallet", () => {
  assert.match(refusal("humaniser-audd", env("humaniser-audd", { PROVIDERS_NETWORK: "mainnet", HUMANISER_AUDD_WALLET: undefined })), /HUMANISER_AUDD_WALLET/);
});

test("a provider that is not fully set up does not start, and says which setting is missing", () => {
  assert.match(refusal("humaniser", env("humaniser", { PROVIDERS_NETWORK: "testnet" })), /PROVIDERS_NETWORK/);
  for (const origin of [undefined, "http://providers.example.com", "https://providers.example.com/humaniser", "not a url"]) {
    assert.match(refusal("humaniser", env("humaniser", { PROVIDERS_PUBLIC_ORIGIN: origin })), /PROVIDERS_PUBLIC_ORIGIN/);
  }
  assert.match(refusal("humaniser", env("humaniser", { HUMANISER_WALLET: undefined })), /HUMANISER_WALLET/);
  assert.match(refusal("humaniser", env("humaniser"), () => undefined), /PROVIDER_KIT_DATABASE_URL/);
  assert.match(refusal("humaniser", env("humaniser", { HUMANISER_PROMPT: "" })), /HUMANISER_PROMPT/);
  assert.match(refusal("humaniser", env("humaniser", { HUMANISER_KEYPAIR: undefined })), /HUMANISER_KEYPAIR/);
  // A key for another wallet is refused, and its value is not repeated.
  const other = wallet().keypair;
  const message = refusal("humaniser", env("humaniser", { HUMANISER_KEYPAIR: other }));
  assert.ok(!message.includes(other));
  // The model key is checked too.
  assert.match(refusal("humaniser", env("humaniser", { OPENROUTER_API_KEY: undefined })), /OPENROUTER_API_KEY/);
});

test("the sweep accepts only Vercel Cron's bearer secret", () => {
  assert.equal(authorised("Bearer s3cret", "s3cret"), true);
  assert.equal(authorised("Bearer s3cre", "s3cret"), false);
  assert.equal(authorised("s3cret", "s3cret"), false);
  assert.equal(authorised(null, "s3cret"), false);
  assert.equal(authorised("Bearer ", ""), false);
  assert.equal(authorised("Bearer undefined", undefined), false);
});

test("each provider takes its own Solana Agent Registry asset, never a project-wide one", () => {
  const asset = wallet().address;
  const other = wallet().address;
  const named = loadProvider("humaniser", env("humaniser", { HUMANISER_SOLANA_AGENT_ASSET: asset, RAP_SOLANA_AGENT_ASSET: other }), () => pool);
  assert.ok(named.ok, named.ok ? "" : named.message);
  assert.equal(named.provider.config.solanaAgentRegistry.asset, asset);
  const shared = loadProvider("writing-style", env("writing-style", { RAP_SOLANA_AGENT_ASSET: other }), () => pool);
  assert.ok(shared.ok, shared.ok ? "" : shared.message);
  assert.equal(shared.provider.config.solanaAgentRegistry.asset, undefined);
  assert.match(refusal("script-writer", env("script-writer", { SCRIPT_WRITER_SOLANA_AGENT_ASSET: "not-an-address" })), /solanaAgentRegistry\.asset/);
});
