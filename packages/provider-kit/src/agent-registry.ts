/**
 * The Solana Agent Registry (solana.com/agent-registry, ERC-8004 on Solana)
 * through its SDK, `8004-solana`. The CLI only talks to it through
 * `AgentRegistryClient`, so tests replace the chain.
 *
 * The provider wallet signs everything: it owns the registry asset, and it is
 * set as the asset's agent wallet, which is what links the record to the
 * provider's ADL (`payTo`).
 */
import { Connection, PublicKey, type Keypair } from "@solana/web3.js";
import { SOLANA_AGENT_REGISTRY } from "@redditech/agent-protocol/solana-agent-registry";
import type { ProviderConfig } from "./config.js";

/** What the registry holds for one agent. */
export interface AgentRegistryAgent {
  asset: string;
  owner: string;
  agentWallet: string | null;
  uri: string;
}

export interface AgentRegistryClient {
  /** The agent at `asset`, or null when there is none. */
  load(asset: string): Promise<AgentRegistryAgent | null>;
  /** Assets the indexer shows for this wallet, as agent wallet or owner. Empty when it shows none. */
  findByWallet(wallet: string): Promise<string[]>;
  balanceLamports(address: string): Promise<bigint>;
  /** Registers a new agent pointing at `uri`. Resolves with its asset. */
  register(uri: string): Promise<{ asset: string; signature: string }>;
  /** Sets the agent wallet to the signer. */
  setWallet(asset: string): Promise<string>;
  setUri(asset: string, uri: string): Promise<string>;
}

/**
 * The most a registration costs the provider wallet, with room for network
 * fees: Solana's page says 0.009 SOL to register and 0.00001 SOL to set the
 * agent wallet.
 */
export const AGENT_REGISTRY_MIN_LAMPORTS = 10_000_000n;

function cluster(config: ProviderConfig): "devnet" | "mainnet-beta" {
  return config.network === "solana-mainnet-beta" ? "mainnet-beta" : "devnet";
}

function signatureOf(result: unknown): string {
  const r = result as { signature?: string; success?: boolean; error?: string };
  if (r.success === false || !r.signature) throw new Error(r.error || "the registry transaction failed");
  return r.signature;
}

/** The real client, over the provider's RPC. */
export async function createAgentRegistryClient(config: ProviderConfig, signer?: Keypair): Promise<AgentRegistryClient> {
  const { SolanaSDK, PROGRAM_ID, DEVNET_AGENT_REGISTRY_PROGRAM_ID } = await import("8004-solana");
  const expected = SOLANA_AGENT_REGISTRY[config.network].program;
  const sdkProgram = (config.network === "solana-mainnet-beta" ? PROGRAM_ID : DEVNET_AGENT_REGISTRY_PROGRAM_ID).toBase58();
  if (sdkProgram !== expected) throw new Error(`8004-solana names registry ${sdkProgram} on ${config.network}, but this kit expects ${expected}`);
  const sdk = new SolanaSDK({ cluster: cluster(config), rpcUrl: config.rpcUrl, ...(signer ? { signer } : {}) });
  const connection = new Connection(config.rpcUrl, "confirmed");
  return {
    async load(asset) {
      const agent = await sdk.loadAgent(new PublicKey(asset));
      if (!agent) return null;
      return { asset, owner: agent.getOwnerPublicKey().toBase58(), agentWallet: agent.getAgentWalletPublicKey()?.toBase58() ?? null, uri: agent.agent_uri };
    },
    async findByWallet(wallet) {
      const found = new Set<string>();
      const byWallet = await sdk.getAgentByWallet(wallet).catch(() => null);
      if (byWallet) found.add(byWallet.asset);
      for (const agent of await sdk.searchAgents({ owner: wallet }).catch(() => [])) found.add(agent.asset);
      return [...found];
    },
    async balanceLamports(address) {
      return BigInt(await connection.getBalance(new PublicKey(address), "confirmed"));
    },
    async register(uri) {
      const result = await sdk.registerAgent(uri);
      const asset = (result as { asset?: PublicKey }).asset;
      if (!asset) throw new Error("the registry returned no asset");
      return { asset: asset.toBase58(), signature: signatureOf(result) };
    },
    async setWallet(asset) {
      if (!signer) throw new Error("no signer");
      return signatureOf(await sdk.setAgentWallet(new PublicKey(asset), signer));
    },
    async setUri(asset, uri) {
      return signatureOf(await sdk.setAgentUri(new PublicKey(asset), uri));
    },
  };
}
