import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { memoryStorage, ZamaSDK } from "@zama-fhe/sdk";
import { bscTestnet as fheBscTestnet, type FheChain } from "@zama-fhe/sdk/chains";
import { node } from "@zama-fhe/sdk/node";
import { createConfig } from "@zama-fhe/sdk/viem";
import {
  type Abi,
  type Address,
  createPublicClient,
  createWalletClient,
  formatUnits,
  getAddress,
  type Hex,
  http,
  parseAbi,
  parseUnits,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { bscTestnet } from "viem/chains";

const root = resolve(import.meta.dirname, "../..");
const envFile = resolve(import.meta.dirname, "../.env");
const rpcUrl = process.env.VEILTAB_RPC_URL ?? "https://bsc-testnet-rpc.publicnode.com";
const agentUrl = process.env.VEILTAB_AGENT_URL ?? "http://127.0.0.1:9000";
const USDC: Address = "0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC";
const CUSDC: Address = "0xbD875FBC6048461f703691793049Da082CeF9e78";

const dep = JSON.parse(readFileSync(resolve(root, "shared/deployments/bsc-testnet.json"), "utf8")) as {
  veilTab: Address;
  agent: Address;
};
/** VEILTAB_TAB points at another deployment, for example to close a tab on a contract that was replaced. */
if (process.env.VEILTAB_TAB) dep.veilTab = getAddress(process.env.VEILTAB_TAB);
const tabAbi = (JSON.parse(readFileSync(resolve(root, "shared/veiltab-artifact.json"), "utf8")) as { abi: Abi }).abi;
const usdcAbi = parseAbi(["function mint(address to, uint256 amount)", "function balanceOf(address) view returns (uint256)"]);
const cTokenAbi = parseAbi([
  "function setOperator(address operator, uint48 until)",
  "function isOperator(address holder, address spender) view returns (bool)",
  "function confidentialBalanceOf(address) view returns (bytes32)",
]);

function clientKey(): Hex {
  if (process.env.CLIENT_PRIVATE_KEY) return process.env.CLIENT_PRIVATE_KEY as Hex;
  if (existsSync(envFile)) {
    const m = /CLIENT_PRIVATE_KEY=(0x[0-9a-fA-F]{64})/.exec(readFileSync(envFile, "utf8"));
    if (m) return m[1] as Hex;
  }
  const key = generatePrivateKey();
  writeFileSync(envFile, `CLIENT_PRIVATE_KEY=${key}\n`, { mode: 0o600 });
  console.log(`created a throwaway client wallet in ${envFile}`);
  return key;
}

const account = privateKeyToAccount(clientKey());
const transport = http(rpcUrl, { retryCount: 4 });
const publicClient = createPublicClient({ chain: bscTestnet, transport });
const walletClient = createWalletClient({ account, chain: bscTestnet, transport });
const fheChain = { ...fheBscTestnet, network: rpcUrl } as const satisfies FheChain;
const sdk = new ZamaSDK(
  createConfig({ chains: [fheChain], publicClient, walletClient, storage: memoryStorage, relayers: { [fheChain.id]: node() } }),
);

const fmt = (v: bigint) => `${formatUnits(v, 6)} cUSDCMock`;

async function send(address: Address, abi: Abi, functionName: string, args: unknown[]): Promise<Hex> {
  const hash = await walletClient.writeContract({ address, abi, functionName, args, account, chain: bscTestnet });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`${functionName} reverted: ${hash}`);
  return hash;
}

async function decrypt(contractAddress: Address, handles: Hex[]): Promise<Record<string, unknown>> {
  const live = handles.filter((h) => BigInt(h) !== 0n);
  if (live.length === 0) return {};
  for (let i = 0; ; i++) {
    try {
      return (await sdk.decryption.decryptValues(live.map((encryptedValue) => ({ encryptedValue, contractAddress })))) as Record<string, unknown>;
    } catch (e) {
      if (i >= 11) throw e;
      await new Promise((r) => setTimeout(r, 4000));
    }
  }
}

async function walletBalance(): Promise<bigint> {
  const handle = (await publicClient.readContract({ address: CUSDC, abi: cTokenAbi, functionName: "confidentialBalanceOf", args: [account.address] })) as Hex;
  return BigInt(((await decrypt(CUSDC, [handle]))[handle] as bigint | undefined) ?? 0n);
}

/** Minting and shielding show their amount publicly; the deposit does not. Shield more than you deposit to keep it that way. */
async function fund(amount: string, shieldAmount: string) {
  const units = parseUnits(amount, 6);
  const shieldUnits = parseUnits(shieldAmount, 6);
  console.log(`client: ${account.address}`);
  if (shieldUnits < units && shieldUnits + (await walletBalance()) < units) throw new Error("not enough cUSDCMock in this wallet for that deposit; shield more");
  if (shieldUnits === units) console.log("note: the deposit equals the shielded amount, so anyone can work it out");
  if (shieldUnits > 0n) {
    console.log(`1/4 mint ${shieldAmount} USDCMock (public): ${await send(USDC, usdcAbi, "mint", [account.address, shieldUnits])}`);
    const shield = await sdk.createWrappedToken(CUSDC).shield(shieldUnits);
    console.log(`2/4 shield into cUSDCMock (ERC-7984, public amount): ${shield.txHash}`);
  } else {
    console.log("1/4 and 2/4 skipped: depositing cUSDCMock this wallet already holds");
  }
  const until = Math.floor(Date.now() / 1000) + 30 * 24 * 3600;
  console.log(`3/4 allow the tab to pull cUSDCMock: ${await send(CUSDC, cTokenAbi as Abi, "setOperator", [dep.veilTab, until])}`);
  const { encryptedValues, inputProof } = await sdk.encrypt({
    values: [{ value: units, type: "euint64" }],
    contractAddress: dep.veilTab,
    userAddress: account.address,
  });
  console.log(`4/4 deposit an encrypted amount into the tab: ${await send(dep.veilTab, tabAbi, "deposit", [encryptedValues[0], inputProof])}`);
}

async function call(target: Address) {
  const requestId = `0x${randomBytes(32).toString("hex")}` as Hex;
  const message = `VeilTab call\ntab: ${getAddress(dep.veilTab)}\nrequest: ${requestId}\ntarget: ${getAddress(target)}`;
  const signature = await account.signMessage({ message });
  const body = JSON.stringify({ client: account.address, target, requestId, signature });
  for (let attempt = 1; attempt <= 3; attempt++) {
    const started = Date.now();
    const res = await fetch(`${agentUrl}/veiltab/call`, { method: "POST", headers: { "content-type": "application/json" }, body });
    const out = await res.json();
    console.log(`HTTP ${res.status} in ${Date.now() - started} ms (request ${requestId})`);
    console.log(JSON.stringify(out, null, 2));
    if (res.status !== 500) return;
    console.log("retrying the same request; the agent never charges a requestId twice");
  }
}

async function status() {
  const read = (functionName: string, args: unknown[] = []) =>
    publicClient.readContract({ address: dep.veilTab, abi: tabAbi, functionName, args }) as Promise<Hex>;
  const [credit, spent, lastOk] = await Promise.all([read("creditOf", [account.address]), read("spentOf", [account.address]), read("lastChargeOk", [account.address])]);
  const count = (await publicClient.readContract({ address: dep.veilTab, abi: tabAbi, functionName: "chargeCount", args: [account.address] })) as bigint;
  const wallet = (await publicClient.readContract({ address: CUSDC, abi: cTokenAbi, functionName: "confidentialBalanceOf", args: [account.address] })) as Hex;

  console.log(`client ${account.address} on tab ${dep.veilTab}`);
  console.log("\nwhat everyone sees:");
  console.log(`  credit handle  ${credit}`);
  console.log(`  spent handle   ${spent}`);
  console.log(`  charges        ${count}`);
  console.log(`  public USDCMock ${formatUnits((await publicClient.readContract({ address: USDC, abi: usdcAbi, functionName: "balanceOf", args: [account.address] })) as bigint, 6)}`);

  const clear = await decrypt(dep.veilTab, [credit, spent, lastOk]);
  const walletClear = await decrypt(CUSDC, [wallet]);
  console.log("\nwhat only this client can decrypt:");
  console.log(`  tab credit     ${fmt(BigInt((clear[credit] as bigint) ?? 0n))}`);
  console.log(`  total spent    ${fmt(BigInt((clear[spent] as bigint) ?? 0n))}`);
  console.log(`  last charge ok ${clear[lastOk] ?? "n/a"}`);
  console.log(`  wallet cUSDC   ${fmt(BigInt((walletClear[wallet] as bigint) ?? 0n))}`);
}

async function close() {
  console.log(`refund the rest of the tab: ${await send(dep.veilTab, tabAbi, "closeTab", [])}`);
}

const [cmd, arg, arg2] = process.argv.slice(2);
try {
  if (cmd === "address") console.log(account.address);
  else if (cmd === "fund") await fund(arg ?? "1", arg2 ?? "5");
  else if (cmd === "call") await call(getAddress(arg ?? account.address));
  else if (cmd === "status") await status();
  else if (cmd === "close") await close();
  else {
    console.log("usage: pnpm veiltab <address|fund [deposit] [shield]|call [target]|status|close>");
    process.exitCode = 1;
  }
} finally {
  sdk.terminate?.();
}
process.exit(process.exitCode ?? 0);
