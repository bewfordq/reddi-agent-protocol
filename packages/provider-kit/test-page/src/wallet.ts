/**
 * Browser wallets through the Wallet Standard (Phantom, Solflare, Backpack and
 * others announce themselves this way). The page asks the wallet only to sign;
 * it sends the transaction itself to devnet, so a wallet set to mainnet cannot
 * spend mainnet funds here: a devnet transaction does not exist on mainnet.
 */
import { getWallets } from "@wallet-standard/app";
import type { Wallet, WalletAccount } from "@wallet-standard/base";
import { PublicKey, Transaction } from "@solana/web3.js";

export const DEVNET_CHAIN = "solana:devnet";

export interface ConnectedWallet {
  name: string;
  address: PublicKey;
  signTransaction(tx: Transaction): Promise<Transaction>;
  disconnect(): Promise<void>;
}

type ConnectFeature = { connect(input?: { silent?: boolean }): Promise<{ accounts: readonly WalletAccount[] }> };
type DisconnectFeature = { disconnect(): Promise<void> };
type SignFeature = { signTransaction(...inputs: { account: WalletAccount; transaction: Uint8Array; chain?: string }[]): Promise<{ signedTransaction: Uint8Array }[]> };

/** Wallets that can connect and sign a Solana transaction. */
export function solanaWallets(): Wallet[] {
  return getWallets().get().filter((w) => "standard:connect" in w.features && "solana:signTransaction" in w.features && w.chains.some((c) => c.startsWith("solana:")));
}

export function onWalletsChanged(listener: () => void): () => void {
  const api = getWallets();
  const off1 = api.on("register", listener);
  const off2 = api.on("unregister", listener);
  return () => {
    off1();
    off2();
  };
}

export async function connect(wallet: Wallet): Promise<ConnectedWallet> {
  const { accounts } = await (wallet.features["standard:connect"] as ConnectFeature).connect();
  const account = accounts.find((a) => a.chains.some((c) => c.startsWith("solana:")));
  if (!account) throw new Error(`${wallet.name} shared no Solana account.`);
  if (!account.chains.includes(DEVNET_CHAIN)) throw new Error(`${wallet.name} says this account is not for devnet. Switch the wallet to devnet (in Phantom: Settings, Developer settings, Testnet mode) and connect again.`);
  const sign = wallet.features["solana:signTransaction"] as SignFeature;
  return {
    name: wallet.name,
    address: new PublicKey(account.address),
    async signTransaction(tx) {
      const [result] = await sign.signTransaction({ account, transaction: tx.serialize({ requireAllSignatures: false, verifySignatures: false }), chain: DEVNET_CHAIN });
      return Transaction.from(result.signedTransaction);
    },
    async disconnect() {
      const feature = wallet.features["standard:disconnect"] as DisconnectFeature | undefined;
      await feature?.disconnect();
    },
  };
}
