/**
 * The installable buyer skill (#1372): public/skills/reddi-agent-protocol-buyer.
 * rap-call is run as a child process against a local mock relay, as an agent would run it.
 */
import { execFile } from "child_process";
import { createHash } from "crypto";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, statSync } from "fs";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import { tmpdir } from "os";
import { join } from "path";
import { isV1Path } from "../v1-routes";

const DIR = join(__dirname, "..", "..", "public", "skills", "reddi-agent-protocol-buyer");
const SCRIPT = join(DIR, "rap-call.mjs");
// The shape the Budget page shows (lib/budget/page.ts budgetAgentKey): secret, dot, record id.
const KEY = "rap_budget_" + "Ab1_-".repeat(8) + "xyz" + "." + "0123456789abcdef".repeat(2);

const TAG = createHash("sha256").update(`rap-buyer-ledger:${KEY}`).digest("hex").slice(0, 12);

let server: Server;
let relay = "";
let lastAuth: string | undefined;

beforeAll(async () => {
  let calls = 0;
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      lastAuth = req.headers.authorization;
      const { model } = JSON.parse(raw);
      const send = (status: number, headers: Record<string, string>, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify(body));
      };
      if (req.headers.authorization !== `Bearer ${KEY}`) return send(401, { "x-rap-budget-charged": "false" }, { error: { code: "budget_key_invalid", message: "No Budget has that key." }, charged: false });
      if (model === "closed") return send(409, { "x-rap-budget-charged": "false" }, { error: { code: "budget_not_open", message: "This Budget is closed." }, charged: false });
      if (model === "lost") return send(502, { "x-rap-budget-charged": "unknown" }, { error: { code: "provider_unreachable", message: "The provider did not answer." }, charged: "unknown" });
      if (model === "busy") return send(429, { "x-rap-budget-charged": "false", "retry-after": "7" }, { error: { code: "rate_limited", message: "Slow down." }, charged: false });
      if (model === "echo") return send(200, { "x-rap-budget-charged": "true", "x-rap-budget-provider": "echo", "x-rap-budget-slice-cost": "1" }, { choices: [{ message: { content: `you said ${KEY}` } }] });
      calls += 1;
      send(200, { "x-rap-budget-charged": "true", "x-rap-budget-provider": "rap-humaniser", "x-rap-budget-slice-cost": String(1500 * calls), "x-rap-budget-slice-calls": String(calls), "x-reddi-provider-receipt": "eyJyIjoxfQ" }, { choices: [{ message: { content: "Humanised." } }] });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  relay = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

function run(args: string[], env: Record<string, string>): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const childEnv = { PATH: process.env.PATH ?? "", RAP_BUDGET_RELAY_URL: relay, ...env } as unknown as NodeJS.ProcessEnv;
    execFile(process.execPath, [SCRIPT, ...args], { env: childEnv, encoding: "utf8" }, (err: Error | null, stdout: string, stderr: string) => {
      const code = err ? Number((err as Error & { code?: number | string }).code ?? 1) : 0;
      resolve({ code, out: stdout + stderr });
    });
  });
}

function configDir(withKey = true): string {
  const dir = mkdtempSync(join(tmpdir(), "rap-buyer-"));
  writeFileSync(join(dir, "buyer.env"), `RAP_BUDGET_NETWORK=devnet\n${withKey ? `RAP_BUDGET_KEY=${KEY}\n` : ""}`);
  return dir;
}

describe("buyer skill files", () => {
  it("has SKILL.md front matter with the skill's name", () => {
    const md = readFileSync(join(DIR, "SKILL.md"), "utf8");
    expect(md.startsWith("---\nname: reddi-agent-protocol-buyer\n")).toBe(true);
    expect(md).toMatch(/^description: .+/m);
    expect(md).toMatch(/^metadata: \{"openclaw":/m);
    expect(() => JSON.parse(md.match(/^metadata: (.*)$/m)![1])).not.toThrow();
  });

  it("is served by a production build", () => {
    for (const f of ["SKILL.md", "rap-call.mjs", "install.sh"]) {
      expect(existsSync(join(DIR, f))).toBe(true);
      expect(isV1Path(`/skills/reddi-agent-protocol-buyer/${f}`)).toBe(true);
    }
  });

  it("the installer reads the key without echo and stores it readable by the owner only", () => {
    const sh = readFileSync(join(DIR, "install.sh"), "utf8");
    expect(sh).toMatch(/read -rs key/);
    expect(sh).toMatch(/umask 077/);
    expect(sh).toMatch(/chmod 600 "\$CONFIG_FILE"/);
    expect(sh).not.toMatch(/echo "?\$key/);
  });
});

describe("rap-call", () => {
  it("S2: answers and reports provider, charge, receipt and running total", async () => {
    const dir = configDir();
    const a = await run(["call", "rap-humaniser", "hello"], { RAP_CONFIG_DIR: dir });
    expect(a.code).toBe(0);
    expect(a.out).toMatch(/PROVIDER: rap-humaniser/);
    expect(a.out).toMatch(/CHARGED: true/);
    expect(a.out).toMatch(/RECEIPT: x-reddi-provider-receipt saved/);
    expect(lastAuth).toBe(`Bearer ${KEY}`);
    const b = await run(["call", "rap-humaniser", "again"], { RAP_CONFIG_DIR: dir });
    expect(a.out).toMatch(/THIS CALL COST \(base units\): 1500 \(0\.0015 if this Budget is in USDC\)/);
    expect(b.out).toMatch(/THIS CALL COST \(base units\): 1500/);
    expect(b.out).toMatch(/THIS PROVIDER'S SHARE SO FAR \(base units\): 3000/);
    expect(b.out).toMatch(/RUNNING TOTAL FOR THIS BUDGET \(base units, all providers\): 3000/);
    const t = await run(["total"], { RAP_CONFIG_DIR: dir });
    expect(JSON.parse(t.out)).toMatchObject({ network: "devnet", totalBaseUnits: "3000", paidCalls: 2 });
    expect(statSync(join(dir, "receipts-devnet.jsonl")).mode & 0o077).toBe(0);
  });

  it("adds up a provider's earlier shares for this Budget only, and admits when one call's cost is not known", async () => {
    const dir = configDir();
    // An earlier share of 113 (one call), then a call this script never saw on the next share.
    writeFileSync(join(dir, "receipts-devnet.jsonl"), JSON.stringify({ budget: TAG, provider: "rap-humaniser", charged: "true", sliceCost: "113", sliceCalls: "1" }) + "\n" + JSON.stringify({ budget: TAG, provider: "rap-humaniser", charged: "true", sliceCost: "50", sliceCalls: "1" }) + "\n" + JSON.stringify({ budget: "anotherbudget", provider: "rap-humaniser", charged: "true", sliceCost: "999", sliceCalls: "1" }) + "\n" + JSON.stringify({ provider: "rap-humaniser", charged: "true", sliceCost: "777", sliceCalls: "1" }) + "\n");
    const t = await run(["total"], { RAP_CONFIG_DIR: dir });
    expect(JSON.parse(t.out)).toMatchObject({ totalBaseUnits: "163", paidCalls: 2 });
    writeFileSync(join(dir, "receipts-devnet.jsonl"), JSON.stringify({ budget: TAG, provider: "rap-humaniser", charged: "true", sliceCost: "10", sliceCalls: "7" }) + "\n");
    const r = await run(["call", "rap-humaniser", "x"], { RAP_CONFIG_DIR: dir });
    expect(r.out).toMatch(/THIS CALL COST \(base units\): not known/);
  });

  it("S3: a closed Budget stops with exit 2", async () => {
    const r = await run(["call", "closed", "x"], { RAP_CONFIG_DIR: configDir() });
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/Do not retry in a loop/);
  });

  it("S4: charged unknown says not to retry, exit 4", async () => {
    const r = await run(["call", "lost", "x"], { RAP_CONFIG_DIR: configDir() });
    expect(r.code).toBe(4);
    expect(r.out).toMatch(/CHARGED: unknown/);
    expect(r.out).toMatch(/Do not retry on your own/);
  });

  it("a busy relay is a wait-and-retry, exit 3", async () => {
    const r = await run(["call", "busy", "x"], { RAP_CONFIG_DIR: configDir() });
    expect(r.code).toBe(3);
    expect(r.out).toMatch(/Wait 7 seconds/);
  });

  it("S5: the key never reaches the output or the receipts file", async () => {
    const dir = configDir();
    const r = await run(["call", "echo", "x"], { RAP_CONFIG_DIR: dir });
    expect(r.code).toBe(0);
    expect(r.out).not.toContain(KEY);
    expect(r.out).toMatch(/you said \[budget key\]/);
    expect(readFileSync(join(dir, "receipts-devnet.jsonl"), "utf8")).not.toContain(KEY);
    const bad = await run(["call", "rap-humaniser", "x"], { RAP_CONFIG_DIR: dir, RAP_BUDGET_KEY: "rap_budget_wrongwrongwrongwrongwrong" });
    expect(bad.code).toBe(2);
    expect(bad.out).not.toMatch(/wrongwrong/);
  });

  it("S6: no key tells the agent to use the installer, never chat", async () => {
    const r = await run(["call", "rap-humaniser", "x"], { RAP_CONFIG_DIR: configDir(false) });
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/STATUS: no key/);
    expect(r.out).toMatch(/Never ask for the key in chat/);
  });

  it("accepts the full key shape the Budget page shows, and refuses a key without its id", async () => {
    expect((await run(["check"], { RAP_CONFIG_DIR: configDir() })).code).toBe(0);
    const noId = await run(["check"], { RAP_CONFIG_DIR: configDir(), RAP_BUDGET_KEY: "rap_budget_" + "Ab1_-".repeat(9) });
    expect(noId.code).toBe(2);
    expect(noId.out).toMatch(/STATUS: bad key/);
    expect(noId.out).not.toContain("Ab1_-Ab1_-");
  });

  it("refuses a relay override that is not https or loopback", async () => {
    const r = await run(["check"], { RAP_CONFIG_DIR: configDir(), RAP_BUDGET_RELAY_URL: "http://example.com/" });
    expect(r.code).toBe(1);
  });

  it("refuses an unknown network", async () => {
    const r = await run(["check"], { RAP_CONFIG_DIR: configDir(), RAP_BUDGET_NETWORK: "testnet" });
    expect(r.code).toBe(1);
  });
});
