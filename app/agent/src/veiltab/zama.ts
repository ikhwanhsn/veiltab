import { memoryStorage, ZamaSDK } from "@zama-fhe/sdk";
import { bscTestnet as fheBscTestnet, type FheChain } from "@zama-fhe/sdk/chains";
import { node } from "@zama-fhe/sdk/node";
import { createConfig } from "@zama-fhe/sdk/viem";
import {
  type Account,
  type Address,
  createPublicClient,
  createWalletClient,
  http,
} from "viem";
import { chain, rpcUrl } from "./chain.js";

export function clients(account: Account) {
  const transport = http(rpcUrl, { retryCount: 4 });
  // BSC testnet lands blocks in under a second; viem's 4 s default would idle most of that.
  const publicClient = createPublicClient({ chain, transport, pollingInterval: 250 });
  const walletClient = createWalletClient({ account, chain, transport });
  return { publicClient, walletClient };
}

/** Zama SDK on BSC testnet: the shared testnet relayer needs no API key. */
export function zamaSdk(account: Account): ZamaSDK {
  const { publicClient, walletClient } = clients(account);
  const fheChain = { ...fheBscTestnet, network: rpcUrl } as const satisfies FheChain;
  return new ZamaSDK(
    createConfig({
      chains: [fheChain],
      publicClient,
      walletClient,
      storage: memoryStorage,
      relayers: { [fheChain.id]: node() },
    }),
  );
}

export async function encryptU64(
  sdk: ZamaSDK,
  value: bigint,
  contractAddress: Address,
  userAddress: Address,
): Promise<{ handle: `0x${string}`; inputProof: `0x${string}` }> {
  const { encryptedValues, inputProof } = await sdk.encrypt({
    values: [{ value, type: "euint64" }],
    contractAddress,
    userAddress,
  });
  return { handle: encryptedValues[0]! as `0x${string}`, inputProof };
}

export async function decryptHandles(
  sdk: ZamaSDK,
  contractAddress: Address,
  handles: `0x${string}`[],
): Promise<Record<string, bigint | boolean | string>> {
  const live = handles.filter((h) => BigInt(h) !== 0n);
  if (live.length === 0) return {};
  const out = await sdk.decryption.decryptValues(
    live.map((encryptedValue) => ({ encryptedValue, contractAddress })),
  );
  return out as Record<string, bigint | boolean | string>;
}
