import { type Address, createPublicClient, createWalletClient, getAddress, http, type LocalAccount, type PublicClient } from "viem";
import { toAccount } from "viem/accounts";
import { bscTestnet } from "viem/chains";
import { CUSDC, DEFAULT_RPC_URL, DIRECTORY } from "./chain.js";
import { VeilTabError } from "./errors.js";
import { type PermitStorage, type PublicTab, readBalance, readPublicTab, readTab, type TabState, zama } from "./fhe.js";
import type { Listing } from "@veiltab/seller/registry";
import { type Fetch, findSeller, listSellers, type Seller, type SellerRef } from "./seller.js";

function publicClientFor(rpcUrl: string): PublicClient {
  return createPublicClient({ chain: bscTestnet, transport: http(rpcUrl, { retryCount: 4 }) }) as PublicClient;
}

/**
 * Sign a permit that lets whoever holds `storage` read this account's credit, spend and cUSDC balance on the given
 * tabs, and do nothing else. It ends by itself after `days` and cannot be taken back sooner, except by deleting it.
 */
export async function grantReadPermit(options: {
  account: LocalAccount;
  tabs: Address[];
  storage: PermitStorage;
  days?: number;
  rpcUrl?: string;
}): Promise<void> {
  const rpcUrl = options.rpcUrl ?? DEFAULT_RPC_URL;
  const walletClient = createWalletClient({ account: options.account, chain: bscTestnet, transport: http(rpcUrl) });
  const sdk = zama(publicClientFor(rpcUrl), walletClient, rpcUrl, options.storage, options.days ?? 7);
  try {
    await sdk.permits.grantPermit([...options.tabs.map((t) => getAddress(t)), CUSDC]);
  } finally {
    sdk.terminate();
  }
}

export interface Reader {
  readonly address: Address;
  findSeller(ref?: SellerRef): Promise<Seller>;
  listSellers(): Promise<Listing[]>;
  /** What anyone can read about a client's tab. Needs no permit. */
  publicView(tab: Address, client?: Address): Promise<PublicTab>;
  /** Throws NO_READ_PERMIT when the storage holds no valid permit for this tab. */
  state(tab: Address): Promise<TabState>;
  balance(): Promise<bigint>;
  dispose(): void;
}

/** Reads an account's tabs with a permit from `grantReadPermit`. It holds no wallet key, so it cannot sign or pay. */
export function createReader(options: { address: Address; storage: PermitStorage; rpcUrl?: string; directory?: Address; fetch?: Fetch }): Reader {
  const rpcUrl = options.rpcUrl ?? DEFAULT_RPC_URL;
  const address = getAddress(options.address);
  const publicClient = publicClientFor(rpcUrl);
  const refuse = async (): Promise<never> => {
    throw new VeilTabError("NO_READ_PERMIT", "this reader has no wallet key and cannot sign");
  };
  const account = toAccount({ address, signMessage: refuse, signTransaction: refuse, signTypedData: refuse });
  const walletClient = createWalletClient({ account, chain: bscTestnet, transport: http(rpcUrl) });
  const sdk = zama(publicClient, walletClient, rpcUrl, options.storage);
  const permitted = async (contract: Address) => {
    if (await sdk.permits.hasPermit([contract])) return;
    throw new VeilTabError("NO_READ_PERMIT", `no valid read permit for ${contract}: it was never granted, or it expired`);
  };
  return {
    address,
    publicView: (tab, client = address) => readPublicTab(publicClient, getAddress(tab), getAddress(client)),
    findSeller: (ref) => findSeller(publicClient, options.fetch ?? ((url, init) => fetch(url, init)), options.directory ?? DIRECTORY, ref),
    listSellers: () => listSellers(publicClient, options.directory ?? DIRECTORY),
    async state(tab) {
      await permitted(getAddress(tab));
      return readTab(publicClient, sdk, getAddress(tab), address);
    },
    async balance() {
      await permitted(CUSDC);
      return readBalance(publicClient, sdk, address);
    },
    dispose: () => sdk.terminate(),
  };
}
