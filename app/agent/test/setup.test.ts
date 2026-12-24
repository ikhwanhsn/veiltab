import assert from "node:assert/strict";
import { test } from "node:test";
import { maxUint256 } from "viem";
import type { VeilTabAgent } from "../src/veiltab/service.js";
import type { Trial } from "../src/veiltab/trial.js";
import { MAX_FAILURES, MAX_GAS_PRICE, MAX_STEP_GAS, MAX_TRIES, planSetup, Setup, type SetupSnapshot, type SetupStep, TRIAL_GAS } from "../src/veiltab/setup.js";

const GWEI = 1_000_000_000n;
const fresh = (): SetupSnapshot => ({
  gasPrice: GWEI / 10n,
  agent: { nonce: 83, balance: 28_000_000_000_000_000n },
  clients: [true, true, true, true, false].map((funded) => ({ funded, nonce: 0, balance: 0n, hasTab: false, readable: false })),
  auditorSet: false,
  listed: false,
  tries: { auditor: 0n, list: 0n },
});

/** Applies a step as the chain would: only if it was signed for the wallet's current nonce. */
function apply(chain: SetupSnapshot, seen: SetupSnapshot, step: SetupStep, reverts = false): boolean {
  const own = "client" in step && step.do !== "gas";
  const wallet = own ? chain.clients[step.client]! : chain.agent;
  if (wallet.nonce !== (own ? seen.clients[step.client]!.nonce : seen.agent.nonce)) return false;
  wallet.nonce++;
  if (reverts) return true;
  if (step.do === "gas") {
    chain.agent.balance -= TRIAL_GAS;
    chain.clients[step.client]!.balance += TRIAL_GAS;
  } else if (step.do === "deposit") chain.clients[step.client]!.hasTab = true;
  else if (step.do === "delegate") chain.clients[step.client]!.readable = true;
  else if (step.do === "count") chain.tries[step.once] = step.value;
  else if (step.do === "auditor") chain.auditorSet = true;
  else if (step.do === "list") chain.listed = true;
  return true;
}

test("rival instances with stale views and crashes finish the setup and do each thing once", () => {
  for (let round = 0; round < 200; round++) {
    const chain = fresh();
    const landed: string[] = [];
    const rivals = Array.from({ length: 4 }, () => ({ seen: structuredClone(chain), paid: new Set<"auditor" | "list">() }));
    for (let i = 0; i < 5_000 && planSetup(chain).next; i++) {
      const rival = rivals[Math.floor(Math.random() * rivals.length)]!;
      if (Math.random() < 0.02) rival.paid.clear();
      if (Math.random() < 0.5) {
        rival.seen = structuredClone(chain);
        continue;
      }
      if (Math.random() < 0.1) chain.agent.nonce++;
      const { next } = planSetup(rival.seen, rival.paid);
      if (!next || !apply(chain, rival.seen, next)) continue;
      landed.push(`${next.do}${"client" in next ? next.client : ""}`);
      if (next.do === "count" && next.value !== maxUint256) rival.paid.add(next.once);
      if (next.do === "auditor" || next.do === "list") rival.paid.delete(next.do);
    }
    const times = (name: string) => landed.filter((l) => l === name).length;
    for (const c of [0, 1, 2, 3]) for (const step of ["gas", "mint", "approve", "shield", "operator", "deposit", "delegate"]) assert.equal(times(`${step}${c}`), 1);
    assert.equal(times("gas4"), 1);
    assert.ok(times("auditor") <= 1 && times("list") <= 1);
    for (const n of Object.values(chain.tries)) assert.ok(n <= MAX_TRIES || n === maxUint256);
  }
});

test("a finished setup needs nothing, also when it was done with the admin commands", () => {
  const s = fresh();
  s.clients = s.clients.map((c) => ({ ...c, nonce: 6, readable: true, hasTab: c.funded }));
  s.auditorSet = s.listed = true;
  assert.deepEqual(planSetup(s), { done: true, next: null, waiting: null });
});

test("once the auditor step is finished for good, a removed auditor is not appointed again", () => {
  const s = fresh();
  s.clients = s.clients.map((c) => ({ ...c, nonce: 6, readable: true, hasTab: c.funded }));
  s.listed = true;
  s.tries.auditor = maxUint256;
  assert.equal(planSetup(s).next, null);
});

test("steps that always revert end, and everything together stays under 0.004 tBNB", () => {
  const chain = fresh();
  chain.gasPrice = MAX_GAS_PRICE;
  const before = chain.agent.balance;
  let gas = 0n;
  let steps = 0;
  for (; steps < 1_000; steps++) {
    const paid = new Set<"auditor" | "list">();
    let { next } = planSetup(chain, paid);
    if (!next) break;
    if (next.do === "count") {
      apply(chain, chain, next);
      paid.add(next.once);
      next = { do: next.once };
    }
    if (next.do === "auditor" || next.do === "list") gas += MAX_STEP_GAS;
    if (next.do === "gas") gas += 21_000n;
    apply(chain, chain, next, next.do !== "gas");
  }
  assert.ok(steps < 50);
  assert.deepEqual(chain.tries, { auditor: MAX_TRIES, list: MAX_TRIES });
  assert.ok(before - chain.agent.balance + gas * MAX_GAS_PRICE <= 4_000_000_000_000_000n);
});

test("a client that ran out of its gift is not given another", () => {
  const s = fresh();
  s.clients[4] = { ...s.clients[4]!, nonce: 1, balance: 0n };
  s.tries = { auditor: MAX_TRIES, list: MAX_TRIES };
  s.clients = s.clients.map((c) => ({ ...c, nonce: 6, balance: 0n }));
  assert.deepEqual(planSetup(s), { done: false, next: null, waiting: null });
});

test("too little gas, or gas that is too dear, waits instead of starting", () => {
  assert.equal(planSetup({ ...fresh(), agent: { nonce: 1, balance: 2_500_000_000_000_000n } }).waiting, "gas");
  assert.equal(planSetup({ ...fresh(), gasPrice: MAX_GAS_PRICE + 1n }).waiting, "gas_price");
});

test("one broken part does not hold up the others", () => {
  const s = fresh();
  s.clients[4] = { ...s.clients[4]!, nonce: 1, readable: true };
  s.auditorSet = true;
  assert.equal(planSetup(s, new Set(), new Set(["list"] as const)).next!.do, "gas");
});

test("failures are counted across instances: a pause after each, and no more tries after the last", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const instance = () => new Setup({ tab: "0x00000000000000000000000000000000000000Fa" } as unknown as VeilTabAgent, {} as Trial);
  for (let i = 0; i < MAX_FAILURES; i++) {
    assert.equal(await instance().mayTry(), true);
    await instance().failed();
    assert.equal(await instance().mayTry(), false);
    t.mock.timers.tick(3_600_000);
  }
  assert.equal(await instance().mayTry(), false);
});

test("only one instance at a time claims the work", async () => {
  const instance = () => new Setup({ tab: "0x00000000000000000000000000000000000000Fb" } as unknown as VeilTabAgent, {} as Trial);
  const release = await instance().claim(5_000);
  assert.ok(release);
  assert.equal(await instance().claim(5_000), null);
  await release();
  assert.ok(await instance().claim(5_000));
});
