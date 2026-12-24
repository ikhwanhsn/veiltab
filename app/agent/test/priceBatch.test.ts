import assert from "node:assert/strict";
import { test } from "node:test";
import { BATCH, layout, PriceBatches } from "../src/veiltab/priceBatch.js";
import { type EncryptedInput, PricePool } from "../src/veiltab/pricePool.js";

function setup(prices: bigint[]) {
  const runs: bigint[][] = [];
  const priceOf = new Map<string, bigint>();
  const batches = new PriceBatches(
    async (values) => {
      runs.push(values);
      await new Promise((r) => setTimeout(r, 5));
      return values.map((value, i) => {
        const handle = `0x${runs.length}-${i}` as const;
        priceOf.set(handle, value);
        return { handle, inputProof: "0x" } as EncryptedInput;
      });
    },
    () => prices,
  );
  return { runs, priceOf, batches, pool: new PricePool((p) => batches.one(p)) };
}

test("twenty calls at once need one encryption, and each gets its own ciphertext of the right price", async () => {
  const { runs, priceOf, pool } = setup([5n, 3n]);
  const asked = Array.from({ length: 20 }, (_, i) => (i % 2 ? 3n : 5n));
  const got = await Promise.all(asked.map((p) => pool.take(p)));
  assert.equal(runs.length, 1);
  assert.equal(new Set(got.map((g) => g.handle)).size, 20);
  assert.deepEqual(got.map((g) => priceOf.get(g.handle)), asked);
});

test("every batch has the same size and room for each price, however many there are", () => {
  for (const known of [[5n], [5n, 3n], Array.from({ length: 9 }, (_, i) => BigInt(i + 1)), Array.from({ length: 50 }, (_, i) => BigInt(i + 1))]) {
    const values = layout(77n, known);
    assert.equal(values.length, BATCH);
    assert.ok(values.includes(77n));
    if (known.length < BATCH) assert.ok(known.every((p) => values.includes(p)));
  }
});

test("a place in the batch says nothing about the price", () => {
  const cheap = Array.from({ length: BATCH }, () => 0);
  const rounds = 4_000;
  for (let i = 0; i < rounds; i++) layout(5n, [5n, 3n]).forEach((p, at) => p === 3n && cheap[at]!++);
  for (const n of cheap) assert.ok(Math.abs(n / rounds - 0.5) < 0.05, `a place holds the cheap price ${n} times in ${rounds}`);
});

test("what is given away is not used here", async () => {
  const { batches } = setup([5n, 3n]);
  const first = await batches.one(5n);
  const given = batches.spare(5n, 8, 4);
  assert.equal(given.length, 8);
  const rest = await Promise.all(Array.from({ length: batches.left(5n) }, () => batches.one(5n)));
  assert.equal(new Set([first, ...given, ...rest].map((e) => e.handle)).size, 16);
  assert.equal(batches.spare(5n, 8, 4).length, 0);
});
