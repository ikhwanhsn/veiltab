/**
 * Open the demo tabs of the live trial, or refill the ones that run low, through the hosted agent's admin route.
 *
 *   pnpm trial-setup                          # the agent in shared/site.json
 *   pnpm trial-setup --url https://…
 *
 * Safe to run again at any time: a demo client that needs nothing is left alone. The agent's wallet pays about 0.0005 tBNB
 * per demo client the first time. The admin secret is read from a hidden prompt (or piped stdin).
 */
import { adminPost, target } from "./admin.js";

interface Setup {
  client: string;
  name: string;
  credit: string;
  steps: { step: string; tx: string }[];
  remaining: number;
}

const { base, tab } = await target();
console.log(`tab ${tab}\nvia ${base}/veiltab/admin/trial\n`);
for (let index = 0, remaining = 1; remaining > 0; index++) {
  const out = await adminPost<Setup>(`${base}/veiltab/admin/trial`, { index });
  remaining = out.remaining;
  console.log(`${out.name}  ${out.client}  ${out.steps.length ? "" : "nothing to do"}`);
  for (const { step, tx } of out.steps) console.log(`  ${step.padEnd(32)} https://testnet.bscscan.com/tx/${tx}`);
}
console.log(`\nThe live trial is ready: ${base}`);
