#!/usr/bin/env node
/**
 * CLI smoke run of the built kit on the runner's own OS (#1369, RAP-TUT-WALLET-S1, S3, S4, S7):
 * init --new-wallet, wallet address, doctor's signing-key check, a key file other accounts can read
 * refused and then fixed by `wallet protect`, register --dry-run and start. Devnet reads only;
 * nothing is signed, sent or funded. The home folder is a temporary one, so the runner's own is
 * untouched, and no secret is printed.
 *
 *   node ci/cli-smoke.mjs   (from packages/provider-kit, after npm run build)
 */
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const kit = resolve(fileURLToPath(new URL("..", import.meta.url)));
const cli = join(kit, "dist", "src", "cli.js");
const { keyFileExposure } = await import(new URL("../dist/src/wallet.js", import.meta.url).href);
const windows = process.platform === "win32";
const home = mkdtempSync(join(tmpdir(), "rap-smoke-home-"));
const work = mkdtempSync(join(tmpdir(), "rap-smoke-"));
const env = { ...process.env, HOME: home, USERPROFILE: home, PORT: "18787" };
delete env.RAP_PROVIDER_KEYPAIR_PATH;

let failed = 0;
const step = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
  if (!ok) failed += 1;
};
const run = (...args) => {
  const r = spawnSync(process.execPath, [cli, ...args], { cwd: work, env, encoding: "utf8" });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
};
const keyPath = join(home, ".config", "rap", "provider-wallet.json");

// S1: a new wallet and a config pointing at it.
const init = run("init", "--new-wallet");
step("init --new-wallet exits 0", init.code === 0, init.err.trim());
step("key file written to the default place", existsSync(keyPath), keyPath);
step("the key file is private", existsSync(keyPath) && keyFileExposure(keyPath) === undefined, existsSync(keyPath) ? keyFileExposure(keyPath) ?? "" : "missing");
if (windows && existsSync(keyPath)) console.log(execFileSync("icacls.exe", [keyPath], { encoding: "utf8" }).replace(home, "<home>").trim());
else if (existsSync(keyPath)) console.log(`mode ${(statSync(keyPath).mode & 0o777).toString(8)}`);
const config = JSON.parse(readFileSync(join(work, "provider.json"), "utf8"));
const secret = existsSync(keyPath) ? readFileSync(keyPath, "utf8") : "<none>";
step("no secret printed by init", !init.out.includes(secret) && !init.out.includes(JSON.parse(secret === "<none>" ? "[]" : secret).slice(0, 32).join(",")));

// wallet address prints the configured wallet.
const address = run("wallet", "address");
step("wallet address names the configured wallet", address.code === 0 && address.out.trim() === config.wallet, address.out.trim());

// S4: a second wallet new at the same place refuses and overwrites nothing.
const again = run("wallet", "new");
step("wallet new refuses an existing key file", again.code === 1 && readFileSync(keyPath, "utf8") === secret && again.err.includes(config.wallet));

// doctor: the signing-key check passes (the wallet is unfunded, so doctor as a whole fails; that is expected).
const doctorCheck = () => {
  const d = run("doctor", "--json");
  try {
    return JSON.parse(d.out).checks.find((c) => c.name === "Signing key");
  } catch {
    return undefined;
  }
};
const signing = doctorCheck();
step("doctor's signing-key check passes", signing?.status === "pass", signing ? signing.detail : "doctor did not reach the key check (RPC unreachable?)");

// S7: a key file other accounts can read is refused, and wallet protect fixes it.
if (windows) execFileSync("icacls.exe", [keyPath, "/grant", "*S-1-5-32-545:R"]); // BUILTIN\Users
else chmodSync(keyPath, 0o644);
const exposed = doctorCheck();
step("a key file others can read is refused", exposed?.status === "fail" && /wallet protect/.test(exposed.detail), exposed?.detail ?? "");
const protect = run("wallet", "protect");
step("wallet protect makes it private again", protect.code === 0 && keyFileExposure(keyPath) === undefined, (protect.out + protect.err).trim());
step("doctor's signing-key check passes after protect", doctorCheck()?.status === "pass");

// S3: register --dry-run with a public address (nothing is signed or sent).
writeFileSync(join(work, "provider.json"), JSON.stringify({ ...config, publicUrl: "https://provider.example.org" }, null, 2));
const dry = run("register", "--dry-run");
step("register --dry-run exits 0", dry.code === 0 && /Dry run: nothing was signed or sent\./.test(dry.out), (dry.err || dry.out.split("\n").at(-1) || "").trim());
writeFileSync(join(work, "provider.json"), JSON.stringify(config, null, 2));

// S3: start serves, then stops.
await new Promise((done) => {
  const child = spawn(process.execPath, [cli, "start"], { cwd: work, env });
  let output = "";
  const finish = (ok, detail) => {
    step("start serves the endpoint", ok, detail);
    child.kill();
    done();
  };
  const timer = setTimeout(() => finish(false, `no listening line in 30 s: ${output.slice(-300)}`), 30_000);
  const watch = (chunk) => {
    output += chunk;
    if (/is listening on :18787/.test(output)) {
      clearTimeout(timer);
      fetch("http://127.0.0.1:18787/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: config.model, messages: [{ role: "user", content: "hi" }] }) })
        .then((r) => finish(r.status === 402, `unpaid call answered ${r.status} (402 expected)`))
        .catch((e) => finish(false, String(e)));
    }
  };
  child.stdout.on("data", watch);
  child.stderr.on("data", watch);
  child.on("exit", (code) => {
    if (!/is listening/.test(output)) {
      clearTimeout(timer);
      finish(false, `exited ${code}: ${output.slice(-300)}`);
    }
  });
});

console.log(failed === 0 ? `All steps passed on ${process.platform}.` : `${failed} step(s) failed on ${process.platform}.`);
process.exit(failed === 0 ? 0 : 1);
