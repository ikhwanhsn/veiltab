import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultShield } from "../src/amount.js";
import { formatAmount, toUnits } from "../src/index.js";

test("amounts are decimal strings or base units, never plain numbers", () => {
  assert.equal(toUnits("0.3"), 300_000n);
  assert.equal(toUnits(300_000n), 300_000n);
  for (const bad of ["", "1e3", "-1", "0.1234567", "1,5", " 1"]) assert.throws(() => toUnits(bad), { code: "INVALID_ARGUMENT" });
  assert.throws(() => toUnits(1 as never), { code: "INVALID_ARGUMENT" });
  assert.throws(() => toUnits(2n ** 64n), { code: "INVALID_ARGUMENT" });
  assert.equal(formatAmount(1_500_000n), "1.5");
});

test("the default shielded amount is round and at least twice the deposit", () => {
  assert.deepEqual(["0.3", "0.5", "0.6", "1.1", "7"].map((d) => formatAmount(defaultShield(toUnits(d)))), ["1", "1", "2", "5", "20"]);
});
