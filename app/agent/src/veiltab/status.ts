import type { Address, Hex } from "viem";
import { admit, GAS_PER_CHARGE, gasLevel, type Guard, LIMITS } from "./limits.js";
import type { VeilTabAgent } from "./service.js";
import type { SetupProgress } from "./setup.js";
import { appendTo, recall } from "./store.js";
import type { Trial } from "./trial.js";

interface WarmUp {
  at: number;
  cold: boolean;
  ms: number;
}
const WARMUPS = "warmups";
let lastRecorded = 0;

/** Every cold start is recorded; warm answers at most once a minute, to keep shared cache writes few. */
export async function recordWarmUp(entry: WarmUp): Promise<void> {
  if (!entry.cold && Date.now() - lastRecorded < 60_000) return;
  lastRecorded = Date.now();
  await appendTo<WarmUp>(WARMUPS, entry, 60, 7 * 86_400);
}

const startedAt = Date.now();

/**
 * The public status report. Every figure is read from the chain or was measured by this agent. Call times come from demo
 * calls only: whether a customer's call was covered is private, and its duration would hint at it.
 */
export async function statusReport(agent: VeilTabAgent | null, guard: Guard, trial: Trial, trialReady: boolean, setup: SetupProgress, delayedSince: number | null, tab: { read: VeilTabAgent["read"]; address: Address; agent: Address }) {
  const [gas, usage, block, openedAt, minPeriod, reports, auditor, recent, warmUps, trialAddresses] = await Promise.all([
    guard.gasLeft(),
    guard.charges(),
    guard.latestBlock(),
    tab.read<bigint>("periodOpenedAt"),
    tab.read<bigint>("minPeriod"),
    tab.read<bigint>("reportCount"),
    tab.read<Address>("auditor"),
    trial.recent(),
    recall<WarmUp[]>(WARMUPS),
    trial.addresses(),
  ]);
  const last = reports > 0n ? await tab.read<{ total: Hex; auditor: Address; openedAt: bigint; closedAt: bigint }>("reportOf", [reports - 1n]) : null;
  const demo = new Set(trialAddresses);
  const use = await guard.usage(null, trialAddresses);
  const iso = (seconds: bigint) => new Date(Number(seconds) * 1000).toISOString();
  return {
    checkedAt: new Date().toISOString(),
    network: "bsc-testnet",
    tab: tab.address,
    agent: tab.agent,
    chain: { block: block.number.toString(), blockAgeSeconds: Math.max(0, Math.round(Date.now() / 1000 - Number(block.timestamp))) },
    server: { ready: agent?.ready ?? false, upSince: new Date(startedAt).toISOString() },
    warmUps: (warmUps ?? []).slice(0, 30),
    gas: { tbnb: gas.wei.toString(), chargesLeft: gas.chargesLeft, gasPerCharge: GAS_PER_CHARGE.toString(), level: gasLevel(gas.chargesLeft), warnBelow: LIMITS.warnBelow },
    lastHour: { charges: usage.clients.length, demo: usage.clients.filter((c) => demo.has(c)).length, limits: { demo: LIMITS.trialPerHour, other: LIMITS.directPerHour, perClient: LIMITS.clientPerHour } },
    trialReady,
    setup,
    decryptionDelayedSince: delayedSince === null ? null : new Date(delayedSince).toISOString(),
    taking: { demo: trialReady && delayedSince === null && admit("trial", use) === null, other: delayedSince === null && admit("direct", use) === null },
    demoCalls: recent.map(({ at, chargeTx, covered, timings }) => ({ at, chargeTx, covered, timings })),
    period: {
      closed: Number(reports),
      openSince: iso(openedAt),
      closableFrom: iso(openedAt + minPeriod),
      auditor: BigInt(auditor) === 0n ? null : auditor,
      last: last ? { number: Number(reports), openedAt: iso(last.openedAt), closedAt: iso(last.closedAt), auditor: last.auditor, total: last.total } : null,
    },
  };
}
