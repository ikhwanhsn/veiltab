/**
 * List the hosted agent's tab in the public seller directory, or renew the listing for another 90 days.
 *
 *   pnpm list-agent                       # the agent in shared/site.json
 *   pnpm list-agent --url https://…
 *
 * What gets listed is fixed in shared/deployments/bsc-testnet-listing.json of the deployed version; this command cannot
 * change it. The admin secret is read from a hidden prompt (or piped stdin), never from argv or env.
 */
import { createPublicClient, http, isAddressEqual, maxUint256 } from "viem";
import { chain, directoryListing, rpcUrl } from "../src/veiltab/chain.js";
import { adminPost, flag, target } from "./admin.js";

const { base, tab } = await target();
const { address: registry, abi, args } = directoryListing();
const [, name, endpoint, agentId] = args;
const client = createPublicClient({ chain, transport: http(flag("rpc") ?? rpcUrl) });

console.log(`directory ${registry}\ntab       ${tab}\nname      ${name}\nendpoint  ${endpoint}\nidentity  ${agentId === maxUint256 ? "none" : `ERC-8004 #${agentId}`}\nvia       ${base}/veiltab/admin/list`);

const { txHash } = await adminPost<{ txHash: string }>(`${base}/veiltab/admin/list`, {});
console.log(`list tx   https://testnet.bscscan.com/tx/${txHash}`);

const { listing, identityHeld } = await client.readContract({ address: registry, abi, functionName: "listingOf", args: [tab] });
const same = isAddressEqual(listing.tab, tab) && listing.name === name && listing.endpoint === endpoint && listing.agentId === agentId;
console.log(
  same
    ? `listed as "${listing.name}" by ${listing.agent}, identity ${identityHeld ? "held" : "not held"}, until ${new Date(Number(listing.expiresAt) * 1000).toISOString()}`
    : `warning: the directory shows "${listing.name}", ${listing.endpoint}, identity ${listing.agentId}; the deployed version may differ from this checkout`,
);
