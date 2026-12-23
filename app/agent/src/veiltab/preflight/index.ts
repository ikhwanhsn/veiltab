import {
  type Address,
  type BlockTag,
  createPublicClient,
  decodeErrorResult,
  decodeFunctionResult,
  encodeFunctionData,
  fallback,
  formatEther,
  formatUnits,
  getAddress,
  type Hex,
  http,
  parseAbi,
  parseEther,
  type PublicClient,
  zeroAddress,
} from "viem";
import { bsc } from "viem/chains";
import { delegatedTo, minimalProxyTarget, powersIn } from "./bytecode.js";
import { type AccountType, type Control, controlFindings, decide, type Decision, type Finding, type Trade, tradeFindings } from "./rules.js";
import { TRADE_PROBE_CODE } from "./tradeProbeCode.js";

/**
 * Preflight: what an agent should know before it buys a token, approves a contract or pays an address on BNB Chain.
 * It reads BSC mainnet and never signs or sends anything there. Fixed rules, no model.
 */

const TRADE_VALUE = parseEther("0.05");
/** Unused address the trade probe runs at, inside eth_call. */
const PROBE: Address = "0x5E11a81100000000000000000000000000009786";
const DEAD: Address = "0x000000000000000000000000000000000000dEaD";
const V2_FACTORY: Address = "0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73";
const V2_ROUTER: Address = "0x10ED43C718714eb63d5aA57B78B54704E256024E";
const V3_FACTORY: Address = "0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865";
const V3_QUOTER: Address = "0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997";
const V3_FEES = [100, 500, 2500, 10000];
const WBNB: Address = "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c";
const USDT: Address = "0x55d398326f99059fF775485246999027B3197955";
/** Currencies a pool is searched against. All have 18 decimals on BSC. */
const QUOTES: { symbol: string; address: Address }[] = [
  { symbol: "BNB", address: WBNB },
  { symbol: "USDT", address: USDT },
  { symbol: "USDC", address: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d" },
  { symbol: "USD1", address: "0x8d0D000Ee44948FC98c9B98A4FA4921476f08B0d" },
  { symbol: "FDUSD", address: "0xc5f0f7b66764F6ec8C8Dff7BA683102295E16409" },
];
/** LP tokens held here cannot be pulled out: burned, or in a known locker (PinkLock, UNCX, Mudra, Team Finance). */
const LP_LOCKS: Address[] = [
  zeroAddress,
  DEAD,
  "0x407993575c91ce7643a4d4cCACc9A98c36eE1BBE",
  "0xC765bddB93b0D1c1A88282BA0fa6B2d00E3e0c83",
  "0xAe7e6CAbad8d80f0b4E1C4DDE2a5dB7201eF1252",
  "0x0C89C0407775dd89b12918B9c0aa42Bf96518820",
];
/** Below this a pool counts as empty. */
const MIN_POOL_USD = 50;
const RECENT_BLOCKS = 5_000n;

const SLOT = {
  implementation: "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc",
  admin: "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103",
  beacon: "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50",
} as const;

const tokenAbi = parseAbi([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function owner() view returns (address)",
  "function getOwner() view returns (address)",
]);
const beaconAbi = parseAbi(["function implementation() view returns (address)"]);
const factoryAbi = parseAbi([
  "function getPair(address,address) view returns (address)",
  "function getPool(address,address,uint24) view returns (address)",
]);
const quoteAbi = parseAbi([
  "function getAmountsOut(uint256,address[]) view returns (uint256[])",
  "struct Quote { address tokenIn; address tokenOut; uint256 amountIn; uint24 fee; uint160 sqrtPriceLimitX96; }",
  "function quoteExactInputSingle(Quote) view returns (uint256, uint160, uint32, uint256)",
]);
const probeAbi = parseAbi([
  "struct Result { uint8 stage; uint256 spent; uint256 expectedTokens; uint256 receivedTokens; uint256 expectedBack; uint256 receivedBack; bytes reason; }",
  "function run(address quote, address token, uint24 fee, uint256 value) returns (Result)",
]);
const swapEvents = parseAbi([
  "event Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to)",
  "event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint128 protocolFeesToken0, uint128 protocolFeesToken1)",
]);

export interface PreflightReport {
  service: "preflight";
  target: Address;
  network: "bsc-mainnet";
  blockNumber: string;
  checkedAt: string;
  kind: "token" | "contract" | "wallet";
  decision: Decision;
  summary: string;
  findings: Finding[];
  token?: { name: string; symbol: string; decimals: number; totalSupply: string };
  trade?: Trade | null;
  control?: Control;
  source?: "verified on Sourcify" | "not on Sourcify" | "unknown";
  wallet?: { transactionsSent: number; balanceBNB: string; runsCodeOf: Address | null };
  limits: string[];
}

let shared: PublicClient | null = null;
export function mainnetClient(): PublicClient {
  const urls = process.env.VEILTAB_MAINNET_RPC_URL ? [process.env.VEILTAB_MAINNET_RPC_URL] : ["https://bsc-rpc.publicnode.com", "https://bsc-dataseed.bnbchain.org", "https://bsc-dataseed1.defibit.io"];
  shared ??= createPublicClient({ chain: bsc, transport: fallback(urls.map((u) => http(u, { timeout: 6_000, retryCount: 1 }))), batch: { multicall: true } }) as PublicClient;
  return shared;
}

export async function preflight(target: Address, client: PublicClient = mainnetClient()): Promise<PreflightReport> {
  const [blockNumber, code] = await Promise.all([client.getBlockNumber(), client.getCode({ address: target })]);
  const base = { service: "preflight", target, network: "bsc-mainnet", blockNumber: blockNumber.toString(), checkedAt: new Date().toISOString() } as const;
  if (!code || delegatedTo(code)) return { ...base, ...(await walletReport(client, target, delegatedTo(code))) };

  const [token, control, source] = await Promise.all([readToken(client, target), readControl(client, target, code), sourcify(target)]);
  const findings: Finding[] = [];
  let trade: Trade | null | undefined;
  if (token) {
    trade = await readTrade(client, target, blockNumber);
    findings.push(...tradeFindings(trade));
  }
  findings.push(...controlFindings(control));
  if (source === "not on Sourcify") {
    findings.push({
      id: "source",
      level: token ? "info" : "caution",
      title: "Source code not found on Sourcify",
      detail: "It may still be published on BscScan, which this check does not read. Without source code nobody can review what the contract does.",
    });
  } else if (source === "verified on Sourcify") {
    findings.push({ id: "source", level: "ok", title: "Source code is published", detail: "The code on the chain matches source code on Sourcify." });
  }
  const kind = token ? "token" : "contract";
  const decision = decide(findings);
  return {
    ...base,
    kind,
    decision,
    summary: summarize(kind, decision, findings),
    findings: sortFindings(findings),
    ...(token ? { token, trade } : {}),
    control,
    source,
    limits: token
      ? ["Only PancakeSwap V2 and V3 pools are tested.", "Rules can change after this block if someone still controls the contract.", "Who holds the token, and how much, is not checked."]
      : ["This reads who controls the contract. It does not audit what the code does.", "Rules can change after this block if someone still controls the contract."],
  };
}

const ORDER = { danger: 0, caution: 1, ok: 2, info: 3 };
const sortFindings = (f: Finding[]) => [...f].sort((a, b) => ORDER[a.level] - ORDER[b.level]);

function summarize(kind: string, decision: Decision, findings: Finding[]): string {
  const worst = findings.filter((f) => f.level === (decision === "stop" ? "danger" : "caution")).map((f) => f.title);
  if (decision === "proceed") return `No red flags found in the checks this ${kind} went through. That is not a guarantee.`;
  return `${decision === "stop" ? "Do not go ahead" : "Look closer first"}: ${worst.join("; ")}.`;
}

async function walletReport(client: PublicClient, target: Address, runsCodeOf: Address | null): Promise<Omit<PreflightReport, "service" | "target" | "network" | "blockNumber" | "checkedAt">> {
  const [sent, balance] = await Promise.all([client.getTransactionCount({ address: target }), client.getBalance({ address: target })]);
  const findings: Finding[] = [];
  if (sent === 0 && balance === 0n) {
    findings.push({ id: "unused", level: "caution", title: "This address has never been used on BSC mainnet", detail: "It has sent nothing and holds no BNB. Check for a typing mistake before you pay it." });
  } else {
    findings.push({ id: "wallet", level: "ok", title: "A wallet with history", detail: `It has sent ${sent} transactions and holds ${trim(formatEther(balance))} BNB.` });
  }
  if (runsCodeOf) {
    findings.push({ id: "delegated", level: "caution", title: "This wallet runs contract code", detail: `It has delegated itself to ${runsCodeOf} (EIP-7702). Money sent to it may be moved on automatically.` });
  }
  const decision = decide(findings);
  return {
    kind: "wallet",
    decision,
    summary: summarize("wallet", decision, findings),
    findings: sortFindings(findings),
    wallet: { transactionsSent: sent, balanceBNB: formatEther(balance), runsCodeOf },
    limits: ["Public activity does not show who owns a wallet or whether it is honest.", "No sanctions or scam lists are checked."],
  };
}

/** Token text is written by whoever deployed it, and agents may show it to a model: keep it short and printable. */
const clean = (s: string) => s.replace(/[^\p{L}\p{N}\p{P}\p{S} ]/gu, "").trim().slice(0, 32) || "?";

async function readToken(client: PublicClient, address: Address): Promise<PreflightReport["token"] | null> {
  const [name, symbol, decimals, supply, balance] = await client.multicall({
    contracts: [
      { address, abi: tokenAbi, functionName: "name" },
      { address, abi: tokenAbi, functionName: "symbol" },
      { address, abi: tokenAbi, functionName: "decimals" },
      { address, abi: tokenAbi, functionName: "totalSupply" },
      { address, abi: tokenAbi, functionName: "balanceOf", args: [DEAD] },
    ],
  });
  if (decimals.status === "failure" || supply.status === "failure" || balance.status === "failure") return null;
  return { name: clean(name.result ?? "?"), symbol: clean(symbol.result ?? "?"), decimals: decimals.result, totalSupply: formatUnits(supply.result, decimals.result) };
}

async function accountType(client: PublicClient, address: Address | null): Promise<AccountType> {
  if (!address) return "none";
  if (address === zeroAddress || address === getAddress(DEAD)) return "renounced";
  const code = await client.getCode({ address });
  return code && !delegatedTo(code) ? "contract" : "wallet";
}

async function readControl(client: PublicClient, address: Address, code: Hex): Promise<Control> {
  const slot = async (key: keyof typeof SLOT) => {
    const v = await client.getStorageAt({ address, slot: SLOT[key] });
    return v && BigInt(v) !== 0n ? getAddress(`0x${v.slice(-40)}`) : null;
  };
  const [implSlot, admin, beacon, owners] = await Promise.all([
    slot("implementation"),
    slot("admin"),
    slot("beacon"),
    client.multicall({ contracts: [{ address, abi: tokenAbi, functionName: "owner" }, { address, abi: tokenAbi, functionName: "getOwner" }] }),
  ]);
  const fromBeacon = beacon ? await client.readContract({ address: beacon, abi: beaconAbi, functionName: "implementation" }).catch(() => null) : null;
  const fixed = minimalProxyTarget(code);
  const implementation = implSlot ?? fromBeacon ?? fixed;
  const owner = owners[0].result ?? owners[1].result ?? null;
  const [implCode, ownerType, adminOwner] = await Promise.all([
    implementation ? client.getCode({ address: implementation }) : undefined,
    accountType(client, owner),
    // A ProxyAdmin contract only forwards its own owner's orders, so the owner behind it is the one who counts.
    admin ? client.readContract({ address: admin, abi: tokenAbi, functionName: "owner" }).catch(() => null) : null,
  ]);
  const upgradeAdmin = adminOwner ?? admin;
  const own = powersIn(code);
  const impl = powersIn(implCode ?? "0x");
  return {
    owner,
    ownerType,
    upgradeable: Boolean(implementation) && !fixed,
    implementation,
    upgradeAdmin,
    upgradeAdminType: await accountType(client, upgradeAdmin),
    powers: [...new Set([...own.powers, ...impl.powers])],
    roleBased: own.roleBased || impl.roleBased,
  };
}

async function sourcify(address: Address): Promise<PreflightReport["source"]> {
  try {
    const res = await fetch(`https://sourcify.dev/server/v2/contract/56/${address}`, { signal: AbortSignal.timeout(4_000) });
    if (res.status === 404) return "not on Sourcify";
    return res.ok ? "verified on Sourcify" : "unknown";
  } catch {
    return "unknown";
  }
}

interface Pool {
  address: Address;
  quote: (typeof QUOTES)[number];
  fee: number;
  usd: number;
  quoteUsd: number;
}

async function deepestPool(client: PublicClient, token: Address): Promise<Pool | null> {
  const quotes = QUOTES.filter((q) => q.address !== token);
  const wanted = quotes.flatMap((quote) => [0, ...V3_FEES].map((fee) => ({ quote, fee })));
  const [found, [bnb]] = await Promise.all([
    client.multicall({
      contracts: wanted.map(({ quote, fee }) =>
        fee === 0
          ? ({ address: V2_FACTORY, abi: factoryAbi, functionName: "getPair", args: [token, quote.address] } as const)
          : ({ address: V3_FACTORY, abi: factoryAbi, functionName: "getPool", args: [token, quote.address, fee] } as const),
      ),
    }),
    client.multicall({ contracts: [{ address: V2_ROUTER, abi: quoteAbi, functionName: "getAmountsOut", args: [parseEther("1"), [WBNB, USDT]] }], allowFailure: false }),
  ]);
  const bnbUsd = Number(formatEther(bnb[1]!));
  const live = wanted.flatMap((w, i) => {
    const address = found[i]!.result as Address | undefined;
    return address && address !== zeroAddress ? [{ ...w, address }] : [];
  });
  if (!live.length) return null;
  const held = await client.multicall({ contracts: live.map((p) => ({ address: p.quote.address, abi: tokenAbi, functionName: "balanceOf", args: [p.address] }) as const) });
  const pools = live.map((p, i) => {
    const quoteUsd = p.quote.address === WBNB ? bnbUsd : 1;
    return { ...p, quoteUsd, usd: Number(formatEther(held[i]!.result ?? 0n)) * quoteUsd };
  });
  const best = pools.sort((a, b) => b.usd - a.usd)[0]!;
  return best.usd >= MIN_POOL_USD ? best : null;
}

const pct = (part: bigint, whole: bigint) => (whole === 0n ? null : Math.max(0, Math.round(Number(((whole - part) * 10_000n) / whole) / 10) / 10));

async function readTrade(client: PublicClient, token: Address, block: bigint): Promise<Trade | null> {
  const pool = await deepestPool(client, token);
  if (!pool) return null;
  const [probe, impact, locked] = await Promise.all([runProbe(client, pool, token), priceImpact(client, pool, token), lockedShare(client, pool)]);
  const buy = probe.stage >= 3 ? "ok" : probe.stage === 2 ? "failed" : "not run";
  const sell = probe.stage === 5 ? "ok" : probe.stage === 6 ? "limited" : probe.stage >= 3 ? "failed" : "not run";
  return {
    venue: pool.fee === 0 ? "PancakeSwap V2" : "PancakeSwap V3",
    pool: pool.address,
    quote: pool.quote.symbol,
    quoteInPoolUsd: Math.round(pool.usd),
    liquidityLockedPct: locked,
    buy,
    sell,
    buyTaxPct: buy === "ok" ? pct(probe.receivedTokens, probe.expectedTokens) : null,
    sellTaxPct: probe.stage >= 5 ? pct(probe.receivedBack, probe.expectedBack) : null,
    failure: probe.stage === 5 ? null : reasonText(probe.reason),
    priceImpact1000UsdPct: impact,
    recentSellers: sell === "failed" ? await recentSellers(client, pool, token, block) : null,
  };
}

async function runProbe(client: PublicClient, pool: Pool, token: Address) {
  const data = encodeFunctionData({ abi: probeAbi, functionName: "run", args: [pool.quote.address, token, pool.fee, TRADE_VALUE] });
  const out = await client.request({
    method: "eth_call",
    params: [{ from: DEAD, to: PROBE, data }, "latest" as BlockTag, { [PROBE]: { code: TRADE_PROBE_CODE as Hex, balance: "0xde0b6b3a7640000" } }],
  });
  return decodeFunctionResult({ abi: probeAbi, functionName: "run", data: out });
}

function reasonText(reason: Hex): string | null {
  if (reason === "0x") return null;
  try {
    const { args } = decodeErrorResult({ abi: [], data: reason });
    return `"${clean(String(args?.[0] ?? "")).slice(0, 32)}"`;
  } catch {
    return `error ${reason.slice(0, 10)}`;
  }
}

/** Share of a V2 pair's LP tokens that nobody can withdraw. V3 positions are NFTs, so there is no such figure for them. */
async function lockedShare(client: PublicClient, pool: Pool): Promise<number | null> {
  if (pool.fee !== 0) return null;
  const lp = { address: pool.address, abi: tokenAbi } as const;
  const [supply, held] = await Promise.all([
    client.readContract({ ...lp, functionName: "totalSupply" }),
    client.multicall({ contracts: LP_LOCKS.map((a) => ({ ...lp, functionName: "balanceOf", args: [a] }) as const), allowFailure: false }),
  ]);
  return supply === 0n ? null : Math.round(Number((held.reduce((a, b) => a + b, 0n) * 1000n) / supply)) / 10;
}

/** How far a 1,000 USD buy moves the price, against the price for 1 USD in the same pool. */
async function priceImpact(client: PublicClient, pool: Pool, token: Address): Promise<number | null> {
  const small = BigInt(Math.round(1e18 / pool.quoteUsd));
  const quote = (amount: bigint) =>
    pool.fee === 0
      ? ({ address: V2_ROUTER, abi: quoteAbi, functionName: "getAmountsOut", args: [amount, [pool.quote.address, token]] } as const)
      : ({ address: V3_QUOTER, abi: quoteAbi, functionName: "quoteExactInputSingle", args: [{ tokenIn: pool.quote.address, tokenOut: token, amountIn: amount, fee: pool.fee, sqrtPriceLimitX96: 0n }] } as const);
  const [one, thousand] = await client.multicall({ contracts: [quote(small), quote(small * 1000n)] });
  if (one!.status === "failure" || thousand!.status === "failure") return null;
  const out = (r: readonly unknown[]) => (pool.fee === 0 ? (r[1] as bigint) : (r[0] as bigint));
  return pct(out(thousand!.result as readonly unknown[]), out(one!.result as readonly unknown[]) * 1000n);
}

/** Different addresses that got quote currency out of this pool for the token lately, or null if the logs cannot be read. */
async function recentSellers(client: PublicClient, pool: Pool, token: Address, block: bigint): Promise<number | null> {
  try {
    const logs = await client.getLogs({ address: pool.address, events: swapEvents, fromBlock: block - RECENT_BLOCKS, toBlock: block });
    const tokenIs0 = BigInt(token) < BigInt(pool.quote.address);
    const sellers = new Set<string>();
    for (const { args } of logs) {
      if ("to" in args) {
        if (((tokenIs0 ? args.amount0In : args.amount1In) ?? 0n) > 0n) sellers.add(args.to!);
      } else if ("recipient" in args) {
        if (((tokenIs0 ? args.amount0 : args.amount1) ?? 0n) > 0n) sellers.add(args.recipient!);
      }
    }
    return sellers.size;
  } catch {
    return null;
  }
}

const trim = (v: string) => (v.includes(".") ? v.replace(/(\.\d{4})\d+$/, "$1") : v);
