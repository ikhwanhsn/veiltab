import assert from "node:assert/strict";
import { test } from "node:test";
import { PriceBatches } from "../src/veiltab/priceBatch.js";
import { type EncryptedInput, PricePool } from "../src/veiltab/pricePool.js";
import { VeilTabAgent } from "../src/veiltab/service.js";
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
