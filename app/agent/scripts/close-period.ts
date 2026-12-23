/**
 * Close the current reporting period through the hosted agent's admin route. The contract then gives
 * the auditor one number: the revenue total of that period.
 *
 *   pnpm close-period                          # the agent in shared/site.json
 *   pnpm close-period --url https://…
 *
 * The agent refuses, and the period stays open, while too few clients have paid in it or its minimum
 * length has not passed. The admin secret is read from a hidden prompt (or piped stdin).
 */
import type { Address } from "viem";
import { adminPost, target } from "./admin.js";

const { base, tab, read } = await target();
const [auditor, period, openedAt] = await Promise.all([read<Address>("auditor"), read<bigint>("reportCount"), read<bigint>("periodOpenedAt")]);
console.log(`tab ${tab}\nauditor  ${auditor}\nclosing  period ${period + 1n}, open since ${new Date(Number(openedAt) * 1000).toISOString()}\nvia      ${base}/veiltab/admin/close-period`);
if (BigInt(auditor) === 0n) {
  console.error("no auditor is appointed; run pnpm appoint-auditor first");
  process.exit(1);
}

const closed = await adminPost<{ txHash: string; period: number }>(`${base}/veiltab/admin/close-period`, {});
console.log(`closePeriod tx  https://testnet.bscscan.com/tx/${closed.txHash}`);
console.log(`period ${closed.period + 1} is closed; the auditor can read its total at ${base}/auditor.html`);
