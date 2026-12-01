/**
 * @jest-environment node
 *
 * The owner's script that registers a Budget judge as an attestation agent (#1210).
 */
import { Keypair, PublicKey } from "@solana/web3.js";
import { buildAgentRegistrationInstruction } from "@/lib/register/registration-instruction";

const load = () => import("../../scripts/budget-judge-register.mjs");
const PROGRAM = new PublicKey("DcfW3CxtZ6GnDU9xgA3sB7X4iFSvKRneYJ2Kvgdj5Ucu");

describe("scripts/budget-judge-register.mjs", () => {
  it("builds the same register_agent as the app, as an attestation agent with no rate", async () => {
    const { registerJudgeIx, JUDGE_MODEL } = await load();
    const owner = Keypair.generate().publicKey;
    const ours = registerJudgeIx(PROGRAM, owner);
    const app = buildAgentRegistrationInstruction({ target: "legacy-anchor", programId: PROGRAM, owner, agentType: 1, model: JUDGE_MODEL, rateLamports: 0n, minReputation: 0 });
    expect(Buffer.from(ours.data).equals(Buffer.from(app.data))).toBe(true);
    expect(ours.keys.map((k: { pubkey: PublicKey; isSigner: boolean; isWritable: boolean }) => [k.pubkey.toBase58(), k.isSigner, k.isWritable])).toEqual(app.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]));
    expect(ours.data[8]).toBe(1);
  });

  it("finds the devnet judge's known record and reads both networks' program from the repository", async () => {
    const { agentOf, programFor } = await load();
    expect(agentOf(PROGRAM, new PublicKey("9Zv4HWNRt5WzSjBkbmJnGPtAT7vrcG8NxTzcd2iGF576")).toBase58()).toBe("J5zeR6m9ZSdyjqPeS7QNFkqvpLQRPMqKfwCWX43W5kdt");
    expect(programFor("mainnet").toBase58()).toBe(PROGRAM.toBase58());
    expect(programFor("devnet").toBase58()).toBe(PROGRAM.toBase58());
    expect(() => programFor("testnet")).toThrow(/mainnet or devnet/);
  });

  it("refuses a file that is not a keypair and an RPC that is not https, before reading the chain", async () => {
    const { loadKeypair, run } = await load();
    expect(() => loadKeypair("[1,2,3]")).toThrow(/64 bytes/);
    await expect(run(["k.json"], () => {}, { SOLANA_RPC_URL: "http://localhost:8899" } as unknown as NodeJS.ProcessEnv)).rejects.toThrow(/https/);
    await expect(run([], () => {}, {} as NodeJS.ProcessEnv)).rejects.toThrow(/usage/);
  });
});
