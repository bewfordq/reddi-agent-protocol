import { buildProviderAdl, formatAdlDocument } from "@redditech/agent-protocol/adl";
import { Keypair } from "@solana/web3.js";
import { listingAdl } from "@/lib/listings/listing-adl";
import type { ListingInput } from "@/lib/listings/listing-store";

// A provider priced in SOL (paid from Budgets only) lists with price mint "SOL" and an ADL that names no mint.
describe("a listing priced in SOL", () => {
  const wallet = Keypair.generate().publicKey.toBase58();
  const adl = buildProviderAdl({
    name: "RAP Humaniser SOL",
    model: "anthropic/claude-haiku",
    network: "solana-mainnet-beta",
    currency: "SOL",
    payTo: wallet,
    price: { per: "token", inputPerMillion: "0.001", outputPerMillion: "0.005", maxPerCall: "0.0001" },
    endpointUrl: "https://providers.example/humaniser-sol",
    budget: { acceptedJudges: [] },
  });
  const input: ListingInput = {
    displayName: "RAP Humaniser SOL",
    endpointUrl: "https://providers.example/humaniser-sol",
    declaredModels: ["anthropic/claude-haiku"],
    capabilities: {},
    pricePerCallBaseUnits: "0",
    priceInputPerMillionBaseUnits: "1000000",
    priceOutputPerMillionBaseUnits: "5000000",
    priceMint: "SOL",
    status: "listed",
  };

  it("takes the provider's own ADL when the listing's price mint is SOL", () => {
    const read = listingAdl(input, formatAdlDocument(adl), { wallet, network: "solana-mainnet" });
    expect(read).toMatchObject({ ok: true, source: "provider" });
  });

  it("refuses it under a token's mint, or at another price", () => {
    const usdc = listingAdl({ ...input, priceMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" }, formatAdlDocument(adl), { wallet, network: "solana-mainnet" });
    expect(usdc.ok).toBe(false);
    if (!usdc.ok) expect(usdc.message).toMatch(/price mint/);
    const cheaper = listingAdl({ ...input, priceOutputPerMillionBaseUnits: "4000000" }, formatAdlDocument(adl), { wallet, network: "solana-mainnet" });
    expect(cheaper.ok).toBe(false);
  });
});
