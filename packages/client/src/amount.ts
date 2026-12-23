import { formatUnits, parseUnits } from "viem";
import { VeilTabError } from "./errors.js";

/** A cUSDC amount: a decimal string ("0.3") or base units (300000n). Plain numbers are not accepted: 1 could mean either. */
export type Amount = string | bigint;

const DECIMALS = 6;
const MAX_UINT64 = 2n ** 64n - 1n;

export function toUnits(amount: Amount): bigint {
  if (typeof amount === "string" && !/^\d+(\.\d{1,6})?$/.test(amount)) {
    throw new VeilTabError("INVALID_ARGUMENT", `"${amount}" is not a cUSDC amount; use a decimal with up to 6 places, like "0.3"`);
  }
  if (typeof amount !== "string" && typeof amount !== "bigint") {
    throw new VeilTabError("INVALID_ARGUMENT", 'pass a cUSDC amount as a decimal string ("0.3") or base units (300000n)');
  }
  const units = typeof amount === "bigint" ? amount : parseUnits(amount, DECIMALS);
  if (units < 0n || units > MAX_UINT64) throw new VeilTabError("INVALID_ARGUMENT", "that amount does not fit an encrypted uint64");
  return units;
}

export const formatAmount = (units: bigint): string => formatUnits(units, DECIMALS);

/** The smallest 1, 2 or 5 followed by zeros that is at least twice the deposit, so the public amount is not the deposit. */
export function defaultShield(deposit: bigint): bigint {
  for (let unit = 10n ** BigInt(DECIMALS); ; unit *= 10n) {
    for (const step of [1n, 2n, 5n]) if (step * unit >= deposit * 2n) return step * unit;
  }
}
