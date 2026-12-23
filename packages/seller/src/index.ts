import type { IncomingMessage, ServerResponse } from "node:http";
import { type Address, getAddress, type LocalAccount } from "viem";
import { Billing, type BillingOptions } from "./billing.js";
import { Books } from "./books.js";
import { createHandler } from "./http.js";
import type { Json } from "./protocol.js";
import { Tab } from "./tab.js";

export { accountFromKey } from "./key.js";
export { BillingError, type PriceInput, type ResultStore } from "./billing.js";
export { type Books, PeriodNotClosableError } from "./books.js";
export type { Json, PaidBody, SellerInfo } from "./protocol.js";

/** Zama's confidential mock USDC on BSC testnet. */
export const CUSDC: Address = "0xbD875FBC6048461f703691793049Da082CeF9e78";
/** The VeilTab directory on BSC testnet. */
export const REGISTRY: Address = "0x066F013Ef6f227167e443f0A122a1Ef783F51447";
const RPC_URL = "https://bsc-testnet-rpc.publicnode.com";

export interface SellerOptions<Job> extends BillingOptions<Job> {
  /** The tab's agent. It signs charges, quotes and decryption permits, and pays the gas. */
  signer: LocalAccount;
  tab: Address;
  name: string;
  /** One line on what a call buys. */
  service: string;
  /** Turn the client's JSON into a job, or throw a message for the client. Runs before anything is charged. */
  parseJob?: (job: Json) => Job | Promise<Job>;
  exampleJob?: Json;
  /** The path this is served under, if the server does not strip it. Express does. */
  basePath?: string;
  rpcUrl?: string;
  registry?: Address;
  /** On a platform that suspends an instance after its answer: how to keep it running, and its time limit. */
  serverless?: { waitUntil(promise: Promise<unknown>): void; maxDurationMs: number };
}

export interface Seller {
  /** For `http.createServer(seller.handler)` or `app.use("/veiltab", seller.handler)`. */
  handler(req: IncomingMessage, res: ServerResponse, next?: (err?: unknown) => void): void;
  /** Check the signer, load the keys and encrypt the known prices, so that the first call is not slow. */
  warm(): Promise<void>;
  /** The seller's own accounts. Signs with the agent's key: keep it away from LLM tools and public routes. */
  books: Books;
}

export function createSeller<Job = Json>(options: SellerOptions<Job>): Seller {
  const tab = new Tab(getAddress(options.tab), options.signer, options.rpcUrl ?? RPC_URL);
  const billing = new Billing<Job>(tab, options);
  const handler = createHandler<Job>({
    billing,
    tab,
    info: { name: options.name, service: options.service, agent: tab.agent.address, tab: tab.address, token: CUSDC, ...(options.exampleJob === undefined ? {} : { exampleJob: options.exampleJob }) },
    parseJob: options.parseJob ?? ((job) => job as Job),
    basePath: (options.basePath ?? "").replace(/\/+$/, ""),
    serverless: options.serverless,
  });
  return {
    handler,
    books: new Books(tab, options.registry ?? REGISTRY),
    async warm() {
      await tab.assertAgent();
      await Promise.all([tab.prime(), billing.refill(Infinity)]);
    },
  };
}
