import { getCache } from "@vercel/functions";

/**
 * Small shared memory between server instances: Vercel's Runtime Cache in production, this process elsewhere.
 * Best effort by design. An entry can vanish and two writers can overwrite each other, so nothing about money
 * depends on it: the contract alone decides what is charged.
 */
const cache = () => getCache({ namespace: "veiltab" });

export async function recall<T>(key: string): Promise<T | null> {
  try {
    return ((await cache().get(key)) as T | undefined) ?? null;
  } catch {
    return null;
  }
}

export async function remember(key: string, value: unknown, ttlSeconds: number): Promise<void> {
  try {
    await cache().set(key, value, { ttl: ttlSeconds });
  } catch (e) {
    console.warn("[veiltab] shared cache write failed", (e as Error).message);
  }
}

/** Newest first, capped. */
export async function appendTo<T>(key: string, entry: T, max: number, ttlSeconds: number): Promise<void> {
  const list = (await recall<T[]>(key)) ?? [];
  await remember(key, [entry, ...list].slice(0, max), ttlSeconds);
}
