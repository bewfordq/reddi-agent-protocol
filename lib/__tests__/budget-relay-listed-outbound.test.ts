/**
 * @jest-environment node
 *
 * The app's call to an independent (listed) provider (#1373, RAP-TUT-RELAY-S4):
 * the address is resolved and checked before anything is sent, the connection
 * goes only to the checked addresses, and a redirect is refused. RAP's own
 * providers, whose addresses RAP set, keep their plain call.
 */
jest.mock("server-only", () => ({}), { virtual: true });

const lookup = jest.fn();
jest.mock("dns/promises", () => ({ lookup: (...args: unknown[]) => lookup(...args) }));

import { Keypair } from "@solana/web3.js";
import type { BudgetProvider } from "@/lib/budget/providers";
import { appRelayDeps } from "@/lib/budget/relay-runtime";
import { MemoryBudgetCustodyStore } from "@/lib/budget/store";
import { setOutboundTransportForTests } from "@/lib/http/outbound";

const listed: BudgetProvider = {
  id: "l-test",
  name: "Home GPU",
  tagline: "",
  model: "m",
  payee: Keypair.generate().publicKey.toBase58(),
  token: "USDC",
  pricing: { inputPerMillionUsd: "1", outputPerMillionUsd: "1" },
  endpoint: { kind: "url", url: "https://gpu.example.com/v1/chat/completions" },
  source: "listing",
};

const resolvesTo = (...addresses: string[]) => lookup.mockResolvedValue(addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })));
const call = (provider: BudgetProvider = listed) => appRelayDeps("https://app.example", new MemoryBudgetCustodyStore(), undefined).callProvider(provider, "{}", { "x402-budget": "b" }, 5_000);

describe("calling an independent provider", () => {
  const sent: { url: string; addresses: readonly string[]; init: RequestInit }[] = [];
  let answer: () => Response;
  let restore: () => void;

  beforeEach(() => {
    sent.length = 0;
    lookup.mockReset();
    answer = () => new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } });
    restore = setOutboundTransportForTests(async (url, init, addresses) => {
      sent.push({ url: url.toString(), addresses, init });
      return answer();
    });
  });
  afterEach(() => restore());

  it("connects only to the public addresses it checked", async () => {
    resolvesTo("93.184.216.34");
    const out = await call();
    expect(out).toMatchObject({ status: 200, bodyText: '{"ok":true}' });
    expect(sent).toHaveLength(1);
    expect(sent[0].addresses).toEqual(["93.184.216.34"]);
    expect(sent[0].url).toBe("https://gpu.example.com/v1/chat/completions");
    expect((sent[0].init.headers as Record<string, string>)["x402-budget"]).toBe("b");
  });

  it.each([
    ["a private address", ["10.0.0.5"]],
    ["loopback", ["127.0.0.1"]],
    ["the cloud metadata address", ["169.254.169.254"]],
    ["a tailnet (CGNAT) address", ["100.101.102.103"]],
    ["IPv6 loopback", ["::1"]],
    ["a unique local IPv6 address", ["fd7a:115c:a1e0::1"]],
    ["an IPv4-mapped private address", ["::ffff:10.0.0.5"]],
    ["one private address among public ones", ["93.184.216.34", "192.168.1.10"]],
    ["no address", []],
  ])("sends nothing to a name that resolves to %s", async (_name, addresses) => {
    resolvesTo(...addresses);
    await expect(call()).rejects.toMatchObject({ name: "OutboundRefusedError" });
    expect(sent).toHaveLength(0);
  });

  it("sends nothing to a name that does not resolve", async () => {
    lookup.mockRejectedValue(new Error("ENOTFOUND"));
    await expect(call()).rejects.toMatchObject({ name: "OutboundRefusedError" });
    expect(sent).toHaveLength(0);
  });

  it.each(["https://10.0.0.5/v1/chat/completions", "https://[::1]/v1/chat/completions", "https://localhost/v1/chat/completions", "http://gpu.example.com/v1/chat/completions"])("sends nothing to %s", async (url) => {
    resolvesTo("93.184.216.34");
    await expect(call({ ...listed, endpoint: { kind: "url", url } })).rejects.toMatchObject({ name: "OutboundRefusedError" });
    expect(sent).toHaveLength(0);
  });

  it("refuses a redirect instead of following it", async () => {
    resolvesTo("93.184.216.34");
    answer = () => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
    // The call reached the provider, so the relay reports the charge as unknown, not as refused.
    await expect(call()).rejects.toThrow(/redirect/);
    await expect(call()).rejects.not.toMatchObject({ name: "OutboundRefusedError" });
    expect(sent).toHaveLength(2);
  });

  it("reads no more of an answer than the relay passes on", async () => {
    resolvesTo("93.184.216.34");
    const chunk = new TextEncoder().encode("x".repeat(100_000));
    let left = 30;
    answer = () => new Response(new ReadableStream({ pull(c) { if (left-- > 0) c.enqueue(chunk); else c.close(); } }), { status: 200 });
    const out = await call();
    expect(Buffer.byteLength(out.bodyText)).toBeGreaterThan(1_048_576);
    expect(Buffer.byteLength(out.bodyText)).toBeLessThan(3_000_000);
  });
});
