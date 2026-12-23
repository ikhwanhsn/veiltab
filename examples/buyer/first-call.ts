import { accountFromKey, createVeilTab, formatAmount } from "@veiltab/client";

// One readable line instead of a stack trace.
process.on("uncaughtException", (e: Error & { shortMessage?: string }) => {
  console.error(e.shortMessage ?? e.message);
  process.exit(1);
});

const veiltab = createVeilTab({
  account: accountFromKey(process.env.BUYER_PRIVATE_KEY),
  budget: "0.5", // the most a seller can ever get from this client, in test cUSDC
});

// Reads the ERC-8004 registry and checks on-chain that the tab belongs to this agent.
const seller = await veiltab.findSeller({ agentId: 3319 });
const tab = veiltab.tab(seller);

// Shielding is public, the deposit is not. Shield more than you deposit.
await tab.fund({ deposit: "0.2", shield: "2" });

const { result, chargeTx } = await tab.call("0xbD875FBC6048461f703691793049Da082CeF9e78");
console.log(result, chargeTx);

// Only you can decrypt these.
const { credit, spent } = await tab.state();
console.log(`spent ${formatAmount(spent)}, left ${formatAmount(credit)} cUSDC`);

veiltab.dispose();
process.exit(); // Zama's encryption threads would keep Node running
