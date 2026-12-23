/**
 * Autonomous buyer agent for VeilTab, built on @veiltab/client.
 *
 * It finds the seller through its ERC-8004 identity (no hard-coded URL), opens a confidential tab
 * when it has none, pays for a queue of jobs one call at a time, tops the tab up by itself when a
 * charge is refused, and closes the session with a reconciliation it decrypts on its own.
 *
 *   pnpm demo                                  # from the repo root
 *   pnpm --filter veiltab-client buyer -- --jobs 3 --budget 0.5
 *
 * The budget is a hard limit: credit on the tab plus new deposits never exceed it, and the seller can
 * only charge what is on the tab. Shielding USDC into cUSDC is public, so it shields a larger batch
 * (--shield) than it deposits (--top-up) and pays later top-ups from the cUSDC it kept.
 *
 * Env: BUYER_PRIVATE_KEY (else a throwaway key is created in client/.buyer.env), VEILTAB_AGENT_ID
 * (default 3319), VEILTAB_AGENT_URL (skip discovery), VEILTAB_RPC_URL, BUYER_LOG (JSONL run log).
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { type CallResult, createVeilTab, CUSDC, DEFAULT_AGENT_ID, formatAmount, type Seller, toUnits, VeilTabError, type VeilTabEvent } from "@veiltab/client";
import { type Address, formatEther, getAddress, type Hex, parseEther } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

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

const MIN_GAS = parseEther("0.0015");
const topUp = toUnits(opts["top-up"]!);
const minCredit = toUnits(opts["min-credit"]!);
const logFile = opts.log ?? process.env.BUYER_LOG;
if (logFile) writeFileSync(logFile, "");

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
const short = (h = "") => `${h.slice(0, 10)}…${h.slice(-4)}`;
const cusdc = (v: bigint) => `${formatAmount(v)} cUSDC`;

function narrate(e: VeilTabEvent) {
  switch (e.type) {
    case "stage":
      return say("stage", `${e.stage}${e.pooled ? " (pre-encrypted price)" : ""}${e.chargeTx ? ` · charge ${short(e.chargeTx)}` : ""}`, { stage: e.stage, tx: e.chargeTx });
    case "retry":
      return say("warn", "seller hit a transient error; retrying the same signed request (never charged twice)");
    case "refused":
      return say("think", `seller says my tab cannot cover it (nothing deducted, tx ${short(e.chargeTx)}); topping up and retrying`, { tx: e.chargeTx });
    case "funding":
      return say(
        "step",
        e.shield === 0n
          ? `topping up from the ${cusdc(e.held)} I already hold shielded: one encrypted deposit, no public amount`
          : `topping up: shield ${cusdc(e.shield)} (public), then deposit an encrypted part of it`,
      );
    case "transaction":
      if (e.step === "deposit") {
        return say("ok", `deposited an encrypted amount ${short(e.hash)} (observers see a ciphertext handle and know only what I shielded in total)`, { tx: e.hash });
      }
      return say("stage", `${e.step === "allow" ? "setOperator(tab)" : e.step} ${short(e.hash)}`, { tx: e.hash });
  }
}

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
const veiltab = createVeilTab({ account: privateKeyToAccount(buyerKey()), budget: opts.budget, rpcUrl: process.env.VEILTAB_RPC_URL, onEvent: narrate });

async function discover(): Promise<Seller> {
  const url = process.env.VEILTAB_AGENT_URL;
  const agentId = BigInt(process.env.VEILTAB_AGENT_ID ?? DEFAULT_AGENT_ID);
  if (!url) say("think", `looking up seller agent #${agentId} in the ERC-8004 identity registry`);
  const seller = await veiltab.findSeller(url ? { url } : { agentId });
  void fetch(`${seller.api}/warm`).catch(() => {}); // wake the serverless seller while we prepare
  say("ok", `seller ${seller.name} at ${seller.api}, tab ${short(seller.tab)}, agent ${short(seller.agent)} (checked on-chain)`);
  return seller;
}

interface Exposure {
  exposureScore: number;
  visibleToEveryone: { transactionsSent: number; isContract: boolean };
}
const defaultTargets = (seller: Seller): Address[] => [seller.agent, seller.tab, CUSDC, veiltab.address];

async function main() {
  say("head", `VeilTab buyer agent · ${veiltab.address}`);
  const gas = await veiltab.gas();
  if (gas < MIN_GAS) {
    say("warn", `needs ~0.002 tBNB for gas (has ${formatEther(gas)}). Ask https://t.me/bnbchain_official_bot:`);
    console.log(`  "I would like to get tBNB to my wallet ${veiltab.address}"  then run again.`);
    process.exitCode = 2;
    return;
  }
  say("step", `gas ${Number(formatEther(gas)).toFixed(4)} tBNB · session budget ${opts.budget} cUSDC · ${opts.jobs} jobs`);

  const seller = await discover();
  if (logFile) {
    const meta = { ms: 0, kind: "meta", text: "", recordedAt: new Date().toISOString(), seller: seller.api, buyer: veiltab.address };
    writeFileSync(logFile, JSON.stringify(meta) + "\n" + readFileSync(logFile, "utf8"));
  }
  const tab = veiltab.tab(seller);
  let state = await tab.state();
  say("ok", `my tab (decrypted with my own permit): credit ${cusdc(state.credit)}, spent ${cusdc(state.spent)}, ${state.calls} calls`);

  const left = (await veiltab.budgetLeft())!;
  if (state.credit < minCredit && left > 0n) {
    say("think", `credit is below my ${cusdc(minCredit)} floor, so I open/refill the tab before buying`);
    await tab.fund({ deposit: topUp < left ? topUp : left, shield: (await veiltab.balance()) >= topUp ? 0n : opts.shield });
    state = await tab.state();
  }

  const targets = (opts.targets?.split(",").map((a) => getAddress(a.trim())) ?? defaultTargets(seller)).slice(0, Number(opts.jobs));
  const startSpent = state.spent;
  const reports: { target: Address; score: number; ms: number }[] = [];

  for (const [i, target] of targets.entries()) {
    say("step", `job ${i + 1}/${targets.length}: privacy exposure report for ${short(target)}`);
    let out: CallResult<Exposure>;
    try {
      out = await tab.call<Exposure>(target, { topUp: { deposit: topUp } });
    } catch (e) {
      if (!(e instanceof VeilTabError)) throw e;
      if (e.code === "BUDGET_EXCEEDED") {
        say("think", `stopping before job ${i + 1}: ${e.message}`);
        break;
      }
      say("warn", `job failed: ${e.message}`);
      continue;
    }
    const r = out.result;
    reports.push({ target, score: r.exposureScore, ms: out.ms });
    say(
      "ok",
      `paid & served in ${(out.ms / 1000).toFixed(1)} s · exposure ${r.exposureScore}/100 · ${r.visibleToEveryone.isContract ? "contract" : `${r.visibleToEveryone.transactionsSent} txs sent`} · charge ${short(out.chargeTx)}`,
      { tx: out.chargeTx, timings: out.timings, latencyMs: out.ms, score: r.exposureScore },
    );
    state = await tab.state();
  }

  const paid = state.spent - startSpent;
  const worst = [...reports].sort((a, b) => b.score - a.score)[0];
  if (worst) say("result", `most exposed address: ${worst.target} (${worst.score}/100); advice: shield its public balances into cUSDC`);
  say(
    "result",
    `session: ${reports.length} paid calls, ${cusdc(paid)} spent (${reports.length ? cusdc(paid / BigInt(reports.length)) : "-"} each, a price only I and the seller can decrypt), credit left ${cusdc(state.credit)}`,
    { calls: reports.length, spent: paid.toString(), credit: state.credit.toString() },
  );
  if (reports.length) {
    const avg = reports.reduce((s, r) => s + r.ms, 0) / reports.length;
    say("result", `latency per paid call: avg ${(avg / 1000).toFixed(1)} s, best ${(Math.min(...reports.map((r) => r.ms)) / 1000).toFixed(1)} s`);
  }
  say("result", `what a block explorer saw: credit ${short(state.handles.credit)}, spent ${short(state.handles.spent)} (ciphertext handles), ${state.calls} charges. No amounts.`);
}

try {
  await main();
} catch (e) {
  say("warn", (e as Error).message.split("\n")[0]!);
  process.exitCode = 1;
} finally {
  veiltab.dispose();
}
process.exit(process.exitCode ?? 0);
