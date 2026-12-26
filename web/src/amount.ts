import { parseUnits } from "viem";

export const BAD_AMOUNT = "Enter amounts like 1.5 or 1000, without thousands separators and with at most 6 decimals.";

/**
 * A typed cUSDC amount in base units, or -1n when it is not one. The fields are text, because a number field shows 1,5 in
 * some browser languages, and phones there may only offer a comma. But 1,000 is a thousand to one reader and one to
 * another, so it is refused.
 */
export function cusdcUnits(typed: string): bigint {
  const text = typed.trim();
  if (/^[1-9]\d{0,2}(,\d{3})+(\.\d*)?$/.test(text)) return -1n;
  const value = text.replace(",", ".") || "0";
  const units = /^(\d+(\.\d{0,6})?|\.\d{1,6})$/.test(value) ? parseUnits(value, 6) : -1n;
  return units < 2n ** 64n ? units : -1n;
}
