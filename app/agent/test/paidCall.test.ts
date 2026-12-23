import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import express from "express";
import { type Address, type Hex, numberToHex, zeroAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { type PendingCall, sendCall, signCall } from "../../../packages/client/src/call.js";
import type { VeilTabError } from "../../../packages/client/src/errors.js";
import type { Seller } from "../../../packages/client/src/seller.js";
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
  /** The same call made with @veiltab/client. */
  const seller = { protocol: "veiltab/1", api: url.replace(/\/call$/, ""), tab, agent: wallet.address } as Seller;
  const buy = async (request: PendingCall) =>
    sendCall<{ target: Address }>(fetch, seller.api, request, await signCall(seller, client.address, request, (message) => client.signMessage({ message })), () => {}, { attempts: 1 });
  return { chain, call, buy, close: () => server.close() };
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

const code = (e: VeilTabError) => [e.code, e.status, e.sellerCode, e.retryAfterSeconds];

test("the buyer SDK pays, picks a service, and finishes a call again for ten minutes", async () => {
  const s = await serve();
  const request = { job: { target: A!, service: "preflight" }, nonce: id(1) };
  assert.equal((await s.buy(request)).resumed, false);
  const again = await s.buy(request);
  assert.deepEqual([again.resumed, again.result.target, s.chain.charged.size], [true, A, 1]);
  s.chain.block += 1_400n;
  await assert.rejects(s.buy(request), (e: VeilTabError) => (assert.deepEqual(code(e), ["ALREADY_CHARGED", 409, undefined, undefined]), true));
  await assert.rejects(s.buy({ job: { target: A!, service: "other" }, nonce: id(2) }), (e: VeilTabError) => (assert.equal(e.code, "REQUEST_REJECTED"), true));
  s.close();
});

test("the buyer SDK understands every refusal of this agent", async () => {
  const refused = async (options: Parameters<typeof serve>[0], calls = 1) => {
    const s = await serve(options);
    let out: unknown[] = [];
    for (let i = 1; i <= calls; i++) {
      out = await s.buy({ job: A!, nonce: id(i) }).then(() => ["PAID"], code);
      await new Promise((r) => setTimeout(r, 50));
    }
    s.close();
    return out;
  };
  assert.deepEqual(await refused({ credit: id(0) }), ["PAYMENT_REQUIRED", 402, "no_tab", undefined]);
  assert.deepEqual(await refused({ covered: false }), ["PAYMENT_REQUIRED", 402, undefined, undefined]);
  assert.deepEqual(await refused({ covered: false }, 2), ["PAYMENT_REQUIRED", 402, "unchanged_since_refusal", undefined]);
  assert.deepEqual(await refused({ gas: 10n ** 15n }), ["SELLER_BUSY", 503, "low_gas", 3600]);
  assert.deepEqual(await refused({ gas: 41n * 10n ** 14n }, 5), ["SELLER_BUSY", 429, "busy", 600]);
  assert.deepEqual(await refused({}, 43), ["SELLER_BUSY", 429, "client_limit", 600]);
});
