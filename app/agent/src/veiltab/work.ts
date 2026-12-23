import type { Address, PublicClient } from "viem";
import { exposureReport } from "./exposure.js";
import { preflight } from "./preflight/index.js";

export const SERVICES = {
  preflight: "Check a token, contract or wallet on BNB Chain mainnet before buying, approving or paying: simulated buy and sell, taxes, liquidity, who controls the code.",
  exposure: "What a BSC testnet address reveals to everyone, and what a confidential balance hides.",
} as const;
export type Service = keyof typeof SERVICES;
export const isService = (v: unknown): v is Service => typeof v === "string" && Object.hasOwn(SERVICES, v);

/**
 * The paid work. A request without a service gets Preflight plus the fields of the older exposure report, so buyers
 * written before services existed keep working.
 */
export async function doWork(testnet: PublicClient, service: Service | undefined, target: Address): Promise<object> {
  if (service === "exposure") return exposureReport(testnet, target);
  if (service === "preflight") return preflight(target);
  const [report, old] = await Promise.all([preflight(target), exposureReport(testnet, target)]);
  const { address, exposureScore, visibleToEveryone, hiddenByConfidentialTokens, advice } = old;
  return { ...report, address, exposureScore, visibleToEveryone, hiddenByConfidentialTokens, advice };
}
