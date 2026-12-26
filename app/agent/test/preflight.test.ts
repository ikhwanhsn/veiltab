import assert from "node:assert/strict";
import { test } from "node:test";
import { createPublicClient, custom, decodeFunctionData, encodeFunctionResult, type Hex, multicall3Abi, numberToHex, pad, parseAbi, type PublicClient, toFunctionSelector } from "viem";
import { bsc } from "viem/chains";
import { delegatedTo, looksLikeProxy, minimalProxyTarget, powersIn } from "../src/veiltab/preflight/bytecode.js";
import { preflight } from "../src/veiltab/preflight/index.js";
import { type Control, controlFindings, decide, sourceFinding, type Trade, tradeFindings, walletFindings } from "../src/veiltab/preflight/rules.js";

const good: Trade = {
  venue: "PancakeSwap V2",
  pool: "0x0eD7e52944161450477ee417DE9Cd3a859b14fD0",
  quote: "BNB",
  quoteInPoolUsd: 500_000,
  liquidityLockedPct: 0,
  buy: "ok",
  sell: "ok",
  buyTaxPct: 0,
  sellTaxPct: 0,
  failure: null,
  priceImpact1000UsdPct: 0.4,
  recentSellers: null,
};
const verdict = (t: Trade | null) => decide(tradeFindings(t));

test("a token that can be bought and not sold is a stop, unless others are selling", () => {
  assert.equal(verdict({ ...good, sell: "failed", sellTaxPct: null, recentSellers: 0 }), "stop");
  assert.equal(verdict({ ...good, sell: "failed", sellTaxPct: null, recentSellers: null }), "stop");
  assert.equal(verdict({ ...good, sell: "failed", sellTaxPct: null, recentSellers: 5 }), "review");
});

test("clean trade, taxes, thin and withdrawable pools, no pool", () => {
  assert.equal(verdict(good), "proceed");
  assert.equal(verdict({ ...good, sellTaxPct: 12 }), "review");
  assert.equal(verdict({ ...good, sellTaxPct: 90 }), "stop");
  assert.equal(verdict({ ...good, priceImpact1000UsdPct: 30 }), "review");
  assert.equal(verdict({ ...good, quoteInPoolUsd: 8_000 }), "review");
  assert.equal(verdict({ ...good, quoteInPoolUsd: 8_000, liquidityLockedPct: 99 }), "proceed");
  assert.equal(verdict({ ...good, sell: "limited" }), "review");
  assert.equal(verdict(null), "review");
});

test("who controls the code", () => {
  const none: Control = { owner: null, ownerType: "none", upgradeable: false, implementation: null, upgradeAdmin: null, upgradeAdminType: "none", powers: [], roleBased: false };
  const level = (c: Partial<Control>) => decide(controlFindings({ ...none, ...c }));
  assert.equal(level({}), "proceed");
  assert.equal(level({ powers: ["create new tokens"], ownerType: "wallet" }), "review");
  assert.equal(level({ powers: ["create new tokens"], ownerType: "renounced" }), "proceed");
  assert.equal(level({ upgradeable: true, upgradeAdminType: "wallet" }), "review");
  assert.equal(level({ upgradeable: true, upgradeAdminType: "contract" }), "proceed");
});

test("an address nobody can use is a stop, one without history is not called one with history", () => {
  const at = (target: string, sent: number, balance: string) => decide(walletFindings(target as Hex, sent, balance));
  assert.equal(at("0x0000000000000000000000000000000000000000", 0, "64000.1"), "stop");
  assert.equal(at("0x000000000000000000000000000000000000dEaD", 0, "12"), "stop");
  assert.equal(at("0x0000000000000000000000000000000000000001", 0, "3"), "stop");
  assert.equal(at("0x0000000000000000000000000000000000000100", 0, "0"), "stop");
  assert.equal(at("0x6b2027a8d303d6eDB45916338A41cbabaaefF84f", 0, "0"), "review");
  assert.equal(at("0x6b2027a8d303d6eDB45916338A41cbabaaefF84f", 0, "0.5"), "review");
  assert.equal(at("0x6b2027a8d303d6eDB45916338A41cbabaaefF84f", 7, "0"), "proceed");
});

test("bytecode: selectors are read as pushed constants, not as any matching bytes", () => {
  const mint = toFunctionSelector("mint(address,uint256)").slice(2);
  assert.deepEqual(powersIn(`0x63${mint}14` as Hex).powers, ["create new tokens"]);
  assert.deepEqual(powersIn(`0x7f${"00".repeat(20)}63${mint}${"00".repeat(7)}` as Hex).powers, []);
});

test("bytecode: minimal proxies and delegated wallets", () => {
  const to = "0e09fabb73bd3ade0a17ecc321fd13a19e81ce82";
  assert.equal(minimalProxyTarget(`0x363d3d373d3d3d363d73${to}5af43d82803e903d91602b57fd5bf3`)?.toLowerCase(), `0x${to}`);
  assert.equal(delegatedTo(`0xef0100${to}`)?.toLowerCase(), `0x${to}`);
  assert.equal(delegatedTo("0x6080"), null);
});

test("what could not be found out is never a proceed", () => {
  const none: Control = { owner: null, ownerType: "none", upgradeable: false, implementation: null, upgradeAdmin: null, upgradeAdminType: "none", powers: [], roleBased: false };
  const level = (c: Partial<Control>) => decide(controlFindings({ ...none, ...c }));
  const powers = ["block addresses"];
  assert.equal(level({ powers }), "review");
  assert.equal(level({ powers, ownerType: "renounced", roleBased: true }), "review");
  assert.equal(level({ powers, ownerType: "contract" }), "proceed");
  assert.equal(level({ ownerType: "wallet" }), "review");
  assert.equal(controlFindings({ ...none, ownerType: "contract" })[0]?.id, "owner_contract");
  assert.equal(level({ upgradeable: true }), "review");
  assert.equal(level({ upgradeable: true, upgradeAdminType: "renounced" }), "proceed");
  assert.equal(level({ unknownProxy: true }), "review");
  assert.deepEqual((["verified on Sourcify", "not on Sourcify", "unknown"] as const).map((s) => decide([sourceFinding(s, false)])), ["proceed", "review", "review"]);
  assert.equal(verdict({ ...good, sellTaxPct: null }), "review");
  assert.equal(verdict({ ...good, buyTaxPct: null }), "review");
  assert.equal(verdict({ ...good, priceImpact1000UsdPct: null }), "review");
});

test("bytecode: a small contract that can run other code is a proxy, whatever the compiler's hash contains", () => {
  assert.equal(looksLikeProxy("0x60806040f4"), true);
  assert.equal(looksLikeProxy("0x60f46040"), false);
  assert.equal(looksLikeProxy(`0x6080a264f4f4f4f4${"00".repeat(4)}0009` as Hex), false);
  assert.equal(looksLikeProxy(`0x${"00".repeat(4_000)}f4`), false);
});

const TARGET = "0x1111111111111111111111111111111111111111";
const POOL = "0x2222222222222222222222222222222222222222";
const word = (v: bigint) => numberToHex(v, { size: 32 });
const sel = (fn: string) => toFunctionSelector(fn);

const BNB_PRICE = { [`0x10ed43c718714eb63d5aa57b78b54704e256024e:${sel("getAmountsOut(uint256,address[])")}`]: `0x${[32n, 2n, 1n, 600n * 10n ** 18n].map((v) => word(v).slice(2)).join("")}` as Hex };

/** BSC as Preflight sees it: `answers` maps "address:selector" to what that contract returns. Everything else reverts. */
function bscWith({ answers = {} as Record<string, Hex>, storage = {} as Record<string, Hex>, code = {} as Record<string, Hex>, callsFail = (_to: string, _data: Hex) => false, failure = "too many requests", age = 0 }) {
  answers = { ...BNB_PRICE, ...answers };
  const probes: { from: string; to: string }[] = [];
  const request = async ({ method, params }: { method: string; params: any }) => {
    if (method === "eth_getBlockByNumber") return { number: "0x64", timestamp: numberToHex(Math.floor(Date.now() / 1000) - age), transactions: [] };
    if (method === "eth_getCode") return code[params[0].toLowerCase()] ?? "0x";
    if (method === "eth_getStorageAt") return storage[params[1]] ?? word(0n);
    if (method === "eth_getLogs") return [];
    if (method !== "eth_call") throw new Error(`unexpected ${method}`);
    const [{ from, to, data }] = params;
    if (params[2]) {
      probes.push({ from, to });
      const abi = parseAbi(["struct Result { uint8 stage; uint256 spent; uint256 expectedTokens; uint256 receivedTokens; uint256 expectedBack; uint256 receivedBack; bytes reason; }", "function run() returns (Result)"]);
      return encodeFunctionResult({ abi, functionName: "run", result: { stage: 4, spent: 1n, expectedTokens: 10n, receivedTokens: 10n, expectedBack: 0n, receivedBack: 0n, reason: "0x" } });
    }
    if (callsFail(to, data)) throw Object.assign(new Error(failure), { code: -32000 });
    const one = (at: string, input: Hex) => answers[`${at.toLowerCase()}:${input.slice(0, 10)}`];
    if (data.slice(0, 10) !== sel("aggregate3((address,bool,bytes)[])")) {
      const out = one(to, data);
      if (!out) throw Object.assign(new Error("execution reverted"), { code: 3, data: "0x" });
      return out;
    }
    const calls = decodeFunctionData({ abi: multicall3Abi, data }).args![0] as readonly { target: Hex; callData: Hex }[];
    if (calls.some((c) => callsFail(c.target, c.callData))) throw Object.assign(new Error(failure), { code: -32000 });
    return encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: calls.map((c) => ({ success: Boolean(one(c.target, c.callData)), returnData: one(c.target, c.callData) ?? "0x" })) });
  };
  return { probes, client: createPublicClient({ chain: bsc, transport: custom({ request: request as never }, { retryCount: 0 }) }) as PublicClient };
}

/** Sourcify knows every address except those in `unpublished`, and nothing at all while it is `down`. */
async function withSourcify<T>({ unpublished = [] as string[], down = false }, run: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    if (down) throw new Error("down");
    return new Response("{}", { status: unpublished.some((a) => url.toLowerCase().endsWith(a)) ? 404 : 200 });
  }) as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = real;
  }
}

test("a node that fails gives no report instead of a clean one", async () => {
  const code = { [TARGET]: "0x6080" as Hex };
  const { client } = bscWith({ code, callsFail: (to) => to.toLowerCase() === TARGET });
  await withSourcify({}, () => assert.rejects(preflight(TARGET, client)));
  await withSourcify({}, () => assert.rejects(preflight(TARGET, bscWith({ code, age: 3_600 }).client), /behind/));
});

test("a contract that burns all gas when it is read gets a report that says so, never a clean one", async () => {
  const { client } = bscWith({ code: { [TARGET]: "0x6080" }, callsFail: (to) => to.toLowerCase() === TARGET, failure: "out of gas" });
  const report = await withSourcify({}, () => preflight(TARGET, client));
  assert.deepEqual([report.decision, report.findings.filter((f) => f.id === "unreadable").length], ["review", 1]);
});

test("a token that hides its decimals is still test-traded, from addresses it cannot know", async () => {
  const wbnb = "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c";
  const { client, probes } = bscWith({
    code: { [TARGET]: "0x6080" },
    answers: {
      [`${TARGET}:${sel("totalSupply()")}`]: word(10n ** 24n),
      [`${TARGET}:${sel("balanceOf(address)")}`]: word(0n),
      [`0xca143ce32fe78f1f7019d7d551a6402fc5350c73:${sel("getPair(address,address)")}`]: pad(POOL),
      [`${wbnb}:${sel("balanceOf(address)")}`]: word(10n ** 21n),
      [`${POOL}:${sel("totalSupply()")}`]: word(1_000n),
      [`${POOL}:${sel("balanceOf(address)")}`]: word(0n),
    },
  });
  for (let i = 0; i < 2; i++) {
    const report = await withSourcify({}, () => preflight(TARGET, client));
    assert.deepEqual([report.kind, report.decision, report.findings.some((f) => f.id === "honeypot"), report.findings.some((f) => f.id === "incomplete_token")], ["token", "stop", true, true]);
  }
  assert.equal(new Set(probes.flatMap((p) => [p.from, p.to])).size, 4);
});

test("published source of a proxy does not vouch for the code it runs, and a wallet owner can replace it", async () => {
  const [logic, owner] = ["0x3333333333333333333333333333333333333333", "0x4444444444444444444444444444444444444444"] as const;
  const proxy = (ownedBy: Hex) =>
    bscWith({
      code: { [TARGET]: "0x6080", [logic]: "0x6080", [POOL]: "0x6080" },
      storage: { "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc": pad(logic) },
      answers: { [`${TARGET}:${sel("owner()")}`]: pad(ownedBy) },
    }).client;
  const check = async (client: PublicClient, sourcify: Parameters<typeof withSourcify>[0]) => {
    const { decision, source } = await withSourcify(sourcify, () => preflight(TARGET, client));
    return [decision, source];
  };
  assert.deepEqual(await check(proxy(POOL), {}), ["proceed", "verified on Sourcify"]);
  assert.deepEqual(await check(proxy(POOL), { unpublished: [logic] }), ["review", "not on Sourcify"]);
  assert.deepEqual(await check(proxy(POOL), { down: true }), ["review", "unknown"]);
  assert.deepEqual(await check(proxy(owner), {}), ["review", "verified on Sourcify"]);
});
