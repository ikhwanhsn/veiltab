/**
 * A complete seller: a paid gas-price report on BSC testnet.
 *
 *   SELLER_PRIVATE_KEY=0x… TAB_ADDRESS=0x… pnpm --filter @veiltab/seller example
 *
 * Create the tab in the seller console with the same wallet: that wallet is the tab's agent. Keep the key in the
 * environment or a secret store, never in code.
 */
import { createServer } from "node:http";
import { createSeller } from "@veiltab/seller";
import { type Address, createPublicClient, formatGwei, type Hex, http, isAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { bscTestnet } from "viem/chains";

const { SELLER_PRIVATE_KEY, TAB_ADDRESS, PRICES_JSON = "{}", PORT = "8787", VEILTAB_RPC_URL = "https://bsc-testnet-rpc.publicnode.com" } = process.env;
if (!SELLER_PRIVATE_KEY || !isAddress(TAB_ADDRESS ?? "")) throw new Error("set SELLER_PRIVATE_KEY and TAB_ADDRESS");

/** The private price list, in cUSDC units: { "default": "20000", "0xClient…": "12000" }. */
const prices = new Map(Object.entries(JSON.parse(PRICES_JSON) as Record<string, string>).map(([who, units]) => [who.toLowerCase(), BigInt(units)]));
const standard = prices.get("default") ?? 20_000n;

const chain = createPublicClient({ chain: bscTestnet, transport: http(VEILTAB_RPC_URL) });

const seller = createSeller<{ blocks: number }>({
  signer: privateKeyToAccount(SELLER_PRIVATE_KEY as Hex),
  tab: TAB_ADDRESS as Address,
  rpcUrl: VEILTAB_RPC_URL,
  name: "Gas desk",
  service: "Gas prices and load of the latest BSC testnet blocks",
  exampleJob: { blocks: 5 },
  parseJob(json) {
    const blocks = (json as { blocks?: unknown } | null)?.blocks;
    if (typeof blocks !== "number" || !Number.isInteger(blocks) || blocks < 1 || blocks > 20) throw new Error("Send { blocks: 1 to 20 }.");
    return { blocks };
  },
  price: ({ client }) => prices.get(client.toLowerCase()) ?? standard,
  prices: () => [standard, ...prices.values()],
  async handler({ job }) {
    const latest = await chain.getBlockNumber();
    const blocks = await Promise.all(Array.from({ length: job.blocks }, (_, i) => chain.getBlock({ blockNumber: latest - BigInt(i) })));
    return {
      gasPriceGwei: formatGwei(await chain.getGasPrice()),
      blocks: blocks.map((b) => ({ number: Number(b.number), transactions: b.transactions.length, fullPercent: Number((b.gasUsed * 1000n) / b.gasLimit) / 10 })),
    };
  },
});

createServer(seller.handler).listen(Number(PORT), () => console.log(`selling on http://localhost:${PORT} from tab ${TAB_ADDRESS}`));
seller.warm().then(
  () => console.log("ready: signer checked, prices encrypted"),
  (e) => {
    console.error("cannot sell:", (e as Error).message);
    process.exit(1);
  },
);
