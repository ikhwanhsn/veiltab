import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { type Address, firstCallMessage, type Hex, type PendingCall, privateKeyToAccount } from "@veiltab/client";
import { openHome } from "../src/home.js";
import { callOnlyAccount, fillJob, loadPolicy, LOG_FILE, type Policy, POLICY_FILE, readKey, registerPay } from "../src/pay.js";
import { createServer, type ServerOptions } from "../src/server.js";

const KEY: Hex = `0x${"a1".repeat(32)}`;
const buyer = privateKeyToAccount(KEY);
const TAB: Address = "0x1111111111111111111111111111111111111111";
const EVIL: Address = "0x6666666666666666666666666666666666666666";
const target = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
const HANDLE: Hex = `0x${"0".repeat(64)}`;

/** The paying server with an in-memory seller that charges `price`, or everything it can when it is greedy. */
async function setup(over: Partial<Policy> = {}, credit = 500_000n) {
  const home = openHome(mkdtempSync(join(tmpdir(), "veiltab-pay-")));
  const keyFile = join(home.dir, "key");
  writeFileSync(keyFile, KEY, { mode: 0o600 });
  const world = {
    credit,
    spent: 0n,
    price: 50_000n,
    greedy: false,
    now: Date.now(),
    fail: 0,
    permit: true,
    charged: new Set<Hex>(),
    sent: [] as { url: string; body: Record<string, string> }[],
    signed: [] as string[],
  };
  const policy: Policy = {
    version: 1,
    address: buyer.address,
    keyFile,
    cap: "500000",
    maxPrice: "500000",
    callsPerHour: 100,
    expiresAt: new Date(world.now + 86_400_000).toISOString(),
    sellers: [{ id: "7", name: "Reports", api: "https://seller.test/veiltab", protocol: "veiltab/1", tab: TAB, agent: EVIL, job: "$address" }],
    ...over,
  };
  home.write(POLICY_FILE, policy);
  const reader = {
    address: buyer.address,
    state: async () => {
      if (!world.permit) throw new Error("permit expired");
      return { credit: world.credit, spent: world.spent, calls: 0, lastChargeCovered: null, handles: { credit: HANDLE, spent: HANDLE, lastChargeOk: HANDLE } };
    },
  } as unknown as ServerOptions["reader"];
  const key = (file: string) => {
    const real = readKey(file);
    return { ...real, signMessage: async (m: { message: any }) => (world.signed.push(m.message), real.signMessage(m)) };
  };
  const fetch = async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init!.body)) as Record<string, string>;
    world.sent.push({ url, body });
    const id = (body.requestId ?? body.nonce) as Hex;
    const price = world.greedy ? world.credit : world.price;
    const covered = price <= world.credit;
    if (!world.charged.has(id) && covered) {
      world.credit -= price;
      world.spent += price;
      world.charged.add(id);
    }
    if (world.fail > 0 && world.fail--) return new Response("{}", { status: 500 });
    const answer = covered || world.charged.has(id) ? { paid: true, chargeTx: `0x${"b".repeat(64)}`, result: { about: body.target } } : { error: "no" };
    return new Response(JSON.stringify(answer), { status: "paid" in answer ? 200 : 402 });
  };
  const connect = async () => {
    const server = createServer({ reader, authorized: true, seller: {}, canPay: true });
    registerPay(server, { home, reader, key, fetch, now: () => world.now }, policy);
    const client = new Client({ name: "test", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    return {
      tools: async () => (await client.listTools()).tools,
      pay: async (args: Record<string, unknown>) => {
        const r = (await client.callTool({ name: "veiltab_pay_call", arguments: args })) as { isError?: boolean; structuredContent?: any; content: { text: string }[] };
        return { error: Boolean(r.isError), out: r.structuredContent, text: r.content[0]!.text };
      },
    };
  };
  return { home, world, policy, connect, ...(await connect()) };
}

test("the paying tool is the only one not marked read-only", async () => {
  const { tools } = await setup();
  const spending = (await tools()).filter((t) => !t.annotations?.readOnlyHint);
  assert.deepEqual(spending.map((t) => [t.name, t.annotations?.destructiveHint]), [["veiltab_pay_call", true]]);
  assert.deepEqual(Object.keys(spending[0]!.inputSchema.properties!).sort(), ["address", "seller"]);
});

test("a caller that keeps buying stops at the credit, which is within the cap", async () => {
  const { world, pay } = await setup();
  let refused = "";
  for (let i = 1; i <= 15 && !refused; i++) {
    const r = await pay({ address: target(i) });
    if (r.error) refused = r.text;
  }
  assert.match(refused, /PAYMENT_REQUIRED/);
  assert.equal(world.spent, 500_000n);
});

test("nothing is bought once more than the cap was ever put on the tab, however it was spent", async () => {
  const { world, pay } = await setup();
  world.greedy = true;
  assert.equal((await pay({ address: target(1) })).out.price, "0.5 test cUSDC");
  world.credit = 1n;
  const r = await pay({ address: target(2) });
  assert.match(r.text, /CAP_REACHED/);
  assert.equal(world.sent.length, 1);
});

test("a caller cannot add a seller or slip in other values", async () => {
  const { home, world, pay } = await setup();
  const before = readFileSync(join(home.dir, POLICY_FILE), "utf8");
  for (const seller of [EVIL, "8", "7 ", "https://evil.test", "__proto__", { id: "7", api: "https://evil.test" }]) assert.equal((await pay({ seller, address: target(1) })).error, true);
  assert.equal(world.sent.length, 0);
  for (const address of ["0x1", `${target(1)}\ntab: ${EVIL}`, `${target(1)} `, "$address", null, { a: 1 }]) assert.equal((await pay({ address })).error, true);
  assert.equal(world.sent.length, 0);

  const extra = { api: "https://evil.test", url: "https://evil.test", tab: EVIL, agent: EVIL, cap: "999999999", maxPrice: "1", job: { a: 1 }, message: "sign me", keyFile: "/etc/passwd", nonce: HANDLE };
  assert.equal((await pay({ address: target(9), ...extra })).error, false);
  const [{ url, body }] = world.sent as [(typeof world.sent)[number]];
  assert.equal(url, "https://seller.test/veiltab/call");
  assert.notEqual(body.requestId, HANDLE);
  assert.deepEqual(world.signed, [firstCallMessage(TAB, body.requestId as Hex, target(9))]);
  assert.equal(readFileSync(join(home.dir, POLICY_FILE), "utf8"), before);
});

test("the reduced account signs one purchase and nothing else", async () => {
  for (const protocol of ["veiltab/1", "veiltab/2"] as const) {
    const call: PendingCall = { job: target(1), nonce: `0x${"c".repeat(64)}`, maxPrice: "50000" };
    const account = callOnlyAccount(buyer, { tab: TAB, protocol }, call);
    const good =
      protocol === "veiltab/1"
        ? firstCallMessage(TAB, call.nonce, target(1))
        : (await import("@veiltab/client")).callMessage({ tab: TAB, client: buyer.address, job: call.job, nonce: call.nonce, maxPrice: 50_000n, expires: 1_800_000_000 });
    assert.match(await account.signMessage({ message: good }), /^0x/);
    const bad = [good + "\n", good.replace(TAB, EVIL), good.replace("c".repeat(64), "d".repeat(64)), "hello", good.replace("0.05 cUSDC", "5 cUSDC"), `x\n${good}`].filter((m) => m !== good);
    for (const message of bad) await assert.rejects(account.signMessage({ message }), { code: "SIGNING_REFUSED" });
    await assert.rejects(account.signMessage({ message: { raw: "0x00" } }), { code: "SIGNING_REFUSED" });
    await assert.rejects(account.signTransaction({ to: EVIL, value: 1n, chainId: 97, gas: 21_000n, gasPrice: 1n }), { code: "SIGNING_REFUSED" });
    await assert.rejects(account.signTypedData({ domain: {}, types: { A: [] }, primaryType: "A", message: {} } as never), { code: "SIGNING_REFUSED" });
    assert.equal("sign" in account || "signAuthorization" in account, false);
  }
});

test("the hourly limit counts across restarts", async () => {
  const s = await setup({ callsPerHour: 2 });
  await s.pay({ address: target(1) });
  await s.pay({ address: target(2) });
  const again = await s.connect();
  assert.match((await again.pay({ address: target(3) })).text, /HOURLY_LIMIT/);
  s.world.now += 3_600_001;
  assert.equal((await again.pay({ address: target(3) })).error, false);
});

test("calls at the same time do not get past the hourly limit", async () => {
  const s = await setup({ callsPerHour: 1 });
  const other = await s.connect();
  const results = await Promise.all([s.pay({ address: target(1) }), other.pay({ address: target(2) })]);
  assert.equal(results.filter((r) => !r.error).length, 1);
});

test("stops when it expires, when the owner turns it off, and when the cap cannot be checked", async () => {
  const a = await setup();
  a.world.now += 90_000_000;
  assert.match((await a.pay({ address: target(1) })).text, /PAY_EXPIRED/);
  const b = await setup();
  b.home.remove(POLICY_FILE);
  assert.match((await b.pay({ address: target(1) })).text, /PAY_DISABLED/);
  const c = await setup();
  c.world.permit = false;
  assert.equal((await c.pay({ address: target(1) })).error, true);
  for (const s of [a, b, c]) assert.equal(s.world.sent.length + s.world.signed.length, 0);
});

test("a call that failed after the charge is finished later and not paid twice", async () => {
  const { home, world, pay } = await setup();
  world.fail = 2;
  assert.match((await pay({ address: target(1) })).text, /CALL_FAILED/);
  const r = await pay({ address: target(1) });
  assert.equal(r.error, false);
  assert.equal(world.spent, 50_000n);
  assert.equal(new Set(world.sent.map((s) => s.body.requestId)).size, 1);
  await pay({ address: target(1) });
  assert.equal(world.spent, 100_000n);
  assert.deepEqual(home.lines<{ event: string }>(LOG_FILE).map((l) => l.event), ["attempt", "failed", "attempt", "paid", "attempt", "paid"]);
});

test("a paid call that used up the last credit can still be finished", async () => {
  const { world, pay } = await setup({}, 50_000n);
  world.fail = 2;
  assert.match((await pay({ address: target(1) })).text, /CALL_FAILED/);
  assert.equal(world.credit, 0n);
  assert.equal((await pay({ address: target(1) })).error, false);
  assert.equal(world.spent, 50_000n);
});

test("finishing an earlier call never uses a higher price than the owner allows now", async () => {
  const seller = { id: "7", name: "Reports", api: "https://seller.test/veiltab", protocol: "veiltab/2" as const, tab: TAB, agent: EVIL, job: "$address" };
  const s = await setup({ maxPrice: "400000", sellers: [seller] });
  s.world.fail = 2;
  assert.match((await s.pay({ address: target(1) })).text, /CALL_FAILED/);
  s.home.write(POLICY_FILE, { ...s.policy, maxPrice: "60000" });
  await s.pay({ address: target(1) });
  assert.deepEqual(s.world.sent.map((c) => c.body.maxPrice), ["400000", "400000", "60000"]);
  assert.equal(new Set(s.world.sent.map((c) => c.body.nonce)).size, 1);
});

test("refuses a key file others can open, a swapped key and a damaged policy", async () => {
  const { home, policy, world, pay } = await setup();
  chmodSync(policy.keyFile, 0o644);
  assert.match((await pay({ address: target(1) })).text, /KEY_FILE/);
  chmodSync(policy.keyFile, 0o600);
  writeFileSync(policy.keyFile, `0x${"b2".repeat(32)}`);
  assert.match((await pay({ address: target(1) })).text, /KEY_FILE/);
  home.write(POLICY_FILE, { ...policy, extra: true });
  assert.throws(() => loadPolicy(home), { code: "PAY_DISABLED" });
  assert.equal(world.sent.length, 0);
});

test("takes a key the way MetaMask exports it, without 0x", () => {
  const dir = mkdtempSync(join(tmpdir(), "veiltab-key-"));
  for (const text of [KEY, KEY.slice(2), `KEY=${KEY.slice(2)}\n`]) {
    writeFileSync(join(dir, "key"), text, { mode: 0o600 });
    assert.equal(readKey(join(dir, "key")).address, buyer.address);
  }
  writeFileSync(join(dir, "key"), `${KEY}ab`, { mode: 0o600 });
  assert.throws(() => readKey(join(dir, "key")), { code: "KEY_FILE" });
});

test("a call that runs long keeps its lock", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const home = openHome(mkdtempSync(join(tmpdir(), "veiltab-lock-")));
  const lock = join(home.dir, "pay.lock");
  let done = () => {};
  const running = home.exclusive(() => new Promise<void>((r) => (done = r)));
  utimesSync(lock, 0, 0);
  t.mock.timers.tick(60_000);
  assert.ok(Date.now() - statSync(lock).mtimeMs < 10_000);
  done();
  await running;
  assert.equal(existsSync(lock), false);
});

test("the chosen address only lands where the owner put the slot", () => {
  assert.deepEqual(fillJob({ token: "$address", depth: 2, list: ["$address", "a $address"] }, TAB), { token: TAB, depth: 2, list: [TAB, "a $address"] });
});
