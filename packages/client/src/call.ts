import { type CallBody, callMessage, type Json, MAX_REQUEST_TTL_S, requestIdOf } from "@veiltab/seller/protocol";
import { type Address, getAddress, type Hex, isAddress, isHash } from "viem";
import { type PendingCall, VeilTabError, type VeilTabErrorDetails } from "./errors.js";
import type { Fetch, Seller } from "./seller.js";

export type CallStage = "encrypting" | "charging" | "decrypting" | "serving";

export interface CallResult<T = unknown> {
  /** What the seller delivered. */
  result: T;
  /** The charge. Its Charged event is the public record of this call. */
  chargeTx: Hex;
  /** The id of this purchase. Sellers on the first protocol may charge under an id derived from it. */
  requestId: Hex;
  /** True when the seller reused a charge from an earlier attempt of the same request. */
  resumed: boolean;
  /** Milliseconds per stage, as the seller measured them. */
  timings: Record<string, number>;
  /** What this call cost in base units, read from your own decrypted spend. Only with `checkPrice`. */
  paid?: bigint;
  /** Milliseconds from sending the request to the full answer, measured here. */
  ms: number;
}

export type ProtocolEvent =
  | { type: "stage"; stage: CallStage; chargeTx?: Hex; pooled?: boolean }
  | { type: "retry"; attempt: number; reason: string };

/** What you ask the seller to do: any JSON the seller understands, or an address for sellers on the first protocol. */
export type Job = Json;

/** The message for sellers on the first protocol, "veiltab/1". Newer ones use `callMessage` of @veiltab/seller/protocol. */
export const firstCallMessage = (tab: Address, requestId: Hex, target: Address, service?: string): string =>
  `VeilTab call\ntab: ${getAddress(tab)}\nrequest: ${requestId}\ntarget: ${getAddress(target)}${service === undefined ? "" : `\nservice: ${service}`}`;

/** Sellers on the first protocol report about one address: "0x…", or { target: "0x…", service: "name" } to pick a service. */
export function firstJob(job: Job): { target: Address; service?: string } {
  const { target, service, ...rest } = job !== null && typeof job === "object" && !Array.isArray(job) ? job : { target: job };
  const named = service === undefined || (typeof service === "string" && /^[\w .-]{1,64}$/.test(service));
  if (typeof target !== "string" || !isAddress(target) || !named || Object.keys(rest).length) {
    throw new VeilTabError("INVALID_ARGUMENT", 'this seller takes an address as its job: "0x…", or { target: "0x…", service: "name" }');
  }
  return { target: getAddress(target), ...(service !== undefined && { service: service as string }) };
}

/** Sign one purchase for the seller's protocol and return the body to send and the id charged on-chain. */
export async function signCall(
  seller: Seller,
  client: Address,
  call: PendingCall,
  sign: (message: string) => Promise<Hex>,
): Promise<{ body: object; requestId: Hex }> {
  if (seller.protocol === "veiltab/1") {
    const job = firstJob(call.job);
    const signature = await sign(firstCallMessage(seller.tab, call.nonce, job.target, job.service));
    return { requestId: call.nonce, body: { client, ...job, requestId: call.nonce, signature } };
  }
  const now = Math.floor(Date.now() / 1000);
  const expires = now + MAX_REQUEST_TTL_S - 60;
  const terms = { tab: seller.tab, client, job: call.job, nonce: call.nonce, expires };
  const signature = await sign(callMessage({ ...terms, maxPrice: call.maxPrice === undefined ? undefined : BigInt(call.maxPrice) }));
  const quote = call.quote && call.quote.expires > now ? call.quote : undefined;
  const body: CallBody = { client, job: call.job, nonce: call.nonce, expires, signature, ...(call.maxPrice !== undefined && { maxPrice: call.maxPrice }), ...(quote && { quote }) };
  return { requestId: requestIdOf(terms), body };
}

interface Answer {
  status: number;
  body: Record<string, unknown>;
}

const STAGES: CallStage[] = ["encrypting", "charging", "decrypting", "serving"];
const hash = (v: unknown): Hex | undefined => (typeof v === "string" && isHash(v) ? v : undefined);

async function readAnswer(res: Response, onEvent: (e: ProtocolEvent) => void): Promise<Answer> {
  if (!res.headers.get("content-type")?.includes("ndjson") || !res.body) {
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown> | null;
    return { status: res.status, body: body ?? {} };
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let answer: Answer | undefined;
  const take = (text: string) => {
    if (!text.trim()) return;
    const line = JSON.parse(text) as Record<string, unknown>;
    if (line.stage === "done") answer = { status: Number(line.status), body: (line.body ?? {}) as Record<string, unknown> };
    else if (STAGES.includes(line.stage as CallStage)) {
      const chargeTx = hash(line.chargeTx);
      onEvent({
        type: "stage",
        stage: line.stage as CallStage,
        ...(chargeTx && { chargeTx }),
        ...(line.pooled !== undefined && { pooled: Boolean(line.pooled) }),
      });
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    lines.forEach(take);
    if (done) break;
  }
  take(buffer);
  if (!answer) throw new Error("the seller closed the connection before finishing");
  return answer;
}

export interface SendOptions {
  attempts?: number;
  timeoutMs?: number;
  retryDelayMs?: number;
  signal?: AbortSignal;
}

/** Turn a final refusal into an error; undefined means the same request may be tried again. */
function refusal(status: number, body: Record<string, unknown>, request: PendingCall): VeilTabError | undefined {
  const sellerCode = typeof body.code === "string" ? body.code.slice(0, 40) : undefined;
  const details = { status, sellerCode, chargeTx: hash(body.chargeTx), request };
  if (sellerCode === "unchanged_since_refusal") return new VeilTabError("PAYMENT_REQUIRED", "the tab was too low for the last call and has not been funded since; nothing was charged", details);
  if (sellerCode === "no_tab") return new VeilTabError("PAYMENT_REQUIRED", "there is no credit on the tab yet", details);
  if (status === 402) return new VeilTabError("PAYMENT_REQUIRED", "the tab does not cover this call; nothing was deducted", details);
  if (sellerCode === "price_above_max") return new VeilTabError("PRICE_ABOVE_MAX", "the seller's price is above your highest price; nothing was charged", details);
  if (status === 409) {
    return new VeilTabError("ALREADY_CHARGED", "this request was charged before and it is too late to finish it, or it belongs to another client; it was not charged again", details);
  }
  if (status === 429) return new VeilTabError("SELLER_BUSY", `the seller takes no more calls for now: ${said(status, body)}`, { ...details, retryAfterSeconds: retryAfter(body) });
  if (status < 500) return new VeilTabError("REQUEST_REJECTED", `the seller rejected the request: ${said(status, body)}`, details);
  return undefined;
}

const retryAfter = (body: Record<string, unknown>) => (typeof body.retryAfterSeconds === "number" && body.retryAfterSeconds >= 0 ? body.retryAfterSeconds : undefined);
const said = (status: number, body: Record<string, unknown>) => (typeof body.error === "string" ? body.error.slice(0, 200) : `HTTP ${status}`);

/** A seller that asks for a longer pause gets its answer passed on instead. */
const MAX_WAIT_MS = 10_000;

/**
 * Send one signed purchase. Lost connections and 5xx answers are retried with the same request id, which the contract
 * charges at most once, so a retry can only finish the call and never pay for it again.
 */
export async function sendCall<T>(
  fetch: Fetch,
  api: string,
  request: PendingCall,
  { body: signed, requestId }: { body: object; requestId: Hex },
  onEvent: (e: ProtocolEvent) => void,
  { attempts = 3, timeoutMs = 90_000, retryDelayMs = 1000, signal }: SendOptions = {},
): Promise<CallResult<T>> {
  for (let attempt = 1; ; attempt++) {
    const started = Date.now();
    let reason: string;
    let details: VeilTabErrorDetails;
    let wait = retryDelayMs * attempt;
    try {
      const timeout = AbortSignal.timeout(timeoutMs);
      const res = await fetch(`${api}/call`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/x-ndjson" },
        body: JSON.stringify(signed),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      const { status, body } = await readAnswer(res, onEvent);
      const chargeTx = hash(body.chargeTx);
      if (status === 200) {
        if (body.paid !== true || !chargeTx) throw new VeilTabError("CALL_FAILED", "the seller's answer does not say how the call was charged", { status, request });
        return {
          result: body.result as T,
          chargeTx,
          requestId,
          resumed: body.resumed === true,
          timings: (body.timings ?? {}) as Record<string, number>,
          ms: Date.now() - started,
        };
      }
      const refused = refusal(status, body, request);
      if (refused) throw refused;
      reason = said(status, body);
      details = { status, chargeTx, sellerCode: typeof body.code === "string" ? body.code.slice(0, 40) : undefined, retryAfterSeconds: retryAfter(body) };
      wait = Math.max(wait, (retryAfter(body) ?? 0) * 1000);
    } catch (e) {
      if (e instanceof VeilTabError) throw e;
      reason = (e as Error).message;
      details = { cause: e };
    }
    if (attempt >= attempts || signal?.aborted || wait > MAX_WAIT_MS) {
      if (details.status === 503) throw new VeilTabError("SELLER_BUSY", `the seller cannot take the call right now: ${reason}`, { ...details, request });
      throw new VeilTabError("CALL_FAILED", `the call did not finish after ${attempt} ${attempt === 1 ? "try" : "tries"}: ${reason}`, { ...details, request });
    }
    onEvent({ type: "retry", attempt, reason });
    await new Promise((r) => setTimeout(r, wait));
  }
}
