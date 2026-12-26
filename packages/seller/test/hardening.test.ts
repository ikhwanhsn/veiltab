import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { test } from "node:test";
import type { Address, Hex } from "viem";
import { Books } from "../src/books.js";
import { CUSDC, REGISTRY } from "../src/index.js";
import { CHAIN_ID } from "../src/protocol.js";
import { IDENTITY_REGISTRY } from "../src/registry.js";
import { quoteRequestMessage, replyKeyPair } from "../src/protocol.js";
import { Tab } from "../src/tab.js";
import { account, inTenMinutes, signCall, signQuote, startSeller, TAB } from "./fake.js";

/** Sends bytes as they are: fetch would tidy the path up before it reaches the server. */
const raw = (url: string, request: string) =>
  new Promise<string>((resolve, reject) => {
    const socket = connect(Number(new URL(url).port), "127.0.0.1", () => socket.write(request));
    let answer = "";
    socket.on("data", (chunk) => (answer += chunk));
    socket.on("end", () => resolve(answer));
    socket.on("error", reject);
    socket.setTimeout(2_000, () => socket.destroy(new Error(`no answer to: ${request.split("\r")[0]}`)));
  });

test("a request line that is not a path is refused instead of crashing the server", async (t) => {
  const s = await startSeller();
  t.after(s.close);
  const crashes: unknown[] = [];
  const onCrash = (e: unknown) => crashes.push(e);
  process.on("uncaughtException", onCrash);
  t.after(() => process.off("uncaughtException", onCrash));
  for (const target of ["//", "/\\\\", "http://[", "//x:99999/call"]) {
    const answer = await raw(s.url, `GET ${target} HTTP/1.1\r\nHost: seller\r\nConnection: close\r\n\r\n`);
    assert.match(answer, /^HTTP\/1\.1 400 /, target);
  }
  assert.deepEqual(crashes, []);
  assert.equal((await fetch(s.url)).status, 200);
});

test("requests sent at once cannot get more refused charges than requests sent one by one", async (t) => {
  const s = await startSeller();
  t.after(s.close);
  s.tab.delayMs = 30;
  const poor = s.client(1n);
  const answers = await Promise.all(Array.from({ length: 12 }, async (_, i) => s.post("/call", await signCall(poor, i))));
  assert.equal(s.tab.charges.size, 3);
  assert.deepEqual(answers.map((a) => a.body.code).sort(), [...Array(3).fill("not_covered"), ...Array(9).fill("too_many_refusals")].sort());
  assert.equal(s.runs.length, 0);
});

test("a client that can pay is served for every request it sends at once", async (t) => {
  const s = await startSeller();
  t.after(s.close);
  s.tab.delayMs = 30;
  const alice = s.client(1_000_000n);
  const answers = await Promise.all(Array.from({ length: 8 }, async (_, i) => s.post("/call", await signCall(alice, i))));
  assert.deepEqual(answers.map((a) => a.status), Array(8).fill(200));
  assert.equal(s.tab.charges.size, 8);
  assert.equal(s.tab.credit.get(alice.address), 600_000n);
});

test("fetching an old paid answer again does not wipe a client's refusals", async (t) => {
  const s = await startSeller({ results: { get: () => undefined, set: () => {} } });
  t.after(s.close);
  const eve = s.client(50_000n);
  const paid = await signCall(eve, "paid");
  assert.equal((await s.post("/call", paid)).status, 200);
  const codes: string[] = [];
  for (let i = 0; i < 8; i++) {
    codes.push((await s.post("/call", await signCall(eve, i))).body.code);
    assert.equal((await s.post("/call", paid)).body.resumed, true);
  }
  assert.equal(codes.filter((c) => c === "not_covered").length, 3);
  assert.equal(s.tab.charges.size, 4);
});

test("charges whose outcome cannot be read count against the limit like refused ones", async (t) => {
  const s = await startSeller();
  t.after(s.close);
  s.tab.decryptionDown = true;
  const alice = s.client(1_000_000n);
  const codes: string[] = [];
  for (let i = 0; i < 5; i++) codes.push((await s.post("/call", await signCall(alice, i))).body.code);
  assert.deepEqual(codes, ["charge_failed", "charge_failed", "charge_failed", "too_many_refusals", "too_many_refusals"]);
  assert.equal(s.tab.charges.size, 3);
});

test("a price request signed for another seller's tab is refused", async (t) => {
  const s = await startSeller();
  t.after(s.close);
  const alice = s.client();
  const other: Address = "0x241BfD19961B63D03395313EEE290e2f4324B700";
  const keys = await replyKeyPair();
  const terms = { client: alice.address, job: "job", replyKey: keys.publicKey, expires: inTenMinutes() };
  const signature = await alice.signMessage({ message: quoteRequestMessage({ ...terms, tab: other }) });
  const out = await s.post("/quote", { ...terms, signature, tab: other });
  assert.deepEqual([out.status, out.body.code], [401, "bad_signature"]);
  assert.equal((await s.post("/quote", { ...(await signQuote(alice, "job")).body, tab: "not an address" })).status, 200);
});

test("a quote with an impossible date is a bad quote, not an outage", async (t) => {
  const s = await startSeller();
  t.after(s.close);
  const alice = s.client();
  for (const expires of [8_640_000_000_001, Number.MAX_SAFE_INTEGER, -8_640_000_000_001]) {
    const out = await s.post("/call", await signCall(alice, 1, { quote: { price: "1", expires, signature: "0x00" } }));
    assert.deepEqual([out.status, out.body.code], [400, "bad_quote"], String(expires));
  }
  assert.equal(s.tab.charges.size, 0);
});

test("an outcome that did not decrypt to yes or no is an error, never 'nothing was deducted'", async () => {
  const ok: Hex = `0x${"11".repeat(32)}`;
  const tabWith = (clear: unknown) => Object.assign(Object.create(Tab.prototype) as Tab, { decrypt: async () => [clear] });
  assert.equal(await tabWith(true).wasCovered(ok), true);
  assert.equal(await tabWith(false).wasCovered(ok), false);
  for (const clear of [undefined, 1n, 0n, "true"]) await assert.rejects(tabWith(clear).wasCovered(ok), /did not decrypt/, String(clear));
});

test("revenue is not paid out to an address that would lock it", async () => {
  const agent = account();
  const token: Address = "0xbD875FBC6048461f703691793049Da082CeF9e78";
  const sent: unknown[][] = [];
  const tab = {
    address: TAB,
    agent,
    read: async (name: string) => (name === "token" ? token : undefined),
    send: async (_name: string, args: unknown[]) => (sent.push(args), { txHash: "0x01", logs: [] }),
  } as unknown as Tab;
  const books = new Books(tab, TAB);
  for (const to of [TAB, TAB.toLowerCase() as Address, token]) await assert.rejects(books.withdraw(to), /would be locked/, to);
  assert.deepEqual(sent, []);
  await books.withdraw();
  const other = account().address;
  await books.withdraw(other);
  assert.deepEqual(sent, [[agent.address], [other]]);
});

test("the addresses built into the package are the deployed ones", () => {
  const record = (file: string) => JSON.parse(readFileSync(new URL(`../../../shared/deployments/${file}`, import.meta.url), "utf8"));
  const [tab, registry] = [record("bsc-testnet.json"), record("bsc-testnet-registry.json")];
  assert.deepEqual([registry.registry, registry.token, registry.identities, registry.chainId], [REGISTRY, CUSDC, IDENTITY_REGISTRY, CHAIN_ID]);
  assert.deepEqual([tab.token, tab.chainId], [CUSDC, CHAIN_ID]);
});
