import type { AddressInfo } from "node:net";
import { createServer, type RequestListener } from "node:http";
import { type Address, type Hex, keccak256, type LocalAccount, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { Billing, type BillingOptions } from "../src/billing.js";
import { createHandler, type HttpOptions } from "../src/http.js";
import type { EncryptedInput } from "../src/pricePool.js";
import { callMessage, type CallBody, type Json, type QuoteBody, quoteRequestMessage, randomNonce, replyKeyPair, type SignedQuote } from "../src/protocol.js";
import type { FoundCharge, TabPort } from "../src/tab.js";

export const TAB: Address = "0x9A47f0f2021EeDfddB28Fba4ab314ad8B25a030F";
export const account = () => privateKeyToAccount(generatePrivateKey());
export const inTenMinutes = () => Math.floor(Date.now() / 1000) + 600;

/** A tab that keeps its books in the clear and follows the contract's rules: one charge per id, all or nothing. */
export class FakeTab implements TabPort {
  readonly address = TAB;
  readonly agent = account();
  readonly credit = new Map<Address, bigint>();
  readonly charges = new Map<Hex, FoundCharge & { client: Address; price: bigint; covered: boolean }>();
  private readonly encrypted = new Map<Hex, bigint>();
  decryptionDown = false;
  delayMs = 5;

  async assertAgent() {}
  async prime() {}
  async hasTab(client: Address) {
    return this.credit.has(client);
  }
  async isCharged(id: Hex) {
    return this.charges.has(id);
  }
  async encryptPrice(price: bigint): Promise<EncryptedInput> {
    const handle = toHex(this.encrypted.size + 1, { size: 32 });
    this.encrypted.set(handle, price);
    return { handle, inputProof: "0x" };
  }
  async charge(client: Address, enc: EncryptedInput, id: Hex) {
    await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.charges.has(id)) return null;
    const price = this.encrypted.get(enc.handle)!;
    const credit = this.credit.get(client) ?? 0n;
    const covered = price <= credit;
    if (covered) this.credit.set(client, credit - price);
    const charge = { client, price, covered, txHash: keccak256(id), okHandle: keccak256(keccak256(id)), chargedAt: Math.floor(Date.now() / 1000) };
    this.charges.set(id, charge);
    return charge;
  }
  async findCharge(id: Hex) {
    return this.charges.get(id)!;
  }
  async wasCovered(okHandle: Hex) {
    if (this.decryptionDown) throw new Error("KMS down");
    return [...this.charges.values()].find((c) => c.okHandle === okHandle)!.covered;
  }
}

type Setup = Partial<BillingOptions<Json>> & Partial<Pick<HttpOptions<Json>, "parseJob" | "basePath" | "serverless">> & { wrap?: (h: ReturnType<typeof createHandler<Json>>) => RequestListener };

export async function startSeller(options: Setup = {}) {
  const tab = new FakeTab();
  const runs: unknown[] = [];
  const billing = new Billing<Json>(tab, {
    price: () => 50_000n,
    handler: ({ job }) => {
      runs.push(job);
      return { answer: job, run: runs.length };
    },
    ...options,
  });
  const handler = createHandler<Json>({
    billing,
    tab,
    info: { name: "Test seller", service: "Echo", agent: tab.agent.address, tab: TAB, token: TAB },
    parseJob: options.parseJob ?? ((job) => job),
    basePath: options.basePath ?? "",
    serverless: options.serverless,
  });
  const server = createServer(options.wrap ? options.wrap(handler) : handler).listen(0);
  await new Promise((r) => server.once("listening", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(url + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const client = (credit: bigint | null = 1_000_000n) => {
    const who = account();
    if (credit !== null) tab.credit.set(who.address, credit);
    return who;
  };
  return { tab, runs, url, post, client, close: () => server.close() };
}

export async function signCall(who: LocalAccount, job: Json, more: { nonce?: Hex; maxPrice?: bigint; expires?: number; quote?: SignedQuote } = {}): Promise<CallBody> {
  const terms = { tab: TAB, client: who.address, job, nonce: more.nonce ?? randomNonce(), maxPrice: more.maxPrice, expires: more.expires ?? inTenMinutes() };
  const signature = await who.signMessage({ message: callMessage(terms) });
  return { client: who.address, job, nonce: terms.nonce, maxPrice: terms.maxPrice?.toString(), expires: terms.expires, signature, quote: more.quote };
}

export async function signQuote(who: LocalAccount, job: Json, expires = inTenMinutes()) {
  const keys = await replyKeyPair();
  const signature = await who.signMessage({ message: quoteRequestMessage({ tab: TAB, client: who.address, job, replyKey: keys.publicKey, expires }) });
  return { keys, body: { client: who.address, job, replyKey: keys.publicKey, expires, signature } satisfies QuoteBody };
}
