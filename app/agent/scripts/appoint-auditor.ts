/**
 * Appoint the VeilTab revenue auditor through the hosted agent's admin route.
 *
 *   pnpm appoint-auditor                       # demo auditor, the agent in shared/site.json
 *   pnpm appoint-auditor --auditor 0x… --url https://…
 *
 * The auditor can read nothing until a period is closed: see close-period.ts. The admin secret is
 * read from a hidden prompt (or piped stdin), never from argv or env.
 */
import { type Address, getAddress, isAddress, keccak256, toBytes } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { adminPost, flag, target } from "./admin.js";

const DEMO_AUDITOR_PHRASE = "veiltab:demo-auditor:v1";

const { base, tab, read } = await target();
const rawAuditor = flag("auditor");
if (rawAuditor && !isAddress(rawAuditor)) throw new Error(`--auditor is not an address: ${rawAuditor}`);
const auditor = rawAuditor ? getAddress(rawAuditor) : privateKeyToAccount(keccak256(toBytes(DEMO_AUDITOR_PHRASE))).address;

const before = await read<Address>("auditor");
console.log(`tab ${tab}\ncurrent auditor ${before}\nappointing      ${auditor}${rawAuditor ? "" : " (public demo auditor)"}\nvia             ${base}/veiltab/admin/auditor`);
if (getAddress(before) === auditor) {
  console.log("already appointed; nothing to do");
  process.exit(0);
}

const { txHash } = await adminPost<{ txHash: string }>(`${base}/veiltab/admin/auditor`, { auditor });
console.log(`setAuditor tx  https://testnet.bscscan.com/tx/${txHash}`);
const after = await read<Address>("auditor");
console.log(getAddress(after) === auditor ? `on-chain auditor is now ${after}` : `warning: on-chain auditor reads ${after}; check the tx`);
