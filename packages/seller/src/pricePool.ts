import type { Hex } from "viem";

export type EncryptedInput = { handle: Hex; inputProof: Hex };

/** Ciphertexts kept ready per price: one encryption takes ~10 s of CPU on a one-vCPU instance, so two cover a burst. */
const DEPTH = 2;
/** A socket that died while a serverless instance was suspended can hang; give up and encrypt again. */
const ENCRYPT_TIMEOUT_MS = 30_000;
const MAX_FAILURES = 2;

type Waiter = { resolve: (enc: EncryptedInput) => void; reject: (e: Error) => void };

/**
 * Single-use pre-encrypted price inputs, keyed by cleartext price (never by client). Encryption is
 * pure CPU, so one queue runs one at a time: a call that finds nothing ready goes first and takes
 * the ciphertext already being made for its price instead of starting a competing one. A ciphertext
 * leaves the pool when taken, so observers cannot link two charges by a repeated handle.
 */
export class PricePool {
  private readonly ready = new Map<bigint, EncryptedInput[]>();
  private readonly waiting = new Map<bigint, Waiter[]>();
  private prices: bigint[] = [];
  private fillUntil = 0;
  private running: Promise<void> | null = null;

  constructor(private readonly encrypt: (price: bigint) => Promise<EncryptedInput>) {}

  has(price: bigint): boolean {
    return this.count(price) > 0;
  }

  take(price: bigint): Promise<EncryptedInput> {
    const enc = this.ready.get(price)?.shift();
    if (enc) return Promise.resolve(enc);
    return new Promise((resolve, reject) => {
      this.waiting.set(price, [...(this.waiting.get(price) ?? []), { resolve, reject }]);
      this.start();
    });
  }

  /** Add a ciphertext that never reached the chain. */
  put(price: bigint, enc: EncryptedInput): void {
    const waiter = this.waiting.get(price)?.shift();
    if (waiter) waiter.resolve(enc);
    else this.ready.set(price, [...(this.ready.get(price) ?? []), enc]);
  }

  /**
   * Top up every price, earlier ones first at each level, starting no encryption after `until`
   * (epoch ms) unless a call is waiting for it. Resolves when the queue is idle.
   */
  fill(prices: bigint[], until: number): Promise<void> {
    this.prices = prices;
    this.fillUntil = Math.max(this.fillUntil, until);
    return this.start();
  }

  private count(price: bigint): number {
    return this.ready.get(price)?.length ?? 0;
  }

  private next(): bigint | undefined {
    for (const [price, waiters] of this.waiting) if (waiters.length > 0) return price;
    if (Date.now() >= this.fillUntil) return undefined;
    return this.prices.filter((p) => this.count(p) < DEPTH).sort((a, b) => this.count(a) - this.count(b))[0];
  }

  private start(): Promise<void> {
    this.running ??= this.run();
    return this.running;
  }

  private async run(): Promise<void> {
    await null;
    try {
      let failures = 0;
      for (let price = this.next(); price !== undefined; price = this.next()) {
        try {
          this.put(price, await withTimeout(this.encrypt(price)));
          failures = 0;
        } catch (e) {
          console.warn("[veiltab] price encryption failed", (e as Error).message);
          if (++failures < MAX_FAILURES) continue;
          for (const waiters of this.waiting.values()) for (const w of waiters.splice(0)) w.reject(e as Error);
          return;
        }
      }
    } finally {
      this.running = null;
    }
  }
}

function withTimeout<T>(job: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("encryption timed out")), ENCRYPT_TIMEOUT_MS);
  });
  return Promise.race([job, timeout]).finally(() => clearTimeout(timer));
}
