/**
 * Deploy the seller registry to BSC testnet. The deployer only pays the gas and gets no rights.
 *
 *   DEPLOYER_PRIVATE_KEY=0x… pnpm --filter @veiltab/seller deploy-registry
 *
 * Then copy the address into REGISTRY in src/index.ts.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { type Abi, createWalletClient, getAddress, type Hex, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { bscTestnet } from "viem/chains";
import { CUSDC } from "../src/index.js";
import { IDENTITY_REGISTRY } from "../src/registry.js";
import { publicClientFor } from "../src/zama.js";

const rpcUrl = process.env.VEILTAB_RPC_URL ?? "https://bsc-testnet-rpc.publicnode.com";
const shared = new URL("../../../shared/", import.meta.url);
const { abi, bytecode } = JSON.parse(readFileSync(new URL("veiltab-registry-artifact.json", shared), "utf8")) as { abi: Abi; bytecode: Hex };
const account = privateKeyToAccount(process.env.DEPLOYER_PRIVATE_KEY as Hex);
const client = publicClientFor(rpcUrl);
const wallet = createWalletClient({ account, chain: bscTestnet, transport: http(rpcUrl) });

const hash = await wallet.deployContract({ abi, bytecode, args: [CUSDC, IDENTITY_REGISTRY], type: "legacy", gasPrice: await client.getGasPrice() });
const receipt = await client.waitForTransactionReceipt({ hash });
if (receipt.status !== "success" || !receipt.contractAddress) throw new Error(`deploy failed: ${hash}`);
const record = { network: "bsc-testnet", chainId: 97, registry: getAddress(receipt.contractAddress), token: CUSDC, identities: IDENTITY_REGISTRY, deployTx: hash, deployBlock: Number(receipt.blockNumber), deployedAt: new Date().toISOString() };
writeFileSync(new URL("deployments/bsc-testnet-registry.json", shared), JSON.stringify(record, null, 2) + "\n");
console.log(`registry ${record.registry}, gas ${receipt.gasUsed}, tx ${hash}`);
