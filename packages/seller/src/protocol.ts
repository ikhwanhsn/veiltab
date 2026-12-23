/**
 * The VeilTab wire protocol, version 2: what a client signs, what a seller answers. Browser-safe, needs only viem and
 * WebCrypto, and holds no keys. Clients and sellers must build every message with these functions, so that both sides
 * sign and check the same bytes.
 */
import { type Address, encodeAbiParameters, formatUnits, getAddress, type Hex, keccak256, stringToHex, toHex } from "viem";

export { accountFromKey } from "./key.js";

export const PROTOCOL = "veiltab/2";
export const CHAIN_ID = 97;
/** cUSDC amounts are integers with 6 decimals: 50000 is 0.05 cUSDC. */
export const PRICE_DECIMALS = 6;
/** A signed request may be valid for at most this long. */
export const MAX_REQUEST_TTL_S = 600;

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export interface CallTerms {
  tab: Address;
  client: Address;
  /** The work, as any JSON value the seller understands. */
  job: Json;
  /** 32 random bytes. Reuse it to retry the same job without paying again; use a new one for a new purchase. */
  nonce: Hex;
  /** Highest price the client accepts, in cUSDC units. The seller refuses the call instead of charging more. */
  maxPrice?: bigint;
  /** Unix seconds. */
  expires: number;
}

/** Body of `POST <endpoint>/call`. */
export interface CallBody {
  client: Address;
  job: Json;
  nonce: Hex;
  maxPrice?: string;
  expires: number;
  signature: Hex;
  /** A quote for this job. While it is valid the seller charges the quoted price. */
  quote?: SignedQuote;
}

export interface QuoteTerms {
  tab: Address;
  client: Address;
  job: Json;
  /** Public half of a fresh `replyKeyPair()`. The answer is encrypted to it, so a copied request is useless. */
  replyKey: Hex;
  expires: number;
}

/** Body of `POST <endpoint>/quote`. */
export interface QuoteBody {
  client: Address;
  job: Json;
  replyKey: Hex;
  expires: number;
  signature: Hex;
}

/** The seller's signed promise: this client, this job, this price, until `expires`. */
export interface SignedQuote {
  price: string;
  expires: number;
  signature: Hex;
}

/** What `POST <endpoint>/quote` returns: a `SignedQuote` that only the owner of the reply key can open. */
export interface SealedQuote {
  sealed: { key: Hex; iv: Hex; data: Hex };
}

/** What `GET <endpoint>` returns. */
export interface SellerInfo {
  protocol: typeof PROTOCOL;
  name: string;
  service: string;
  chainId: number;
  agent: Address;
  tab: Address;
  token: Address;
  /** An example job, so a client can see the shape this seller expects. */
  exampleJob?: Json;
}

export type ErrorCode =
  | "bad_request"
  | "bad_job"
  | "bad_signature"
  | "expired"
  | "bad_quote"
  | "no_tab"
  | "not_covered"
  | "price_above_max"
  | "too_many_refusals"
  | "retry_window_over"
  | "job_failed"
  | "charge_failed"
  | "unavailable";

/** Body of every failed answer. `charged` says whether the client paid for this request. */
export interface ErrorBody {
  error: string;
  code: ErrorCode;
  requestId?: Hex;
  charged?: boolean;
  chargeTx?: Hex;
}

/** Body of a paid answer (HTTP 200). */
export interface PaidBody<Result = Json> {
  paid: true;
  requestId: Hex;
  chargeTx: Hex;
  /** True when an earlier charge for the same request was reused. */
  resumed: boolean;
  timings: Record<string, number>;
  result: Result;
}

/** Lines of the `application/x-ndjson` answer. `done` is the last line and carries the plain answer. */
export type StageLine =
  | { stage: "encrypting" | "charging" | "serving"; ms: number }
  | { stage: "decrypting"; ms: number; chargeTx: Hex }
  | { stage: "done"; ms: number; status: number; body: PaidBody | ErrorBody };

/** JSON with sorted keys, so that a job hashes the same on both sides whatever the key order. */
export function canonicalJson(value: unknown): string {
  const write = (v: Json): string => {
    if (Array.isArray(v)) return `[${v.map(write).join(",")}]`;
    if (v === null || typeof v !== "object") return JSON.stringify(v);
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${write(v[k]!)}`)
      .join(",")}}`;
  };
  return write(JSON.parse(JSON.stringify(value) ?? "null") as Json);
}

export const jobHash = (job: Json): Hex => keccak256(stringToHex(canonicalJson(job)));

/**
 * The id that is charged on-chain. The contract charges an id once. The id covers the job, so one payment cannot buy a
 * second, different job, and it covers the client, so nobody can use up another client's id.
 */
export function requestIdOf(terms: Pick<CallTerms, "tab" | "client" | "job" | "nonce">): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: "string" }, { type: "uint256" }, { type: "address" }, { type: "address" }, { type: "bytes32" }, { type: "bytes32" }],
      ["VeilTab request", BigInt(CHAIN_ID), terms.tab, terms.client, terms.nonce, jobHash(terms.job)],
    ),
  );
}

const price = (units: bigint) => `${formatUnits(units, PRICE_DECIMALS)} cUSDC (${units} units)`;
const until = (expires: number) => new Date(expires * 1000).toISOString();

/** Text the client signs (EIP-191) to buy one job. */
export function callMessage(t: CallTerms): string {
  return [
    "VeilTab paid call",
    `Chain: ${CHAIN_ID}`,
    `Tab: ${getAddress(t.tab)}`,
    `Job: ${jobHash(t.job)}`,
    `Nonce: ${t.nonce.toLowerCase()}`,
    `Highest price: ${t.maxPrice === undefined ? "any" : price(t.maxPrice)}`,
    `Valid until: ${until(t.expires)}`,
  ].join("\n");
}

/** Text the client signs (EIP-191) to ask for its own price. It cannot be used to charge anything. */
export function quoteRequestMessage(t: QuoteTerms): string {
  return [
    "VeilTab price request. This does not pay for anything.",
    `Chain: ${CHAIN_ID}`,
    `Tab: ${getAddress(t.tab)}`,
    `Job: ${jobHash(t.job)}`,
    `Reply key: ${t.replyKey.toLowerCase()}`,
    `Valid until: ${until(t.expires)}`,
  ].join("\n");
}

/** Text the seller's agent signs (EIP-191) to commit to a price. Check it against `agent()` of the tab. */
export function quoteMessage(t: { tab: Address; client: Address; job: Json; price: bigint; expires: number }): string {
  return [
    "VeilTab price quote",
    `Chain: ${CHAIN_ID}`,
    `Tab: ${getAddress(t.tab)}`,
    `Client: ${getAddress(t.client)}`,
    `Job: ${jobHash(t.job)}`,
    `Price: ${price(t.price)}`,
    `Valid until: ${until(t.expires)}`,
  ].join("\n");
}

export const randomNonce = (): Hex => toHex(crypto.getRandomValues(new Uint8Array(32)));

const CURVE = { name: "ECDH", namedCurve: "P-256" } as const;
const bytes = (hex: Hex) => Uint8Array.from(hex.slice(2).match(/../g) ?? [], (b) => parseInt(b, 16));

export interface ReplyKeyPair {
  publicKey: Hex;
  privateKey: CryptoKey;
}

/** A single-use key for one quote request. Keep `privateKey` in memory until the answer is opened. */
export async function replyKeyPair(): Promise<ReplyKeyPair> {
  const pair = await crypto.subtle.generateKey(CURVE, false, ["deriveBits"]);
  return { publicKey: toHex(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))), privateKey: pair.privateKey };
}

async function sharedKey(own: CryptoKey, theirs: Hex, context: Hex): Promise<CryptoKey> {
  const peer = await crypto.subtle.importKey("raw", bytes(theirs), CURVE, false, []);
  const secret = await crypto.subtle.deriveBits({ name: "ECDH", public: peer }, own, 256);
  const hkdf = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"]);
  const info = new TextEncoder().encode("VeilTab sealed quote");
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: bytes(context), info }, hkdf, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

/** Seller side: encrypt a quote to the reply key from the signed request. */
export async function sealQuote(quote: SignedQuote, replyKey: Hex): Promise<SealedQuote> {
  const pair = await replyKeyPair();
  const key = await sharedKey(pair.privateKey, replyKey, pair.publicKey);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = new TextEncoder().encode(JSON.stringify({ ...quote, price: quote.price.padStart(20, "0") }));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plain);
  return { sealed: { key: pair.publicKey, iv: toHex(iv), data: toHex(new Uint8Array(data)) } };
}

/** Client side: open the answer. Then check the signature over `quoteMessage` against the tab's `agent()`. */
export async function openQuote(answer: SealedQuote, own: ReplyKeyPair): Promise<SignedQuote> {
  const key = await sharedKey(own.privateKey, answer.sealed.key, answer.sealed.key);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes(answer.sealed.iv) }, key, bytes(answer.sealed.data));
  const quote = JSON.parse(new TextDecoder().decode(plain)) as SignedQuote;
  return { ...quote, price: BigInt(quote.price).toString() };
}
