import assert from "node:assert/strict";
import { test } from "node:test";
import type { Hex } from "viem";
import { Decryption, NotDecryptedError } from "../src/veiltab/decryption.js";

let n = 0;
/** Zama as this agent sees it: `lost` values never get an answer. The server instances of one test share a cache key. */
function zama() {
  const key = `test-delay:${n++}`;
  const net = { lost: new Set<Hex>(), asked: [] as Hex[] };
  const answer = async (handle: Hex, signal: AbortSignal) => {
    net.asked.push(handle);
    if (net.lost.has(handle)) await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
    return true;
  };
  return { net, instance: () => new Decryption(answer, async () => "0x5a", key, 60, 40) };
}

test("a value without an answer gives up in time, and every instance learns of the delay", async () => {
  const { net, instance } = zama();
  net.lost.add("0x01");
  const started = Date.now();
  await assert.rejects(instance().read("0x01"), NotDecryptedError);
  assert.ok(Date.now() - started < 1_000);
  assert.ok(await instance().delayedSince());
});

test("the delay ends when the value that showed it can be read, not when an older one can", async () => {
  const { net, instance } = zama();
  net.lost.add("0x01");
  const a = instance();
  await assert.rejects(a.read("0x01"));
  await a.recheck();
  assert.equal(await a.read("0x02"), true);
  assert.ok(await a.delayedSince());
  net.lost.clear();
  net.asked.length = 0;
  await instance().recheck();
  assert.deepEqual(net.asked, ["0x01"]);
  assert.equal(await a.delayedSince(), null);
});

test("a call that had little time left does not report a delay", async () => {
  const { net, instance } = zama();
  net.lost.add("0x01");
  const a = instance();
  await assert.rejects(a.read("0x01", Date.now() + 5), NotDecryptedError);
  assert.equal(await a.delayedSince(), null);
});

test("a new instance checks once whether decryption works, then no more", async () => {
  const { net, instance } = zama();
  const a = instance();
  await Promise.all([a.recheck(), a.recheck()]);
  await a.recheck();
  assert.deepEqual(net.asked, ["0x5a"]);
});

test("an answer without a value is not taken for a no", async () => {
  const answers = [undefined, true];
  assert.equal(await new Decryption(async () => answers.shift(), async () => "0x5a", "test-delay:empty", 3_000, 2_000).read("0x01"), true);
});
