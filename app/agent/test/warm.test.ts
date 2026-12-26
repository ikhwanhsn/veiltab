import assert from "node:assert/strict";
import { test } from "node:test";
import { PriceBatches } from "../src/veiltab/priceBatch.js";
import { type EncryptedInput, PricePool } from "../src/veiltab/pricePool.js";
import { knownPrices, VeilTabAgent } from "../src/veiltab/service.js";
import { remember } from "../src/veiltab/store.js";
import { TRIAL_PRICES } from "../src/veiltab/trial.js";

async function agent(name: string, shared: number) {
  const input = { handle: "0x1", inputProof: "0x" } as EncryptedInput;
  const runs: number[] = [];
  const batches = new PriceBatches(
    async (values) => {
      runs.push(values.length);
      return values.map(() => input);
    },
    () => TRIAL_PRICES,
  );
  const key = (price: bigint) => `${name}:${price}`;
  for (const price of TRIAL_PRICES) await remember(key(price), Array(shared).fill(input), 60);
  const a = Object.assign(Object.create(VeilTabAgent.prototype), { batches, pool: new PricePool((p) => batches.one(p)), sharedPrices: key, primed: null, ready: false }) as VeilTabAgent;
  return { a, runs };
}

test("a warm-up encrypts nothing while enough demo prices are ready", async () => {
  const { a, runs } = await agent("stocked", 4);
  await a.warm();
  await a.refill(Date.now());
  assert.deepEqual([a.ready, a.stocked, runs.length], [true, false, 0]);
});

test("a warm-up for a connected wallet makes this instance's own prices, once", async () => {
  const { a, runs } = await agent("wallet", 8);
  await a.warm();
  await a.warm(true);
  await a.warm(true);
  assert.deepEqual([a.stocked, runs.length], [true, 1]);
});

test("a warm-up makes new prices when demo prices run low", async () => {
  const { a, runs } = await agent("low", 3);
  await a.warm();
  assert.deepEqual([a.ready, runs.length], [true, 1]);
});

test("a shared demo price that was not needed is dropped, because another instance may use it too", async () => {
  const { a } = await agent("unused", 4);
  const price = TRIAL_PRICES[0]!;
  const client = "0x55d398326f99059fF775485246999027B3197955";
  Object.assign(a, { charging: new Map(), read: async () => client, findCharge: async () => ({ txHash: "0x1", okHandle: "0x2", block: 1n }), decryption: { read: async () => true }, refill: async () => {} });
  assert.equal((await a.charge(client, `0x${"01".repeat(32)}`, () => {}, price)).resumed, true);
  assert.equal(a.priceReady(price), false);
});

test("a broken price book is reported without quoting it", () => {
  for (const book of ['{"default":"50000","0xabc":"31337"', '{"default":"0.31337"}']) {
    process.env.VEILTAB_PRICEBOOK_JSON = book;
    try {
      assert.throws(knownPrices, (e: Error) => /price book/.test(e.message) && !e.message.includes("31337"));
    } finally {
      delete process.env.VEILTAB_PRICEBOOK_JSON;
    }
  }
});
