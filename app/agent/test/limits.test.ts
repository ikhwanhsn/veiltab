import assert from "node:assert/strict";
import { test } from "node:test";
import { admit, gasLevel, Guard, LIMITS, visitorNetwork } from "../src/veiltab/limits.js";

const quiet = { chargesLeft: 1000, byClient: 0, direct: 0, trial: 0 };

test("a normal visitor and a normal client pass", () => {
  assert.equal(admit("trial", quiet), null);
  assert.equal(admit("direct", { ...quiet, byClient: 10, direct: 30 }), null);
});

test("one client cannot use the whole hour, and direct calls cannot use the demo's share", () => {
  assert.equal(admit("direct", { ...quiet, byClient: LIMITS.clientPerHour })?.code, "client_limit");
  assert.equal(admit("trial", { ...quiet, direct: 5000 }), null);
  assert.equal(admit("direct", { ...quiet, trial: 5000 }), null);
});

test("the demo keeps running on gas that is refused to other calls", () => {
  const low = { ...quiet, chargesLeft: 20 };
  assert.equal(admit("direct", low)?.code, "low_gas");
  assert.equal(admit("trial", low), null);
  assert.equal(admit("trial", { ...low, chargesLeft: 2 })?.code, "low_gas");
});

test("a flood slows down as gas falls instead of emptying the wallet", () => {
  let left = 300;
  for (let hour = 0; hour < 24; hour++) {
    let used = 0;
    while (admit("direct", { chargesLeft: left, byClient: 0, direct: used, trial: 0 }) === null) {
      used++;
      left--;
    }
  }
  assert.ok(left >= LIMITS.directReserve - 1, `${left} charges left`);
});

test("gas levels", () => {
  assert.deepEqual([1000, 100, 2].map(gasLevel), ["ok", "low", "empty"]);
});

test("visitors are told apart by address, and IPv6 by /64", () => {
  const from = (ip: string) => visitorNetwork({ headers: { "x-forwarded-for": ip }, socket: {} as never });
  assert.equal(from("203.0.113.7, 10.0.0.1"), "203.0.113.7");
  assert.equal(from("2001:db8:1:2:aaaa::1"), from("2001:db8:1:2:bbbb::9"));
  assert.notEqual(from("2001:db8:1:2::1"), from("2001:db8:1:3::1"));
});

test("one visitor gets a fixed number of demo calls, and another visitor is not affected", async () => {
  const guard = new Guard({ tab: "0x01" } as never);
  const from = (ip: string) => guard.visitor({ headers: { "x-forwarded-for": ip }, socket: {} } as never);
  for (let i = 0; i < LIMITS.trialPerVisitor; i++) assert.equal(await from("198.51.100.1"), null);
  const refusal = await from("198.51.100.1");
  assert.equal(refusal?.code, "visitor_limit");
  assert.ok(refusal!.retryAfter > 500 && refusal!.retryAfter <= 600);
  assert.equal(await from("198.51.100.2"), null);
});
