/**
 * End to end on BSC testnet: a seller with its own tab, billed by clients that are not the seller.
 *
 *   SELLER_PRIVATE_KEY=0x… CLIENT_KEYS=0x…,0x…,0x… AUDITOR_PRIVATE_KEY=0x… pnpm --filter @veiltab/seller e2e
 *
 * The seller needs about 0.002 tBNB and passes some on to the clients. TAB_ADDRESS reuses a tab. The seller runs as a
 * separate process (example/seller.ts) and the clients reach it over HTTP only.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { type Address, createWalletClient, formatEther, type Hex, http, type LocalAccount, maxUint256, parseAbi, parseEther, parseEventLogs, recoverMessageAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { bscTestnet } from "viem/chains";
import { createSeller, CUSDC, REGISTRY } from "../src/index.js";
import { callMessage, type Json, openQuote, type PaidBody, quoteMessage, quoteRequestMessage, randomNonce, replyKeyPair, type SealedQuote, type SignedQuote } from "../src/protocol.js";
import { checkEndpoint, readListings, registryAbi, veilTabAbi } from "../src/registry.js";
import { withRetry } from "../src/tab.js";
import { decryptHandles, encryptU64, publicClientFor, zamaSdk } from "../src/zama.js";

const RPC = process.env.VEILTAB_RPC_URL ?? "https://bsc-testnet-rpc.publicnode.com";
const USDC: Address = "0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC";
const PORT = "8787";
const URL = `http://127.0.0.1:${PORT}`;
const erc20 = parseAbi(["function mint(address to, uint256 amount)"]);
const ctoken = parseAbi(["function setOperator(address operator, uint48 until)", "function confidentialBalanceOf(address) view returns (bytes32)"]);

const chain = publicClientFor(RPC);
const seller = privateKeyToAccount(process.env.SELLER_PRIVATE_KEY as Hex);
const auditor = privateKeyToAccount(process.env.AUDITOR_PRIVATE_KEY as Hex);
const clients = (process.env.CLIENT_KEYS as string).split(",").map((k) => privateKeyToAccount(k as Hex));
const [alice, bob, carol] = clients as [LocalAccount, LocalAccount, LocalAccount];
const sdks = new Map([seller, auditor, ...clients].map((a) => [a.address, zamaSdk(a, chain, RPC)]));

const t0 = Date.now();
const log = (what: string, detail: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ s: Math.round((Date.now() - t0) / 100) / 10, what, ...detail }, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));

async function send(who: LocalAccount, address: Address, abi: readonly unknown[], functionName: string, args: unknown[]) {
  const wallet = createWalletClient({ account: who, chain: bscTestnet, transport: http(RPC) });
  const hash = await wallet.writeContract({ address, abi, functionName, args } as never);
  const receipt = await chain.waitForTransactionReceipt({ hash });
  assert.equal(receipt.status, "success", functionName);
  return receipt;
}
const decrypt = async (who: LocalAccount, at: Address, handle: Hex) =>
  (await withRetry("decrypt", () => decryptHandles(sdks.get(who.address)!, at, [handle]), 20, 1500))[handle];
const refused = (who: LocalAccount, at: Address, handle: Hex) =>
  assert.rejects(decryptHandles(sdks.get(who.address)!, at, [handle]), (e: Error) => /not entitled|not authorized|not allowed/i.test(e.message) || Promise.reject(e));

// ---------- seller's tab ----------
let tab = process.env.TAB_ADDRESS as Address | undefined;
if (!tab) {
  const receipt = await send(seller, REGISTRY, registryAbi, "createTab", [60n]);
  tab = parseEventLogs({ abi: registryAbi, logs: receipt.logs, eventName: "TabCreated" })[0]!.args.tab;
  log("seller created its own tab", { tab, agent: seller.address, tx: receipt.transactionHash, gas: receipt.gasUsed });
}
const TAB = tab;
const read = (functionName: "creditOf" | "spentOf" | "revenue" | "lifetimeRevenue", ...args: Address[]) =>
  chain.readContract({ address: TAB, abi: veilTabAbi, functionName, args } as never) as Promise<Hex>;
assert.equal(await chain.readContract({ address: TAB, abi: veilTabAbi, functionName: "agent" }), seller.address);
const spent = async (who: LocalAccount) => BigInt((await decrypt(who, TAB, await read("spentOf", who.address))) ?? 0n);

// ---------- seller's server ----------
const start = async () => {
  const child = spawn("npx", ["tsx", "example/seller.ts"], {
    env: { ...process.env, TAB_ADDRESS: TAB, PORT, PRICES_JSON: JSON.stringify({ default: "20000", [bob.address]: "12000" }), CLIENT_KEYS: "", AUDITOR_PRIVATE_KEY: "" },
    stdio: ["ignore", "pipe", "inherit"],
    detached: true,
  });
  await new Promise<void>((resolve, reject) => {
    child.stdout.on("data", (d) => String(d).includes("ready") && resolve());
    child.on("exit", () => reject(new Error("the seller stopped")));
  });
  return () => process.kill(-child.pid!);
};
let stop = await start();

const post = async (path: string, body: object) => {
  const res = await fetch(URL + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
};
async function buy(who: LocalAccount, job: Json, o: { nonce?: Hex; maxPrice?: bigint; quote?: SignedQuote } = {}) {
  const terms = { tab: TAB, client: who.address, job, nonce: o.nonce ?? randomNonce(), maxPrice: o.maxPrice, expires: Math.floor(Date.now() / 1000) + 300 };
  const signature = await who.signMessage({ message: callMessage(terms) });
  return post("/call", { ...terms, maxPrice: terms.maxPrice?.toString(), signature, quote: o.quote });
}
async function quote(who: LocalAccount, job: Json) {
  const keys = await replyKeyPair();
  const terms = { tab: TAB, client: who.address, job, replyKey: keys.publicKey, expires: Math.floor(Date.now() / 1000) + 300 };
  const out = await post("/quote", { ...terms, signature: await who.signMessage({ message: quoteRequestMessage(terms) }) });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  const q = await openQuote(out.body as SealedQuote, keys);
  const message = quoteMessage({ tab: TAB, client: who.address, job, price: BigInt(q.price), expires: q.expires });
  assert.equal(await recoverMessageAddress({ message, signature: q.signature }), seller.address);
  return q;
}

try {
  assert.equal((await checkEndpoint({ endpoint: URL, tab: TAB, agent: seller.address })).state, "confirmed");
  log("the server names this tab and agent");

  // ---------- clients ----------
  if (BigInt(await read("creditOf", alice.address)) === 0n) {
    const early = await buy(alice, { blocks: 1 });
    assert.deepEqual([early.status, early.body.code], [402, "no_tab"]);
    log("a client without a tab is refused before any gas is spent");
  }
  for (const who of clients) {
    if (BigInt(await read("creditOf", who.address)) !== 0n) continue;
    if ((await chain.getBalance({ address: who.address })) < parseEther("0.0002")) {
      const wallet = createWalletClient({ account: seller, chain: bscTestnet, transport: http(RPC) });
      await chain.waitForTransactionReceipt({ hash: await wallet.sendTransaction({ to: who.address, value: parseEther("0.0003") }) });
    }
    await send(who, USDC, erc20, "mint", [who.address, 2_000_000n]);
    await sdks.get(who.address)!.createWrappedToken(CUSDC).shield(2_000_000n);
    await send(who, CUSDC, ctoken, "setOperator", [TAB, Math.floor(Date.now() / 1000) + 30 * 86400]);
    const enc = await encryptU64(sdks.get(who.address)!, 100_000n, TAB, who.address);
    const { transactionHash } = await send(who, TAB, veilTabAbi, "deposit", [enc.handle, enc.inputProof]);
    log("client opened a tab with an encrypted deposit", { client: who.address, tx: transactionHash });
  }
  const before = await Promise.all(clients.map(spent));

  // ---------- private prices ----------
  const [qa, qb] = [await quote(alice, { blocks: 3 }), await quote(bob, { blocks: 3 })];
  assert.deepEqual([qa.price, qb.price], ["20000", "12000"]);
  log("each client got its own price in a sealed, signed quote", { alice: qa.price, bob: qb.price });
  const stolen = await buy(alice, { blocks: 3 }, { quote: qb });
  assert.equal(stolen.body.code, "bad_quote");
  const tooDear = await buy(alice, { blocks: 3 }, { maxPrice: 19_999n });
  assert.deepEqual([tooDear.status, tooDear.body.code], [409, "price_above_max"]);
  log("another client's quote and a too low maximum are refused without a charge");

  // ---------- one charge per request ----------
  const nonce = randomNonce();
  const [first, copy] = await Promise.all([buy(alice, { blocks: 3 }, { nonce, maxPrice: 20_000n, quote: qa }), buy(alice, { blocks: 3 }, { nonce, maxPrice: 20_000n })]);
  assert.deepEqual([first.status, copy.status], [200, 200], JSON.stringify([first.body, copy.body]));
  assert.equal(first.body.chargeTx, copy.body.chargeTx);
  assert.equal((first.body as PaidBody<{ blocks: unknown[] }>).result.blocks.length, 3);
  assert.equal((await spent(alice)) - before[0]!, 20_000n);
  log("alice paid once for two copies of one request, at the quoted price", { tx: first.body.chargeTx, timings: first.body.timings });

  stop();
  stop = await start();
  const again = await buy(alice, { blocks: 3 }, { nonce });
  assert.deepEqual([again.status, again.body.resumed, again.body.chargeTx], [200, true, first.body.chargeTx]);
  assert.equal((await spent(alice)) - before[0]!, 20_000n);
  log("after a server restart the same request is served from the charge on-chain, not charged again");
  const other = await buy(alice, { blocks: 1 }, { nonce });
  assert.equal(other.status, 200);
  assert.notEqual(other.body.chargeTx, first.body.chargeTx);
  assert.equal((await spent(alice)) - before[0]!, 40_000n);
  log("the same nonce with another job is a new purchase", { tx: other.body.chargeTx });

  // ---------- simultaneous clients ----------
  const both = await Promise.all([buy(bob, { blocks: 2 }), buy(carol, { blocks: 2 })]);
  assert.deepEqual(both.map((x) => x.status), [200, 200], JSON.stringify(both.map((x) => x.body)));
  assert.deepEqual([(await spent(bob)) - before[1]!, (await spent(carol)) - before[2]!], [12_000n, 20_000n]);
  log("two clients at once, each charged its own price", { bob: both[0]!.body.chargeTx, carol: both[1]!.body.chargeTx, timings: both.map((x) => x.body.timings) });
  await refused(alice, TAB, await read("spentOf", bob.address));
  await refused(alice, TAB, await read("revenue"));
  log("the KMS refuses alice bob's spend and the seller's revenue");

  // ---------- the seller's books ----------
  const { books } = createSeller({ signer: seller, tab: TAB, name: "", service: "", price: () => 0n, handler: () => null });
  const revenue = await books.revenue();
  const total = (await Promise.all(clients.map(spent))).reduce((a, b) => a + b, 0n);
  assert.equal(revenue.lifetime, total);
  assert.equal(await books.spentBy(bob.address), await spent(bob));
  log("the seller reads its revenue, which equals what the clients spent", { ...revenue });

  const appointed = await books.setAuditor(auditor.address);
  const closed = await books.closePeriod();
  const report = await chain.readContract({ address: TAB, abi: veilTabAbi, functionName: "reportOf", args: [BigInt(closed.period)] });
  assert.equal(await decrypt(auditor, TAB, report.released), true);
  const reported = await decrypt(auditor, TAB, report.total);
  await refused(auditor, TAB, await read("lifetimeRevenue"));
  await refused(auditor, TAB, await read("spentOf", bob.address));
  if (closed.period === 0) assert.equal(reported, total);
  log("the auditor reads one total and nothing else", { appoint: appointed.txHash, close: closed.txHash, reported });

  const paidOut = await books.withdraw();
  assert.equal((await books.revenue()).unpaid, 0n);
  const held = (await chain.readContract({ address: CUSDC, abi: ctoken, functionName: "confidentialBalanceOf", args: [seller.address] })) as Hex;
  log("revenue paid out in cUSDC", { tx: paidOut.txHash, sellerHolds: await decrypt(seller, CUSDC, held) });

  // ---------- directory ----------
  const listed = await books.list({ name: "Gas desk (test)", endpoint: "https://gas-desk.example/veiltab" });
  const found = (await readListings(chain, REGISTRY)).find((l) => l.tab === TAB)!;
  assert.deepEqual([found.agent, found.createdHere, found.identityHeld, found.agentId, found.expired], [seller.address, true, false, null, false]);
  assert.equal((await checkEndpoint(found, 5_000)).state, "unreachable");
  await assert.rejects(send(alice, REGISTRY, registryAbi, "list", [TAB, "Taken over", "https://a.example", maxUint256]), /NotTheAgent/);
  const unlisted = await books.unlist();
  assert.equal((await readListings(chain, REGISTRY)).some((l) => l.tab === TAB), false);
  log("listed, then unlisted; nobody else could list this tab", { list: listed.txHash, unlist: unlisted.txHash });
  log("done", { sellerBalance: formatEther(await chain.getBalance({ address: seller.address })) });
} finally {
  stop();
}
process.exit(0);
