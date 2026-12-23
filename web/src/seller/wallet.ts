import { ZamaSDK, indexedDBStorage } from "@zama-fhe/sdk";
import { bscTestnet as fheBscTestnet, type FheChain } from "@zama-fhe/sdk/chains";
import { createConfig } from "@zama-fhe/sdk/viem";
import { web } from "@zama-fhe/sdk/web";
import { type Account, type Address, createPublicClient, createWalletClient, custom, type EIP1193Provider, getAddress, type Hex, http, type WalletClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { bscTestnet } from "viem/chains";

export const RPC = "https://bsc-testnet-rpc.publicnode.com";
export const SCAN = "https://testnet.bscscan.com";
const KEY_SLOT = "veiltab-test-seller";

export const publicClient = createPublicClient({ chain: bscTestnet, transport: http(RPC), pollingInterval: 1000 });

export interface Session {
  address: Address;
  kind: "browser wallet" | "test key";
  sdk: ZamaSDK;
  send(address: Address, abi: readonly unknown[], functionName: string, args: unknown[]): Promise<Hex>;
}

function session(wallet: WalletClient, account: Account | Address, kind: Session["kind"]): Session {
  const chain = { ...fheBscTestnet, network: RPC } as const satisfies FheChain;
  const sdk = new ZamaSDK(
    createConfig({ chains: [chain], publicClient, walletClient: wallet, storage: indexedDBStorage, relayers: { [chain.id]: web() }, runtime: { singleThread: true } }),
  );
  return {
    address: typeof account === "string" ? account : account.address,
    kind,
    sdk,
    async send(address, abi, functionName, args) {
      const call = { address, abi, functionName, args, account } as never;
      // Simulated first, so that a refusal by the contract is reported by name and costs no gas.
      await publicClient.simulateContract(call);
      const hash = await wallet.writeContract({ ...(call as object), chain: bscTestnet } as never);
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new Error(`${functionName} reverted`);
      return hash;
    },
  };
}

const provider = () => (window as unknown as { ethereum?: EIP1193Provider }).ethereum;
export const hasBrowserWallet = () => Boolean(provider());

async function toTestnet(eth: EIP1193Provider) {
  try {
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x61" }] });
  } catch {
    await eth.request({
      method: "wallet_addEthereumChain",
      params: [{ chainId: "0x61", chainName: "BNB Smart Chain Testnet", nativeCurrency: { name: "tBNB", symbol: "tBNB", decimals: 18 }, rpcUrls: [RPC], blockExplorerUrls: [SCAN] }],
    });
  }
}

/** `onChange` runs when the wallet moves to another account or network, which ends this session. */
export async function connectBrowserWallet(onChange: () => void): Promise<Session> {
  const eth = provider();
  if (!eth) throw new Error("No browser wallet was found. Install one and reload, or use a test key.");
  const [first] = await eth.request({ method: "eth_requestAccounts" });
  await toTestnet(eth);
  const account = getAddress(first!);
  const changed = () => {
    eth.removeListener("accountsChanged", changed);
    eth.removeListener("chainChanged", changed);
    onChange();
  };
  eth.on("accountsChanged", changed);
  eth.on("chainChanged", changed);
  return session(createWalletClient({ account, chain: bscTestnet, transport: custom(eth) }), account, "browser wallet");
}

export function connectTestKey(): Session {
  let key = localStorage.getItem(KEY_SLOT) as Hex | null;
  if (!key) {
    key = generatePrivateKey();
    localStorage.setItem(KEY_SLOT, key);
  }
  const account = privateKeyToAccount(key);
  return session(createWalletClient({ account, chain: bscTestnet, transport: http(RPC) }), account, "test key");
}

/** The seller's server needs the agent key too. Only the throwaway test key can be copied out of this page. */
export const testKey = () => localStorage.getItem(KEY_SLOT);
