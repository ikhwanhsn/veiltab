import { accountFromKey, createSeller } from "@veiltab/seller";

// One readable line instead of a stack trace.
process.on("uncaughtException", (e: Error & { shortMessage?: string }) => {
  console.error(e.shortMessage ?? e.message);
  process.exit(1);
});

// Run this yourself. It signs with the agent's key, so never put it behind a public route or an LLM tool.
const { books } = createSeller({
  signer: accountFromKey(process.env.SELLER_PRIVATE_KEY),
  tab: process.env.TAB_ADDRESS as `0x${string}`,
  name: "Gas desk",
  service: "Gas prices and load of the latest BSC testnet blocks",
  price: () => 50_000n,
  handler: () => null,
});

const [command, value] = process.argv.slice(2);
if (command === "revenue") {
  const { unpaid, lifetime } = await books.revenue();
  console.log(`unpaid ${Number(unpaid) / 1e6} cUSDC, ever ${Number(lifetime) / 1e6} cUSDC`);
} else if (command === "withdraw") {
  console.log("paid out:", (await books.withdraw()).txHash);
} else if (command === "list") {
  console.log("listed:", (await books.list({ name: "Gas desk", endpoint: value! })).txHash);
} else if (command === "unlist") {
  console.log("removed:", (await books.unlist()).txHash);
} else {
  console.log("usage: node books.ts revenue | withdraw | list <https endpoint> | unlist");
}
process.exit();
