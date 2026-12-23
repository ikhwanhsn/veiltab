import { type Json, openQuote, PROTOCOL, quoteMessage, quoteRequestMessage, replyKeyPair, type SealedQuote, type SignedQuote } from "@veiltab/seller/protocol";
import { type Address, type Hex, verifyMessage } from "viem";
import { VeilTabError } from "./errors.js";
import type { Fetch, Seller } from "./seller.js";

/** Your own price for one job. Only you can open it, and the seller signed it. */
export interface Quote {
  job: Json;
  /** In cUSDC base units. */
  price: bigint;
  expiresAt: Date;
  /** The seller's signed promise, which `call` sends back to it. */
  signed: SignedQuote;
}

const REQUEST_SECONDS = 300;

export async function getQuote(fetch: Fetch, seller: Seller, client: Address, job: Json, sign: (message: string) => Promise<Hex>): Promise<Quote> {
  if (seller.protocol !== PROTOCOL) throw new VeilTabError("NO_QUOTES", "this seller's API gives no quotes; the most it can take is the credit on the tab");
  const keys = await replyKeyPair();
  const expires = Math.floor(Date.now() / 1000) + REQUEST_SECONDS;
  const signature = await sign(quoteRequestMessage({ tab: seller.tab, client, job, replyKey: keys.publicKey, expires }));
  let res: Response;
  try {
    res = await fetch(`${seller.api}/quote`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client, job, replyKey: keys.publicKey, expires, signature }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (cause) {
    throw new VeilTabError("SELLER_UNREACHABLE", "the seller did not answer the quote request", { cause });
  }
  const body = (await res.json().catch(() => ({}))) as Partial<SealedQuote> & { error?: string; code?: string };
  if (!res.ok) throw new VeilTabError("REQUEST_REJECTED", `the seller gave no quote: ${String(body.error ?? `HTTP ${res.status}`).slice(0, 200)}`, { status: res.status, sellerCode: body.code });
  try {
    const signed = await openQuote(body as SealedQuote, keys);
    const price = BigInt(signed.price);
    const message = quoteMessage({ tab: seller.tab, client, job, price, expires: signed.expires });
    if (!(await verifyMessage({ address: seller.agent, message, signature: signed.signature }))) throw new Error("wrong signer");
    return { job, price, expiresAt: new Date(signed.expires * 1000), signed };
  } catch (cause) {
    throw new VeilTabError("SELLER_INVALID", "the quote is not signed by this seller's agent for this job, so it is worth nothing", { cause });
  }
}
