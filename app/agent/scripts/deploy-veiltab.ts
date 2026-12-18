import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { loadStudioEnv } from "./env.js";

loadStudioEnv();
const { agentAccount } = await import("../src/veiltab/account.js");
const { CUSDC, chain, deploymentFile, veilTabArtifact } = await import("../src/veiltab/chain.js");
const { clients } = await import("../src/veiltab/zama.js");

const account = agentAccount();
const { publicClient, walletClient } = clients(account);
const { abi, bytecode } = veilTabArtifact();

console.log(`deployer/agent: ${account.address}`);
console.log(`balance: ${await publicClient.getBalance({ address: account.address })} wei`);

const hash = await walletClient.deployContract({
  abi,
  bytecode,
  args: [CUSDC, account.address],
  account,
  chain,
  type: "legacy",
  gasPrice: await publicClient.getGasPrice(),
});
console.log(`deploy tx: ${hash}`);
const receipt = await publicClient.waitForTransactionReceipt({ hash });
if (receipt.status !== "success" || !receipt.contractAddress) throw new Error("deploy failed");

const dep = {
  network: "bsc-testnet",
  chainId: chain.id,
  veilTab: receipt.contractAddress,
  token: CUSDC,
  agent: account.address,
  deployTx: hash,
  deployedAt: new Date().toISOString(),
};
mkdirSync(dirname(deploymentFile), { recursive: true });
writeFileSync(deploymentFile, JSON.stringify(dep, null, 2) + "\n");
console.log(`VeilTab deployed at ${dep.veilTab} (gas used ${receipt.gasUsed})`);
