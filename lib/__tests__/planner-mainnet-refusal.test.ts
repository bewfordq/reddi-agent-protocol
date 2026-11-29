// Per-call payments must stay devnet-only on a mainnet build (#1151, launch-stage.ts).
// The Planner API must refuse them on the server too, not only on the page.
export {};
jest.mock("dns/promises", () => ({ lookup: jest.fn(async () => [{ address: "93.184.215.14", family: 4 }]) }));
jest.mock("undici", () => ({
  Agent: class { close() { return Promise.resolve(); } destroy() { return Promise.resolve(); } },
  fetch: (url: string, init: RequestInit) => globalThis.fetch(url, init),
}));
jest.mock("server-only", () => ({}));
jest.mock("fs", () => ({ mkdirSync: jest.fn(), readFileSync: jest.fn(() => "[]"), writeFileSync: jest.fn() }));
const PROVIDER = "7Y6oUj3vCz7xqGmJmT7Q7m4mGkq3rq9t7u7Hq3iJ1dQp";
jest.mock("@/lib/onboarding/planner-router", () => ({
  routePlannerPolicy: jest.fn(() => ({
    ok: true,
    selected: { walletAddress: "7Y6oUj3vCz7xqGmJmT7Q7m4mGkq3rq9t7u7Hq3iJ1dQp", endpointUrl: "https://specialist.example", perCallUsd: 0.01 },
    candidates: [], rejected: [],
  })),
}));
jest.mock("@/lib/onboarding/x402-settlement", () => ({ processX402Challenge: jest.fn() }));
jest.mock("@/lib/torque/client", () => ({ emitTorqueEvent: jest.fn() }));

const receipt = { network: "solana-mainnet-beta", payTo: PROVIDER, amount: "0.01", currency: "USDC", nonce: "n-1", signature: "4".repeat(88) };

describe("Planner API on a mainnet build", () => {
  const env = { ...process.env };
  const originalFetch = global.fetch;
  afterEach(() => { process.env = { ...env }; global.fetch = originalFetch; });

  it("refuses a wallet-paid single call before contacting the provider", async () => {
    jest.resetModules();
    process.env.NETWORK_PROFILE = "mainnet";
    process.env.NEXT_PUBLIC_BUILD_NETWORK_PROFILE = "mainnet";
    const fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 200, text: async () => JSON.stringify({ choices: [] }), headers: new Headers() });
    global.fetch = fetchMock as unknown as typeof fetch;
    const { POST } = await import("@/app/api/onboarding/planner/execute/route");
    const res = await POST(new Request("http://localhost/api/onboarding/planner/execute", {
      method: "POST",
      body: JSON.stringify({ prompt: "summarize this", paymentMode: "wallet", preferredWallet: PROVIDER, paymentReceipt: receipt }),
    }));
    const body = await res.json();
    // Expected: refused by code on a mainnet build (PER_CALL_MAINNET_REFUSAL) and the provider never called.
    expect(fetchMock).not.toHaveBeenCalled();
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(body)).toMatch(/devnet/i);
  });
});
