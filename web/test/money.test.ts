import assert from "node:assert/strict";
import { test } from "node:test";
import { cusdcUnits } from "../src/amount.ts";
import { paidCall } from "../src/paidCall.ts";
import { confirmed } from "../src/wallet.ts";

test("reads amounts as people type them, and refuses what could mean two things", () => {
  const good: [string, bigint][] = [["1.5", 1_500_000n], ["1,5", 1_500_000n], [" 2 ", 2_000_000n], ["0,125", 125_000n], [".5", 500_000n], ["1.", 1_000_000n], ["", 0n], ["0.000001", 1n], ["1000", 1_000_000_000n], ["18446744073709.551615", 2n ** 64n - 1n]];
  for (const [typed, units] of good) assert.equal(cusdcUnits(typed), units, typed);
  for (const typed of ["1,000", "12,345", "1,000.50", "1.2345678", "0.0000005", "-1", "1e3", "abc", "1.000,5", "1 000", "18446744073709.551616"]) assert.equal(cusdcUnits(typed), -1n, typed);
});

const hash = `0x${"a".repeat(64)}` as const;
const mined = `0x${"b".repeat(64)}` as const;
/** A chain where the wallet did `reason` to the transaction before it was mined. */
const chain = (reason?: "repriced" | "cancelled" | "replaced", status = "success") =>
  ({
    waitForTransactionReceipt: async ({ onReplaced }: { onReplaced(r: object): void }) => {
      if (reason) onReplaced({ reason });
      return { status, transactionHash: reason ? mined : hash };
    },
  }) as never;

test("a transaction counts as done only if the one that was sent went through", async () => {
  assert.equal(await confirmed(chain(), hash, "deposit"), hash);
  assert.equal(await confirmed(chain("repriced"), hash, "deposit"), mined);
  await assert.rejects(confirmed(chain("cancelled"), hash, "deposit"), /cancelled or replaced/);
  await assert.rejects(confirmed(chain("replaced"), hash, "deposit"), /cancelled or replaced/);
  await assert.rejects(confirmed(chain(undefined, "reverted"), hash, "deposit"), /deposit reverted/);
  const lost = { waitForTransactionReceipt: async () => Promise.reject(new Error("timeout")) } as never;
  await assert.rejects(confirmed(lost, hash, "deposit"), /may still go through/);
});

test("a broken answer is reported as one, and never says that calling again is free", async (t) => {
  const reply = (text: string, type: string, status = 200) => t.mock.method(globalThis, "fetch", async () => new Response(text, { status, headers: { "content-type": type } }));
  reply("<h1>504</h1>", "text/html", 504);
  await assert.rejects(paidCall("/veiltab/call", {}, () => {}), { message: "The agent gave no usable answer (HTTP 504)." });
  reply('{"stage":"charging"}\n', "application/x-ndjson");
  await assert.rejects(paidCall("/veiltab/call", {}, () => {}), { message: "The agent closed the connection before the call finished." });
});
