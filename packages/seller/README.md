# @veiltab/seller

Bill the clients of a Node agent in confidential cUSDC on BSC testnet. You supply a signer, a price function and a job. The package checks the signed request, charges the client's tab with an encrypted price, learns only whether the charge was covered, runs the job, and never charges a request twice.

Testnet software, not audited. Not on npm yet: inside this repository use `"@veiltab/seller": "workspace:*"`.

## A seller

```ts
import { createServer } from "node:http";
import { accountFromKey, createSeller } from "@veiltab/seller";

const seller = createSeller<{ text: string }>({
  signer: accountFromKey(process.env.SELLER_PRIVATE_KEY),
  tab: "0xYourTab",
  name: "Translator",
  service: "English to Spanish",
  parseJob(json) {
    const text = (json as { text?: unknown } | null)?.text;
    if (typeof text !== "string" || text.length > 5000) throw new Error("Send { text }, up to 5000 characters.");
    return { text };
  },
  price: ({ client, job }) => 50_000n, // 0.05 cUSDC
  prices: () => [50_000n],
  handler: ({ job }) => translate(job.text),
});

createServer(seller.handler).listen(8787); // or, in Express: app.use("/veiltab", seller.handler)
await seller.warm();
```

Create the tab in the seller console, with the wallet whose key the server uses: that wallet is the tab's agent, forever. [`example/seller.ts`](example/seller.ts) is a complete seller:

```bash
SELLER_PRIVATE_KEY=0x… TAB_ADDRESS=0x… pnpm --filter @veiltab/seller example
```

| Option | |
| --- | --- |
| `signer` | A viem `LocalAccount`, the tab's agent. Signs charges, quotes and decryption permits, and pays gas (about 0.95 million per charge). |
| `price({ client, job })` | cUSDC units (6 decimals) as a bigint. Used for quotes and charges alike. Must be deterministic; never put a language model here. |
| `handler({ client, job, requestId, chargeTx })` | The work. Runs only after a covered charge. Returns JSON. If it throws, the client can send the same request again without paying twice. |
| `parseJob(json)` | Turns the client's JSON into a job, or throws a message for the client. Runs before anything is charged. |
| `prices()` | Prices to keep pre-encrypted. Encrypting one takes seconds, so a listed price makes calls faster. |
| `quoteTtlSeconds` | How long a quoted price holds. Default 300. |
| `retryWindowSeconds` | How long after its charge a request may be served again. Default one day. |
| `results` | `{ get, set }` for answers already paid for. The default keeps 500 in memory. With several instances, or jobs that must not run twice, use a shared store. |
| `serverless` | `{ waitUntil, maxDurationMs }` for platforms that suspend an instance after its answer. |
| `basePath`, `rpcUrl`, `registry`, `exampleJob` | See the types. |

`seller.books` has the seller's own side: `revenue`, `spentBy`, `withdraw`, `setAuditor`, `closePeriod`, `list`, `renew`, `unlist`. These sign with the agent's key. Call them from your own code only; never expose them as a tool for a language model or on a public route. `withdraw(to)` refuses the tab, the directory and the token as `to`: the contract would accept them, and nothing could move the money out again.

## What a client sends

`@veiltab/seller/protocol` has every message, type and helper, for browsers and Node. `@veiltab/seller/registry` reads the public directory.

| Route | |
| --- | --- |
| `GET /` | Name, service, tab, agent and protocol version |
| `POST /quote` | The signer's own price for a job |
| `POST /call` | One paid job. With `Accept: application/x-ndjson` it streams each stage. |
| `GET /warm` | Wakes the seller. Says nothing about prices. |

**One charge per request.** The id charged on-chain is a hash of the tab, the client, the client's nonce and the job. The same request again gives the same answer; another job with the same nonce is a new purchase.

**Private quotes.** The client signs a one-time reply key with its request, and the answer is encrypted to that key. Whoever copies the request gets an answer it cannot open. The quote is signed by the agent and names the client and the job, so nobody else can use it.

**Highest price.** The client can sign the most it will pay. Above that, the call is refused before anything is charged.

## What stays trust

- **The highest price and the quote are kept by the seller's code, not by the contract.** A dishonest agent could run other code and charge any amount up to the credit in the tab, even without a request. A client can always decrypt what it has spent, so an overcharge shows after one call, and the signed quote is evidence. The hard limit is the credit: deposit only what you are ready to spend.
- **Delivery.** The contract does not know whether the job was done, and has no refund.
- **A signed call is a bearer token until it expires.** Whoever copies the whole body can fetch the same answer again, though never cause another charge. Serve over HTTPS.
- **Timing.** A call is faster when its price is already encrypted. A client could notice that and guess that a price is in use by others. Answers never say so.
- **The agent's key** charges clients, reads all revenue and pays it out. The contract has no separate owner, so whoever has the server's key has the tab.

Refused charges cost the seller gas and the client nothing. An address without a tab is turned away before any gas is spent, and a client with three refusals in ten minutes has to wait. A charge whose outcome cannot be read counts like a refusal, and so does one that is still undecided: of a client with two refusals only one request is charged at a time, and the others wait. Both counts are kept per instance.

## Development

```bash
pnpm --filter @veiltab/seller test        # against a simulated tab
pnpm --filter @veiltab/seller typecheck
pnpm --filter @veiltab/seller build       # dist/, for publishing
pnpm --filter @veiltab/seller abi         # after `npm run export` in contracts/
pnpm --filter @veiltab/seller e2e         # on BSC testnet, needs funded throwaway keys
```
