import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type Abi, type Address, type Client, getAddress, maxUint256, parseAbi, type PublicClient } from "viem";
import { getGasPrice } from "viem/actions";
import { bscTestnet } from "viem/chains";

const here = dirname(fileURLToPath(import.meta.url));
export const sharedDir = resolve(
  process.env.VEILTAB_SHARED_DIR ?? resolve(here, "../../../../shared"),
);

/** BNB Chain's testnet nodes reject less than this. Other nodes sometimes suggest half of it, and such a transaction can wait half a minute. */
export const MIN_GAS_PRICE = 100_000_000n;
const atLeastMinimum = (suggested: bigint) => (suggested > MIN_GAS_PRICE ? suggested : MIN_GAS_PRICE);
export const gasPriceOf = (client: Pick<PublicClient, "getGasPrice">): Promise<bigint> => client.getGasPrice().then(atLeastMinimum);

export const chain = {
  ...bscTestnet,
  fees: { maxPriorityFeePerGas: async ({ client }: { client: { request: unknown } }) => atLeastMinimum(await getGasPrice(client as Client)) },
};
export const rpcUrl =
  process.env.VEILTAB_RPC_URL ?? "https://bsc-testnet-rpc.publicnode.com";

/** Other public nodes that also get the agent's transactions, so that one slow node does not delay them. */
export const relayUrls = ["https://bsc-testnet-dataseed.bnbchain.org", "https://data-seed-prebsc-1-s1.bnbchain.org:8545"];

/** The public address of this site and agent. shared/site.json is the only place it is set. */
export const siteUrl = (): string => (JSON.parse(readFileSync(resolve(sharedDir, "site.json"), "utf8")) as { url: string }).url;

/** Zama's confidential USDC mock on BSC testnet (ERC-7984 wrapper of USDCMock). */
export const CUSDC: Address = "0xbD875FBC6048461f703691793049Da082CeF9e78";
export const USDC: Address = "0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC";

interface Artifact {
  abi: Abi;
  bytecode: `0x${string}`;
}

export function veilTabArtifact(): Artifact {
  return JSON.parse(
    readFileSync(resolve(sharedDir, "veiltab-artifact.json"), "utf8"),
  ) as Artifact;
}

export const veilTabAbi = (): Abi => veilTabArtifact().abi;

export const deploymentFile = resolve(sharedDir, "deployments/bsc-testnet.json");

export interface Deployment {
  network: string;
  chainId: number;
  veilTab: Address;
  token: Address;
  agent: Address;
  deployTx: `0x${string}`;
  deployedAt: string;
}

export function deployment(): Deployment {
  const fromEnv = process.env.VEILTAB_ADDRESS;
  if (existsSync(deploymentFile)) {
    const dep = JSON.parse(readFileSync(deploymentFile, "utf8")) as Deployment;
    return fromEnv ? { ...dep, veilTab: getAddress(fromEnv) } : dep;
  }
  throw new Error(
    `VeilTab is not deployed yet: run \`pnpm veiltab:deploy\` (expected ${deploymentFile})`,
  );
}

export const registryAbi = parseAbi([
  "error NotTheAgent()",
  "error WrongToken()",
  "error NotListed()",
  "error InvalidName()",
  "error InvalidEndpoint()",
  "error IdentityNotHeld()",
  "struct Listing { address tab; address agent; uint256 agentId; uint64 listedAt; uint64 expiresAt; string name; string endpoint; }",
  "struct ListingView { Listing listing; bool createdHere; bool identityHeld; }",
  "function list(address tab, string name, string endpoint, uint256 agentId)",
  "function listingOf(address tab) view returns (ListingView)",
]);

/**
 * The one directory listing this agent makes: its own tab, with the name and ERC-8004 id checked in under
 * shared/deployments and the endpoint at the address in shared/site.json. A null id lists without an identity.
 */
export function directoryListing() {
  const read = (file: string) => JSON.parse(readFileSync(resolve(sharedDir, "deployments", file), "utf8"));
  const { registry } = read("bsc-testnet-registry.json") as { registry: Address };
  const { name, agentId } = read("bsc-testnet-listing.json") as { name: string; agentId: string | null };
  return {
    address: getAddress(registry),
    abi: registryAbi,
    functionName: "list",
    args: [getAddress(deployment().veilTab), name, `${siteUrl()}/veiltab`, agentId === null ? maxUint256 : BigInt(agentId)],
  } as const;
}

export const erc20Abi = parseAbi([
  "function mint(address to, uint256 amount)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
]);

export const cTokenAbi = parseAbi([
  "function wrap(address to, uint256 amount) returns (bytes32)",
  "function setOperator(address operator, uint48 until)",
  "function isOperator(address holder, address spender) view returns (bool)",
  "function confidentialBalanceOf(address account) view returns (bytes32)",
]);
