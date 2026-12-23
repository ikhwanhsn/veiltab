import { accountFromKey, createVeilTab, VeilTabError } from "@veiltab/client";

// One readable line instead of a stack trace.
process.on("uncaughtException", (e: Error & { shortMessage?: string }) => {
  console.error(e.shortMessage ?? e.message);
  process.exit(1);
});

const veiltab = createVeilTab({
  account: accountFromKey(process.env.BUYER_PRIVATE_KEY),
  budget: "0.5",
  onEvent: (event) => console.log(event),
});
const seller = await veiltab.findSeller(process.env.SELLER_URL ? { url: process.env.SELLER_URL } : { agentId: 3319 });
const tab = veiltab.tab(seller);

const targets = [seller.tab, seller.agent, veiltab.address];
for (const target of targets) {
  try {
    // When the tab runs out, deposit 0.1 and buy again. The budget still applies.
    const { result } = await tab.call(target, { topUp: { deposit: "0.1" } });
    console.log(result);
  } catch (e) {
    if (!(e instanceof VeilTabError)) throw e;
    if (e.code === "BUDGET_EXCEEDED") break;
    // The seller failed after you signed. Finish the same purchase instead of paying for a new one.
    if (e.code === "CALL_FAILED" && e.request) console.log((await tab.resume(e.request)).result);
    else throw e;
  }
}

// Take the rest back to your wallet as cUSDC.
await tab.close();
veiltab.dispose();
process.exit(); // Zama's encryption threads would keep Node running
