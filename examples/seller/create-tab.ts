import { accountFromKey, REGISTRY } from "@veiltab/seller";
import { registryAbi } from "@veiltab/seller/registry";
import { createPublicClient, createWalletClient, http, parseEventLogs } from "viem";
import { bscTestnet } from "viem/chains";

// One readable line instead of a stack trace.
process.on("uncaughtException", (e: Error & { shortMessage?: string }) => {
  console.error(e.shortMessage ?? e.message);
  process.exit(1);
});

const account = accountFromKey(process.env.SELLER_PRIVATE_KEY);
const transport = http("https://bsc-testnet-rpc.publicnode.com");
const publicClient = createPublicClient({ chain: bscTestnet, transport });
const walletClient = createWalletClient({ account, chain: bscTestnet, transport });

// Deploys a VeilTab contract that only this key can charge. A reporting period lasts at least a day.
const hash = await walletClient.writeContract({
  address: REGISTRY,
  abi: registryAbi,
  functionName: "createTab",
  args: [86_400n],
});
const { logs } = await publicClient.waitForTransactionReceipt({ hash });
const [created] = parseEventLogs({ abi: registryAbi, logs, eventName: "TabCreated" });
console.log("your tab contract:", created!.args.tab);
