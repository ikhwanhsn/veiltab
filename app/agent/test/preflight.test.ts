import assert from "node:assert/strict";
import { test } from "node:test";
import { type Hex, toFunctionSelector } from "viem";
import { delegatedTo, minimalProxyTarget, powersIn } from "../src/veiltab/preflight/bytecode.js";
import { type Control, controlFindings, decide, type Trade, tradeFindings, walletFindings } from "../src/veiltab/preflight/rules.js";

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
