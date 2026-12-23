import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { type Abi, toEventSelector, toFunctionSelector } from "viem";
import { registryAbi, veilTabAbi } from "../src/abi.js";
import { accountFromKey, callMessage, canonicalJson, jobHash, requestIdOf } from "../src/protocol.js";
import { checkEndpoint } from "../src/registry.js";
import { account, TAB } from "./fake.js";

test("a job hashes the same whatever the key order and after a trip through JSON", () => {
  const job = { b: [1, { d: null, c: "é\u2028" }], a: -0, skip: undefined } as never;
  assert.equal(canonicalJson(job), '{"a":0,"b":[1,{"c":"é\u2028","d":null}]}');
  assert.equal(jobHash(job), jobHash(JSON.parse(JSON.stringify(job))));
  assert.notEqual(jobHash("1"), jobHash(1));
});

test("the signed text names the chain, the tab, the job, the highest price and the expiry", () => {
  const terms = { tab: TAB, client: TAB, job: { q: 1 }, nonce: `0x${"ab".repeat(32)}`, maxPrice: 50_000n, expires: 1_800_000_000 } as const;
  assert.equal(
    callMessage(terms),
    `VeilTab paid call\nChain: 97\nTab: ${TAB}\nJob: ${jobHash({ q: 1 })}\nNonce: 0x${"ab".repeat(32)}\nHighest price: 0.05 cUSDC (50000 units)\nValid until: 2027-01-15T08:00:00.000Z`,
  );
  assert.match(callMessage({ ...terms, maxPrice: undefined }), /Highest price: any/);
});

test("a request id depends on the tab, the client, the nonce and the job", () => {
  const base = { tab: TAB, client: account().address, nonce: `0x${"01".repeat(32)}`, job: 1 } as const;
  const ids = [base, { ...base, tab: base.client }, { ...base, client: TAB }, { ...base, nonce: `0x${"02".repeat(32)}` } as const, { ...base, job: 2 }].map(requestIdOf);
  assert.equal(new Set(ids).size, 5);
});

test("the bundled ABIs match the contracts", () => {
  const selectors = (abi: Abi) => abi.flatMap((x) => (x.type === "function" ? [toFunctionSelector(x)] : x.type === "event" ? [toEventSelector(x)] : [])).sort();
  for (const [abi, file] of [
    [veilTabAbi, "veiltab-artifact.json"],
    [registryAbi, "veiltab-registry-artifact.json"],
  ] as const)
    assert.deepEqual(selectors(abi as Abi), selectors(JSON.parse(readFileSync(new URL(`../../../shared/${file}`, import.meta.url), "utf8")).abi));
});

test("an endpoint is confirmed only if it names the listed tab and agent", async (t) => {
  let answer: unknown = {};
  let status = 200;
  const server = createServer((_req, res) => void res.writeHead(status).end(JSON.stringify(answer))).listen(0);
  await new Promise((r) => server.once("listening", r));
  t.after(() => server.close());
  const agent = account().address;
  const listing = { tab: TAB, agent, endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  const state = async () => (await checkEndpoint(listing)).state;
  answer = { tab: TAB.toLowerCase(), agent };
  assert.equal(await state(), "confirmed");
  for (answer of [{ tab: agent, agent }, { tab: TAB, agent: TAB }, {}, null, "hi", { tab: "x", agent }]) assert.equal(await state(), "mismatch", JSON.stringify(answer));
  status = 500;
  assert.equal(await state(), "unreachable");
  assert.equal((await checkEndpoint({ ...listing, endpoint: "http://127.0.0.1:1" })).state, "unreachable");
});

test("a private key works with or without 0x, and a wrong one is explained without being quoted", () => {
  const key = "ab".repeat(32);
  assert.equal(accountFromKey(key).address, accountFromKey(` 0x${key}\n`).address);
  assert.throws(() => accountFromKey(undefined), /No private key is set/);
  assert.throws(() => accountFromKey("abcd"), (e: Error) => /64 letters and digits/.test(e.message) && !e.message.includes("abcd"));
});
