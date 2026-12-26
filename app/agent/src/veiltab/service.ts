import { randomInt } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ZamaSDK } from "@zama-fhe/sdk";
import {
  type Abi,
  type Address,
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  encodeAbiParameters,
  getAddress,
  type Hex,
  http,
  keccak256,
  type LocalAccount,
  parseEventLogs,
  type PublicClient,
  type WalletClient,
} from "viem";
import { agentAccount } from "./account.js";
import { chain, CUSDC, deployment, type Deployment, relayUrls, veilTabAbi } from "./chain.js";
import { Decryption, NotDecryptedError } from "./decryption.js";
import { PriceBatches } from "./priceBatch.js";
import { type EncryptedInput, PricePool } from "./pricePool.js";
import { TransactionRevertedError, TxSender } from "./sender.js";
import { recall, remember } from "./store.js";
import { TRIAL_PRICES } from "./trial.js";
import { clients, decryptHandles, encryptManyBackground, zamaSdk } from "./zama.js";

const here = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PRICE = 50_000n;
/**
 * Background encryption budget within one invocation (vercel.json maxDuration: 60 s). Hitting the
 * limit kills the instance and its pool, so start nothing after 40 s and let go by 55 s.
 */
const REFILL_START_MS = 40_000;
const REFILL_END_MS = 55_000;
/** Ready demo prices kept in the shared cache for new instances, and how many of each an instance keeps for itself. */
const SHARED_DEPTH = 8;
const KEEP_LOCAL = 4;
/** With this many of every demo price in the shared cache, an instance that has made none of its own does not start. */
const SHARED_ENOUGH = 4;
const SHARED_TTL_S = 7 * 86_400;

/** A paid call answers before the platform's limit of 60 s, whatever is still missing. */
const ANSWER_BY_MS = 48_000;

export class RequestAlreadyChargedError extends Error {}
/** The charge is on-chain, but Zama has not said yet whether it was covered. The same request again picks it up. */
export class OutcomePendingError extends Error {
  constructor(readonly txHash: Hex) {
    super(`charged in ${txHash}, outcome not decrypted yet`);
  }
}

type Charge = { txHash: Hex; okHandle: Hex; block: bigint; resumed: boolean };
export type ChargeStage = "encrypting" | "charging" | "decrypting";

interface DecodedLog {
  eventName: string;
  args: Record<string, unknown>;
}

/**
 * Private price book: per-client negotiated prices in cUSDCMock base units (6 decimals).
 * Lives under the gitignored .studio/ folder; prices only ever reach the chain encrypted.
 */
export function priceFor(client: Address): bigint {
  const book = priceBook();
  const entry = [...book].find(([k]) => k.toLowerCase() === client.toLowerCase());
  return entry?.[1] ?? book.get("default") ?? DEFAULT_PRICE;
}

/** Errors name the problem only: the parser's own messages quote the text, and prices must not reach the log. */
function priceBook(): Map<string, bigint> {
  const file = process.env.VEILTAB_PRICEBOOK ?? resolve(here, "../../../../.studio/veiltab-pricebook.json");
  const raw = process.env.VEILTAB_PRICEBOOK_JSON ?? (existsSync(file) ? readFileSync(file, "utf8") : null);
  if (!raw) return new Map();
  try {
    return new Map(Object.entries(JSON.parse(raw) as Record<string, string>).map(([k, v]) => [k, BigInt(v)]));
  } catch {
    throw new Error("the price book is not a JSON object of whole numbers in base units");
  }
}

/** Every distinct price in the private book, default first, then the demo clients' public ones, for pre-encryption. */
export function knownPrices(): bigint[] {
  const book = priceBook();
  return [...new Set([book.get("default") ?? DEFAULT_PRICE, ...book.values(), ...TRIAL_PRICES])];
}

/** What a client signs. The service line is there only when the request names one. */
export function requestMessage(tab: Address, requestId: Hex, target: Address, service?: string): string {
  return `VeilTab call\ntab: ${getAddress(tab)}\nrequest: ${requestId}\ntarget: ${getAddress(target)}${service ? `\nservice: ${service}` : ""}`;
}

/**
 * The id charged on-chain. The contract charges an id once, so the id covers the whole job: the same signed request again
 * finds its charge, and the same requestId with another target or service is a new charge. The random requestId in it
 * keeps observers from guessing the target.
 */
export function chargeId(job: { client: Address; requestId: Hex; target: Address; service?: string }): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: "string" }, { type: "address" }, { type: "bytes32" }, { type: "address" }, { type: "string" }],
      ["VeilTab call", job.client, job.requestId, job.target, job.service ?? ""],
    ),
  );
}

export async function withRetry<T>(label: string, fn: () => Promise<T>, tries = 12, delayMs = 4000): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (i < tries - 1) await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw new Error(`${label} failed after ${tries} tries: ${(last as Error)?.message ?? last}`);
}

export class VeilTabAgent {
  readonly account: LocalAccount;
  readonly dep: Deployment;
  readonly abi: Abi;
  readonly publicClient: PublicClient;
  readonly walletClient: WalletClient;
  readonly sdk: ZamaSDK;
  private readonly sender: TxSender;
  readonly decryption: Decryption;

  constructor() {
    this.account = agentAccount();
    this.dep = deployment();
    this.abi = veilTabAbi();
    const c = clients(this.account);
    this.publicClient = c.publicClient as PublicClient;
    this.walletClient = c.walletClient;
    this.sdk = zamaSdk(this.account);
    this.decryption = new Decryption(
      async (handle, signal) => (await decryptHandles(this.sdk, this.tab, [handle], signal))[handle],
      () => this.read<Hex>("lifetimeRevenue"),
      `decryption-delay:${this.tab}`,
    );
    this.sender = new TxSender(
      this.account,
      this.publicClient,
      relayUrls.map((url) => createPublicClient({ chain, transport: http(url, { retryCount: 0, timeout: 5_000 }) })),
    );
  }

  get tab(): Address {
    return this.dep.veilTab;
  }

  async send(functionName: string, args: unknown[]): Promise<{ hash: Hex; block: bigint; logs: DecodedLog[] }> {
    try {
      const receipt = await this.sender.send({ address: this.tab, abi: this.abi, functionName, args });
      const logs = parseEventLogs({ abi: this.abi, logs: receipt.logs }) as unknown as DecodedLog[];
      return { hash: receipt.transactionHash, block: receipt.blockNumber, logs };
    } catch (e) {
      const revert = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
      const name = (revert as ContractFunctionRevertedError | null)?.data?.errorName;
      if (name === "RequestAlreadyCharged") throw new RequestAlreadyChargedError("request already charged");
      throw e;
    }
  }

  /** Pay gas money to another address. Only the trial setup uses it, for the demo clients' own transactions. */
  async sendGas(to: Address, value: bigint): Promise<Hex> {
    return (await this.sender.send({ address: to, value })).transactionHash;
  }

  private readonly batches = new PriceBatches((values) => encryptManyBackground(this.sdk, values, this.tab, this.account.address), knownPrices);
  private readonly pool = new PricePool((price) => this.batches.one(price));
  private readonly sharedPrices = (price: bigint) => `demo-prices:${this.tab}:${this.account.address}:${price}`;

  /**
   * A ready ciphertext of a public demo price that another instance made, for an instance that has none yet. Only demo
   * prices are shared: the cache cannot rule out that two instances take the same one, which would show that two charges
   * had the same price. For demo prices that is public anyway; a real client's ciphertext never leaves its instance.
   */
  private async takeShared(price: bigint): Promise<EncryptedInput | null> {
    const ready = (await recall<EncryptedInput[]>(this.sharedPrices(price))) ?? [];
    if (ready.length === 0) return null;
    const [taken] = ready.splice(randomInt(ready.length), 1);
    await remember(this.sharedPrices(price), ready, SHARED_TTL_S);
    return taken!;
  }

  /** A price that is ready anywhere, before waiting for an encryption. */
  private async takePrice(price: bigint, demo: boolean): Promise<{ enc: EncryptedInput; shared: boolean }> {
    if (!this.pool.has(price) && this.batches.left(price) > 0) return { enc: await this.batches.one(price), shared: false };
    const shared = demo && !this.pool.has(price) ? await this.takeShared(price) : null;
    return shared ? { enc: shared, shared: true } : { enc: await this.pool.take(price), shared: false };
  }

  /** Whether demo calls are served from the shared cache for now, so that nobody waits if this instance encrypts nothing. */
  private async demoStocked(): Promise<boolean> {
    const ready = await Promise.all(TRIAL_PRICES.map((price) => recall<EncryptedInput[]>(this.sharedPrices(price))));
    return ready.every((list) => (list?.length ?? 0) >= SHARED_ENOUGH);
  }

  private async shareSpare(): Promise<void> {
    for (const price of TRIAL_PRICES) {
      if (this.batches.left(price) <= KEEP_LOCAL) continue;
      const ready = (await recall<EncryptedInput[]>(this.sharedPrices(price))) ?? [];
      const spare = this.batches.spare(price, SHARED_DEPTH - ready.length, KEEP_LOCAL);
      if (spare.length > 0) await remember(this.sharedPrices(price), [...ready, ...spare], SHARED_TTL_S);
    }
  }

  /**
   * Top up the price pool on behalf of a request that started at `startedAt`. Hand the promise to
   * the platform's waitUntil: a serverless instance is suspended once nothing is pending, and a
   * refill makes no progress while suspended. An instance that has made no batch yet makes one only when demo prices
   * run low: one encryption is about 15 s of CPU, more than everything else in a demo call together.
   */
  async refill(startedAt: number): Promise<void> {
    if (!this.stocked && !this.primed && (await this.demoStocked())) return;
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<void>((r) => {
      timer = setTimeout(r, Math.max(0, startedAt + REFILL_END_MS - Date.now()));
    });
    await Promise.race([this.pool.fill(knownPrices(), startedAt + REFILL_START_MS).then(() => this.shareSpare()), limit]);
    clearTimeout(timer);
  }

  priceReady(price: bigint): boolean {
    return this.pool.has(price);
  }

  private primed: Promise<void> | null = null;

  /**
   * Cold-start primer. While the shared cache holds enough demo prices it encrypts nothing, unless `own` is set: a real
   * client is about to pay, and its price must be made on this instance.
   * Otherwise it encrypts the default price once, which loads the FHE public key. It waits for nothing else, so
   * neither the response nor its timing depends on the price book or on Zama's decryption; `refill` pre-encrypts the rest
   * and `decryption.recheck` signs the decryption permit.
   */
  async warm(own = false): Promise<void> {
    if (!own && !this.stocked && !this.primed && (await this.demoStocked())) {
      this.ready = true;
      return;
    }
    this.primed ??= (async () => {
      const price = knownPrices()[0]!;
      this.pool.put(price, await this.pool.take(price));
      this.ready = true;
    })().catch((e) => {
      this.primed = null;
      throw e;
    });
    return this.primed;
  }

  /** Whether this instance has finished its cold start. */
  ready = false;

  /** Whether it has also made its own prices, which a real client's call needs. */
  get stocked(): boolean {
    return this.batches.made;
  }

  /**
   * Charge one call with an encrypted price, then decrypt only the yes/no outcome.
   * Idempotent per requestId: if this client's request was already charged (for example the
   * outcome decryption failed last time), the existing charge is reused instead of charging twice.
   * `onStage` reports real progress (encrypting, charging, decrypting) for streaming clients.
   * `demoPrice` is set for demo clients only.
   */
  async charge(
    client: Address,
    requestId: Hex,
    onStage: (stage: ChargeStage, detail?: Record<string, unknown>) => void = () => {},
    demoPrice?: bigint,
  ): Promise<Charge & { ok: boolean; timings: Record<string, number> }> {
    const t0 = Date.now();
    const timings: Record<string, number> = {};
    const charge = await this.chargeOnce(client, demoPrice ?? priceFor(client), demoPrice !== undefined, requestId, onStage, () => {
      timings.encrypt = Date.now() - t0;
    });
    const { txHash, okHandle } = charge;
    timings.encrypt ??= 0;
    timings.charge = Date.now() - t0 - timings.encrypt;
    onStage("decrypting", { chargeTx: txHash });
    // Refill the pool during the KMS wait. Encryption runs in a worker thread but still competes
    // for a single vCPU, so start it once the decryption request is out.
    setTimeout(() => void this.refill(t0).catch((e) => console.warn("[veiltab] refill failed", e)), 400);
    const ok = await this.decryption.read(okHandle, t0 + ANSWER_BY_MS).catch((e) => {
      throw e instanceof NotDecryptedError ? new OutcomePendingError(txHash) : e;
    });
    timings.decrypt = Date.now() - t0 - timings.encrypt - timings.charge;
    return { ...charge, ok: ok === true, timings };
  }

  private readonly charging = new Map<Hex, { client: Address; charge: Promise<Charge> }>();

  /** Whether a paid call is being charged here right now. */
  get busy(): boolean {
    return this.charging.size > 0;
  }

  /** Overlapping copies of one request share a single charge; the contract enforces it across instances. */
  private async chargeOnce(
    client: Address,
    price: bigint,
    demo: boolean,
    requestId: Hex,
    onStage: (stage: ChargeStage, detail?: Record<string, unknown>) => void,
    onEncrypted: () => void,
  ): Promise<Charge> {
    const key = requestId.toLowerCase() as Hex;
    const running = this.charging.get(key);
    if (running) {
      if (running.client !== client) throw new RequestAlreadyChargedError("request already charged");
      onStage("charging");
      return { ...(await running.charge), resumed: true };
    }
    const charge = this.sendCharge(client, price, demo, requestId, onStage, onEncrypted).finally(() => this.charging.delete(key));
    this.charging.set(key, { client, charge });
    return charge;
  }

  private async sendCharge(
    client: Address,
    price: bigint,
    demo: boolean,
    requestId: Hex,
    onStage: (stage: ChargeStage, detail?: Record<string, unknown>) => void,
    onEncrypted: () => void,
  ): Promise<Charge> {
    onStage("encrypting");
    const [chargedFor, { enc, shared }] = await Promise.all([this.read<Address>("chargedRequest", [requestId]), this.takePrice(price, demo)]);
    onEncrypted();
    if (BigInt(chargedFor) !== 0n) {
      // Another instance may hold the same shared one, and here it could go to a real client next.
      if (!shared) this.pool.put(price, enc);
      return this.resumeCharge(client, requestId);
    }
    onStage("charging");
    try {
      const { hash, block, logs } = await this.send("charge", [client, enc.handle, enc.inputProof, requestId]);
      const charged = logs.find((l) => l.eventName === "Charged");
      if (!charged) throw new Error(`no Charged event in ${hash}`);
      return { txHash: hash, okHandle: charged.args.ok as Hex, block, resumed: false };
    } catch (e) {
      if (e instanceof RequestAlreadyChargedError || e instanceof TransactionRevertedError) return this.resumeCharge(client, requestId);
      if (!shared) throw e;
      console.warn("[veiltab] a shared price was not accepted, encrypting a new one", (e as Error).message);
      return this.sendCharge(client, price, false, requestId, onStage, () => {});
    }
  }

  /** Another copy of this request was charged first, possibly by another instance: use that charge. */
  private async resumeCharge(client: Address, requestId: Hex): Promise<Charge> {
    return withRetry("find charge", async () => {
      const chargedFor = await this.read<Address>("chargedRequest", [requestId]);
      if (BigInt(chargedFor) === 0n) throw new Error("not charged");
      if (getAddress(chargedFor) !== getAddress(client)) return null;
      return { ...(await this.findCharge(requestId)), resumed: true };
    }, 5, 500).then((charge) => {
      if (!charge) throw new RequestAlreadyChargedError("request already charged");
      return charge;
    });
  }

  private async findCharge(requestId: Hex): Promise<Omit<Charge, "resumed">> {
    const latest = await this.publicClient.getBlockNumber();
    const event = this.abi.find((x) => x.type === "event" && x.name === "Charged");
    for (let to = latest; to > 0n && latest - to < 200_000n; to -= 5_000n) {
      const from = to > 4_999n ? to - 4_999n : 0n;
      const logs = await this.publicClient.getLogs({
        address: this.tab,
        event: event as never,
        args: { requestId } as never,
        fromBlock: from,
        toBlock: to,
      });
      const hit = logs[0] as unknown as { transactionHash: Hex; blockNumber: bigint; args: { ok: Hex } } | undefined;
      if (hit) return { txHash: hit.transactionHash, okHandle: hit.args.ok, block: hit.blockNumber };
    }
    throw new Error(`charge for ${requestId} not found in recent blocks`);
  }

  async read<T>(functionName: string, args: unknown[] = [], blockNumber?: bigint): Promise<T> {
    return (await this.publicClient.readContract({ address: this.tab, abi: this.abi, functionName, args, blockNumber })) as T;
  }

  /** Agent-only view: revenue figures the agent may decrypt. */
  async revenueView(): Promise<{ revenue: bigint; lifetimeRevenue: bigint }> {
    const revenue = await this.read<Hex>("revenue");
    const lifetime = await this.read<Hex>("lifetimeRevenue");
    const clear = await withRetry("decrypt revenue", () => decryptHandles(this.sdk, this.tab, [revenue, lifetime]));
    return { revenue: BigInt(clear[revenue] ?? 0n), lifetimeRevenue: BigInt(clear[lifetime] ?? 0n) };
  }

  async clientSpend(client: Address): Promise<bigint> {
    const spent = await this.read<Hex>("spentOf", [client]);
    const clear = await withRetry("decrypt spend", () => decryptHandles(this.sdk, this.tab, [spent]));
    return BigInt(clear[spent] ?? 0n);
  }

  /** What any observer of BSC testnet can see about this tab. */
  async observerView(fromBlocksAgo = 40_000n) {
    const latest = await this.publicClient.getBlockNumber();
    const fromBlock = latest > fromBlocksAgo ? latest - fromBlocksAgo : 0n;
    const raw = await getLogsChunked(this.publicClient, this.tab, fromBlock, latest);
    const events = parseEventLogs({ abi: this.abi, logs: raw }).map((l) => ({
      event: l.eventName,
      block: l.blockNumber.toString(),
      tx: l.transactionHash,
      args: Object.fromEntries(
        Object.entries((l as unknown as { args: Record<string, unknown> }).args).map(([k, v]) => [k, String(v)]),
      ),
    }));
    return {
      tab: this.tab,
      token: CUSDC,
      agent: this.dep.agent,
      fromBlock: fromBlock.toString(),
      toBlock: latest.toString(),
      events: events.reverse(),
    };
  }
}

async function getLogsChunked(client: PublicClient, address: Address, from: bigint, to: bigint) {
  const out = [];
  const step = 5_000n;
  for (let start = from; start <= to; start += step) {
    const end = start + step - 1n > to ? to : start + step - 1n;
    out.push(...(await client.getLogs({ address, fromBlock: start, toBlock: end })));
  }
  return out;
}
