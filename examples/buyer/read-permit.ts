import { accountFromKey, createReader, createVeilTab, grantReadPermit, type PermitStorage } from "@veiltab/client";

// One readable line instead of a stack trace.
process.on("uncaughtException", (e: Error & { shortMessage?: string }) => {
  console.error(e.shortMessage ?? e.message);
  process.exit(1);
});

// Somewhere to keep the permit: a file, a database row. Here, memory.
const kept = new Map<string, unknown>();
const storage: PermitStorage = {
  get: async <T>(key: string) => (kept.get(key) as T | undefined) ?? null,
  set: async (key, value) => void kept.set(key, value),
  delete: async (key) => void kept.delete(key),
};

// Once, where the wallet key is: allow reading this tab for one day.
const account = accountFromKey(process.env.BUYER_PRIVATE_KEY);
const veiltab = createVeilTab({ account });
const seller = await veiltab.findSeller();
await grantReadPermit({ account, tabs: [seller.tab], storage, days: 1 });
veiltab.dispose();

// Anywhere else, with the permit and without the key: a dashboard, a cron job, an AI tool.
const reader = createReader({ address: account.address, storage });
console.log(await reader.state(seller.tab));
reader.dispose();
