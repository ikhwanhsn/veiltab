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
  assert.equal(from("2001:db8::aaaa:0:0:1"), from("2001:db8::bbbb:0:0:9"));
  assert.equal(from("2001:db8::1"), from("2001:0DB8:0:0:1::"));
  assert.equal(from("::ffff:203.0.113.7"), "203.0.113.7");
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

test("a visitor who sends many demo calls at the same moment gets no more than one who waits", async () => {
  const guard = new Guard({ tab: "0x02" } as never);
  const out = await Promise.all(Array.from({ length: 30 }, () => guard.visitor({ headers: { "x-forwarded-for": "198.51.100.9" }, socket: {} } as never)));
  assert.equal(out.filter((r) => r === null).length, LIMITS.trialPerVisitor);
});

test("a charge that is not in the log yet still counts after the log was read again, and only once when it is", async () => {
  const [client, id] = ["0x55d398326f99059fF775485246999027B3197955", `0x${"01".repeat(32)}`] as const;
  let mined: unknown[] = [];
  const publicClient = { getBlockNumber: async () => 9_000n, getLogs: async () => mined, getBalance: async () => 10n ** 18n, getGasPrice: async () => 10n ** 8n };
  const guard = new Guard({ tab: "0x03", abi: [], account: { address: client }, publicClient } as never);
  assert.equal(await guard.reserve("direct", client, id, []), null);
  const later = async () => {
    Object.assign(guard, { log: null });
    await new Promise((r) => setTimeout(r, 5));
    return (await guard.usage(client, [])).byClient;
  };
  assert.equal(await later(), 1);
  mined = [{ blockNumber: 9_000n, args: { client, requestId: id } }];
  assert.equal(await later(), 1);
});
