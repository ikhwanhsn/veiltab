import { type Address, getAddress, type Hex, isAddressEqual, zeroAddress } from "viem";
import { registryAbi } from "./abi.js";
import { NO_IDENTITY } from "./registry.js";
import type { Tab } from "./tab.js";

/** The contract, or the check before it, says this period cannot be closed yet. The message is safe to show. */
export class PeriodNotClosableError extends Error {}

/**
 * The seller's own side of the tab: what it earned, payouts, the auditor and the directory listing. Every call signs with
 * the agent's key, so reach it from fixed code only: never from an LLM tool and never from an unauthenticated route.
 */
export class Books {
  constructor(
    private readonly tab: Tab,
    private readonly registry: Address,
  ) {}

  /** Revenue waiting for payout, and all revenue ever, in cUSDC units. */
  async revenue(): Promise<{ unpaid: bigint; lifetime: bigint }> {
    const [unpaid, lifetime] = await this.tab.decrypt([await this.tab.read("revenue"), await this.tab.read("lifetimeRevenue")]);
    return { unpaid: BigInt(unpaid ?? 0n), lifetime: BigInt(lifetime ?? 0n) };
  }

  /** What one client has spent in total. The agent cannot read how much credit a client has left, only that a refused charge was above it. */
  async spentBy(client: Address): Promise<bigint> {
    const [spent] = await this.tab.decrypt([await this.tab.read("spentOf", client)]);
    return BigInt(spent ?? 0n);
  }

  /** Pay all unpaid revenue out in cUSDC. */
  async withdraw(to: Address = this.tab.agent.address): Promise<{ txHash: Hex }> {
    // The contract would accept these, and nothing can move cUSDC out of them again.
    for (const locked of [this.tab.address, this.registry, await this.tab.read("token")]) {
      if (isAddressEqual(to, locked)) throw new Error(`revenue paid out to ${to} would be locked there for good; pay it out to a wallet`);
    }
    const { txHash } = await this.tab.send("withdrawRevenue", [to]);
    return { txHash };
  }

  async setAuditor(auditor: Address): Promise<{ txHash: Hex }> {
    const { txHash } = await this.tab.send("setAuditor", [auditor]);
    return { txHash };
  }

  /**
   * Give the auditor this period's total and open the next period. The contract would report zero for a period in which
   * too few clients paid and still start a new one, so this leaves such a period open instead.
   */
  async closePeriod(): Promise<{ txHash: Hex; period: number }> {
    const [auditor, openedAt, minPeriod, minClients, payers, block] = await Promise.all([
      this.tab.read("auditor"),
      this.tab.read("periodOpenedAt"),
      this.tab.read("minPeriod"),
      this.tab.read("MIN_PAYING_CLIENTS"),
      this.tab.read("periodPayers"),
      this.tab.client.getBlock(),
    ]);
    if (auditor === zeroAddress) throw new PeriodNotClosableError("no auditor is appointed; appoint one first");
    if (block.timestamp < openedAt + minPeriod) {
      throw new PeriodNotClosableError(`the period can be closed from ${new Date(Number(openedAt + minPeriod) * 1000).toISOString()}`);
    }
    const paid = Number((await this.tab.decrypt([payers]))[0]);
    if (!(paid >= minClients)) throw new PeriodNotClosableError(`${paid} client(s) paid in this period and the contract needs ${minClients}; the period stays open`);
    const { txHash, logs } = await this.tab.send("closePeriod", []);
    const closed = logs.find((l) => l.eventName === "PeriodClosed");
    if (!closed) throw new Error(`no PeriodClosed event in ${txHash}`);
    return { txHash, period: Number(closed.args.period) };
  }

  /** List this tab in the public directory, or replace its listing. It lapses after 90 days without `renew`. */
  list(listing: { name: string; endpoint: string; agentId?: bigint }): Promise<{ txHash: Hex }> {
    return this.registrySend("list", [getAddress(this.tab.address), listing.name, listing.endpoint, listing.agentId ?? NO_IDENTITY]);
  }

  renew(): Promise<{ txHash: Hex }> {
    return this.registrySend("renew", [this.tab.address]);
  }

  unlist(): Promise<{ txHash: Hex }> {
    return this.registrySend("unlist", [this.tab.address]);
  }

  private async registrySend(functionName: "list" | "renew" | "unlist", args: unknown[]): Promise<{ txHash: Hex }> {
    const receipt = await this.tab.sendTo({ address: this.registry, abi: registryAbi, functionName, args });
    return { txHash: receipt.transactionHash };
  }
}
