import assert from "node:assert/strict";
import { test } from "node:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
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
