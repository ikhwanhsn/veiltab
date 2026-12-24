import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import express from "express";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { veilTabRouter } from "../src/veiltab/routes.js";
import type { VeilTabAgent } from "../src/veiltab/service.js";
import { Trial, TRIAL_VIEWER } from "../src/veiltab/trial.js";

const agentKey = generatePrivateKey();
const agent = (ready: bigint[] = []) => ({ tab: "0x00000000000000000000000000000000000000aA", account: privateKeyToAccount(agentKey), priceReady: (p: bigint) => ready.includes(p) }) as unknown as VeilTabAgent;

test("visitors who arrive together get different demo clients", async () => {
  const trial = new Trial(agent([50_000n]));
  const names = await Promise.all(
    Array.from({ length: 4 }, () =>
      trial.use(true, async (c) => {
        await new Promise((r) => setTimeout(r, 20));
        return c.name;
      }),
    ),
  );
  assert.equal(new Set(names).size, 4);
});

test("a refused call uses only the client with the empty tab", async () => {
  const trial = new Trial(agent());
  assert.deepEqual(await trial.use(false, async (c) => [c.name, c.funded]), ["Client E", false]);
});

test("demo keys are stable across instances, differ from each other and are not the public viewer", async () => {
  const [one, two] = await Promise.all([new Trial(agent()).addresses(), new Trial(agent()).addresses()]);
  assert.deepEqual(one, two);
  assert.equal(new Set([...one, TRIAL_VIEWER.address]).size, 6);
});

test("a warm-up counts as cold until the agent has finished loading", async () => {
  const fake = { ...agent(), ready: false, fillPool: async () => {}, decryption: { recheck: async () => {} }, async warm() { this.ready = true; } };
  const server = createServer(express().use("/veiltab", veilTabRouter({ createAgent: () => fake as unknown as VeilTabAgent })));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/veiltab`;
  const cold = async () => ((await (await fetch(`${base}/warm`)).json()) as { cold: boolean }).cold;
  try {
    await fetch(base);
    assert.equal(await cold(), true);
    assert.equal(await cold(), false);
  } finally {
    server.close();
  }
});
