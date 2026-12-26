import type { IncomingMessage, ServerResponse } from "node:http";
import { type Address, getAddress, type Hex, isAddress, isAddressEqual, isHex, recoverMessageAddress, size } from "viem";
import { type Billing, BillingError } from "./billing.js";
import {
  callMessage,
  CHAIN_ID,
  type ErrorBody,
  type Json,
  MAX_REQUEST_TTL_S,
  PROTOCOL,
  quoteRequestMessage,
  sealQuote,
  type SellerInfo,
  type SignedQuote,
} from "./protocol.js";

const MAX_BODY_BYTES = 64 * 1024;
/** Clocks differ a little; a request may claim to expire this much later than allowed. */
const CLOCK_SKEW_S = 30;
/** With a time limit, stop starting encryptions this long before it: one can take 15 s on a small instance. */
const REFILL_MARGIN_MS = 20_000;
const LET_GO_MARGIN_MS = 5_000;

export interface HttpOptions<Job> {
  billing: Billing<Job>;
  tab: { address: Address; assertAgent(): Promise<void>; prime(): Promise<void> };
  info: Omit<SellerInfo, "protocol" | "chainId">;
  parseJob: (job: Json) => Job | Promise<Job>;
  basePath: string;
  serverless?: { waitUntil(promise: Promise<unknown>): void; maxDurationMs: number };
}

type Next = (err?: unknown) => void;
type Req = IncomingMessage & { body?: unknown };

const bad = (code: "bad_request" | "bad_job", message: string) => new BillingError(400, code, message);

export function createHandler<Job>(o: HttpOptions<Job>) {
  let primed: Promise<void> | null = null;
  const prime = () =>
    (primed ??= Promise.all([o.tab.assertAgent(), o.tab.prime()]).then(
      () => {},
      (e) => {
        primed = null;
        throw e;
      },
    ));

  /** Top up the prices in the background. A serverless instance is suspended after its answer unless told to wait. */
  function refill(startedAt: number) {
    const limit = o.serverless?.maxDurationMs;
    const fill = o.billing.refill(limit ? startedAt + limit - REFILL_MARGIN_MS : Infinity).catch((e) => console.warn("[veiltab] price refill failed", (e as Error).message));
    if (!limit) return;
    let timer: NodeJS.Timeout;
    const letGo = new Promise<void>((r) => (timer = setTimeout(r, Math.max(0, startedAt + limit - LET_GO_MARGIN_MS - Date.now()))));
    o.serverless!.waitUntil(Promise.race([fill, letGo]).finally(() => clearTimeout(timer)));
  }

  async function checked<B extends { client: Address; job: Json; expires: number; signature: Hex }>(req: Req, more: (b: Record<string, unknown>) => boolean, message: (b: B) => string) {
    const b = (await readJson(req)) as Record<string, unknown> | null;
    const shape = b && typeof b === "object" && isAddress(String(b.client)) && b.job !== undefined && Number.isSafeInteger(b.expires) && isHex(b.signature) && more(b);
    if (!shape) throw bad("bad_request", "The request body is incomplete or malformed.");
    const body = { ...b, client: getAddress(String(b.client)) } as unknown as B;
    const left = body.expires - Date.now() / 1000;
    if (left <= 0) throw new BillingError(401, "expired", "This request has expired. Sign it again; keep the nonce if it is a retry.");
    if (left > MAX_REQUEST_TTL_S + CLOCK_SKEW_S) throw bad("bad_request", `A request may be valid for at most ${MAX_REQUEST_TTL_S} seconds.`);
    const signer = await recoverMessageAddress({ message: message(body), signature: body.signature }).catch(() => null);
    if (!signer || !isAddressEqual(signer, body.client)) throw new BillingError(401, "bad_signature", "The signature does not match the client and the request.");
    let job: Job;
    try {
      job = await o.parseJob(body.job);
    } catch (e) {
      throw bad("bad_job", (e as Error).message || "The seller cannot do this job.");
    }
    return { body, job };
  }

  async function quote(req: Req, res: ServerResponse) {
    const { body, job } = await checked<{ client: Address; job: Json; replyKey: Hex; expires: number; signature: Hex }>(
      req,
      (b) => isHex(b.replyKey) && size(b.replyKey) === 65,
      (b) => quoteRequestMessage({ ...b, tab: o.tab.address }),
    );
    const signed = await o.billing.quote(body.client, body.job, job);
    const sealed = await sealQuote(signed, body.replyKey).catch(() => {
      throw bad("bad_request", "The reply key is not a valid P-256 public key.");
    });
    send(res, 200, sealed);
  }

  async function call(req: Req, res: ServerResponse, startedAt: number) {
    type Body = { client: Address; job: Json; nonce: Hex; maxPrice?: string; expires: number; signature: Hex; quote?: SignedQuote };
    const { body, job } = await checked<Body>(
      req,
      (b) => isHex(b.nonce) && size(b.nonce) === 32 && (b.maxPrice === undefined || isAmount(b.maxPrice)) && (b.quote === undefined || isQuote(b.quote)),
      (b) => callMessage({ ...b, tab: o.tab.address, maxPrice: b.maxPrice === undefined ? undefined : BigInt(b.maxPrice) }),
    );
    const stream = (req.headers.accept ?? "").includes("application/x-ndjson");
    const line = (l: Record<string, unknown>) => stream && res.write(JSON.stringify({ ...l, ms: Date.now() - startedAt }) + "\n");
    if (stream) {
      res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store", "x-accel-buffering": "no" });
      res.flushHeaders();
    }
    let status = 200;
    let answer: object;
    try {
      answer = await o.billing.buy(
        { client: body.client, signedJob: body.job, job, nonce: body.nonce, maxPrice: body.maxPrice === undefined ? undefined : BigInt(body.maxPrice), quote: body.quote },
        (stage) => {
          line(stage);
          // The KMS wait is idle time: use it to encrypt the next price.
          if (stage.stage === "decrypting") setTimeout(() => refill(startedAt), 400);
        },
      );
    } catch (e) {
      ({ status, body: answer } = failure(e));
    }
    if (!stream) return send(res, status, answer);
    line({ stage: "done", status, body: answer });
    res.end();
  }

  return function handler(req: Req, res: ServerResponse, next?: Next): void {
    const startedAt = Date.now();
    let path: string;
    try {
      path = new URL(req.url ?? "/", "http://seller").pathname.replace(/\/+$/, "");
    } catch {
      // A request line like `GET //` is not a URL. Thrown from here it would end a plain Node server.
      return send(res, 400, { error: "The request path is malformed.", code: "bad_request" } satisfies ErrorBody);
    }
    const route = path.startsWith(o.basePath) ? path.slice(o.basePath.length) : path;
    // Requests carry a signature and never a cookie, so any site may call.
    res.setHeader("access-control-allow-origin", "*");
    const run = async () => {
      if (req.method === "OPTIONS") {
        res.writeHead(204, { "access-control-allow-methods": "GET, POST", "access-control-allow-headers": "content-type, accept", "access-control-max-age": "86400" }).end();
        return;
      }
      const at = `${req.method} ${route}`;
      if (at === "GET ") {
        await o.tab.assertAgent();
        return send(res, 200, { protocol: PROTOCOL, chainId: CHAIN_ID, ...o.info } satisfies SellerInfo);
      }
      if (at === "GET /warm") {
        // Says only that the agent is ready: nothing about prices, how many there are, or how many are encrypted.
        await prime();
        refill(startedAt);
        return send(res, 200, { warm: true });
      }
      if (at === "POST /quote" || at === "POST /call") {
        await o.tab.assertAgent();
        return at === "POST /quote" ? quote(req, res) : call(req, res, startedAt);
      }
      if (next) return next();
      send(res, 404, { error: "There is nothing here.", code: "bad_request" } satisfies ErrorBody);
    };
    run().catch((e) => {
      const { status, body } = failure(e);
      if (!res.headersSent) send(res, status, body);
      else res.end();
    });
  };
}

/** Unknown errors can quote prices, keys or RPC URLs, so the detail goes to the server's log only. */
function failure(e: unknown): { status: number; body: ErrorBody } {
  if (e instanceof BillingError) return { status: e.status, body: { error: e.message, code: e.code, ...e.detail } };
  console.error("[veiltab] request failed", e);
  return { status: 503, body: { error: "The seller could not complete this. Send the same request again; it is never charged twice.", code: "unavailable" } };
}

function send(res: ServerResponse, status: number, body: object) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

const isAmount = (v: unknown): v is string => typeof v === "string" && /^\d{1,20}$/.test(v);
const isQuote = (v: unknown): v is SignedQuote => {
  const q = v as SignedQuote | null;
  return typeof q === "object" && q !== null && isAmount(q.price) && Number.isSafeInteger(q.expires) && isHex(q.signature);
};

/** Also accepts a body that Express or a serverless platform has parsed already. */
async function readJson(req: Req): Promise<unknown> {
  if (req.body !== undefined) return req.body;
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    length += chunk.length;
    if (length > MAX_BODY_BYTES) throw new BillingError(413, "bad_request", "The request body is too large.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw bad("bad_request", "The request body is not JSON.");
  }
}
