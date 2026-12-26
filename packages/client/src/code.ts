import { type Address, keccak256, type PublicClient } from "viem";
import { VeilTabError } from "./errors.js";

/** The runtime code of VeilTab.sol with its constructor's arguments (agent, token, minPeriod) set to zero. */
const CODE_HASH = "0x8288cbdc92b73b30569003e0875cc0998e90daaa9e357f5c5ff03106e4cb3a32";
const CODE_BYTES = 8080;
/** Where the compiler put those arguments, each 32 bytes long. */
const ARGUMENTS = [905, 944, 983, 1029, 1150, 1289, 1365, 1840, 2003, 2084, 2231, 2395, 2462, 2736, 3110, 3249, 3447, 3831, 3904, 4492, 4637, 4682, 5218];

/** Whether an address holds an unmodified VeilTab, whoever deployed it. */
export async function isVeilTabCode(publicClient: PublicClient, address: Address): Promise<boolean> {
  const onChain = await publicClient.getCode({ address }).catch((cause) => {
    throw new VeilTabError("SELLER_INVALID", `could not read the code of ${address}, so it is not known to be a VeilTab`, { cause });
  });
  let code = onChain?.slice(2) ?? "";
  if (code.length !== CODE_BYTES * 2) return false;
  for (const at of ARGUMENTS) code = code.slice(0, at * 2) + "0".repeat(64) + code.slice(at * 2 + 64);
  return keccak256(`0x${code}`) === CODE_HASH;
}
