import { type GenericStorage, ZamaSDK } from "@zama-fhe/sdk";
import { bscTestnet as fheBscTestnet, type FheChain } from "@zama-fhe/sdk/chains";
import { createConfig } from "@zama-fhe/sdk/viem";
import * as platform from "#platform";
import type { Address, Hex, PublicClient, WalletClient } from "viem";
import { CUSDC, cusdcAbi, tabAbi } from "./chain.js";
import { VeilTabError } from "./errors.js";

/** Where read permits are kept: in memory in Node, in IndexedDB in a browser, or wherever you put them. */
export type PermitStorage = GenericStorage;

export interface TabState {
  /** cUSDC left on the tab, in base units. */
  credit: bigint;
  /** Everything this client has paid on this tab, in base units. */
  spent: bigint;
  /** Charges so far. This number is public and includes refused charges. */
  calls: number;
  /** Whether the last charge was covered, or null before the first one. */
  lastChargeCovered: boolean | null;
  /** The ciphertext handles anyone can see on-chain. */
  handles: { credit: Hex; spent: Hex; lastChargeOk: Hex };
}

export function zama(
  publicClient: PublicClient,
  walletClient: WalletClient,
  rpcUrl: string,
  storage: PermitStorage = platform.storage(),
  permitDays?: number,
): ZamaSDK {
  const chain = { ...fheBscTestnet, network: rpcUrl } as const satisfies FheChain;
  return new ZamaSDK(
    createConfig({
      chains: [chain],
      publicClient,
      walletClient,
      storage,
      relayers: { [chain.id]: platform.relayer() },
      runtime: platform.runtime,
      ...(permitDays && { permitTTL: permitDays, transportKeyPairTTL: permitDays * 86_400 }),
    }),
  );
}

const names = (e: unknown): string[] => (e instanceof Error ? [e.name, ...names(e.cause)] : []);
/** Whether a wallet refused to sign, so that nothing was signed or sent. */
export const needsPerson = (e: unknown) => names(e).some((n) => /^(Signing|Signer|Wallet|UserRejected)/.test(n));

/** Handles written a moment ago take a few seconds to reach the key service, so failed decryptions are tried again. */
export async function decrypt(sdk: ZamaSDK, contractAddress: Address, handles: Hex[], tries = 15): Promise<Record<Hex, unknown>> {
  const live = handles.filter((h) => BigInt(h) !== 0n);
  if (live.length === 0) return {};
  for (let i = 1; ; i++) {
    try {
      return (await sdk.decryption.decryptValues(live.map((encryptedValue) => ({ encryptedValue, contractAddress })))) as Record<Hex, unknown>;
    } catch (e) {
      if (needsPerson(e)) throw new VeilTabError("DECRYPTION_FAILED", "the read permit was not signed, so nothing could be decrypted", { cause: e });
      if (i >= tries) throw new VeilTabError("DECRYPTION_FAILED", `Zama's key service did not decrypt the value after ${tries} tries`, { cause: e });
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

/** What anyone can read about a client's tab: ciphertext handles and a count. */
export type PublicTab = Pick<TabState, "calls" | "handles">;

export async function readPublicTab(publicClient: PublicClient, tab: Address, client: Address): Promise<PublicTab> {
  const read = (functionName: "creditOf" | "spentOf" | "lastChargeOk") =>
    publicClient.readContract({ address: tab, abi: tabAbi, functionName, args: [client] });
  const [credit, spent, lastChargeOk, calls] = await Promise.all([
    read("creditOf"),
    read("spentOf"),
    read("lastChargeOk"),
    publicClient.readContract({ address: tab, abi: tabAbi, functionName: "chargeCount", args: [client] }),
  ]);
  return { calls: Number(calls), handles: { credit, spent, lastChargeOk } };
}

export async function readTab(publicClient: PublicClient, sdk: ZamaSDK, tab: Address, client: Address): Promise<TabState> {
  const { calls, handles } = await readPublicTab(publicClient, tab, client);
  const { credit, spent, lastChargeOk } = handles;
  const clear = await decrypt(sdk, tab, [credit, spent, lastChargeOk]);
  return {
    credit: BigInt((clear[credit] as bigint | undefined) ?? 0n),
    spent: BigInt((clear[spent] as bigint | undefined) ?? 0n),
    calls,
    lastChargeCovered: BigInt(lastChargeOk) === 0n ? null : Boolean(clear[lastChargeOk]),
    handles,
  };
}

export async function readBalance(publicClient: PublicClient, sdk: ZamaSDK, holder: Address): Promise<bigint> {
  const handle = await publicClient.readContract({ address: CUSDC, abi: cusdcAbi, functionName: "confidentialBalanceOf", args: [holder] });
  return BigInt(((await decrypt(sdk, CUSDC, [handle]))[handle] as bigint | undefined) ?? 0n);
}
