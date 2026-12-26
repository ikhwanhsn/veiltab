import { veilTabAbi } from "@veiltab/seller/registry";
import type { Address, Hex } from "viem";
import type { ZamaSDK } from "@zama-fhe/sdk";
import { publicClient } from "./wallet";

const LOG_RANGE = 9_999n;
const PARALLEL = 8;
/** Blocks on BSC testnet take 0.45 s; assuming less makes the search start a little before the tab existed. */
const SECONDS_PER_BLOCK = 0.4;
/** Nodes behind one RPC address can lag each other, and one that lags answers "no events". So the newest blocks are searched again. */
const OVERLAP = 500n;
/** One decryption request may cover 2048 bits, which is 32 amounts. */
const MAX_HANDLES = 32;

export type Clear = bigint | boolean | undefined;

export const read = <T>(tab: Address, functionName: string, args: unknown[] = []) => publicClient.readContract({ address: tab, abi: veilTabAbi, functionName, args } as never) as Promise<T>;

interface Scan {
  clients: Address[];
  /** Everything from the tab's creation up to this block has been searched. */
  upTo: string;
}

/**
 * The contract keeps no list of its clients, so they are collected from its public events. What was searched is kept in
 * this browser, and the next visit only looks at newer blocks.
 */
export async function findClients(tab: Address, onProgress: (percent: number) => void): Promise<Address[]> {
  const slot = `veiltab-clients:${tab}`;
  const known = JSON.parse(localStorage.getItem(slot) ?? "null") as Scan | null;
  const clients = new Set<Address>(known?.clients);
  const latest = await publicClient.getBlock();
  let from = known ? BigInt(known.upTo) - OVERLAP : await creationBlock(tab, latest);
  const start = from;
  while (from <= latest.number) {
    const ranges = [];
    for (let i = 0; i < PARALLEL && from <= latest.number; i++, from += LOG_RANGE + 1n) ranges.push({ fromBlock: from, toBlock: from + LOG_RANGE > latest.number ? latest.number : from + LOG_RANGE });
    const found = await Promise.all(ranges.map((range) => publicClient.getContractEvents({ address: tab, abi: veilTabAbi, ...range })));
    for (const log of found.flat()) if (log.eventName === "TabFunded" || log.eventName === "Charged") clients.add(log.args.client!);
    localStorage.setItem(slot, JSON.stringify({ clients: [...clients], upTo: ranges.at(-1)!.toBlock.toString() } satisfies Scan));
    onProgress(Math.min(100, Math.round((Number(from - start) / Number(latest.number - start + 1n)) * 100)));
  }
  return [...clients];
}

/** The first period opens when the contract is created. */
async function creationBlock(tab: Address, latest: { number: bigint; timestamp: bigint }): Promise<bigint> {
  const periods = await read<bigint>(tab, "reportCount");
  const openedAt = periods === 0n ? await read<bigint>(tab, "periodOpenedAt") : (await read<{ openedAt: bigint }>(tab, "reportOf", [0n])).openedAt;
  const blocks = BigInt(Math.ceil(Number(latest.timestamp - openedAt) / SECONDS_PER_BLOCK) + 100);
  return blocks < latest.number ? latest.number - blocks : 0n;
}

/** Decrypts with the connected wallet's permit. Handles that were never written come back undefined. */
export async function decrypt(sdk: ZamaSDK, tab: Address, handles: Hex[]): Promise<Map<Hex, Clear>> {
  const live = [...new Set(handles)].filter((h) => BigInt(h) !== 0n);
  const clear = new Map<Hex, Clear>();
  for (let i = 0; i < live.length; i += MAX_HANDLES) {
    const batch = live.slice(i, i + MAX_HANDLES).map((encryptedValue) => ({ encryptedValue, contractAddress: tab }));
    for (const [h, v] of Object.entries(await sdk.decryption.decryptValues(batch))) clear.set(h as Hex, v as Clear);
  }
  return clear;
}
