import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ZamaSDK } from "@zama-fhe/sdk";
import {
  type Abi,
  type Address,
  BaseError,
  ContractFunctionRevertedError,
  getAddress,
  type Hex,
  type LocalAccount,
  parseEventLogs,
  type PublicClient,
  type WalletClient,
} from "viem";
import { agentAccount } from "./account.js";
import { CUSDC, deployment, type Deployment, veilTabAbi } from "./chain.js";
import { clients, decryptHandles, encryptU64, encryptU64Background, zamaSdk } from "./zama.js";

const here = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PRICE = 50_000n;
/** Ciphertexts kept ready per price: one encryption takes ~10 s of CPU on a one-vCPU instance, so two cover a burst. */
const POOL_DEPTH = 2;

export class RequestAlreadyChargedError extends Error {}

export type ChargeStage = "encrypting" | "charging" | "decrypting";
type EncryptedInput = { handle: Hex; inputProof: Hex };

interface DecodedLog {
  eventName: string;
  args: Record<string, unknown>;
}

/**
 * Private price book: per-client negotiated prices in cUSDCMock base units (6 decimals).
 * Lives under the gitignored .studio/ folder; prices only ever reach the chain encrypted.
 */
export function priceFor(client: Address): bigint {
  const file =
    process.env.VEILTAB_PRICEBOOK ?? resolve(here, "../../../../.studio/veiltab-pricebook.json");
  const raw = process.env.VEILTAB_PRICEBOOK_JSON ?? (existsSync(file) ? readFileSync(file, "utf8") : null);
  if (!raw) return DEFAULT_PRICE;
  const book = JSON.parse(raw) as Record<string, string>;
  const entry = Object.entries(book).find(([k]) => k.toLowerCase() === client.toLowerCase());
  return BigInt(entry?.[1] ?? book.default ?? DEFAULT_PRICE);
}

/** Every distinct price in the private book (plus the default), for pre-encryption at warm-up. */
export function knownPrices(): bigint[] {
  const file =
    process.env.VEILTAB_PRICEBOOK ?? resolve(here, "../../../../.studio/veiltab-pricebook.json");
  const raw = process.env.VEILTAB_PRICEBOOK_JSON ?? (existsSync(file) ? readFileSync(file, "utf8") : null);
  const book = raw ? (JSON.parse(raw) as Record<string, string>) : {};
  return [...new Set([String(book.default ?? DEFAULT_PRICE), ...Object.values(book)])].map(BigInt);
}

export function requestMessage(tab: Address, requestId: Hex, target: Address): string {
  return `VeilTab call\ntab: ${getAddress(tab)}\nrequest: ${requestId}\ntarget: ${getAddress(target)}`;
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

  constructor() {
    this.account = agentAccount();
    this.dep = deployment();
    this.abi = veilTabAbi();
    const c = clients(this.account);
    this.publicClient = c.publicClient as PublicClient;
    this.walletClient = c.walletClient;
    this.sdk = zamaSdk(this.account);
  }

  get tab(): Address {
    return this.dep.veilTab;
  }

  async send(functionName: string, args: unknown[]): Promise<{ hash: Hex; logs: DecodedLog[] }> {
    const gasPrice = await this.publicClient.getGasPrice();
    let hash: Hex;
    try {
      // writeContract estimates gas first, so a revert (for example RequestAlreadyCharged) surfaces
      // here before anything is broadcast; no separate simulate round-trip.
      hash = await this.walletClient.writeContract({
        address: this.tab,
        abi: this.abi,
        functionName,
        args,
        account: this.account,
        chain: this.walletClient.chain,
        type: "legacy",
        gasPrice,
      });
    } catch (e) {
      const revert = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
      const name = (revert as ContractFunctionRevertedError | null)?.data?.errorName;
      if (name === "RequestAlreadyCharged") throw new RequestAlreadyChargedError("request already charged");
      throw e;
    }
    const receipt = await this.publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`${functionName} reverted: ${hash}`);
    return { hash, logs: parseEventLogs({ abi: this.abi, logs: receipt.logs }) as unknown as DecodedLog[] };
  }

  /**
   * One-time encrypted price inputs, keyed by cleartext price (never by client). Encrypting an
   * input means a local ZK proof plus a relayer round-trip (4 s on a laptop, ~10 s of CPU on a
   * one-vCPU function), so the agent keeps a few ready per price, refilled off-thread while the
   * KMS decrypts the previous charge. Each ciphertext is used
   * once, so observers cannot link two charges by a repeated handle.
   */
  private readonly pool = new Map<string, EncryptedInput[]>();
  private readonly refilling = new Map<string, Promise<void>>();

  private takeEncryptedPrice(price: bigint): EncryptedInput | undefined {
    return this.pool.get(price.toString())?.shift();
  }

  refillPrice(price: bigint, target = POOL_DEPTH): Promise<void> {
    const key = price.toString();
    const running = this.refilling.get(key);
    if (running) return running;
    const job = (async () => {
      while ((this.pool.get(key)?.length ?? 0) < target) {
        const enc = await encryptU64Background(this.sdk, price, this.tab, this.account.address);
        this.pool.set(key, [...(this.pool.get(key) ?? []), enc]);
      }
    })()
      .catch((e) => console.warn("[veiltab] price pre-encryption failed", (e as Error).message))
      .finally(() => this.refilling.delete(key));
    this.refilling.set(key, job);
    return job;
  }

  pooledPrices(): Record<string, number> {
    return Object.fromEntries([...this.pool].map(([k, v]) => [k, v.length]));
  }

  private primed: Promise<Record<string, number>> | null = null;

  /**
   * Cold-start primer: loads the FHE public key, signs the agent's decryption permit and fills the
   * price pool, so the first paid call after a cold start costs the same as a warm one. Later calls
   * only top the pool back up (a no-op when it is full).
   */
  async warm(): Promise<Record<string, number>> {
    const fill = () => Promise.all(knownPrices().map((p) => this.refillPrice(p)));
    if (this.primed) {
      const t0 = Date.now();
      await Promise.all([this.primed, fill()]);
      return { refill: Date.now() - t0 };
    }
    this.primed = (async () => {
      const timings: Record<string, number> = {};
      const t0 = Date.now();
      await Promise.all([
        fill().then(() => (timings.encryptPool = Date.now() - t0)),
        this.read<Hex>("lifetimeRevenue")
          .then((h) => withRetry("prime permit", () => decryptHandles(this.sdk, this.tab, [h]), 3, 1000))
          .then(() => (timings.decryptPermit = Date.now() - t0)),
      ]);
      timings.total = Date.now() - t0;
      return timings;
    })().catch((e) => {
      this.primed = null;
      throw e;
    });
    return this.primed;
  }

  /**
   * Charge one call with an encrypted price, then decrypt only the yes/no outcome.
   * Idempotent per requestId: if this client's request was already charged (for example the
   * outcome decryption failed last time), the existing charge is reused instead of charging twice.
   * `onStage` reports real progress (encrypting, charging, decrypting) for streaming clients.
   */
  async charge(
    client: Address,
    requestId: Hex,
    onStage: (stage: ChargeStage, detail?: Record<string, unknown>) => void = () => {},
  ): Promise<{ ok: boolean; txHash: Hex; okHandle: Hex; resumed: boolean; timings: Record<string, number> }> {
    const t0 = Date.now();
    const timings: Record<string, number> = {};
    const price = priceFor(client);
    const pooled = this.takeEncryptedPrice(price);
    onStage("encrypting", { pooled: Boolean(pooled) });
    const [chargedFor, enc] = await Promise.all([
      this.read<Address>("chargedRequest", [requestId]),
      pooled ? Promise.resolve(pooled) : encryptU64(this.sdk, price, this.tab, this.account.address),
    ]);
    timings.encrypt = Date.now() - t0;
    let txHash: Hex;
    let okHandle: Hex;
    let resumed = false;
    if (BigInt(chargedFor) !== 0n) {
      if (pooled) this.pool.get(price.toString())?.unshift(pooled);
      if (getAddress(chargedFor) !== getAddress(client)) throw new RequestAlreadyChargedError("request already charged");
      ({ txHash, okHandle } = await this.findCharge(requestId));
      resumed = true;
    } else {
      onStage("charging");
      const { hash, logs } = await this.send("charge", [client, enc.handle, enc.inputProof, requestId]);
      const charged = logs.find((l) => l.eventName === "Charged");
      if (!charged) throw new Error(`no Charged event in ${hash}`);
      txHash = hash;
      okHandle = charged.args.ok as Hex;
    }
    timings.charge = Date.now() - t0 - timings.encrypt;
    onStage("decrypting", { chargeTx: txHash });
    // Refill the pool during the KMS wait. Proof generation runs in a worker thread; it still
    // competes for a single vCPU, so start it once the decryption request is out.
    const refill = new Promise<void>((r) => setTimeout(() => void this.refillPrice(price).then(r), 400));
    const clear = await withRetry("decrypt charge outcome", () => decryptHandles(this.sdk, this.tab, [okHandle]), 30, 1000);
    timings.decrypt = Date.now() - t0 - timings.encrypt - timings.charge;
    // The next ciphertext is usually ready by now; give it a moment so a frozen serverless
    // instance does not leave the pool empty, but never hold the response for long.
    await Promise.race([refill, new Promise((r) => setTimeout(r, 1500))]);
    return { ok: clear[okHandle] === true, txHash, okHandle, resumed, timings };
  }

  private async findCharge(requestId: Hex): Promise<{ txHash: Hex; okHandle: Hex }> {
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
      const hit = logs[0] as unknown as { transactionHash: Hex; args: { ok: Hex } } | undefined;
      if (hit) return { txHash: hit.transactionHash, okHandle: hit.args.ok };
    }
    throw new Error(`charge for ${requestId} not found in recent blocks`);
  }

  async read<T>(functionName: string, args: unknown[] = []): Promise<T> {
    return (await this.publicClient.readContract({ address: this.tab, abi: this.abi, functionName, args })) as T;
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
