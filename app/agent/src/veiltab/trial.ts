import { type Address, concat, type Hex, keccak256, type LocalAccount, numberToHex, toBytes } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { type VeilTabAgent, withRetry } from "./service.js";
import { appendTo, recall } from "./store.js";

/**
 * The live trial: a visitor without a wallet makes a real paid call through one of these demo clients.
 *
 * Their keys are derived here from the agent's own signature and never leave the server, so nobody can close a demo tab
 * or take its credit. What is public is the viewer key below. Each demo client has delegated its decryption rights on the
 * tab to it (Zama ACL), so a visitor's browser reads the client's view itself. The viewer can read, and nothing else.
 */
export const TRIAL_VIEWER = privateKeyToAccount(keccak256(toBytes("veiltab:trial-viewer:v1")));

/**
 * Demo prices are public on purpose. They differ so that visitors can see per-client pricing. Two prices, not more: each
 * one costs a new server instance about 30 s of CPU to encrypt in advance.
 */
const PLAN = [
  { name: "Client A", price: 50_000n, funded: true },
  { name: "Client B", price: 30_000n, funded: true },
  { name: "Client C", price: 50_000n, funded: true },
  { name: "Client D", price: 30_000n, funded: true },
  { name: "Client E", price: 50_000n, funded: false },
] as const;
export const TRIAL_PRICES = [...new Set(PLAN.map((c) => c.price))];

export interface TrialClient {
  name: string;
  price: bigint;
  funded: boolean;
  account: LocalAccount;
}

export interface TrialReceipt {
  at: number;
  client: Address;
  name: string;
  price: string;
  target: Address | null;
  requestId: Hex | null;
  chargeTx: Hex | null;
  block: string;
  covered: boolean | null;
  /** False when someone else's call hit the same demo tab in the same block, so before and after span both. */
  alone: boolean;
  handles: { creditBefore: Hex; creditAfter: Hex; spentBefore: Hex; spentAfter: Hex; outcome: Hex };
}

const RECEIPTS = "trial:receipts";

export class Trial {
  private clients: Promise<TrialClient[]> | null = null;
  private readonly active = new Map<Address, number>();
  private readonly lastUsed = new Map<Address, number>();

  constructor(private readonly agent: VeilTabAgent) {}

  all(): Promise<TrialClient[]> {
    this.clients ??= this.agent.account
      .signMessage({ message: `VeilTab trial clients v1\ntab: ${this.agent.tab}` })
      .then((seed) => PLAN.map((c, i) => ({ ...c, account: privateKeyToAccount(keccak256(concat([seed, numberToHex(i, { size: 32 })]))) })))
      .catch((e) => {
        this.clients = null;
        throw e;
      });
    return this.clients;
  }

  async addresses(): Promise<Address[]> {
    return (await this.all()).map((c) => c.account.address);
  }

  /**
   * Runs one visitor's call on a demo client: one nobody is using, then one whose price is ready, then the longest unused.
   * Choosing and reserving happen in one step, so visitors who arrive together spread out; ties are broken at random
   * because another server instance is choosing too.
   */
  async use<T>(funded: boolean, fn: (client: TrialClient) => Promise<T>): Promise<T> {
    const [client] = (await this.all())
      .filter((c) => c.funded === funded)
      .map((c) => {
        const a = c.account.address;
        return { c, rank: [this.active.get(a) ?? 0, this.agent.priceReady(c.price) ? 0 : 1, this.lastUsed.get(a) ?? 0, Math.random()] };
      })
      .sort((x, y) => x.rank.map((v, i) => v - y.rank[i]!).find((d) => d !== 0) ?? 0)
      .map(({ c }) => c);
    const a = client!.account.address;
    this.active.set(a, (this.active.get(a) ?? 0) + 1);
    this.lastUsed.set(a, Date.now());
    try {
      return await fn(client!);
    } finally {
      this.active.set(a, this.active.get(a)! - 1);
    }
  }

  /** The tab's handles just before and just after one charge, which is everything the four readers are compared on. */
  async receipt(client: TrialClient, charge: { txHash: Hex | null; okHandle: Hex | null; block: bigint; covered: boolean | null; at: number; target: Address | null; requestId: Hex | null }): Promise<TrialReceipt> {
    const a = client.account.address;
    // Another node behind the same RPC address may not have this block yet.
    const at = (block: bigint) => withRetry("read demo tab", () => readAt(block), 6, 400);
    const readAt = async (block: bigint) => {
      const read = <T>(functionName: string) => this.agent.read<T>(functionName, [a], block);
      const [credit, spent, count, outcome] = await Promise.all([read<Hex>("creditOf"), read<Hex>("spentOf"), read<bigint>("chargeCount"), read<Hex>("lastChargeOk")]);
      return { credit, spent, count, outcome };
    };
    const [before, after] = await Promise.all([at(charge.block - 1n), at(charge.block)]);
    return {
      at: charge.at,
      client: a,
      name: client.name,
      price: client.price.toString(),
      target: charge.target,
      requestId: charge.requestId,
      chargeTx: charge.txHash,
      block: charge.block.toString(),
      covered: charge.covered,
      alone: after.count - before.count === 1n,
      handles: { creditBefore: before.credit, creditAfter: after.credit, spentBefore: before.spent, spentAfter: after.spent, outcome: charge.okHandle ?? after.outcome },
    };
  }

  save(receipt: TrialReceipt, timings: Record<string, number>): Promise<void> {
    return appendTo(RECEIPTS, { ...receipt, timings }, 20, 30 * 86_400);
  }

  recent(): Promise<(TrialReceipt & { timings: Record<string, number> })[]> {
    return recall<(TrialReceipt & { timings: Record<string, number> })[]>(RECEIPTS).then((r) => r ?? []);
  }

  /** The last real demo call, for when a new one cannot be made: remembered, or rebuilt from the chain. */
  async last(): Promise<TrialReceipt | null> {
    const recent = await this.recent();
    const known = recent.find((r) => r.covered) ?? recent[0];
    if (known) return known;
    const clients = await this.all();
    const funded = new Set(clients.filter((c) => c.funded).map((c) => c.account.address));
    const latest = await this.agent.publicClient.getBlockNumber();
    const event = this.agent.abi.find((x) => x.type === "event" && x.name === "Charged");
    for (let to = latest, i = 0; i < 6 && to > 9_000n; i++, to -= 9_000n) {
      const logs = (await this.agent.publicClient.getLogs({
        address: this.agent.tab,
        event: event as never,
        args: { client: clients.map((c) => c.account.address) } as never,
        fromBlock: to - 8_999n,
        toBlock: to,
      })) as unknown as { blockNumber: bigint; transactionHash: Hex; args: { client: Address; requestId: Hex; ok: Hex } }[];
      const hit = logs.filter((l) => funded.has(l.args.client)).at(-1) ?? logs.at(-1);
      if (!hit) continue;
      const block = await this.agent.publicClient.getBlock({ blockNumber: hit.blockNumber });
      return this.receipt(clients.find((c) => c.account.address === hit.args.client)!, {
        txHash: hit.transactionHash,
        okHandle: hit.args.ok,
        block: hit.blockNumber,
        covered: null,
        at: Number(block.timestamp) * 1000,
        target: null,
        requestId: hit.args.requestId,
      });
    }
    return null;
  }
}
