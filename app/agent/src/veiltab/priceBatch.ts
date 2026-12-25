import { randomInt } from "node:crypto";
import type { EncryptedInput } from "./pricePool.js";

/**
 * Prices per encryption. The proof takes about 15 s of CPU on a one-vCPU instance whether it covers one value or thirty-two.
 * Always the same number, because it can be read from a charge and would otherwise hint at how many prices exist.
 */
export const BATCH = 32;

/**
 * Makes many single-use price ciphertexts with one encryption and hands them out one by one. Every ciphertext has its own
 * handle. A handle shows its place in the batch, so prices are put in random places: neither the handle nor the shared
 * proof says which charges had the same price.
 */
export class PriceBatches {
  private readonly stock = new Map<bigint, EncryptedInput[]>();
  /** Whether a batch was ever made here. */
  made = false;

  constructor(
    private readonly encrypt: (values: bigint[]) => Promise<EncryptedInput[]>,
    private readonly prices: () => bigint[],
  ) {}

  /** One ciphertext of this price: at once from an earlier batch, or from a new one. */
  async one(price: bigint): Promise<EncryptedInput> {
    if (!this.left(price)) {
      const values = layout(price, this.prices());
      const inputs = await this.encrypt(values);
      this.made = true;
      values.forEach((value, i) => this.stock.set(value, [...(this.stock.get(value) ?? []), inputs[i]!]));
    }
    return this.stock.get(price)!.shift()!;
  }

  left(price: bigint): number {
    return this.stock.get(price)?.length ?? 0;
  }

  /** Gives away up to `count` ciphertexts of this price, but keeps `keep` here. */
  spare(price: bigint, count: number, keep: number): EncryptedInput[] {
    return this.stock.get(price)?.splice(0, Math.max(0, Math.min(count, this.left(price) - keep))) ?? [];
  }
}

/** The batch's prices in random order: the one asked for first, then every known price in turn until it is full. */
export function layout(price: bigint, known: bigint[]): bigint[] {
  const turn = shuffled([...new Set(known)].filter((p) => p !== price));
  const all = [price, ...turn];
  return shuffled(Array.from({ length: BATCH }, (_, i) => all[i % all.length]!));
}

function shuffled<T>(items: T[]): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [items[i], items[j]] = [items[j]!, items[i]!];
  }
  return items;
}
