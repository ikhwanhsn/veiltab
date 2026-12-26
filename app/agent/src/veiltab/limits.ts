import { createHash } from "node:crypto";
import type { Request } from "express";
import type { Address, Hex } from "viem";
import { gasPriceOf } from "./chain.js";
import type { VeilTabAgent } from "./service.js";
import { recall, remember } from "./store.js";

/** BSC testnet: 8,000 blocks are one hour, and one log query covers them. */
const HOUR_BLOCKS = 8_000n;
/** About what one charge costs: 0.97 million measured, 1.03 for some first charges. */
export const GAS_PER_CHARGE = 1_000_000n;

export const LIMITS = {
  /** Charges one client can cause in an hour, covered or not. */
  clientPerHour: 40,
  /** Charges all clients together can cause in an hour. */
  directPerHour: 150,
  /** Demo calls all visitors together can make in an hour. */
  trialPerHour: 60,
  /** Demo calls one network address can make in TRIAL_WINDOW_S. */
  trialPerVisitor: 8,
  /** How often one charged request can be sent again in TRIAL_WINDOW_S. Every time costs a decryption and the work. */
  repeatsPerCharge: 20,
  /** Below this many affordable charges, other calls stop and only the demo keeps running. */
  directReserve: 40,
  /** Below this many, the demo stops too. */
  trialReserve: 5,
  /**
   * However much gas is left, one hour can spend at most one part in this many of it. A flood slows down instead of
   * emptying the wallet.
   */
  hourlyShare: { direct: 5, trial: 3 },
  /** Below this many, status says the wallet needs a top-up. */
  warnBelow: 150,
};
const TRIAL_WINDOW_S = 600;

export type Lane = "direct" | "trial";
export type GasLevel = "ok" | "low" | "empty";
export interface Usage {
  chargesLeft: number;
  /** Charges in the past hour. */
  byClient: number;
  direct: number;
  trial: number;
}
export type Refusal = { status: 429 | 503; code: "client_limit" | "busy" | "visitor_limit" | "low_gas" | "not_set_up" | "decryption_delayed" | "too_many_retries"; error: string; retryAfter: number };

export const gasLevel = (chargesLeft: number): GasLevel => (chargesLeft < LIMITS.trialReserve ? "empty" : chargesLeft < LIMITS.warnBelow ? "low" : "ok");

/** Whether one more charge fits. Pure, so the numbers can be tested. */
export function admit(lane: Lane, use: Usage): Refusal | null {
  const reserve = lane === "trial" ? LIMITS.trialReserve : LIMITS.directReserve;
  if (use.chargesLeft < reserve) {
    return { status: 503, code: "low_gas", error: "The agent's gas wallet is nearly empty, so it is not taking this call. Nothing was charged.", retryAfter: 3600 };
  }
  if (lane === "direct" && use.byClient >= LIMITS.clientPerHour) {
    return { status: 429, code: "client_limit", error: `This client has made ${use.byClient} calls in the past hour, which is the limit. Nothing was charged.`, retryAfter: 600 };
  }
  const cap = Math.min(lane === "trial" ? LIMITS.trialPerHour : LIMITS.directPerHour, Math.ceil((use.chargesLeft - reserve) / LIMITS.hourlyShare[lane]) + 1);
  if ((lane === "trial" ? use.trial : use.direct) >= cap) {
    return { status: 429, code: "busy", error: "The agent has reached its hourly limit for this kind of call. Nothing was charged.", retryAfter: 600 };
  }
  return null;
}

interface ChargeLog {
  at: number;
  toBlock: bigint;
  clients: Address[];
  ids: Set<Hex>;
  lastBlock: bigint | null;
}

/**
 * Keeps strangers from spending the agent's gas. Usage is counted from the contract's public Charged events, so every
 * server instance sees the same numbers without a database, and a restart forgets nothing.
 */
export class Guard {
  private log: Promise<ChargeLog> | null = null;
  private logAt = 0;
  private gas: Promise<{ wei: bigint; chargesLeft: number }> | null = null;
  private gasAt = 0;
  /** Charges let through here in the last minute. Those the log does not show yet count as well. */
  private own: { client: Address; id: Hex; at: number }[] = [];
  /** When each visitor called and each charged request was sent again, as this instance saw it. */
  private readonly seen = new Map<string, number[]>();

  constructor(private readonly agent: Pick<VeilTabAgent, "publicClient" | "tab" | "abi" | "account">) {}

  charges(): Promise<ChargeLog> {
    if (!this.log || Date.now() - this.logAt > 10_000) {
      this.logAt = Date.now();
      this.log = this.readCharges().catch((e) => {
        this.log = null;
        throw e;
      });
    }
    return this.log;
  }

  latestBlock() {
    return this.agent.publicClient.getBlock();
  }

  gasLeft() {
    if (!this.gas || Date.now() - this.gasAt > 15_000) {
      this.gasAt = Date.now();
      this.gas = Promise.all([this.agent.publicClient.getBalance({ address: this.agent.account.address }), gasPriceOf(this.agent.publicClient)])
        .then(([wei, price]) => ({ wei, chargesLeft: Number(wei / (GAS_PER_CHARGE * price)) }))
        .catch((e) => {
          this.gas = null;
          throw e;
        });
    }
    return this.gas;
  }

  private async readCharges(): Promise<ChargeLog> {
    const at = Date.now();
    const toBlock = await this.agent.publicClient.getBlockNumber();
    const event = this.agent.abi.find((x) => x.type === "event" && x.name === "Charged");
    const logs = await this.agent.publicClient.getLogs({ address: this.agent.tab, event: event as never, fromBlock: toBlock > HOUR_BLOCKS ? toBlock - HOUR_BLOCKS : 0n, toBlock });
    const charged = logs as unknown as { blockNumber: bigint; args: { client: Address; requestId: Hex } }[];
    return { at, toBlock, clients: charged.map((l) => l.args.client), ids: new Set(charged.map((l) => l.args.requestId)), lastBlock: charged.at(-1)?.blockNumber ?? null };
  }

  /**
   * Whether this new charge fits, and if so it is counted at once. Nothing may wait between the two, or calls that arrive
   * together would all see the same free place.
   */
  async reserve(lane: Lane, client: Address, id: Hex, trialClients: Address[]): Promise<Refusal | null> {
    const [log, { chargesLeft }] = await Promise.all([this.charges(), this.gasLeft()]);
    const refusal = admit(lane, this.count(client, trialClients, log, chargesLeft));
    if (!refusal) this.own = [...this.own.filter((c) => Date.now() - c.at < 60_000 && c.id !== id), { client, id, at: Date.now() }];
    return refusal;
  }

  /** The same charged request again: it costs no gas, but it does cost a decryption and the work. */
  repeat(id: Hex): Refusal | null {
    const calls = this.recent(id);
    if (calls.length >= LIMITS.repeatsPerCharge) {
      return { status: 503, code: "too_many_retries", error: "This request was sent again too often. It stays charged once; send it again later to get its result.", retryAfter: TRIAL_WINDOW_S };
    }
    this.mark(id, calls);
    return null;
  }

  private recent(key: string): number[] {
    return (this.seen.get(key) ?? []).filter((t) => Date.now() - t < TRIAL_WINDOW_S * 1000);
  }

  private mark(key: string, calls: number[]): number[] {
    if (this.seen.size >= 5_000) for (const k of this.seen.keys()) if (this.recent(k).length === 0) this.seen.delete(k);
    const now = [...calls, Date.now()];
    this.seen.set(key, now);
    return now;
  }

  async usage(client: Address | null, trialClients: Address[]): Promise<Usage> {
    const [log, { chargesLeft }] = await Promise.all([this.charges(), this.gasLeft()]);
    return this.count(client, trialClients, log, chargesLeft);
  }

  private count(client: Address | null, trialClients: Address[], log: ChargeLog, chargesLeft: number): Usage {
    const clients = [...log.clients, ...this.own.filter((c) => Date.now() - c.at < 60_000 && !log.ids.has(c.id)).map((c) => c.client)];
    const demo = new Set(trialClients);
    const trial = clients.filter((c) => demo.has(c)).length;
    return { chargesLeft, byClient: clients.filter((c) => c === client).length, trial, direct: clients.length - trial };
  }

  /** One demo call by this visitor. Counts it when it is allowed. */
  async visitor(req: Request): Promise<Refusal | null> {
    const key = `visitor:${createHash("sha256").update(`${this.agent.tab}|${visitorNetwork(req)}`).digest("hex").slice(0, 32)}`;
    const now = Date.now();
    const shared = ((await recall<number[]>(key)) ?? []).filter((t) => now - t < TRIAL_WINDOW_S * 1000);
    const here = this.recent(key);
    const calls = shared.length > here.length ? shared : here;
    if (calls.length >= LIMITS.trialPerVisitor) {
      const retryAfter = Math.ceil((calls[0]! + TRIAL_WINDOW_S * 1000 - now) / 1000);
      return { status: 429, code: "visitor_limit", error: `You have made ${calls.length} demo calls in ten minutes, which is the limit. Nothing was charged.`, retryAfter };
    }
    await remember(key, this.mark(key, calls), TRIAL_WINDOW_S);
    return null;
  }

  /**
   * A tab that has not changed since a refused charge will refuse the same price again, so the answer is known
   * without another transaction. A deposit changes the credit handle and lifts this at once.
   */
  async knownRefusal(client: Address, credit: Hex): Promise<{ chargeTx: Hex } | null> {
    return recall<{ chargeTx: Hex }>(refusalKey(client, credit));
  }

  async rememberRefusal(client: Address, chargeTx: Hex, block: bigint): Promise<void> {
    const event = this.agent.abi.find((x) => x.type === "event" && x.name === "TabFunded");
    const [credit, deposits] = await Promise.all([
      this.agent.publicClient.readContract({ address: this.agent.tab, abi: this.agent.abi, functionName: "creditOf", args: [client], blockNumber: block }) as Promise<Hex>,
      this.agent.publicClient.getLogs({ address: this.agent.tab, event: event as never, args: { client } as never, fromBlock: block, toBlock: block }),
    ]);
    // A deposit in the same block may already be part of this handle.
    if (deposits.length === 0) await remember(refusalKey(client, credit), { chargeTx }, 3600);
  }
}

const refusalKey = (client: Address, credit: Hex) => `refused:${client.toLowerCase()}:${credit}`;

/** The caller's address as Vercel's edge reports it; an IPv6 visitor counts by /64, since one line owns a whole one. */
export function visitorNetwork(req: Pick<Request, "headers" | "socket">): string {
  const forwarded = req.headers["x-vercel-forwarded-for"] ?? req.headers["x-forwarded-for"];
  const ip = String(Array.isArray(forwarded) ? forwarded[0] : (forwarded ?? req.socket.remoteAddress ?? "")).split(",")[0]!.trim();
  if (!ip.includes(":")) return ip;
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (v4) return v4[1]!;
  const [start, end = []] = ip.split("::").map((part) => part.split(":").filter(Boolean));
  const groups = [...start!, ...Array<string>(Math.max(0, 8 - start!.length - end.length)).fill("0"), ...end];
  return groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":");
}
