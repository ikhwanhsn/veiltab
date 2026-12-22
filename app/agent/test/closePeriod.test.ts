import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import express from "express";
import { zeroAddress } from "viem";
import { closeVeilTabPeriod, PeriodNotClosableError } from "../src/signing.js";
import { veilTabRouter } from "../src/veiltab/routes.js";
import type { VeilTabAgent } from "../src/veiltab/service.js";

const AUDITOR = "0xEfB1Fe75E0d444E5eCDF663D82Eb3631A0dF4D93";
const PAYERS = `0x${"11".repeat(32)}`;

function fakeAgent({ auditor = AUDITOR as string, payers = 3n, age = 100n } = {}) {
  const sent: string[] = [];
  const state: Record<string, unknown> = { auditor, periodOpenedAt: 1_000n, minPeriod: 60n, MIN_PAYING_CLIENTS: 3, periodPayers: PAYERS };
  const agent = {
    tab: AUDITOR,
    read: async (name: string) => state[name],
    publicClient: { getBlock: async () => ({ timestamp: 1_000n + age }) },
    sdk: { decryption: { decryptValues: async () => ({ [PAYERS]: payers }) } },
    send: async (name: string) => {
      sent.push(name);
      return { hash: "0xabc", logs: [{ eventName: "PeriodClosed", args: { period: 4n, auditor, total: "0xdef" } }] };
    },
  };
  return { agent: agent as unknown as VeilTabAgent, sent };
}

test("closes a period that enough clients paid in, and returns no amount", async () => {
  const { agent, sent } = fakeAgent();
  assert.deepEqual(await closeVeilTabPeriod(agent), { txHash: "0xabc", period: 4, auditor: AUDITOR, total: "0xdef" });
  assert.deepEqual(sent, ["closePeriod"]);
});

test("leaves the period open without an auditor, too early, or with too few paying clients", async () => {
  for (const [options, reason] of [
    [{ auditor: zeroAddress }, /no auditor/],
    [{ age: 59n }, /can be closed from/],
    [{ payers: 2n }, /2 client\(s\) paid/],
  ] as const) {
    const { agent, sent } = fakeAgent(options);
    await assert.rejects(closeVeilTabPeriod(agent), (e: Error) => e instanceof PeriodNotClosableError && reason.test(e.message));
    assert.deepEqual(sent, []);
  }
});

test("the admin routes need the secret and do not exist without one", async () => {
  const server = express().use("/veiltab", veilTabRouter()).listen(0);
  await new Promise((r) => server.once("listening", r));
  const post = (path: string, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/veiltab/admin/${path}`, { method: "POST", headers }).then((r) => r.status);
  try {
    for (const path of ["auditor", "close-period"]) {
      delete process.env.VEILTAB_ADMIN_SECRET;
      assert.equal(await post(path, { authorization: "Bearer " }), 404);
      process.env.VEILTAB_ADMIN_SECRET = "s".repeat(32);
      assert.equal(await post(path), 401);
      assert.equal(await post(path, { authorization: `Bearer ${"x".repeat(32)}` }), 401);
    }
  } finally {
    delete process.env.VEILTAB_ADMIN_SECRET;
    server.close();
  }
});
