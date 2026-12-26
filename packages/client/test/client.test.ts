import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { VeilTabError, type VeilTabErrorCode } from "../src/index.js";
import type { Hex } from "viem";
import { AGENT, fakeWorld, TAB, TAB_CODE, TARGET } from "./fake.js";

const open: { close(): Promise<unknown> }[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((w) => w.close()));
});
async function setup(options?: Parameters<typeof fakeWorld>[0]) {
  const w = await fakeWorld(options);
  open.push(w);
  return { ...w, tab: w.veiltab.tab(await w.seller()) };
}
const fails = (code: VeilTabErrorCode, check: (e: VeilTabError) => void = () => {}) => (e: unknown) => {
  assert.ok(e instanceof VeilTabError, String(e));
  assert.equal(e.code, code, e.message);
  check(e);
  return true;
};
const fast = { retryDelayMs: 1 };

test("funds a tab, pays for a call and reads the result", async () => {
  const { world, tab } = await setup();
  await tab.fund({ deposit: "0.3" });
  assert.deepEqual(world.sent, ["mint", "shield", "setOperator", "deposit"]);
  const out = await tab.call<{ about: string }>(TARGET);
  assert.equal(out.result.about, TARGET);
  assert.equal(out.resumed, false);
  const state = await tab.state();
  assert.deepEqual([state.credit, state.spent, state.calls, state.lastChargeCovered], [250_000n, 50_000n, 1, true]);
  assert.deepEqual(world.events.filter((e) => e.type === "stage").map((e) => e.stage), ["encrypting", "charging", "decrypting"]);
});

test("shields more than it deposits, and nothing when the wallet holds enough", async () => {
  const { world, veiltab, tab } = await setup();
  await tab.fund({ deposit: "0.6" });
  assert.equal(await veiltab.balance(), 1_400_000n);
  world.sent.length = 0;
  await tab.fund({ deposit: "0.6" });
  assert.deepEqual(world.sent, ["deposit"]);
});

test("refuses a deposit the wallet cannot cover, before sending anything", async () => {
  const { world, tab } = await setup();
  await assert.rejects(tab.fund({ deposit: "1", shield: "0.5" }), fails("INSUFFICIENT_BALANCE"));
  assert.deepEqual(world.sent, []);
});

test("a refused call throws PAYMENT_REQUIRED and costs nothing", async () => {
  const { world, tab } = await setup();
  await assert.rejects(tab.call(TARGET), fails("PAYMENT_REQUIRED", (e) => assert.match(e.chargeTx!, /^0x/)));
  assert.equal(world.spent, 0n);
});

test("tops up after a 402 and tries again under a new requestId", async () => {
  const { world, tab } = await setup();
  await tab.call(TARGET, { topUp: { deposit: "0.1" } });
  assert.equal(new Set(world.requests).size, 2);
  assert.equal(world.spent, 50_000n);
  assert.equal(world.credit, 50_000n);
});

test("calls refused at the same time share one top-up", async () => {
  const { world, tab } = await setup();
  await Promise.all([1, 2, 3].map(() => tab.call(TARGET, { topUp: { deposit: "0.2" } })));
  assert.equal(world.sent.filter((s) => s === "deposit").length, 1);
  assert.equal(world.spent, 150_000n);
});

test("a lost answer is retried with the same request and charged once", async () => {
  const { world, tab } = await setup();
  await tab.fund({ deposit: "0.3" });
  world.faults.push({ answer: "drop", before: true }, { answer: "html" });
  const out = await tab.call(TARGET, fast);
  assert.equal(out.resumed, true);
  assert.equal(new Set(world.requests).size, 1);
  assert.equal(world.requests.length, 3);
  assert.equal(world.spent, 50_000n);
});

test("a call that keeps failing can be resumed later without paying again", async () => {
  const { world, tab } = await setup();
  await tab.fund({ deposit: "0.3" });
  world.faults.push({ answer: "drop", before: true }, { answer: "drop" }, { answer: "drop" });
  let request: VeilTabError["request"];
  await assert.rejects(tab.call(TARGET, fast), fails("CALL_FAILED", (e) => (request = e.request)));
  assert.equal((await tab.resume(request!)).resumed, true);
  assert.equal(world.spent, 50_000n);
});

test("4xx answers are not retried", async () => {
  const { world, tab } = await setup();
  world.faults.push({ answer: { status: 400, body: { error: "bad" } } });
  await assert.rejects(tab.call(TARGET, fast), fails("REQUEST_REJECTED"));
  world.faults.push({ answer: { status: 409, body: {} } });
  await assert.rejects(tab.call(TARGET, fast), fails("ALREADY_CHARGED"));
  assert.equal(world.requests.length, 2);
});

test("the budget stops deposits before any transaction", async () => {
  const { world, veiltab, tab } = await setup({ budget: "0.5" });
  await tab.fund({ deposit: "0.3" });
  world.sent.length = 0;
  await assert.rejects(tab.fund({ deposit: "0.3" }), fails("BUDGET_EXCEEDED"));
  assert.deepEqual(world.sent, []);
  assert.equal(await veiltab.budgetLeft(), 200_000n);
});

test("a seller that takes everything it can still stays within the budget", async () => {
  const { world, tab } = await setup({ budget: "0.5", price: 200_000n });
  await assert.rejects(async () => {
    for (;;) await tab.call(TARGET, { topUp: { deposit: "0.3" } });
  }, fails("BUDGET_EXCEEDED"));
  assert.equal(world.spent, 400_000n);
  assert.ok(world.spent + world.credit <= 500_000n);
});

test("no call is made when the tab already holds more than the budget", async () => {
  const { world, tab } = await setup({ budget: "0.1", credit: 300_000n });
  await assert.rejects(tab.call(TARGET), fails("BUDGET_EXCEEDED"));
  assert.equal(world.requests.length, 0);
});

test("closing a tab refunds it and frees the budget it held", async () => {
  const { world, veiltab, tab } = await setup({ budget: "0.5" });
  await tab.fund({ deposit: "0.5" });
  await tab.call(TARGET);
  await tab.close();
  assert.equal(world.credit, 0n);
  assert.equal(await veiltab.budgetLeft(), 450_000n);
});

test("finds a seller through the ERC-8004 registry", async () => {
  const { world, veiltab } = await setup();
  const entry = { name: "Test", services: [{ name: "A2A", endpoint: "https://seller.test/.well-known/agent-card.json" }] };
  world.tokenURI = `data:application/json;base64,${Buffer.from(JSON.stringify(entry)).toString("base64")}`;
  const seller = await veiltab.findSeller({ agentId: 7 });
  assert.deepEqual([seller.api, seller.tab, seller.agent, seller.agentId], ["https://seller.test/veiltab", TAB, AGENT, 7n]);
});

test("rejects a seller whose tab belongs to another agent, uses another token or is not on https", async () => {
  const { world, veiltab, seller } = await setup();
  world.agent = TARGET;
  await assert.rejects(seller(), fails("SELLER_INVALID"));
  world.agent = AGENT;
  world.token = TARGET;
  await assert.rejects(seller(), fails("SELLER_INVALID"));
  await assert.rejects(veiltab.findSeller({ url: "http://169.254.169.254" }), fails("SELLER_INVALID"));
});

test("a tab opened by address can be funded and closed but not called", async () => {
  const { veiltab } = await setup();
  const tab = veiltab.tab(TAB);
  await tab.fund({ deposit: "0.1" });
  await assert.rejects(tab.call(TARGET), fails("INVALID_ARGUMENT"));
  await tab.close();
});

const job = { token: TARGET, depth: 2 };

test("buys any job from a seller on the current protocol", async () => {
  const { tab } = await setup({ protocol: 2, credit: 300_000n });
  const out = await tab.call<{ about: string }>(job, { maxPrice: "0.05" });
  assert.equal(out.result.about, JSON.stringify({ depth: 2, token: TARGET }));
});

test("a price above the client's limit is not charged", async () => {
  const { world, tab } = await setup({ protocol: 2, credit: 300_000n });
  await assert.rejects(tab.call(job, { maxPrice: "0.049999" }), fails("PRICE_ABOVE_MAX", (e) => assert.equal(e.sellerCode, "price_above_max")));
  assert.equal(world.calls, 0);
});

test("a private quote is opened, checked and used as the highest price", async () => {
  const { world, tab } = await setup({ protocol: 2, credit: 300_000n });
  const quote = await tab.quote(job);
  assert.equal(quote.price, 50_000n);
  assert.equal((await tab.call(job, { quote, checkPrice: true })).paid, 50_000n);
  world.price = 60_000n;
  await assert.rejects(tab.call(job, { quote }), fails("PRICE_ABOVE_MAX"));
  await assert.rejects(tab.call(job, { quote, maxPrice: "0.01" }), fails("PRICE_ABOVE_MAX"));
});

test("a quote that the tab's agent did not sign is refused", async () => {
  const { world, tab } = await setup({ protocol: 2 });
  world.quoteSigner = (await import("viem/accounts")).privateKeyToAccount(`0x${"1".repeat(64)}`);
  await assert.rejects(tab.quote(job), fails("SELLER_INVALID"));
});

test("checkPrice exposes a seller that takes more than it agreed to, and keeps what it delivered", async () => {
  const { world, tab } = await setup({ protocol: 2, credit: 300_000n });
  world.dishonestPrice = 200_000n;
  await assert.rejects(tab.call(job, { maxPrice: "0.05", checkPrice: true }), fails("OVERCHARGED", (e) => assert.ok(e.result && e.chargeTx)));
});

test("a stored purchase is charged once however often it is sent", async () => {
  const { world, tab } = await setup({ protocol: 2, credit: 300_000n });
  const pending = JSON.parse(JSON.stringify(tab.prepare(job, { maxPrice: "0.05" })));
  assert.equal((await tab.resume(pending)).resumed, false);
  const again = await tab.resume(pending, { checkPrice: true });
  assert.deepEqual([again.resumed, again.paid], [true, undefined]);
  assert.equal(world.spent, 50_000n);
});

test("sellers on the first protocol take an address, and have no quotes or highest price", async () => {
  const { tab } = await setup({ credit: 300_000n });
  assert.equal((await tab.call<{ about: string }>({ target: TARGET })).result.about, TARGET);
  await assert.rejects(tab.call({ token: TARGET }), fails("INVALID_ARGUMENT"));
  await assert.rejects(tab.call(TARGET, { maxPrice: "1" }), fails("NO_QUOTES"));
  await assert.rejects(tab.quote(TARGET), fails("NO_QUOTES"));
});

test("finds sellers in the directory, skips expired listings and rejects a listing for another endpoint", async () => {
  const { world, veiltab } = await setup({ protocol: 2 });
  world.listing = { endpoint: "https://seller.test/veiltab", expiresAt: 2n ** 40n };
  assert.equal((await veiltab.listSellers()).length, 1);
  const seller = await veiltab.findSeller({ tab: TAB });
  assert.deepEqual([seller.protocol, seller.codeVerified, seller.agentId], ["veiltab/2", true, 7n]);
  world.listing.expiresAt = 5n;
  await assert.rejects(veiltab.findSeller({ tab: TAB }), fails("SELLER_INVALID"));
});

test("a named service is part of what the client signs", async () => {
  const { world, tab } = await setup({ credit: 300_000n });
  await tab.call({ target: TARGET, service: "token-risk" });
  assert.equal(world.spent, 50_000n);
  await assert.rejects(tab.call({ target: TARGET, service: "a\ntab: 0x0" }), fails("INVALID_ARGUMENT"));
});

test("refusals before any charge are told apart from failures", async () => {
  const { world, tab } = await setup({ credit: 300_000n });
  world.faults.push({ answer: { status: 402, body: { code: "no_tab" } } });
  await assert.rejects(tab.call(TARGET, fast), fails("PAYMENT_REQUIRED", (e) => assert.deepEqual([e.sellerCode, e.chargeTx], ["no_tab", undefined])));
  world.faults.push({ answer: { status: 429, body: { code: "client_limit", retryAfterSeconds: 60 } } });
  await assert.rejects(tab.call(TARGET, fast), fails("SELLER_BUSY", (e) => assert.equal(e.retryAfterSeconds, 60)));
  world.faults.push({ answer: { status: 503, body: { code: "low_gas", retryAfterSeconds: 600 } } });
  await assert.rejects(tab.call(TARGET, fast), fails("SELLER_BUSY"));
  assert.equal(world.requests.length, 3);
  world.faults.push({ answer: { status: 503, body: { code: "busy", retryAfterSeconds: 0.01 } } });
  await tab.call(TARGET, fast);
});

test("a deposit that was cancelled in the wallet is not reported as done", async () => {
  const { world, tab } = await setup();
  world.wallet = 300_000n;
  world.replaceNext = "cancelled";
  await assert.rejects(tab.fund({ deposit: "0.3" }), fails("TRANSACTION_FAILED", (e) => assert.match(e.message, /cancelled/)));
  assert.equal(world.credit, 0n);
});

test("a transaction that is not confirmed in time is not called failed", async () => {
  const { world, veiltab, tab } = await setup();
  world.wallet = 300_000n;
  world.operatorUntil = 2 ** 40;
  veiltab.publicClient.waitForTransactionReceipt = async () => {
    throw new Error("Timed out while waiting for transaction");
  };
  await assert.rejects(tab.fund({ deposit: "0.3" }), fails("TRANSACTION_FAILED", (e) => assert.match(e.message, /may still go through/)));
});

test("a refund that went through is reported as done when the check after it fails", async () => {
  const { veiltab, tab } = await setup({ budget: "0.5" });
  await tab.fund({ deposit: "0.3" });
  (veiltab.sdk.decryption as { decryptValues: unknown }).decryptValues = async () => {
    throw Object.assign(new Error("no"), { name: "SigningRejectedError" });
  };
  assert.match(await tab.close(), /^0x/);
});

test("a deposit that was never sent does not use up the budget", async () => {
  const { world, veiltab, tab } = await setup({ budget: "0.5" });
  world.wallet = 1_000_000n;
  world.operatorUntil = 2 ** 40;
  world.sendError = "insufficient funds for gas * price + value";
  await assert.rejects(tab.fund({ deposit: "0.3" }), fails("INSUFFICIENT_GAS"));
  assert.equal(await veiltab.budgetLeft(), 500_000n);
  world.sendError = "";
  await tab.fund({ deposit: "0.5" });
  assert.equal(await veiltab.budgetLeft(), 0n);
});

test("a contract that is not a VeilTab never gets to pull cUSDC, unless the caller asks for it", async () => {
  const { world, veiltab, seller } = await setup();
  world.wallet = 500_000n;
  world.code = `${TAB_CODE.slice(0, -2)}00` as Hex;
  const found = await seller();
  assert.equal(found.codeVerified, false);
  for (const tab of [veiltab.tab(found), veiltab.tab(TAB)]) await assert.rejects(tab.fund({ deposit: "0.3", shield: "1" }), fails("SELLER_INVALID"));
  assert.deepEqual(world.sent, []);
  await veiltab.tab(found).fund({ deposit: "0.3", allowUnknownContract: true });
  assert.deepEqual(world.sent, ["setOperator", "deposit"]);
});

test("a top-up refuses such a contract too", async () => {
  const { world, tab } = await setup();
  world.wallet = 500_000n;
  world.code = "0x6000";
  await assert.rejects(tab.call(TARGET, { ...fast, topUp: { deposit: "0.3" } }), fails("SELLER_INVALID"));
  assert.deepEqual(world.sent, []);
});

test("a real VeilTab is recognised whoever deployed it and whatever its agent, token and minimum period are", async () => {
  const { world, seller } = await setup();
  const word = (hex: string) => hex.padStart(64, "0");
  let code = TAB_CODE.slice(2);
  for (const at of [905, 944]) code = code.slice(0, at * 2) + word(AGENT.slice(2).toLowerCase()) + code.slice(at * 2 + 64);
  world.code = `0x${code}`;
  assert.equal((await seller()).codeVerified, true);
});
