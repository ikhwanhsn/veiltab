import { randomBytes } from "node:crypto";
import {
  type Address,
  BaseError,
  type BlockTag,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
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
  RawContractError,
  toHex,
  zeroAddress,
} from "viem";
import { bsc } from "viem/chains";
import { delegatedTo, looksLikeProxy, minimalProxyTarget, powersIn } from "./bytecode.js";
import { type AccountType, type Control, controlFindings, decide, type Decision, type Finding, type Source, sourceFinding, type Trade, tradeFindings, walletFindings } from "./rules.js";
import { TRADE_PROBE_CODE } from "./tradeProbeCode.js";

/**
 * Preflight: what an agent should know before it buys a token, approves a contract or pays an address on BNB Chain.
 * It reads BSC mainnet and never signs or sends anything there. Fixed rules, no model.
 */

const TRADE_VALUE = parseEther("0.05");
/** The trade probe runs at a new address from a new sender every time, or a token could treat the test better than its buyers. */
const unused = (): Address => getAddress(toHex(randomBytes(20)));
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
/** A node further behind than this would answer for a chain that no longer exists. */
const MAX_BLOCK_AGE_S = 180;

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
const beaconAbi = parseAbi(["function implementation() view returns (address)", "function owner() view returns (address)"]);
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
  source?: Source;
  wallet?: { transactionsSent: number; balanceBNB: string; runsCodeOf: Address | null };
  limits: string[];
}

let shared: PublicClient | null = null;
export function mainnetClient(): PublicClient {
  const urls = process.env.VEILTAB_MAINNET_RPC_URL ? [process.env.VEILTAB_MAINNET_RPC_URL] : ["https://bsc-rpc.publicnode.com", "https://bsc-dataseed.bnbchain.org", "https://bsc-dataseed1.defibit.io"];
  shared ??= createPublicClient({ chain: bsc, transport: fallback(urls.map((u) => http(u, { timeout: 6_000, retryCount: 1 }))), batch: { multicall: true } }) as PublicClient;
  return shared;
}

/**
 * What a contract refuses to answer says something about the contract. What the node could not answer does not, and taking
 * the one for the other would turn a failing node into a clean report. So node errors are thrown.
 */
function contractSaidNo(e: unknown): null {
  const cause = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError || x instanceof ContractFunctionZeroDataError || x instanceof RawContractError || /^(AbiDecoding|InvalidAddress|InvalidBytes|PositionOutOfBounds|IntegerOutOfRange|SizeOverflow|RecursiveReadLimit)/.test((x as Error).name)) : null;
  if (cause) return null;
  throw e;
}

type Answer<T> = { status: "success"; result: T; error?: undefined } | { status: "failure"; error: Error; result?: undefined };
const answer = <T>(a: Answer<T>): T | null => (a.status === "success" ? a.result : contractSaidNo(a.error));

/** A contract can burn all the gas a node allows. Asking again never helps, so that is a finding and not a failed check. */
async function unlessGasBurned<T>(work: Promise<T>, otherwise: T, burned: () => void): Promise<T> {
  try {
    return await work;
  } catch (e) {
    if (!/out of gas|gas limit exceeded|gas exhausted/i.test(String((e as BaseError).details ?? (e as Error).message))) throw e;
    burned();
    return otherwise;
  }
}

export async function preflight(target: Address, client: PublicClient = mainnetClient()): Promise<PreflightReport> {
  const [{ number: blockNumber, timestamp }, code] = await Promise.all([client.getBlock(), client.getCode({ address: target })]);
  const age = Date.now() / 1000 - Number(timestamp);
  if (age > MAX_BLOCK_AGE_S) throw new Error(`the BSC node is ${Math.round(age)} s behind`);
  const base = { service: "preflight", target, network: "bsc-mainnet", blockNumber: blockNumber.toString(), checkedAt: new Date().toISOString() } as const;
  if (!code || delegatedTo(code)) return { ...base, ...(await walletReport(client, target, delegatedTo(code))) };

  const findings: Finding[] = [];
  const burned = () => {
    if (!findings.some((f) => f.id === "unreadable")) findings.push({ id: "unreadable", level: "caution", title: "This contract cannot be read normally", detail: "Reading it uses up all the gas a node allows. Ordinary contracts answer cheaply, so part of this check could not run." });
  };
  const [token, control, trade] = await Promise.all([
    unlessGasBurned(readToken(client, target), null, burned),
    unlessGasBurned(readControl(client, target, code), UNREAD, burned),
    unlessGasBurned(readTrade(client, target, blockNumber), null, burned),
  ]);
  const source = await readSource(target, control, minimalProxyTarget(code));
  // Something with a pool can be bought, whatever it leaves out of the token standard.
  const kind = token || trade ? "token" : "contract";
  if (kind === "token") findings.push(...tradeFindings(trade));
  if (!token && trade) findings.push({ id: "incomplete_token", level: "caution", title: "This is not a complete token", detail: "It is traded in a pool, but it does not answer the questions every token should: its decimals, total supply or balances." });
  findings.push(...controlFindings(control), sourceFinding(source, control.implementation !== null));
  const decision = decide(findings);
  return {
    ...base,
    kind,
    decision,
    summary: summarize(kind, decision, findings),
    findings: sortFindings(findings),
    ...(kind === "token" ? { ...(token && { token }), trade } : {}),
    control,
    source,
    limits: kind === "token"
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
  const findings = walletFindings(target, sent, trim(formatEther(balance)));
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
  const answers = await client.multicall({
    contracts: [
      { address, abi: tokenAbi, functionName: "name" },
      { address, abi: tokenAbi, functionName: "symbol" },
      { address, abi: tokenAbi, functionName: "decimals" },
      { address, abi: tokenAbi, functionName: "totalSupply" },
      { address, abi: tokenAbi, functionName: "balanceOf", args: [DEAD] },
    ],
  });
  const [name, symbol, decimals, supply, balance] = [answer(answers[0]), answer(answers[1]), answer(answers[2]), answer(answers[3]), answer(answers[4])];
  if (decimals === null || supply === null || balance === null) return null;
  return { name: clean(name ?? "?"), symbol: clean(symbol ?? "?"), decimals, totalSupply: formatUnits(supply, decimals) };
}

async function accountType(client: PublicClient, address: Address | null): Promise<AccountType> {
  if (!address) return "none";
  if (address === zeroAddress || address === getAddress(DEAD)) return "renounced";
  const code = await client.getCode({ address });
  return code && !delegatedTo(code) ? "contract" : "wallet";
}

const UNREAD: Control = { owner: null, ownerType: "none", upgradeable: false, implementation: null, upgradeAdmin: null, upgradeAdminType: "none", powers: [], roleBased: false };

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
  const ownerOf = (contract: Address) => client.readContract({ address: contract, abi: tokenAbi, functionName: "owner" }).catch(contractSaidNo);
  const fromBeacon = beacon ? await client.readContract({ address: beacon, abi: beaconAbi, functionName: "implementation" }).catch(contractSaidNo) : null;
  const fixed = minimalProxyTarget(code);
  const implementation = implSlot ?? fromBeacon ?? fixed;
  const owner = answer(owners[0]) ?? answer(owners[1]);
  const [implCode, ownerType, adminOwner] = await Promise.all([
    implementation ? client.getCode({ address: implementation }) : undefined,
    accountType(client, owner),
    // A ProxyAdmin contract or a beacon only follows its own owner's orders, so the owner behind it is the one who counts.
    admin ? ownerOf(admin) : beacon ? ownerOf(beacon) : null,
  ]);
  const upgradeable = Boolean(implementation) && !fixed;
  // Without an admin of its own, a proxy is replaced by its code, which usually asks for the owner (UUPS).
  const upgradeAdmin = adminOwner ?? admin ?? (upgradeable && !beacon ? owner : null);
  const own = powersIn(code);
  const impl = powersIn(implCode ?? "0x");
  return {
    owner,
    ownerType,
    upgradeable,
    unknownProxy: !implementation && looksLikeProxy(code),
    implementation,
    upgradeAdmin,
    upgradeAdminType: await accountType(client, upgradeAdmin),
    powers: [...new Set([...own.powers, ...impl.powers])],
    roleBased: own.roleBased || impl.roleBased,
  };
}

/** A proxy's own source says nothing about the code it runs, so that code has to be published too. A fixed proxy is only that code. */
async function readSource(target: Address, control: Control, fixed: Address | null): Promise<Source> {
  const found = await Promise.all([...(fixed ? [] : [target]), ...(control.implementation ? [control.implementation] : [])].map(sourcify));
  return found.find((s) => s === "not on Sourcify") ?? found.find((s) => s === "unknown") ?? "verified on Sourcify";
}

async function sourcify(address: Address): Promise<Source> {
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
    const address = answer(found[i]! as Answer<Address>);
    return address && address !== zeroAddress ? [{ ...w, address }] : [];
  });
  if (!live.length) return null;
  const held = await client.multicall({ contracts: live.map((p) => ({ address: p.quote.address, abi: tokenAbi, functionName: "balanceOf", args: [p.address] }) as const) });
  const pools = live.map((p, i) => {
    const quoteUsd = p.quote.address === WBNB ? bnbUsd : 1;
    return { ...p, quoteUsd, usd: Number(formatEther(answer(held[i]!) ?? 0n)) * quoteUsd };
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
  const probe = unused();
  const data = encodeFunctionData({ abi: probeAbi, functionName: "run", args: [pool.quote.address, token, pool.fee, TRADE_VALUE] });
  const out = await client.request({
    method: "eth_call",
    params: [{ from: unused(), to: probe, data }, "latest" as BlockTag, { [probe]: { code: TRADE_PROBE_CODE as Hex, balance: "0xde0b6b3a7640000" } }],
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
  const [cheap, dear] = [answer(one as Answer<readonly unknown[]>), answer(thousand as Answer<readonly unknown[]>)];
  if (!cheap || !dear) return null;
  const out = (r: readonly unknown[]) => (pool.fee === 0 ? (r[1] as bigint) : (r[0] as bigint));
  return pct(out(dear), out(cheap) * 1000n);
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
