import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { Keypair } from "@solana/web3.js";
import { runDoctor } from "../src/doctor.js";
import { funnelExposures, getPublicJson, publicAddressChecks, type ReachabilityDeps } from "../src/reachability.js";
import { config, fakeChain, provider } from "./helpers.js";

const FUNNEL_URL = "https://my-gpu.tail1234.ts.net";
const HOST_PORT = "my-gpu.tail1234.ts.net:443";
const FUNNEL_IP = "203.0.113.7";
const wallet = provider.publicKey.toBase58();
const metadata = (overrides: Record<string, unknown> = {}) => ({ protocol: "reddi-agent-protocol", walletAddress: wallet, network: "solana-devnet", ...overrides });
/** What `tailscale funnel --bg 8787` leaves in the serve config. */
const funnelOn = (target = "http://127.0.0.1:8787") => ({ TCP: { "443": { HTTPS: true } }, Web: { [HOST_PORT]: { Handlers: { "/": { Proxy: target } } } }, AllowFunnel: { [HOST_PORT]: true } });

function deps(overrides: Partial<ReachabilityDeps> = {}): ReachabilityDeps & { asked: { url: string; address?: string }[] } {
  const asked: { url: string; address?: string }[] = [];
  return {
    asked,
    publicLookup: async () => [FUNNEL_IP],
    getJson: async (url, address) => {
      asked.push({ url, address });
      return { status: 200, body: metadata() };
    },
    funnelStatus: async () => funnelOn(),
    ...overrides,
  };
}
const line = (checks: { name: string }[], name: string) => checks.find((c) => c.name === name) as { status: string; detail: string; fix?: string } | undefined;

test("RAP-TUT-ADDR-S1: a Funnel address that reaches this provider's wallet from outside passes", async () => {
  const d = deps();
  const checks = await publicAddressChecks(config({ publicUrl: FUNNEL_URL }), d);
  assert.equal(line(checks, "Public address")?.status, "pass");
  assert.match(line(checks, "Public address")!.detail, new RegExp(`wallet ${wallet}\\) through Funnel's public address`));
  assert.equal(line(checks, "Funnel exposure")?.status, "pass");
  // The request goes to the address public DNS gave, not the tailnet's private one.
  assert.deepEqual(d.asked, [{ url: `${FUNNEL_URL}/.well-known/reddi-agent.json`, address: FUNNEL_IP }]);
});

test("RAP-TUT-ADDR-S1: the whole doctor run passes with a Funnel address", async () => {
  const result = await runDoctor({ config: config({ publicUrl: FUNNEL_URL, upstream: { baseUrl: "https://model.example/v1" } }), chain: fakeChain(null), key: { ok: true, key: { keypair: provider, signMessage: () => new Uint8Array(64) } }, fetchImpl: async () => ({ ok: true, status: 200 }), reach: deps(), canWrite: () => true });
  assert.equal(result.ok, true);
  assert.deepEqual(result.checks.filter((c) => c.status !== "pass").map((c) => c.name), []);
});

test("RAP-TUT-ADDR-S2: a stale or someone else's address fails and names the mismatch", async () => {
  const other = Keypair.generate().publicKey.toBase58();
  const stale = line(await publicAddressChecks(config({ publicUrl: FUNNEL_URL }), deps({ getJson: async () => ({ status: 200, body: metadata({ walletAddress: other }) }) })), "Public address")!;
  assert.equal(stale.status, "fail");
  assert.match(stale.detail, new RegExp(`wallet ${other}, not ${wallet}`));
  assert.match(stale.fix!, /stale or belongs to another machine/);

  const network = line(await publicAddressChecks(config({ publicUrl: FUNNEL_URL }), deps({ getJson: async () => ({ status: 200, body: metadata({ network: "solana-mainnet-beta" }) }) })), "Public address")!;
  assert.equal(network.status, "fail");
  assert.match(network.detail, /on solana-mainnet-beta, not solana-devnet/);

  // Something answers, but it is not a RAP provider (the model server, a web page).
  for (const body of [{ object: "list", data: [] }, null, "<html>"]) {
    const notRap = line(await publicAddressChecks(config({ publicUrl: FUNNEL_URL }), deps({ getJson: async () => ({ status: 200, body }) })), "Public address")!;
    assert.equal(notRap.status, "fail");
    assert.match(notRap.detail, /not as a Reddi Agent Protocol provider/);
  }

  const notFound = line(await publicAddressChecks(config({ publicUrl: FUNNEL_URL }), deps({ getJson: async () => ({ status: 404, body: null }) })), "Public address")!;
  assert.deepEqual([notFound.status, /status 404/.test(notFound.detail)], ["fail", true]);
  const down = line(await publicAddressChecks(config({ publicUrl: FUNNEL_URL }), deps({ getJson: async () => ({ status: 502, body: null }) })), "Public address")!;
  assert.equal(down.status, "warn");
  assert.match(down.fix!, /nothing answers behind it: start the provider .* port 8787.*tailscale funnel --bg 8787/);
});

test("RAP-TUT-ADDR-S3: Funnel exposing the model server, or anything but the kit's port, fails", async () => {
  const both = funnelOn();
  both.Web[HOST_PORT].Handlers = { "/": { Proxy: "http://127.0.0.1:8787" }, "/ollama": { Proxy: "http://127.0.0.1:11434" } } as never;
  const exposed = line(await publicAddressChecks(config({ publicUrl: FUNNEL_URL }), deps({ funnelStatus: async () => both })), "Funnel exposure")!;
  assert.equal(exposed.status, "fail");
  assert.match(exposed.detail, /my-gpu\.tail1234\.ts\.net:443\/ollama -> http:\/\/127\.0\.0\.1:11434/);
  assert.match(exposed.fix!, /Never expose the model server/);

  // A second public port forwarding raw TCP to Ollama.
  const tcp = { ...funnelOn(), TCP: { "443": { HTTPS: true }, "8443": { TCPForward: "127.0.0.1:11434" } }, AllowFunnel: { [HOST_PORT]: true, "my-gpu.tail1234.ts.net:8443": true } };
  assert.equal(line(await publicAddressChecks(config({ publicUrl: FUNNEL_URL }), deps({ funnelStatus: async () => tcp })), "Funnel exposure")!.status, "fail");

  // Funnel pointing at the model instead of the kit.
  assert.equal(line(await publicAddressChecks(config({ publicUrl: FUNNEL_URL }), deps({ funnelStatus: async () => funnelOn("http://localhost:11434") })), "Funnel exposure")!.status, "fail");

  // Served only inside the tailnet (serve, not funnel) is not public and is not flagged.
  const tailnetOnly = { ...funnelOn(), Web: { ...funnelOn().Web, "my-gpu.tail1234.ts.net:8443": { Handlers: { "/": { Proxy: "http://127.0.0.1:11434" } } } } };
  assert.equal(line(await publicAddressChecks(config({ publicUrl: FUNNEL_URL }), deps({ funnelStatus: async () => tailnetOnly })), "Funnel exposure")!.status, "pass");

  // No Tailscale CLI here: a warning, not a pass.
  assert.equal(line(await publicAddressChecks(config({ publicUrl: FUNNEL_URL }), deps({ funnelStatus: async () => null })), "Funnel exposure")!.status, "warn");
});

test("RAP-TUT-ADDR-S4: Funnel off or unreachable says the exact command to turn it on", async () => {
  const noRecord = line(await publicAddressChecks(config({ publicUrl: FUNNEL_URL }), deps({ publicLookup: async () => [], funnelStatus: async () => ({}) })), "Public address")!;
  assert.equal(noRecord.status, "warn");
  const mainnet = { network: "solana-mainnet-beta" as const, rpcUrl: "https://rpc.example", upstream: { baseUrl: "https://m.example/v1" }, publicUrl: FUNNEL_URL };
  assert.equal(line(await publicAddressChecks(config(mainnet), deps({ publicLookup: async () => [] })), "Public address")!.status, "fail");
  assert.match(noRecord.detail, /no public DNS record, so only machines in your tailnet can reach it/);
  assert.match(noRecord.fix!, /tailscale funnel --bg 8787/);
  assert.equal(line(await publicAddressChecks(config({ publicUrl: FUNNEL_URL }), deps({ funnelStatus: async () => ({}) })), "Funnel exposure")!.status, "warn");

  const unreachable = line(await publicAddressChecks(config({ publicUrl: FUNNEL_URL }), deps({ getJson: async () => { throw new Error("timed out"); } })), "Public address")!;
  assert.equal(unreachable.status, "warn");
  assert.match(unreachable.detail, /did not answer through Funnel's public address.*timed out/);

  const noDns = line(await publicAddressChecks(config({ publicUrl: FUNNEL_URL }), deps({ publicLookup: async () => { throw new Error("blocked"); } })), "Public address")!;
  assert.equal(noDns.status, "warn");

  // A custom port follows the config.
  assert.match(line(await publicAddressChecks(config({ publicUrl: FUNNEL_URL, port: 9000 } as never), deps({ publicLookup: async () => [] })), "Public address")!.fix!, /tailscale funnel --bg 9000/);
});

test("a localhost address points at the guide; a non-Tailscale address is fetched without the public DNS step", async () => {
  const local = line(await publicAddressChecks(config(), deps()), "Public address")!;
  assert.equal(local.status, "warn");
  assert.match(local.fix!, /tailscale funnel --bg 8787.*docs\/PROVIDER-PUBLIC-ADDRESS\.md$/);
  assert.equal(line(await publicAddressChecks(config({ network: "solana-mainnet-beta", rpcUrl: "https://rpc.example", upstream: { baseUrl: "https://m.example/v1" } }), deps()), "Public address")!.status, "fail");

  const d = deps({ publicLookup: async () => { throw new Error("must not be asked"); } });
  const checks = await publicAddressChecks(config({ publicUrl: "https://provider.example.org/writer" }), d);
  assert.equal(line(checks, "Public address")!.status, "pass");
  assert.equal(line(checks, "Funnel exposure"), undefined);
  assert.deepEqual(d.asked, [{ url: "https://provider.example.org/writer/.well-known/reddi-agent.json", address: undefined }]);
});

test("funnelExposures reads the serve config Tailscale prints", () => {
  assert.deepEqual(funnelExposures(funnelOn()), [{ publicAddress: HOST_PORT, path: "/", target: "http://127.0.0.1:8787", localPort: 8787 }]);
  assert.deepEqual(funnelExposures({}), []);
  assert.deepEqual(funnelExposures(null), []);
  const off = { ...funnelOn(), AllowFunnel: { [HOST_PORT]: false } };
  assert.deepEqual(funnelExposures(off), []);
  const files = { ...funnelOn(), Web: { [HOST_PORT]: { Handlers: { "/": { Path: "/home/me" } } } } };
  assert.deepEqual(funnelExposures(files)[0].localPort, undefined);
  assert.equal(funnelExposures(funnelOn("https+insecure://localhost:8787"))[0].localPort, 8787);
  assert.equal(funnelExposures(funnelOn("http://192.168.1.20:8787"))[0].localPort, undefined);
});

test("getPublicJson connects to the address it is given while keeping the URL's name", async () => {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(`${req.headers.host} ${req.url}`);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(metadata()));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  try {
    // provider.invalid never resolves, so an answer proves the given address was used.
    const result = await getPublicJson(`http://provider.invalid:${port}/.well-known/reddi-agent.json`, "127.0.0.1");
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, metadata());
    assert.deepEqual(seen, [`provider.invalid:${port} /.well-known/reddi-agent.json`]);
  } finally {
    server.close();
  }
});

test("doctor lists the web pages cors.allowOrigins lets call the provider, and says nothing when there are none", async () => {
  assert.equal(line(await publicAddressChecks(config({ publicUrl: FUNNEL_URL }), deps()), "Web pages"), undefined);
  const listed = line(await publicAddressChecks(config({ publicUrl: FUNNEL_URL, cors: { allowOrigins: ["https://test-page.example.org"] } } as never), deps()), "Web pages")!;
  assert.equal(listed.status, "pass");
  assert.match(listed.detail, /https:\/\/test-page\.example\.org may call this provider/);
});
