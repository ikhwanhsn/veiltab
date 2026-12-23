import { type Address, type Hex, isAddressEqual, recoverMessageAddress } from "viem";
import { PricePool } from "./pricePool.js";
import { type ErrorCode, type Json, type PaidBody, quoteMessage, requestIdOf, type SignedQuote } from "./protocol.js";
import type { FoundCharge, TabPort } from "./tab.js";

export interface PriceInput<Job> {
  client: Address;
  job: Job;
}

/** Remembers answers that were paid for, so that a client that lost one can fetch it again without the job running twice. */
export interface ResultStore {
  get(requestId: Hex): Promise<PaidBody | undefined> | PaidBody | undefined;
  set(requestId: Hex, body: PaidBody): Promise<void> | void;
}

export interface BillingOptions<Job> {
  price(input: PriceInput<Job>): bigint | Promise<bigint>;
  handler(input: PriceInput<Job> & { requestId: Hex; chargeTx: Hex }): Promise<unknown> | unknown;
  prices?: () => bigint[] | Promise<bigint[]>;
  quoteTtlSeconds?: number;
  retryWindowSeconds?: number;
  results?: ResultStore;
}

export class BillingError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
    readonly detail: { requestId?: Hex; charged?: boolean; chargeTx?: Hex } = {},
  ) {
    super(message);
  }
}

export interface Purchase<Job> {
  client: Address;
  /** The job as signed, which the request id covers. */
  signedJob: Json;
  /** The job as the seller's `parseJob` returned it. */
  job: Job;
  nonce: Hex;
  maxPrice?: bigint;
  quote?: SignedQuote;
}

export type OnStage = (line: { stage: "encrypting" | "charging" | "serving" } | { stage: "decrypting"; chargeTx: Hex }) => void;

const MAX_U64 = 2n ** 64n - 1n;
/** A refused charge costs the seller gas and the client nothing, so a client gets this many before it has to wait. */
const MAX_REFUSALS = 3;
const REFUSAL_WINDOW_MS = 10 * 60_000;
const MEMORY_RESULTS = 500;

const now = () => Math.floor(Date.now() / 1000);

function memoryResults(): ResultStore {
  const kept = new Map<Hex, PaidBody>();
  return {
    get: (id) => kept.get(id),
    set: (id, body) => {
      kept.set(id, body);
      if (kept.size > MEMORY_RESULTS) kept.delete(kept.keys().next().value!);
    },
  };
}

/** One charge per request, the seller's price and nobody else's, and no work before the charge is covered. */
export class Billing<Job> {
  readonly pool: PricePool;
  private readonly results: ResultStore;
  private readonly running = new Map<Hex, Promise<PaidBody>>();
  private readonly refusals = new Map<Address, number[]>();

  constructor(
    private readonly tab: TabPort,
    private readonly options: BillingOptions<Job>,
  ) {
    this.pool = new PricePool((price) => tab.encryptPrice(price));
    this.results = options.results ?? memoryResults();
  }

  private async priceOf(input: PriceInput<Job>): Promise<bigint> {
    const price = await this.options.price(input);
    if (typeof price !== "bigint" || price < 0n || price > MAX_U64) throw new Error("price() must return a bigint between 0 and 2^64 - 1");
    return price;
  }

  /** This client's price for this job, signed by the agent and held until it expires. */
  async quote(client: Address, signedJob: Json, job: Job): Promise<SignedQuote> {
    const price = await this.priceOf({ client, job });
    const expires = now() + (this.options.quoteTtlSeconds ?? 300);
    const signature = await this.tab.agent.signMessage({ message: quoteMessage({ tab: this.tab.address, client, job: signedJob, price, expires }) });
    return { price: price.toString(), expires, signature };
  }

  /** Overlapping copies of one request share one charge and one run of the job. */
  async buy(purchase: Purchase<Job>, onStage: OnStage = () => {}): Promise<PaidBody> {
    const requestId = requestIdOf({ tab: this.tab.address, client: purchase.client, job: purchase.signedJob, nonce: purchase.nonce });
    const running = this.running.get(requestId);
    if (running) {
      onStage({ stage: "charging" });
      return { ...(await running), resumed: true };
    }
    const run = this.run(requestId, purchase, onStage).finally(() => this.running.delete(requestId));
    this.running.set(requestId, run);
    return run;
  }

  private async run(requestId: Hex, purchase: Purchase<Job>, onStage: OnStage): Promise<PaidBody> {
    const known = await this.results.get(requestId);
    if (known) return { ...known, resumed: true };

    const started = Date.now();
    const timings: Record<string, number> = {};
    let mark = started;
    const lap = (name: string) => {
      timings[name] = Date.now() - mark;
      mark = Date.now();
    };

    const { charge, resumed } = await this.charge(requestId, purchase, onStage, () => lap("encrypt"));
    lap("charge");
    onStage({ stage: "decrypting", chargeTx: charge.txHash });
    const covered = await this.tab.wasCovered(charge.okHandle).catch((e) => {
      console.error("[veiltab] the outcome of a charge could not be decrypted", e);
      throw new BillingError(500, "charge_failed", "The outcome of the charge could not be read. Send the same request again; it is never charged twice.", { requestId, chargeTx: charge.txHash });
    });
    lap("decrypt");
    if (!covered) {
      if (!resumed) this.refused(purchase.client);
      throw new BillingError(402, "not_covered", "The tab cannot cover this call. Nothing was deducted. Deposit more, then buy again with a new nonce.", {
        requestId,
        charged: false,
        chargeTx: charge.txHash,
      });
    }
    this.refusals.delete(purchase.client);

    onStage({ stage: "serving" });
    let result: Json;
    try {
      const output = await this.options.handler({ client: purchase.client, job: purchase.job, requestId, chargeTx: charge.txHash });
      result = JSON.parse(JSON.stringify(output ?? null)) as Json;
    } catch (e) {
      console.error("[veiltab] the job of a paid call failed", e);
      throw new BillingError(500, "job_failed", "The call is paid but the job failed. Send the same request again to run it without paying twice.", {
        requestId,
        charged: true,
        chargeTx: charge.txHash,
      });
    }
    lap("serve");
    timings.total = Date.now() - started;
    const body: PaidBody = { paid: true, requestId, chargeTx: charge.txHash, resumed, timings, result };
    await Promise.resolve(this.results.set(requestId, body)).catch((e) => console.error("[veiltab] a paid result could not be stored", e));
    return body;
  }

  private async charge(requestId: Hex, purchase: Purchase<Job>, onStage: OnStage, onEncrypted: () => void): Promise<{ charge: FoundCharge; resumed: boolean }> {
    if (await this.tab.isCharged(requestId)) return this.resume(requestId);
    const price = await this.agreedPrice(purchase);
    this.checkRefusals(purchase.client);
    if (!(await this.tab.hasTab(purchase.client))) {
      throw new BillingError(402, "no_tab", "This address has no tab with this seller yet. Deposit into the tab first.", { requestId, charged: false });
    }

    onStage({ stage: "encrypting" });
    const encrypted = await this.pool.take(price);
    onEncrypted();
    onStage({ stage: "charging" });
    const charge = await this.tab.charge(purchase.client, encrypted, requestId);
    return charge ? { charge, resumed: false } : this.resume(requestId);
  }

  /** The highest price is checked here, off-chain: the contract cannot see it and charges whatever the agent encrypts. */
  private async agreedPrice({ client, signedJob, job, quote, maxPrice }: Purchase<Job>): Promise<bigint> {
    let price: bigint;
    if (quote) {
      price = BigInt(quote.price);
      const message = quoteMessage({ tab: this.tab.address, client, job: signedJob, price, expires: quote.expires });
      const signer = await recoverMessageAddress({ message, signature: quote.signature }).catch(() => null);
      if (!signer || !isAddressEqual(signer, this.tab.agent.address)) throw new BillingError(400, "bad_quote", "This quote was not given to this client for this job.");
      if (quote.expires <= now()) throw new BillingError(400, "bad_quote", "This quote has expired. Ask for a new one.");
    } else {
      price = await this.priceOf({ client, job });
    }
    if (maxPrice !== undefined && price > maxPrice) {
      throw new BillingError(409, "price_above_max", "The price is above the highest price in your request. Nothing was charged. Ask for a quote to see your price.", { charged: false });
    }
    return price;
  }

  private async resume(requestId: Hex): Promise<{ charge: FoundCharge; resumed: boolean }> {
    const charge = await this.tab.findCharge(requestId);
    if (now() - charge.chargedAt > (this.options.retryWindowSeconds ?? 86_400)) {
      throw new BillingError(409, "retry_window_over", "This request was charged too long ago to be served again. Use a new nonce for a new purchase.", { requestId });
    }
    return { charge, resumed: true };
  }

  private recentRefusals(client: Address): number[] {
    return (this.refusals.get(client) ?? []).filter((at) => Date.now() - at < REFUSAL_WINDOW_MS);
  }

  private checkRefusals(client: Address) {
    if (this.recentRefusals(client).length < MAX_REFUSALS) return;
    throw new BillingError(429, "too_many_refusals", `The tab could not cover ${MAX_REFUSALS} calls in a row. Deposit more and try again in ten minutes.`, { charged: false });
  }

  private refused(client: Address) {
    this.refusals.set(client, [...this.recentRefusals(client), Date.now()]);
    if (this.refusals.size > 10_000) this.refusals.delete(this.refusals.keys().next().value!);
  }

  /** Encrypt known prices ahead of time, starting nothing after `until` (epoch ms). */
  async refill(until: number): Promise<void> {
    const prices = await this.options.prices?.();
    if (prices?.length) await this.pool.fill([...new Set(prices)], until);
  }
}
