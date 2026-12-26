/**
 * Deploy VeilTab to BSC testnet.
 *
 *   pnpm --filter veiltab-agent veiltab:deploy                      # the Studio wallet deploys for itself
 *   … veiltab:deploy --agent 0x… --min-period 86400 --out /path/file.json
 *
 * With DEPLOYER_PRIVATE_KEY set, that key only pays for the deployment and gets no rights; --agent is
 * then required. The agent and the minimum period are fixed for the lifetime of the contract.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { getAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { loadStudioEnv } from "./env.js";

loadStudioEnv();
const { CUSDC, chain, deploymentFile, gasPriceOf, veilTabArtifact } = await import("../src/veiltab/chain.js");
const { clients } = await import("../src/veiltab/zama.js");

const { values: opts } = parseArgs({
  options: { agent: { type: "string" }, "min-period": { type: "string", default: "86400" }, out: { type: "string" } },
  allowPositionals: true,
});
const deployerKey = process.env.DEPLOYER_PRIVATE_KEY as Hex | undefined;
if (deployerKey && !opts.agent) throw new Error("--agent is required with DEPLOYER_PRIVATE_KEY");
const account = deployerKey ? privateKeyToAccount(deployerKey) : (await import("../src/veiltab/account.js")).agentAccount();
const agent = getAddress(opts.agent ?? account.address);
const minPeriod = BigInt(opts["min-period"]!);
const { publicClient, walletClient } = clients(account);
const { abi, bytecode } = veilTabArtifact();

console.log(`deployer: ${account.address}\nagent: ${agent}\nminimum period: ${minPeriod} s`);
console.log(`balance: ${await publicClient.getBalance({ address: account.address })} wei`);

const hash = await walletClient.deployContract({
  abi,
  bytecode,
  args: [CUSDC, agent, minPeriod],
  account,
  chain,
  type: "legacy",
  gasPrice: await gasPriceOf(publicClient),
});
console.log(`deploy tx: ${hash}`);
const receipt = await publicClient.waitForTransactionReceipt({ hash });
if (receipt.status !== "success" || !receipt.contractAddress) throw new Error("deploy failed");

const dep = {
  network: "bsc-testnet",
  chainId: chain.id,
  veilTab: getAddress(receipt.contractAddress),
  token: CUSDC,
  agent,
  minPeriod: Number(minPeriod),
  deployTx: hash,
  deployedAt: new Date().toISOString(),
};
const out = opts.out ? resolve(opts.out) : deploymentFile;
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(dep, null, 2) + "\n");
console.log(`VeilTab deployed at ${dep.veilTab} (gas used ${receipt.gasUsed}), written to ${out}`);
