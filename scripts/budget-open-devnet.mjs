#!/usr/bin/env node
// Open a DEVNET Reddi Agent Protocol Budget from a keypair and hand its key to the buyer skill.
// Mirrors the /budget page: prepare -> wallet signs the authorization -> start -> sign + send
// open_budget -> activate. The keypair comes in on stdin (never a file); the Budget key is written
// straight to the buyer skill's config file (mode 600) and is never printed.
//
//   op read "op://<vault>/<item>/<file>" | node scripts/budget-open-devnet.mjs --provider humaniser --total 1 --email hello@reddi.tech
//
// Options: --app (default https://devnet.agent-protocol.reddi.tech), --provider <id or name part, comma-separated
// for up to 4>, --total <USDC, default 1>, --email <alert email>, --judged (default: no judge, release on completion),
// --open-hours <24|72|168, default the server's>, --key-file <name in the config folder, default buyer.env>,
// --rpc (default https://api.devnet.solana.com), --dry-run (prepare only, signs and sends nothing).
// Needs @solana/web3.js v1 resolvable from the current folder.
import { createPrivateKey, sign as edSign } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync, renameSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Connection, Keypair, Transaction } from "@solana/web3.js";

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt; };
const flag = (name) => args.includes(`--${name}`);
const APP = opt("app", "https://devnet.agent-protocol.reddi.tech").replace(/\/+$/, "");
const PROVIDERS = (opt("provider", "humaniser") || "").toLowerCase().split(",").map((x) => x.trim()).filter(Boolean);
const OPEN_HOURS = opt("open-hours", undefined);
const KEY_FILE = opt("key-file", "buyer.env");
if (!/^[A-Za-z0-9._-]+$/.test(KEY_FILE)) { console.error("STOP: --key-file is a file name in the config folder, not a path."); process.exit(2); }
const TOTAL = opt("total", "1");
const EMAIL = opt("email", "");
const RPC = opt("rpc", "https://api.devnet.solana.com");
const DRY = flag("dry-run");
const configDir = process.env.RAP_CONFIG_DIR || join(homedir(), ".config", "reddi-agent-protocol");

const die = (m) => { console.error(`STOP: ${m}`); process.exit(2); };
async function api(path, body) {
  const res = await fetch(`${APP}${path}`, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 300) }; }
  if (!res.ok) die(`${path} answered ${res.status}: ${json?.error?.code ?? ""} ${json?.error?.message ?? json.raw ?? ""}`);
  return json;
}

const stdin = readFileSync(0, "utf8").trim();
let secret;
try { secret = Uint8Array.from(JSON.parse(stdin)); } catch { die("stdin is not a Solana keypair JSON array."); }
if (secret.length !== 64) die("the keypair must be 64 bytes.");
const payer = Keypair.fromSecretKey(secret);
const seed = Buffer.from(secret.slice(0, 32));
const edKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" });
if (!EMAIL || !EMAIL.includes("@")) die("give --email for the Budget's alerts.");

// 1. What this server offers. Refuse anything that is not devnet.
const offer = await api("/api/budget/v1/prepare");
if (!/devnet/i.test(String(offer.network))) die(`this server is ${offer.network}, not devnet. Nothing was signed.`);
if (!offer.open) die("Budgets are not open on this server right now.");
if (offer.emailConfirm) die("this server wants the alert email confirmed by link first; open one Budget on the page instead.");
if (PROVIDERS.length === 0 || PROVIDERS.length > 4) die("name 1 to 4 providers with --provider.");
const picked = PROVIDERS.map((want) => {
  const p = offer.providers.find((x) => x.id.toLowerCase() === want) ?? offer.providers.find((x) => `${x.id} ${x.name}`.toLowerCase().includes(want));
  if (!p) die(`no provider matches "${want}". Offered: ${offer.providers.map((x) => `${x.id} (${x.name})`).join(", ")}`);
  return p;
});
const provider = picked[0];
if (picked.some((p) => p.token !== provider.token)) die("a Budget holds one token: pick providers paid in the same token.");
let openHours;
if (OPEN_HOURS !== undefined) {
  openHours = Number(OPEN_HOURS);
  if (!offer.openHours) die("this server has no open-period choice yet; leave out --open-hours.");
  if (!offer.openHours.choices.includes(openHours)) die(`--open-hours must be one of ${offer.openHours.choices.join(", ")}.`);
}
const names = picked.map((p) => `${p.name} [${p.id}]`).join(", ");
const token = offer.tokens[provider.token];
if (!token) die(`${provider.token} is not offered here.`);
const [whole, frac = ""] = TOTAL.split(".");
const total = (BigInt(whole) * 10n ** BigInt(token.decimals) + BigInt((frac + "0".repeat(token.decimals)).slice(0, token.decimals) || "0")).toString();
console.log(`Server: ${APP} (${offer.network})`);
console.log(`Payer: ${payer.publicKey.toBase58()}`);
console.log(`Providers: ${names}, paid in ${provider.token}`);
console.log(`Open for: ${openHours ?? offer.openHours?.default ?? 72} hours`);
console.log(`Total: ${TOTAL} ${provider.token} (${total} base units), judge: ${flag("judged") ? "RAP judge" : "none (release on completion)"}`);

// 2. Prepare: the terms and the text the wallet signs.
const prepared = await api("/api/budget/v1/prepare", { payer: payer.publicKey.toBase58(), token: provider.token, total, providerIds: picked.map((p) => p.id), email: EMAIL, judged: flag("judged"), ...(openHours !== undefined ? { openHours } : {}) });
console.log(`Budget address: ${prepared.budget}`);
if (DRY) { console.log("Dry run: nothing signed or sent."); process.exit(0); }

// 3. Sign the authorization the way a wallet's signMessage does (raw Ed25519 over the bytes).
const message = Buffer.from(prepared.message, "base64");
const signature = edSign(null, message, edKey).toString("base64");

// 4. Start: the relay's record, the agent key (shown once) and the open transaction.
const started = await api("/api/budget/v1/start", { terms: prepared.terms, signature });
const key = started.key;
if (typeof key !== "string" || !/^rap_budget_[A-Za-z0-9_-]{20,100}\.[0-9a-f]{32}$/.test(key)) die("the server did not return a Budget key.");
// Save the key first, so it is never lost even if a later step fails.
mkdirSync(configDir, { recursive: true, mode: 0o700 });
const file = join(configDir, KEY_FILE);
const kept = existsSync(file) ? readFileSync(file, "utf8").split(/\r?\n/).filter((l) => l && !/^RAP_BUDGET_(KEY|NETWORK)=/.test(l)) : [];
writeFileSync(`${file}.tmp`, [...kept, "RAP_BUDGET_NETWORK=devnet", `RAP_BUDGET_KEY=${key}`, ""].join("\n"), { mode: 0o600 });
renameSync(`${file}.tmp`, file);
chmodSync(file, 0o600);
console.log(`Budget key saved to ${file} (not shown).`);

// 5. Sign and send open_budget from the payer.
const tx = Transaction.from(Buffer.from(started.transaction, "base64"));
if (!tx.feePayer?.equals(payer.publicKey)) die("the open transaction is not paid by this payer.");
tx.partialSign(payer);
const connection = new Connection(RPC, "confirmed");
const sig = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: false });
console.log(`open_budget sent: ${sig}`);
const latest = await connection.getLatestBlockhash();
await connection.confirmTransaction({ signature: sig, ...latest }, "finalized");
console.log("open_budget finalized.");

// 6. Activate: the relay checks the Budget on chain and switches the key on.
for (let i = 0; i < 40; i++) {
  const a = await api("/api/budget/v1/activate", { id: started.id });
  if (a.status === "open") { console.log(`Budget OPEN: ${a.budget ?? prepared.budget}. The buyer skill can pay ${names} now.`); process.exit(0); }
  await new Promise((r) => setTimeout(r, 5000));
}
die("the Budget did not activate within ~3 minutes. Run activate again later; the key is saved.");
