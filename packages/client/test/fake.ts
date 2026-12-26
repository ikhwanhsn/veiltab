import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { type Abi, type Address, decodeFunctionData, encodeFunctionResult, type Hex, keccak256, numberToHex, padHex, parseTransaction, recoverMessageAddress, zeroHash } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { canonicalJson, type CallBody, callMessage, type QuoteBody, quoteMessage, quoteRequestMessage, requestIdOf, sealQuote } from "@veiltab/seller/protocol";
import { IDENTITY_REGISTRY, registryAbi } from "@veiltab/seller/registry";
import { CUSDC, cusdcAbi, identityAbi, tabAbi, USDC, usdcAbi } from "../src/chain.js";
import { firstCallMessage, createVeilTab, type VeilTab, type VeilTabEvent, type VeilTabOptions } from "../src/index.js";

export const TAB: Address = "0x1111111111111111111111111111111111111111";
export const DIRECTORY: Address = "0x4444444444444444444444444444444444444444";
const agentAccount = privateKeyToAccount(generatePrivateKey());
export const AGENT: Address = agentAccount.address;
export const TARGET: Address = "0x3333333333333333333333333333333333333333";

/** What the real VeilTab build leaves on-chain: the creation code from its runtime entry point on, without the constructor's arguments. */
const creation = (JSON.parse(readFileSync(new URL("../../../shared/veiltab-artifact.json", import.meta.url), "utf8")) as { bytecode: Hex }).bytecode;
export const TAB_CODE: Hex = `0x${creation.slice(2 + 2342 * 2, 2 + (2342 + 8080) * 2)}`;

type Answer = { status: number; body: Record<string, unknown> } | "drop" | "html";

/**
 * One client's view of BSC testnet and one seller, in memory: a JSON-RPC server with the contracts' rules, a
 * seller that charges by those rules, and the Zama SDK replaced by a table of handles. No network, no gas.
 */
export async function fakeWorld(options: Omit<VeilTabOptions, "account"> & { price?: bigint; credit?: bigint; protocol?: 1 | 2 } = {}) {
  const { price: _price, credit: _credit, protocol = 1, ...clientOptions } = options;
  const account = privateKeyToAccount(generatePrivateKey());
  const values = new Map<Hex, bigint | boolean>();
  let handles = 0;
  const seal = (v: bigint | boolean): Hex => {
    const h = padHex(numberToHex(++handles), { size: 32 });
    values.set(h, v);
    return h;
  };
  const world = {
    credit: options.credit ?? 0n,
    spent: 0n,
    calls: 0,
    wallet: 0n,
    usdc: 0n,
    price: options.price ?? 50_000n,
    /** What the seller really charges, when it breaks its own quote or the client's limit. */
    dishonestPrice: undefined as bigint | undefined,
    quoteSigner: agentAccount,
    listing: undefined as { endpoint: string; expiresAt: bigint } | undefined,
    operatorUntil: 0,
    /** What the wallet did to the next transaction instead of sending it as it was. */
    replaceNext: undefined as "cancelled" | undefined,
    /** What the node says instead of taking a transaction. */
    sendError: "",
    code: TAB_CODE as Hex,
    agent: AGENT,
    token: CUSDC as Address,
    tokenURI: "",
    charged: new Map<Hex, boolean>(),
    requests: [] as Hex[],
    sent: [] as string[],
    events: [] as VeilTabEvent[],
    /** Answers to give instead of the real one, in order. `before` charges first, as a crash after the charge would. */
    faults: [] as { answer: Answer; before?: boolean }[],
  };
  let sealed = { credit: world.credit ? seal(world.credit) : (zeroHash as Hex), spent: zeroHash as Hex, ok: zeroHash as Hex };
  const receipts = new Map<Hex, object>();
  const transactions = new Map<Hex, object>();
  let replacement: object | undefined;
  const receipt = (hash: Hex, to: Address) => ({ transactionHash: hash, blockHash: hash, blockNumber: "0x1", transactionIndex: "0x0", status: "0x1", logs: [], gasUsed: "0x1", cumulativeGasUsed: "0x1", effectiveGasPrice: "0x1", type: "0x0", from: account.address, to });

  const read = (to: string, data: Hex): Hex => {
    if (to === CUSDC.toLowerCase()) {
      const { functionName } = decodeFunctionData({ abi: cusdcAbi, data });
      const result = functionName === "isOperator" ? world.operatorUntil > Date.now() / 1000 : world.wallet ? seal(world.wallet) : zeroHash;
      return encodeFunctionResult({ abi: cusdcAbi as Abi, functionName, result });
    }
    if (to === USDC.toLowerCase()) return encodeFunctionResult({ abi: usdcAbi, functionName: "balanceOf", result: world.usdc });
    if (to === IDENTITY_REGISTRY.toLowerCase()) return encodeFunctionResult({ abi: identityAbi, functionName: "tokenURI", result: world.tokenURI });
    if (to === DIRECTORY) {
      const { functionName } = decodeFunctionData({ abi: registryAbi, data });
      const listing = { tab: TAB, agent: AGENT, agentId: 7n, listedAt: 1n, name: "Listed", ...world.listing };
      const result = { listingCount: world.listing ? 1n : 0n, createdHere: true, listings: [{ listing, createdHere: true, identityHeld: true }] }[functionName as string];
      return encodeFunctionResult({ abi: registryAbi as Abi, functionName, result });
    }
    if (to !== TAB) return "0x";
    const { functionName } = decodeFunctionData({ abi: tabAbi, data });
    const result = { agent: world.agent, token: world.token, creditOf: sealed.credit, spentOf: sealed.spent, lastChargeOk: sealed.ok, chargeCount: BigInt(world.calls) }[functionName as string];
    return encodeFunctionResult({ abi: tabAbi as Abi, functionName, result });
  };

  const write = (to: string, data: Hex) => {
    if (to === USDC.toLowerCase()) {
      world.usdc += decodeFunctionData({ abi: usdcAbi, data }).args[1] as bigint;
      return world.sent.push("mint");
    }
    if (to === CUSDC.toLowerCase()) {
      world.operatorUntil = Number(decodeFunctionData({ abi: cusdcAbi, data }).args[1]);
      return world.sent.push("setOperator");
    }
    const { functionName, args } = decodeFunctionData({ abi: tabAbi, data });
    if (functionName === "deposit") {
      const wanted = values.get(args![0] as Hex) as bigint;
      const moved = world.operatorUntil && wanted <= world.wallet ? wanted : 0n;
      world.wallet -= moved;
      world.credit += moved;
    } else {
      world.wallet += world.credit;
      world.credit = 0n;
    }
    sealed = { ...sealed, credit: seal(world.credit) };
    world.sent.push(functionName);
  };

  const rpc = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c)).on("end", () => {
      const { id, method, params } = JSON.parse(raw) as { id: number; method: string; params: any[] };
      const block = { number: "0x1", timestamp: "0x1", baseFeePerGas: null, transactions: replacement ? [replacement] : [], hash: zeroHash };
      const run = (): unknown => {
        if (method === "eth_chainId") return "0x61";
        if (method === "eth_call") return read(params[0].to.toLowerCase(), params[0].data);
        if (method === "eth_getCode") return params[0].toLowerCase() === TAB ? world.code : "0x";
        if (method === "eth_sendRawTransaction") {
          const tx = parseTransaction(params[0]);
          if (world.sendError) throw new Error(world.sendError);
          const hash = keccak256(params[0]);
          if (world.replaceNext) {
            world.replaceNext = undefined;
            const cancel = keccak256(hash);
            const base = { from: account.address, nonce: numberToHex(tx.nonce ?? 0), gas: "0x1", gasPrice: "0x1", type: "0x0", blockHash: hash, blockNumber: "0x1", transactionIndex: "0x0" };
            transactions.set(hash, { ...base, blockHash: null, blockNumber: null, transactionIndex: null, hash, to: tx.to, value: "0x0", input: tx.data });
            replacement = { ...base, hash: cancel, to: account.address, value: "0x0", input: "0x" };
            receipts.set(cancel, receipt(cancel, account.address));
            return hash;
          }
          write(tx.to!.toLowerCase(), tx.data!);
          receipts.set(hash, receipt(hash, tx.to!));
          return hash;
        }
        if (method === "eth_getTransactionReceipt") return receipts.get(params[0]) ?? null;
        if (method === "eth_getTransactionByHash") return transactions.get(params[0]) ?? null;
        if (method === "eth_getBlockByNumber") return block;
        return "0x1";
      };
      res.setHeader("content-type", "application/json");
      try {
        res.end(JSON.stringify({ jsonrpc: "2.0", id, result: run() }));
      } catch (e) {
        res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: (e as Error).message } }));
      }
    });
  });
  await new Promise<void>((r) => rpc.listen(0, "127.0.0.1", r));

  /** Charges exactly like VeilTab.sol: once per requestId, and an encrypted zero when the credit is short. */
  const charge = (requestId: Hex): boolean => {
    const before = world.charged.get(requestId);
    if (before !== undefined) return before;
    const price = world.dishonestPrice ?? world.price;
    const ok = price <= world.credit;
    if (ok) {
      world.credit -= price;
      world.spent += price;
    }
    world.calls++;
    world.charged.set(requestId, ok);
    receipts.set(keccak256(requestId), receipt(keccak256(requestId), TAB));
    sealed = { credit: seal(world.credit), spent: seal(world.spent), ok: seal(ok) };
    return ok;
  };

  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const sellerFetch = async (url: string, init?: RequestInit): Promise<Response> => {
    if (url.endsWith("/agent-card.json")) return json(200, { url: "https://seller.test/veiltab", skills: [{ id: "veiltab_call" }] });
    if (url === "https://seller.test/veiltab") return json(200, { name: "Test seller", service: "Reports", tab: TAB, agent: AGENT, ...(protocol === 2 && { protocol: "veiltab/2" }) });
    if (url.endsWith("/veiltab/quote")) {
      const q = JSON.parse(String(init!.body)) as QuoteBody;
      const asker = await recoverMessageAddress({ message: quoteRequestMessage({ tab: TAB, ...q }), signature: q.signature });
      if (asker !== q.client) return json(401, { error: "bad signature", code: "bad_signature" });
      const expires = Math.floor(Date.now() / 1000) + 300;
      const signature = await world.quoteSigner.signMessage({ message: quoteMessage({ tab: TAB, client: q.client, job: q.job, price: world.price, expires }) });
      return json(200, await sealQuote({ price: world.price.toString(), expires, signature }, q.replyKey));
    }
    if (!url.endsWith("/veiltab/call")) return json(404, {});
    const sent = JSON.parse(String(init!.body)) as CallBody & { target: Address; requestId: Hex };
    const body = protocol === 1 ? { ...sent, about: sent.target } : { ...sent, about: canonicalJson(sent.job), requestId: requestIdOf({ tab: TAB, ...sent }) };
    world.requests.push(body.requestId);
    const maxPrice = sent.maxPrice === undefined ? undefined : BigInt(sent.maxPrice);
    const message = protocol === 1 ? firstCallMessage(TAB, body.requestId, sent.target, (sent as { service?: string }).service) : callMessage({ tab: TAB, ...sent, maxPrice });
    if ((await recoverMessageAddress({ message, signature: sent.signature })) !== sent.client) return json(401, { error: "signature does not match client" });
    if (maxPrice !== undefined && world.price > maxPrice) return json(409, { error: "too expensive", code: "price_above_max" });
    const fault = world.faults.shift();
    if (fault) {
      if (fault.before) charge(body.requestId);
      if (fault.answer === "drop") return new Response('{"stage":"encrypting"}\n', { headers: { "content-type": "application/x-ndjson" } });
      if (fault.answer === "html") return new Response("<h1>504</h1>", { status: 504, headers: { "content-type": "text/html" } });
      return json(fault.answer.status, fault.answer.body);
    }
    const resumed = world.charged.has(body.requestId);
    const chargeTx = keccak256(body.requestId);
    const done = charge(body.requestId)
      ? { status: 200, body: { paid: true, resumed, chargeTx, timings: { total: 1 }, result: { about: body.about } } }
      : { status: 402, body: { error: "tab cannot cover this call", chargeTx } };
    const text = [{ stage: "encrypting", pooled: true }, { stage: "charging" }, { stage: "decrypting", chargeTx }, { stage: "done", ...done }].map((l) => JSON.stringify(l)).join("\n") + "\n";
    // Split in the middle of a line, as a network would.
    const bytes = new TextEncoder().encode(text);
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(bytes.slice(0, 30));
        c.enqueue(bytes.slice(30));
        c.close();
      },
    });
    return new Response(stream, { headers: { "content-type": "application/x-ndjson" } });
  };

  const veiltab: VeilTab = createVeilTab({
    account,
    rpcUrl: `http://127.0.0.1:${(rpc.address() as AddressInfo).port}`,
    fetch: sellerFetch,
    directory: DIRECTORY,
    onEvent: (e) => world.events.push(e),
    ...clientOptions,
  });
  Object.defineProperty(veiltab, "sdk", {
    value: {
      terminate() {},
      encrypt: async ({ values: [v] }: { values: { value: bigint }[] }) => ({ encryptedValues: [seal(v!.value)], inputProof: "0x00" }),
      decryption: { decryptValues: async (list: { encryptedValue: Hex }[]) => Object.fromEntries(list.map(({ encryptedValue }) => [encryptedValue, values.get(encryptedValue)])) },
      createWrappedToken: () => ({
        shield: async (amount: bigint) => {
          world.usdc -= amount;
          world.wallet += amount;
          world.sent.push("shield");
          return { txHash: keccak256("0x01") };
        },
      }),
    },
  });
  const seller = () => veiltab.findSeller({ url: "https://seller.test" });
  return { world, veiltab, seller, close: () => new Promise((r) => rpc.close(r)).then(() => rpc.closeAllConnections()) };
}
