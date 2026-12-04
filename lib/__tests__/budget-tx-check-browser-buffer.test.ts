/**
 * The browser bundle's Buffer polyfill has no BigInt methods
 * (readBigUInt64LE / writeBigUInt64LE). The first mainnet Budget open
 * (4 Dec 2026) failed in the page's own check because of it, while every
 * Node test passed. These tests remove the methods and run the page's checks
 * on the real open the server built that day.
 */
import { PublicKey } from "@solana/web3.js";

const OPEN_TX = "AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAYKklQbVIth25Y9KiyrqQyD3O7bXoC2z8opu/GJUQo76tyWVKxFVvkDV/9oLSSQqVXxVzzWQhV2C6VJBy792oBm38ASaOwWf1FzRhxaJQMSS6m2ZhoOvfmYqYP2LGaBzl9w0noojK5KUsaurOlZnQa6c1hH4ASrOZIgDHDKaJ+gO84AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMGRm/lIRcy/+ytunLDm+e8jOW7xfcSayxDmzpAAAAAu28asQ8ay0cme+Prc1Uc/yf89Aq2zAzY9u1L92rgWu7G+nrzvtutOj1l82qryXQxsbvkwtL24OR8pgIDRS9dYd5Y3jtPNPQkFuu7yvJZKw2nE9N67SRbowozbsJ9p/QrBt324ddloZPZy+FGzut5rBy0he1fWzeROoz1hX7/AKlUEt/bKAJG2Idr5uwW5DQZucY5BssolDYERYXIkR9ZBAMFAAUCYOoAAAUACQPoAwAAAAAAAAYIAQIABwMJBAiBAj+c4sIOl51dVDljKk1DkSuwyou0lyJsgCHij1YtIl7SywsKX48pgeenSY+UiVBW1//kj+ku18GYAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABA4wkAAAAAAMBLAwAAAAAAQOMJAAAAAABAS0wAAAAAAKAlJgAAAAAACRODkrvPIVRoo76jlSZuMskLR7uNumZIk/F4xB9H6EvB519X285R2C1ngUymDtoCrIRimfk6G7U44X20d6XUyFs0QeEz8aiOqM6B7pzejirXOtBh7vys+kQ2j98X8OtjnwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const WALLET = "ArCugaYbHumHTiwP9ArA5L2vHNgWrcVPuGSchYXhh9is";
const BUDGET = "B7q3K1NEHVJ5EH66Jzzhmqht5b9zdv2ehua1W9KQCTFc";
const PROGRAM = new PublicKey("DcfW3CxtZ6GnDU9xgA3sB7X4iFSvKRneYJ2Kvgdj5Ucu");
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const OPEN = {
  nonce: "5439632a4d43912bb0ca8bb497226c80",
  total: BigInt(5_000_000),
  mint: USDC,
  allowlist: ["2KB7PrnnaFgDWtdRZjsEznWRVGShCNKvZmFqZWYf1NbS", "GaBW1e7uYy6NV2n3P633fmHgDy7pDqtS7ftdrjQN1QGA", "4WzTwzZoNf6gvKroy63Zs3Be7btuyTACxntv9Es1STCJ"],
  judge: null,
  releaseOnCompletion: true,
};

const BIGINT_METHODS = ["readBigUInt64LE", "readBigInt64LE", "writeBigUInt64LE", "writeBigInt64LE"] as const;

describe("Budget page checks with a browser Buffer (no BigInt methods)", () => {
  const proto = Buffer.prototype as unknown as Record<string, unknown>;
  const saved = new Map<string, unknown>();
  const profile = process.env.NETWORK_PROFILE;
  beforeAll(() => {
    // The open is a mainnet one: the page's mint list is the build network's.
    process.env.NETWORK_PROFILE = "mainnet";
    jest.resetModules();
    for (const m of BIGINT_METHODS) {
      saved.set(m, proto[m]);
      proto[m] = undefined;
    }
  });
  afterAll(() => {
    for (const m of BIGINT_METHODS) proto[m] = saved.get(m);
    if (profile === undefined) delete process.env.NETWORK_PROFILE;
    else process.env.NETWORK_PROFILE = profile;
  });

  it("passes the real mainnet open, and still refuses a wrong amount", async () => {
    const { checkBudgetTransaction } = await import("@/lib/budget/tx-check");
    expect(checkBudgetTransaction(OPEN_TX, { wallet: WALLET, budget: BUDGET, open: OPEN, programId: PROGRAM })).toBeUndefined();
    expect(checkBudgetTransaction(OPEN_TX, { wallet: WALLET, budget: BUDGET, open: { ...OPEN, total: BigInt(6_000_000) }, programId: PROGRAM })).toBe("it locks a different amount");
  });

  it("builds the page's expected approve, dispute, close and payout", async () => {
    const { expectedActionInstruction } = await import("@/lib/budget/tx-check");
    const base = { budget: BUDGET, createdSlot: "477198000", payer: WALLET, mint: USDC };
    const payee = OPEN.allowlist[0];
    for (const action of ["approve", "dispute", "close"] as const) {
      expect(expectedActionInstruction({ ...base, action, ...(action === "close" ? {} : { payee }) }, PROGRAM).data.length).toBeGreaterThan(8);
    }
    const payout = expectedActionInstruction({ ...base, action: "payout", payee, payoutAccount: OPEN.allowlist[1] }, PROGRAM);
    const data = Uint8Array.from(payout.data);
    expect(new DataView(data.buffer).getBigUint64(8, true)).toBe(BigInt(477198000));
  });
});
