import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import express from "express";
import { type Address, type Hex, numberToHex, zeroAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { veilTabRouter } from "../src/veiltab/routes.js";
import { requestMessage, type VeilTabAgent } from "../src/veiltab/service.js";

const tab: Address = "0x00000000000000000000000000000000000000aA";
const [A, B]: Address[] = ["0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82", "0x55d398326f99059fF775485246999027B3197955"];

/** The routes in front of an agent whose contract is a map from charged id to client. */
async function serve({ covered = true, credit = numberToHex(1, { size: 32 }) as Hex, gas = 10n ** 18n, block = 100_000n } = {}) {
  const chain = { block, credit, charged: new Map<Hex, { client: Address; block: bigint }>() };
  const wallet = privateKeyToAccount(generatePrivateKey());
  const agent = {
    tab,
    abi: [],
    account: wallet,
    ready: true,
    refill: async () => {},
    priceReady: () => true,
    read: async (fn: string, [arg]: [Hex]) => (fn === "chargedRequest" ? (chain.charged.get(arg)?.client ?? zeroAddress) : chain.credit),
    charge: async (client: Address, id: Hex) => {
      const resumed = chain.charged.has(id);
      if (!resumed) chain.charged.set(id, { client, block: chain.block });
      return { ok: covered, resumed, txHash: id, okHandle: "0x1", block: chain.charged.get(id)!.block, timings: {} };
    },
    publicClient: {
      getBlockNumber: async () => chain.block,
      getBalance: async () => gas,
      getGasPrice: async () => 10n ** 8n,
      getLogs: async () => [],
      readContract: async () => chain.credit,
    },
  };
  const app = express().use("/veiltab", veilTabRouter({ createAgent: () => agent as unknown as VeilTabAgent, work: async (_c, _s, target) => ({ target }) }));
  const server = app.listen(0);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/veiltab/call`;
  const client = privateKeyToAccount(generatePrivateKey());
  const call = async (requestId: Hex, target: Address, service?: string) => {
    const signature = await client.signMessage({ message: requestMessage(tab, requestId, target, service) });
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client: client.address, target, requestId, signature, service }) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  return { chain, call, close: () => server.close() };
}

const id = (n: number) => numberToHex(n, { size: 32 });

test("one requestId buys one job: another target or service is charged again", async () => {
  const s = await serve();
  assert.equal((await s.call(id(1), A!)).body.result.target, A);
  assert.equal(s.chain.charged.size, 1);
  assert.equal((await s.call(id(1), B!)).body.resumed, false);
  assert.equal(s.chain.charged.size, 2);
  await s.call(id(1), A!, "exposure");
  assert.equal(s.chain.charged.size, 3);
  s.close();
});

test("a true retry is served again and charged once, but not forever", async () => {
  const s = await serve();
  await s.call(id(1), A!);
  const retry = await s.call(id(1), A!);
  assert.equal(retry.status, 200);
  assert.equal(retry.body.resumed, true);
  assert.equal(s.chain.charged.size, 1);
  s.chain.block += 5_000n;
  assert.equal((await s.call(id(1), A!)).status, 409);
  s.close();
});

test("a tab that never existed costs the agent nothing", async () => {
  const s = await serve({ credit: id(0) });
  const out = await s.call(id(1), A!);
  assert.equal(out.status, 402);
  assert.equal(out.body.code, "no_tab");
  assert.equal(s.chain.charged.size, 0);
  s.close();
});

test("after a refusal the unchanged tab is refused without a charge, until its credit changes", async () => {
  const s = await serve({ covered: false });
  assert.equal((await s.call(id(1), A!)).status, 402);
  await new Promise((r) => setTimeout(r, 50));
  const again = await s.call(id(2), A!);
  assert.equal(again.body.code, "unchanged_since_refusal");
  assert.ok(again.body.chargeTx);
  assert.equal(s.chain.charged.size, 1);
  s.chain.credit = id(9);
  await s.call(id(3), A!);
  assert.equal(s.chain.charged.size, 2);
  s.close();
});

test("an almost empty gas wallet stops other calls before anything is sent", async () => {
  const s = await serve({ gas: 10n ** 15n });
  const out = await s.call(id(1), A!);
  assert.equal(out.status, 503);
  assert.equal(out.body.code, "low_gas");
  assert.equal(s.chain.charged.size, 0);
  s.close();
});
