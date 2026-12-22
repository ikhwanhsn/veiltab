import assert from "node:assert/strict";
import { test } from "node:test";
import { type EncryptedInput, PricePool } from "../src/veiltab/pricePool.js";

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

function setup(fail: (n: number) => boolean = () => false) {
  const made: bigint[] = [];
  let active = 0;
  const pool = new PricePool(async (price) => {
    assert.equal(++active, 1, "encryptions must not overlap");
    made.push(price);
    const n = made.length;
    await tick();
    active--;
    if (fail(n)) throw new Error("relayer down");
    return { handle: `0x${n}`, inputProof: "0x" } as EncryptedInput;
  });
  return { pool, made };
}

test("fills one ciphertext per price before the second", async () => {
  const { pool, made } = setup();
  await pool.fill([1n, 2n], Date.now() + 1000);
  assert.deepEqual(made, [1n, 2n, 1n, 2n]);
});

test("never hands out a ciphertext twice", async () => {
  const { pool } = setup();
  const filling = pool.fill([1n], Date.now() + 1000);
  const taken = await Promise.all(Array.from({ length: 6 }, () => pool.take(1n)));
  await filling;
  taken.push(await pool.take(1n), await pool.take(1n));
  assert.equal(new Set(taken.map((t) => t.handle)).size, 8);
});

test("a call that misses takes the ciphertext already in progress", async () => {
  const { pool, made } = setup();
  void pool.fill([1n], Date.now() + 1000);
  await tick(1);
  assert.equal(pool.has(1n), false);
  assert.equal((await pool.take(1n)).handle, "0x1");
  assert.equal(made.length <= 2, true);
});

test("a waiting call goes before background work and ignores the deadline", async () => {
  const { pool, made } = setup();
  void pool.fill([1n], Date.now() + 1000);
  await tick(1);
  await pool.take(2n);
  assert.deepEqual(made.slice(0, 2), [1n, 2n]);
  const late = setup();
  await late.pool.fill([1n], Date.now() - 1);
  assert.equal(late.made.length, 0);
  await late.pool.take(1n);
  assert.deepEqual(late.made, [1n]);
});

test("retries once, then fails the waiting call and recovers", async () => {
  const once = setup((n) => n === 1);
  assert.equal((await once.pool.take(1n)).handle, "0x2");
  const twice = setup((n) => n <= 2);
  await assert.rejects(twice.pool.take(1n), /relayer down/);
  assert.equal((await twice.pool.take(1n)).handle, "0x3");
});
