import { formatUnits, getAddress } from "viem";
import { loadStudioEnv } from "./env.js";

loadStudioEnv();
const { VeilTabAgent } = await import("../src/veiltab/service.js");

const agent = new VeilTabAgent();
const [cmd, arg] = process.argv.slice(2);

if (cmd === "withdraw") {
  const { hash } = await agent.send("withdrawRevenue", [agent.account.address]);
  console.log(`revenue withdrawn to ${agent.account.address}: ${hash}`);
} else if (cmd === "auditor") {
  const { setVeilTabAuditor } = await import("../src/signing.js");
  const { txHash } = await setVeilTabAuditor(getAddress(arg!));
  console.log(`auditor set to ${arg}: ${txHash}`);
} else if (cmd === "close-period") {
  const { closeVeilTabPeriod } = await import("../src/signing.js");
  const { txHash, period } = await closeVeilTabPeriod(agent);
  console.log(`period ${period + 1} closed: ${txHash}`);
} else if (cmd === "spend") {
  console.log(`client ${arg} spent ${formatUnits(await agent.clientSpend(getAddress(arg!)), 6)} cUSDCMock`);
} else {
  const { revenue, lifetimeRevenue } = await agent.revenueView();
  console.log(`tab: ${agent.tab}`);
  console.log(`unwithdrawn revenue: ${formatUnits(revenue, 6)} cUSDCMock`);
  console.log(`lifetime revenue:    ${formatUnits(lifetimeRevenue, 6)} cUSDCMock`);
}
await agent.sdk.terminate?.();
process.exit(0);
