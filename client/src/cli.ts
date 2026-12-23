import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { accountFromKey, createVeilTab, formatAmount, USDC, VeilTabError, type VeilTabEvent } from "@veiltab/client";
import { type Address, formatUnits, getAddress, type Hex, parseAbi } from "viem";
import { generatePrivateKey } from "viem/accounts";

const envFile = resolve(import.meta.dirname, "../.env");
const shared = <T>(file: string) => JSON.parse(readFileSync(resolve(import.meta.dirname, "../../shared", file), "utf8")) as T;
/** The hosted agent. For a local one, set VEILTAB_AGENT_URL=http://127.0.0.1:9000. */
const agentUrl = process.env.VEILTAB_AGENT_URL ?? shared<{ url: string }>("site.json").url;
const deployment = shared<{ veilTab: Address }>("deployments/bsc-testnet.json");
/** VEILTAB_TAB points at another deployment, for example to close a tab on a contract that was replaced. */
const tabAddress = getAddress(process.env.VEILTAB_TAB ?? deployment.veilTab);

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

const steps = {
  mint: "mint test USDC (public)",
  shield: "shield it into cUSDC (public amount)",
  allow: "let the tab pull cUSDC for one hour",
  deposit: "deposit an encrypted amount into the tab",
  close: "refund the rest of the tab",
};

function report(e: VeilTabEvent) {
  if (e.type === "transaction") console.log(`${steps[e.step]}: ${e.hash}`);
  else if (e.type === "stage") console.log(`${e.stage}${e.chargeTx ? ` (charge ${e.chargeTx})` : ""}`);
  else if (e.type === "retry") console.log(`${e.reason}; sending the same request again, it is never charged twice`);
}

const veiltab = createVeilTab({ account: accountFromKey(clientKey()), rpcUrl: process.env.VEILTAB_RPC_URL, onEvent: report });
const cusdc = (v: bigint) => `${formatAmount(v)} cUSDC`;

async function status() {
  const tab = veiltab.tab(tabAddress);
  const [state, wallet, usdc] = await Promise.all([
    tab.state(),
    veiltab.balance(),
    veiltab.publicClient.readContract({
      address: USDC,
      abi: parseAbi(["function balanceOf(address) view returns (uint256)"]),
      functionName: "balanceOf",
      args: [veiltab.address],
    }),
  ]);
  console.log(`client ${veiltab.address} on tab ${tab.address}`);
  console.log("\nwhat everyone sees:");
  console.log(`  credit handle  ${state.handles.credit}`);
  console.log(`  spent handle   ${state.handles.spent}`);
  console.log(`  charges        ${state.calls}`);
  console.log(`  public USDC    ${formatUnits(usdc, 6)}`);
  console.log("\nwhat only this client can decrypt:");
  console.log(`  tab credit     ${cusdc(state.credit)}`);
  console.log(`  total spent    ${cusdc(state.spent)}`);
  console.log(`  last charge ok ${state.lastChargeCovered ?? "n/a"}`);
  console.log(`  wallet cUSDC   ${cusdc(wallet)}`);
}

async function call(target: Address) {
  const seller = await veiltab.findSeller({ url: agentUrl });
  const out = await veiltab.tab(seller).call(target);
  console.log(`paid and served in ${out.ms} ms, charge ${out.chargeTx}`);
  console.log(JSON.stringify(out.result, null, 2));
}

const [cmd, arg, arg2] = process.argv.slice(2);
try {
  if (cmd === "address") console.log(veiltab.address);
  else if (cmd === "fund") {
    const [deposit, shield] = [arg ?? "1", arg2 ?? "5"];
    if (deposit === shield) console.log("note: the deposit equals the shielded amount, so anyone can work it out");
    await veiltab.tab(tabAddress).fund({ deposit, shield });
  } else if (cmd === "call") await call(getAddress(arg ?? veiltab.address));
  else if (cmd === "status") await status();
  else if (cmd === "close") await veiltab.tab(tabAddress).close();
  else {
    console.log("usage: pnpm veiltab <address|fund [deposit] [shield]|call [target]|status|close>");
    process.exitCode = 1;
  }
} catch (e) {
  if (!(e instanceof VeilTabError)) throw e;
  console.error(`${e.code}: ${e.message}`);
  if (e.chargeTx) console.error(`charge ${e.chargeTx}`);
  process.exitCode = 1;
} finally {
  veiltab.dispose();
}
process.exit(process.exitCode ?? 0);
