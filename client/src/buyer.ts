/**
 * Autonomous buyer agent for VeilTab.
 *
 * It finds the seller through its ERC-8004 identity (no hard-coded URL), opens a confidential tab
 * when it has none, pays for a queue of jobs one call at a time, tops the tab up by itself when a
 * charge is refused, and closes the session with a reconciliation it decrypts on its own.
 *
 *   pnpm demo                                  # from the repo root
 *   pnpm --filter veiltab-client buyer -- --jobs 3 --budget 0.5
 *
 * Shielding USDC into cUSDC is public, so it shields a larger batch (--shield) than it deposits
 * (--top-up) and pays later top-ups from the cUSDC it kept, without another public transaction.
 *
 * Env: BUYER_PRIVATE_KEY (else a throwaway key is created in client/.buyer.env), VEILTAB_AGENT_ID
 * (default 3319), VEILTAB_AGENT_URL (skip discovery), VEILTAB_RPC_URL, BUYER_LOG (JSONL run log).
 */
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { memoryStorage, ZamaSDK } from "@zama-fhe/sdk";
import { bscTestnet as fheBscTestnet, type FheChain } from "@zama-fhe/sdk/chains";
import { node } from "@zama-fhe/sdk/node";
import { createConfig } from "@zama-fhe/sdk/viem";
import {
  type Abi,
  type Address,
  createPublicClient,
  createWalletClient,
  formatEther,
  formatUnits,
  getAddress,
  type Hex,
  http,
  parseAbi,
  parseEther,
  parseUnits,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { bscTestnet } from "viem/chains";

const { values: opts } = parseArgs({
  options: {
    jobs: { type: "string", default: "3" },
    budget: { type: "string", default: "0.5" },
    "top-up": { type: "string", default: "0.3" },
    shield: { type: "string", default: "2" },
    "min-credit": { type: "string", default: "0.1" },
    targets: { type: "string" },
    log: { type: "string" },
  },
  allowPositionals: true,
});

const IDENTITY_REGISTRY: Address = "0x8004A818BFB912233c491871b3d84c89A494BD9e";
const AGENT_ID = BigInt(process.env.VEILTAB_AGENT_ID ?? "3319");
const rpcUrl = process.env.VEILTAB_RPC_URL ?? "https://bsc-testnet-rpc.publicnode.com";
const USDC: Address = "0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC";
const CUSDC: Address = "0xbD875FBC6048461f703691793049Da082CeF9e78";
const MIN_GAS = parseEther("0.0015");
const budget = parseUnits(opts.budget!, 6);
const topUp = parseUnits(opts["top-up"]!, 6);
const shieldBatch = parseUnits(opts.shield!, 6);
const minCredit = parseUnits(opts["min-credit"]!, 6);
const logFile = opts.log ?? process.env.BUYER_LOG;
if (logFile) writeFileSync(logFile, "");

const tabAbi = parseAbi([
  "function agent() view returns (address)",
  "function deposit(bytes32 encAmount, bytes inputProof) returns (bytes32)",
  "function creditOf(address) view returns (bytes32)",
  "function spentOf(address) view returns (bytes32)",
  "function chargeCount(address) view returns (uint256)",
]);
const usdcAbi = parseAbi(["function mint(address to, uint256 amount)"]);
const cTokenAbi = parseAbi([
  "function setOperator(address operator, uint48 until)",
  "function isOperator(address holder, address spender) view returns (bool)",
  "function confidentialBalanceOf(address) view returns (bytes32)",
]);
const registryAbi = parseAbi(["function tokenURI(uint256) view returns (string)", "function ownerOf(uint256) view returns (address)"]);

// ---------- log: human-readable on stdout, JSONL for the /demo page replay ----------
const t0 = Date.now();
const C = { dim: "\x1b[2m", gold: "\x1b[33m", green: "\x1b[32m", red: "\x1b[31m", cyan: "\x1b[36m", bold: "\x1b[1m", off: "\x1b[0m" };
type Kind = "think" | "step" | "ok" | "warn" | "stage" | "result" | "head";
function say(kind: Kind, text: string, extra: Record<string, unknown> = {}) {
  const ms = Date.now() - t0;
  const stamp = `${C.dim}${(ms / 1000).toFixed(1).padStart(6)}s${C.off}`;
  const color = { think: C.cyan, step: "", ok: C.green, warn: C.red, stage: C.dim, result: C.gold, head: C.bold }[kind];
  const prefix = { think: "◆ ", step: "→ ", ok: "✓ ", warn: "! ", stage: "  · ", result: "★ ", head: "" }[kind];
  console.log(`${stamp} ${color}${prefix}${text}${C.off}`);
  if (logFile) appendFileSync(logFile, JSON.stringify({ ms, kind, text, ...extra }) + "\n");
}
const short = (h: string) => `${h.slice(0, 10)}…${h.slice(-4)}`;
const cusdc = (v: bigint) => `${formatUnits(v, 6)} cUSDC`;

// ---------- wallet ----------
function buyerKey(): Hex {
  if (process.env.BUYER_PRIVATE_KEY) return process.env.BUYER_PRIVATE_KEY as Hex;
  const file = resolve(import.meta.dirname, "../.buyer.env");
  if (existsSync(file)) {
    const m = /BUYER_PRIVATE_KEY=(0x[0-9a-fA-F]{64})/.exec(readFileSync(file, "utf8"));
    if (m) return m[1] as Hex;
  }
  const key = generatePrivateKey();
  writeFileSync(file, `BUYER_PRIVATE_KEY=${key}\n`, { mode: 0o600 });
  return key;
}
const account = privateKeyToAccount(buyerKey());
const transport = http(rpcUrl, { retryCount: 4 });
const publicClient = createPublicClient({ chain: bscTestnet, transport, pollingInterval: 250 });
const walletClient = createWalletClient({ account, chain: bscTestnet, transport });
const fheChain = { ...fheBscTestnet, network: rpcUrl } as const satisfies FheChain;
const sdk = new ZamaSDK(
  createConfig({ chains: [fheChain], publicClient, walletClient, storage: memoryStorage, relayers: { [fheChain.id]: node() } }),
);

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
      if (i >= 15) throw e;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

// ---------- 1. discovery through ERC-8004 ----------
interface Seller {
  api: string;
  tab: Address;
  agent: Address;
  name: string;
}

async function discover(): Promise<Seller> {
  let base = process.env.VEILTAB_AGENT_URL;
  if (!base) {
    say("think", `looking up seller agent #${AGENT_ID} in the ERC-8004 identity registry`);
    const [uri, owner] = await Promise.all([
      publicClient.readContract({ address: IDENTITY_REGISTRY, abi: registryAbi, functionName: "tokenURI", args: [AGENT_ID] }),
      publicClient.readContract({ address: IDENTITY_REGISTRY, abi: registryAbi, functionName: "ownerOf", args: [AGENT_ID] }),
    ]);
    const reg = JSON.parse(
      uri.startsWith("data:") ? Buffer.from(uri.split(",")[1]!, "base64").toString("utf8") : await (await fetch(uri)).text(),
    ) as { name: string; services: { name: string; endpoint: string }[] };
    const a2a = reg.services.find((s) => s.name === "A2A") ?? reg.services[0]!;
    say("step", `registry: "${reg.name}", owner ${short(owner)}, card ${a2a.endpoint}`);
    const card = (await (await fetch(a2a.endpoint)).json()) as { url: string; skills: { id: string }[] };
    if (!card.skills.some((s) => s.id === "veiltab_call")) throw new Error("agent card has no veiltab_call skill");
    base = card.url.replace(/\/veiltab\/?$/, "");
  }
  void fetch(`${base}/veiltab/warm`).catch(() => {}); // wake the serverless seller while we prepare
  const info = (await (await fetch(`${base}/veiltab`)).json()) as { name: string; tab: Address; agent: Address };
  const onChainAgent = await publicClient.readContract({ address: info.tab, abi: tabAbi, functionName: "agent" });
  if (getAddress(onChainAgent) !== getAddress(info.agent)) throw new Error("tab's on-chain agent does not match the API");
  say("ok", `seller ${info.name} at ${base}/veiltab, tab ${short(info.tab)}, agent ${short(info.agent)} (checked on-chain)`);
  return { api: `${base}/veiltab`, tab: getAddress(info.tab), agent: info.agent, name: info.name };
}

// ---------- 2. tab state, decrypted by the buyer itself ----------
async function myTab(tab: Address) {
  const read = (fn: "creditOf" | "spentOf") => publicClient.readContract({ address: tab, abi: tabAbi, functionName: fn, args: [account.address] });
  const [credit, spent, calls] = await Promise.all([
    read("creditOf"),
    read("spentOf"),
    publicClient.readContract({ address: tab, abi: tabAbi, functionName: "chargeCount", args: [account.address] }),
  ]);
  const clear = await decrypt(tab, [credit, spent]);
  return {
    credit: BigInt((clear[credit] as bigint | undefined) ?? 0n),
    spent: BigInt((clear[spent] as bigint | undefined) ?? 0n),
    calls,
    handles: { credit, spent },
  };
}

/** cUSDC in this wallet, outside the tab. */
async function reserve(): Promise<bigint> {
  const handle = await publicClient.readContract({ address: CUSDC, abi: cTokenAbi, functionName: "confidentialBalanceOf", args: [account.address] });
  return BigInt(((await decrypt(CUSDC, [handle]))[handle] as bigint | undefined) ?? 0n);
}

async function fund(tab: Address, amount: bigint) {
  const held = await reserve();
  if (held >= amount) {
    say("step", `topping up from the ${cusdc(held)} I already hold shielded: one encrypted deposit, no public amount`);
  } else {
    // The token credits nothing when a transfer exceeds the balance, so the batch must cover the deposit.
    const batch = shieldBatch > amount ? shieldBatch : amount;
    say("step", `topping up: mint and shield ${cusdc(batch)} (public), then deposit an encrypted part of it`);
    const mint = await send(USDC, usdcAbi as Abi, "mint", [account.address, batch]);
    say("stage", `mint ${short(mint)}`, { tx: mint });
    const shield = await sdk.createWrappedToken(CUSDC).shield(batch);
    say("stage", `shield ${short(shield.txHash)}`, { tx: shield.txHash });
  }
  if (!(await publicClient.readContract({ address: CUSDC, abi: cTokenAbi, functionName: "isOperator", args: [account.address, tab] }))) {
    const until = Math.floor(Date.now() / 1000) + 30 * 24 * 3600;
    const op = await send(CUSDC, cTokenAbi as Abi, "setOperator", [tab, until]);
    say("stage", `setOperator(tab) ${short(op)}`, { tx: op });
  }
  const { encryptedValues, inputProof } = await sdk.encrypt({ values: [{ value: amount, type: "euint64" }], contractAddress: tab, userAddress: account.address });
  const dep = await send(tab, tabAbi as Abi, "deposit", [encryptedValues[0], inputProof]);
  say("ok", `deposited an encrypted amount ${short(dep)} (observers see a ciphertext handle and know only what I shielded in total)`, { tx: dep });
}

// ---------- 3. one paid call, streamed stage by stage ----------
type CallOutcome = { status: number; body: Record<string, any>; ms: number };

async function paidCall(seller: Seller, target: Address): Promise<CallOutcome> {
  const requestId = `0x${randomBytes(32).toString("hex")}` as Hex;
  const message = `VeilTab call\ntab: ${seller.tab}\nrequest: ${requestId}\ntarget: ${getAddress(target)}`;
  const signature = await account.signMessage({ message });
  const payload = JSON.stringify({ client: account.address, target, requestId, signature });
  for (let attempt = 1; ; attempt++) {
    const started = Date.now();
    const res = await fetch(`${seller.api}/call`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/x-ndjson" },
      body: payload,
    });
    let out: CallOutcome | null = null;
    if (!res.headers.get("content-type")?.includes("ndjson") || !res.body) {
      out = { status: res.status, body: (await res.json()) as Record<string, any>, ms: Date.now() - started };
    } else {
      const dec = new TextDecoder();
      let buf = "";
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        buf += dec.decode(chunk, { stream: true });
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = JSON.parse(buf.slice(0, nl)) as Record<string, any>;
          buf = buf.slice(nl + 1);
          if (line.stage === "done") out = { status: line.status, body: line.body, ms: Date.now() - started };
          else
            say("stage", `${line.stage}${line.pooled ? " (pre-encrypted price)" : ""}${line.chargeTx ? ` · charge ${short(line.chargeTx)}` : ""}`, {
              stage: line.stage,
              tx: line.chargeTx,
            });
        }
      }
    }
    if (!out) throw new Error("seller closed the stream early");
    if (out.status !== 500 || attempt >= 3) return out;
    say("warn", "seller hit a transient error; retrying the same signed request (never charged twice)");
  }
}

// ---------- 4. the session ----------
const defaultTargets = (seller: Seller): Address[] => [seller.agent, seller.tab, CUSDC, account.address];

async function main() {
  say("head", `VeilTab buyer agent · ${account.address}`);
  const gas = await publicClient.getBalance({ address: account.address });
  if (gas < MIN_GAS) {
    say("warn", `needs ~0.002 tBNB for gas (has ${formatEther(gas)}). Ask https://t.me/bnbchain_official_bot:`);
    console.log(`  "I would like to get tBNB to my wallet ${account.address}"  then run again.`);
    process.exitCode = 2;
    return;
  }
  say("step", `gas ${Number(formatEther(gas)).toFixed(4)} tBNB · session budget ${cusdc(budget)} · ${opts.jobs} jobs`);

  const seller = await discover();
  if (logFile) {
    const meta = { ms: 0, kind: "meta", text: "", recordedAt: new Date().toISOString(), seller: seller.api, buyer: account.address };
    writeFileSync(logFile, JSON.stringify(meta) + "\n" + readFileSync(logFile, "utf8"));
  }
  let tab = await myTab(seller.tab);
  say("ok", `my tab (decrypted with my own permit): credit ${cusdc(tab.credit)}, spent ${cusdc(tab.spent)}, ${tab.calls} calls`);

  if (tab.credit < minCredit) {
    say("think", `credit is below my ${cusdc(minCredit)} floor, so I open/refill the tab before buying`);
    await fund(seller.tab, topUp);
    tab = await myTab(seller.tab);
  }

  const targets = (opts.targets?.split(",").map((a) => getAddress(a.trim())) ?? defaultTargets(seller)).slice(0, Number(opts.jobs));
  const startSpent = tab.spent;
  const reports: { target: Address; score: number; ms: number; tx: Hex }[] = [];
  let topUps = 0;

  for (const [i, target] of targets.entries()) {
    const spentSoFar = tab.spent - startSpent;
    if (spentSoFar >= budget) {
      say("think", `session budget reached (${cusdc(spentSoFar)}), stopping before job ${i + 1}`);
      break;
    }
    say("step", `job ${i + 1}/${targets.length}: privacy exposure report for ${short(target)}`);
    let out = await paidCall(seller, target);
    if (out.status === 402 && topUps < 2) {
      say("think", `seller says my tab cannot cover it (nothing deducted, tx ${short(out.body.chargeTx)}); topping up and retrying`, { tx: out.body.chargeTx });
      await fund(seller.tab, topUp);
      topUps++;
      out = await paidCall(seller, target);
    }
    if (out.status !== 200) {
      say("warn", `job failed: HTTP ${out.status} ${out.body.error ?? ""}`);
      continue;
    }
    const r = out.body.result as { exposureScore: number; visibleToEveryone: { transactionsSent: number; isContract: boolean } };
    reports.push({ target, score: r.exposureScore, ms: out.ms, tx: out.body.chargeTx });
    say(
      "ok",
      `paid & served in ${(out.ms / 1000).toFixed(1)} s · exposure ${r.exposureScore}/100 · ${r.visibleToEveryone.isContract ? "contract" : `${r.visibleToEveryone.transactionsSent} txs sent`} · charge ${short(out.body.chargeTx)}`,
      { tx: out.body.chargeTx, timings: out.body.timings, latencyMs: out.ms, score: r.exposureScore },
    );
    tab = await myTab(seller.tab);
  }

  const paid = tab.spent - startSpent;
  const worst = [...reports].sort((a, b) => b.score - a.score)[0];
  if (worst) say("result", `most exposed address: ${worst.target} (${worst.score}/100); advice: shield its public balances into cUSDC`);
  say(
    "result",
    `session: ${reports.length} paid calls, ${cusdc(paid)} spent (${reports.length ? cusdc(paid / BigInt(reports.length)) : "-"} each, a price only I and the seller can decrypt), credit left ${cusdc(tab.credit)}`,
    { calls: reports.length, spent: paid.toString(), credit: tab.credit.toString() },
  );
  if (reports.length) {
    const avg = reports.reduce((s, r) => s + r.ms, 0) / reports.length;
    say("result", `latency per paid call: avg ${(avg / 1000).toFixed(1)} s, best ${(Math.min(...reports.map((r) => r.ms)) / 1000).toFixed(1)} s`);
  }
  say("result", `what a block explorer saw: credit ${short(tab.handles.credit)}, spent ${short(tab.handles.spent)} (ciphertext handles), ${tab.calls} charges. No amounts.`);
}

try {
  await main();
} catch (e) {
  say("warn", (e as Error).message.split("\n")[0]!);
  process.exitCode = 1;
} finally {
  sdk.terminate?.();
}
process.exit(process.exitCode ?? 0);
