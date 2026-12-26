import type { Hex } from "viem";
import { recall, remember } from "./store.js";

/** Zama's key service answers in 3 to 14 s. After this long it is not coming in time for this request. */
const PATIENCE_MS = 25_000;
/** A value given less time than this says nothing about Zama. */
const FAIR_MS = 15_000;
const DELAY_TTL_S = 86_400;

export class NotDecryptedError extends Error {}

interface Delay {
  since: number;
  /** The value that got no answer. New charges stop then, so there is hardly a newer one. */
  handle: Hex;
}

type Clear = bigint | boolean | string | undefined;

/**
 * Decrypts with a time limit, and remembers for all server instances when Zama does not answer. An outage can hit new
 * values only, so a delay ends when the value that showed it can be read, not when some older one can.
 */
export class Decryption {
  private checking: Promise<void> | null = null;
  private primed = false;

  constructor(
    private readonly decrypt: (handle: Hex, signal: AbortSignal) => Promise<Clear>,
    /** Any value this agent may read, to load what a first decryption needs. */
    private readonly sample: () => Promise<Hex>,
    private readonly key: string,
    private readonly patience = PATIENCE_MS,
    private readonly fair = FAIR_MS,
  ) {}

  /** Since when new values cannot be decrypted, or null. */
  async delayedSince(): Promise<number | null> {
    return (await recall<Delay>(this.key))?.since ?? null;
  }

  /** The value behind a handle, or NotDecryptedError when there is no answer in time. */
  async read(handle: Hex, until = Number.POSITIVE_INFINITY): Promise<Clear> {
    const started = Date.now();
    const limit = Math.max(0, Math.min(this.patience, until - started));
    const stop = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        stop.abort();
        reject(new NotDecryptedError(`no decryption within ${limit} ms`));
      }, limit);
    });
    try {
      const value = await Promise.race([this.keepTrying(handle, stop.signal), late]);
      this.primed = true;
      if ((await recall<Delay>(this.key))?.handle === handle) await remember(this.key, null, DELAY_TTL_S);
      return value;
    } catch (e) {
      if (Date.now() - started >= this.fair) await remember(this.key, (await recall<Delay>(this.key)) ?? ({ since: started, handle } satisfies Delay), DELAY_TTL_S);
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Whether the delay is over, or on a new instance whether decryption works at all. One check at a time, never throws. */
  recheck(): Promise<void> {
    this.checking ??= (async () => {
      const handle = (await recall<Delay>(this.key))?.handle ?? (this.primed ? null : await this.sample());
      if (handle) await this.read(handle);
    })()
      .catch((e) => console.warn("[veiltab] decryption check:", (e as Error).message))
      .finally(() => (this.checking = null));
    return this.checking;
  }

  /** The node behind the relayer can be a few blocks late, so an error is tried again until time is up. */
  private async keepTrying(handle: Hex, signal: AbortSignal): Promise<Clear> {
    let last = "";
    while (!signal.aborted) {
      try {
        const value = await this.decrypt(handle, signal);
        if (value === undefined) throw new Error("the answer has no value for this handle");
        return value;
      } catch (e) {
        if (!signal.aborted && last !== (last = (e as Error).message)) console.warn("[veiltab] decryption failed, trying again", last);
        await new Promise((r) => setTimeout(r, 1_000));
      }
    }
    throw new NotDecryptedError("stopped");
  }
}
