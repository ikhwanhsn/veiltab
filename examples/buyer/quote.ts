import { createVeilTab, formatAmount, privateKeyToAccount, VeilTabError } from "@veiltab/client";

const veiltab = createVeilTab({
  account: privateKeyToAccount(process.env.BUYER_PRIVATE_KEY as `0x${string}`),
  budget: "0.5",
});
const tab = veiltab.tab(await veiltab.findSeller({ url: process.env.SELLER_URL! }));
const job = { token: "0xbD875FBC6048461f703691793049Da082CeF9e78" };

// Your own price. Only you can open the answer, and the seller's agent has signed it.
const quote = await tab.quote(job);
console.log(`my price is ${formatAmount(quote.price)} cUSDC until ${quote.expiresAt.toISOString()}`);

try {
  // The quoted price becomes the highest price. checkPrice then reads what was really taken.
  const { result, paid } = await tab.call(job, { quote, checkPrice: true, topUp: { deposit: "0.1" } });
  console.log(result, `paid ${formatAmount(paid ?? 0n)} cUSDC`);
} catch (e) {
  // The contract cannot stop a dishonest seller from charging more, but it cannot hide it from you either.
  if (e instanceof VeilTabError && e.code === "OVERCHARGED") await tab.close();
  throw e;
}

veiltab.dispose();
process.exit();
