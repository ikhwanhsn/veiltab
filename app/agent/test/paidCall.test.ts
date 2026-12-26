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
import { LIMITS } from "../src/veiltab/limits.js";
import { Trial } from "../src/veiltab/trial.js";
import { chargeId, OutcomePendingError, requestMessage, type VeilTabAgent } from "../src/veiltab/service.js";

const tab: Address = "0x00000000000000000000000000000000000000aA";
const [A, B]: Address[] = ["0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82", "0x55d398326f99059fF775485246999027B3197955"];

/** The routes in front of an agent whose contract is a map from charged id to client. */
async function serve({ covered = true, credit = numberToHex(1, { size: 32 }) as Hex, gas = 10n ** 18n, block = 100_000n, work = async (_c: unknown, _s: unknown, target: Address): Promise<object> => ({ target }) } = {}) {
  const chain = { block, credit, outage: false, delayedSince: null as number | null, charged: new Map<Hex, { client: Address; block: bigint }>() };
  const wallet = privateKeyToAccount(generatePrivateKey());
  const agent = {
    tab,
    abi: [],
    account: wallet,
    ready: true,
    refill: async () => {},
    warm: async () => {},
    decryption: { delayedSince: async () => chain.delayedSince, recheck: () => (chain.outage ? new Promise<void>(() => {}) : Promise.resolve()) },
    priceReady: () => true,
    read: async (fn: string, [arg]: [Hex]) => (fn === "chargedRequest" ? (chain.charged.get(arg)?.client ?? zeroAddress) : chain.credit),
    charge: async (client: Address, id: Hex) => {
      const resumed = chain.charged.has(id);
      if (!resumed) chain.charged.set(id, { client, block: chain.block });
      if (chain.outage) throw new OutcomePendingError(id);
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
  const app = express().use("/veiltab", veilTabRouter({ createAgent: () => agent as unknown as VeilTabAgent, work }));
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
  return { chain, agent: agent as unknown as VeilTabAgent, api: seller.api, call, buy, close: () => server.close() };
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
  s.chain.block += 200_000n;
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

test("the buyer SDK pays, picks a service, and finishes a call again for a day", async () => {
  const s = await serve();
  const request = { job: { target: A!, service: "preflight" }, nonce: id(1) };
  assert.equal((await s.buy(request)).resumed, false);
  const again = await s.buy(request);
  assert.deepEqual([again.resumed, again.result.target, s.chain.charged.size], [true, A, 1]);
  s.chain.block += 200_000n;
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

test("a call charged during a decryption outage is finished later by the same request, without a second charge", async () => {
  const s = await serve();
  s.chain.outage = true;
  const first = await s.call(id(1), A!);
  assert.deepEqual([first.status, first.body.code, first.body.requestId, first.body.result], [503, "decryption_pending", id(1), undefined]);
  assert.equal((await s.call(id(1), A!)).body.code, "decryption_pending");
  s.chain.outage = false;
  s.chain.block += 60_000n;
  const later = await s.call(id(1), A!);
  assert.deepEqual([later.status, later.body.resumed, later.body.result.target, s.chain.charged.size], [200, true, A, 1]);
  s.close();
});

test("while decryption is delayed no new call is charged, but a charged one can still be finished", async () => {
  const s = await serve();
  await s.call(id(1), A!);
  s.chain.delayedSince = Date.now();
  const refused = await s.call(id(2), A!);
  assert.deepEqual([refused.status, refused.body.code, s.chain.charged.size], [503, "decryption_delayed", 1]);
  assert.equal((await s.call(id(1), A!)).status, 200);
  await assert.rejects(s.buy({ job: A!, nonce: id(3) }), (e: VeilTabError) => (assert.deepEqual(code(e), ["SELLER_BUSY", 503, "decryption_delayed", 300]), true));
  s.close();
});

test("the buyer SDK hands back a charged call that is waiting for its outcome, ready to resume", async () => {
  const s = await serve();
  s.chain.outage = true;
  const request = { job: A!, nonce: id(1) };
  await assert.rejects(s.buy(request), (e: VeilTabError) => (assert.deepEqual([...code(e), Boolean(e.chargeTx), e.request?.nonce], ["SELLER_BUSY", 503, "decryption_pending", 60, true, id(1)]), true));
  s.chain.outage = false;
  assert.equal((await s.buy(request)).resumed, true);
  assert.equal(s.chain.charged.size, 1);
  s.close();
});

test("an unfinished demo call is finished by its requestId, and an unknown one starts nothing", async () => {
  const s = await serve();
  const demo = (await new Trial(s.agent).addresses())[1]!;
  const charge = chargeId({ client: demo, requestId: id(7), target: A!, service: "preflight" });
  s.chain.charged.set(charge, { client: demo, block: s.chain.block });
  s.chain.delayedSince = Date.now();
  const finish = async (requestId: Hex) => {
    const res = await fetch(s.api + "/trial", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ target: A, requestId }) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  s.chain.outage = true;
  const waiting = await finish(id(7));
  assert.deepEqual([waiting.body.code, waiting.body.requestId], ["decryption_pending", id(7)]);
  s.chain.outage = false;
  const done = await finish(id(7));
  assert.deepEqual([done.status, done.body.chargeTx, done.body.resumed, done.body.result.target], [200, charge, true, A]);
  assert.equal((await finish(id(8))).status, 404);
  assert.equal(s.chain.charged.size, 1);
  s.close();
});

test("a warm-up does not wait for decryption", async () => {
  const s = await serve();
  s.chain.outage = true;
  assert.equal(((await (await fetch(s.api + "/warm")).json()) as { warm: boolean }).warm, true);
  s.close();
});

test("calls that arrive together cannot pass the limit together", async () => {
  const s = await serve();
  const out = await Promise.all(Array.from({ length: 60 }, (_, i) => s.call(id(i + 1), A!)));
  assert.equal(s.chain.charged.size, LIMITS.clientPerHour);
  assert.equal(out.filter((r) => r.body.code === "client_limit").length, 60 - LIMITS.clientPerHour);
  s.close();
});

test("one charged request cannot be sent again without end, and it stays finishable", async () => {
  const s = await serve();
  const codes: unknown[] = [];
  for (let i = 0; i < LIMITS.repeatsPerCharge + 2; i++) codes.push((await s.call(id(1), A!)).body.code);
  assert.deepEqual([codes.at(-2), codes.at(-1), s.chain.charged.size], [undefined, "too_many_retries", 1]);
  const request = { job: { target: A! }, nonce: id(1) };
  await assert.rejects(s.buy(request), (e: VeilTabError) => (assert.deepEqual([e.code, e.request?.nonce], ["SELLER_BUSY", id(1)]), true));
  s.close();
});

test("when the work fails after the charge, the answer says the tab was charged and how to get the result", async () => {
  let broken = true;
  const s = await serve({ work: async (_c, _s, target) => (broken ? Promise.reject(new Error("https://rpc.example/KEY is down")) : { target }) });
  const first = await s.call(id(1), A!);
  assert.deepEqual([first.status, first.body.code, Boolean(first.body.chargeTx)], [500, "work_failed", true]);
  assert.ok(!JSON.stringify(first.body).includes("KEY"));
  broken = false;
  const again = await s.call(id(1), A!);
  assert.deepEqual([again.status, again.body.resumed, s.chain.charged.size], [200, true, 1]);
  s.close();
});

test("odd input gets a short JSON answer, never a page or a stack trace", async () => {
  const s = await serve();
  const post = async (path: string, body: string) => {
    const res = await fetch(s.api + path, { method: "POST", headers: { "content-type": "application/json" }, body });
    return [res.status, Object.keys((await res.json()) as object).join()];
  };
  assert.deepEqual(await post("/call", "{bad"), [400, "error"]);
  assert.deepEqual(await post("/call", JSON.stringify({ target: "x".repeat(200_000) })), [413, "error"]);
  assert.deepEqual(await post("/call", JSON.stringify({ client: [A!.toLowerCase()], target: A, requestId: id(1), signature: "0x" })), [400, "error"]);
  assert.deepEqual(await post("/trial", JSON.stringify({ target: [A!.toLowerCase()] })), [400, "error"]);
  assert.equal(s.chain.charged.size, 0);
  s.close();
  const down = express().use("/veiltab", veilTabRouter({ createAgent: () => assert.fail("secret detail") })).listen(0);
  const res = await fetch(`http://127.0.0.1:${(down.address() as AddressInfo).port}/veiltab/call`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client: A, target: A, requestId: id(1), signature: "0x" }) });
  assert.deepEqual([res.status, await res.json()], [503, { error: "agent unavailable" }]);
  down.close();
});

test("a page on another site can call the agent, but not its admin routes", async () => {
  const s = await serve();
  const preflight = await fetch(s.api + "/call", { method: "OPTIONS" });
  assert.deepEqual([preflight.status, preflight.headers.get("access-control-allow-origin")], [204, "*"]);
  assert.equal((await fetch(s.api)).headers.get("access-control-allow-origin"), "*");
  assert.equal((await fetch(s.api + "/admin/auditor", { method: "OPTIONS" })).headers.get("access-control-allow-origin"), null);
  s.close();
});
