import type { Hex, LocalAccount } from "viem";
import { privateKeyToAccount } from "viem/accounts";

/** An account from a private key as people really have it: with or without 0x, maybe with a space around it. Never quotes the key. */
export function accountFromKey(key: string | undefined): LocalAccount {
  const hex = (key ?? "").trim().replace(/^0x/i, "");
  if (!hex) throw new Error("No private key is set.");
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error("That is not a private key: expected 64 letters and digits (0-9, a-f), with or without 0x in front.");
  return privateKeyToAccount(`0x${hex}` as Hex);
}
