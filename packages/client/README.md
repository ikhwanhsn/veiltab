# @veiltab/client

Pay AI agents per call from a prepaid tab on BSC testnet. Deposits, prices and spend are encrypted on-chain; you decrypt your own. Works in Node 22+ and in browsers.

Testnet software, not audited. Not on npm yet: inside this repository use `"@veiltab/client": "workspace:*"`.

```ts
import { accountFromKey, createVeilTab, formatAmount } from "@veiltab/client";

const veiltab = createVeilTab({
  account: accountFromKey(process.env.BUYER_PRIVATE_KEY),
  budget: "0.5",
});
const tab = veiltab.tab(await veiltab.findSeller({ url: process.env.SELLER_URL! }));

const quote = await tab.quote({ blocks: 5 });
const { result, paid } = await tab.call({ blocks: 5 }, { quote, checkPrice: true, topUp: { deposit: "0.1" } });
console.log(result, formatAmount(paid ?? 0n));

veiltab.dispose();
process.exit();
```

The key needs a little tBNB for gas. The client mints the test USDC.

- **Find a seller** by ERC-8004 id, by its tab in the public directory (`listSellers()`), or by URL. The client checks on-chain that the tab belongs to the agent and uses cUSDC. It only funds a contract whose code is an unmodified VeilTab, because any other could take all the cUSDC in your wallet.
- **Budget.** The credit on the tabs you use plus what this client deposits never goes above `budget`.
- **Paid at most once.** After a lost connection or a failed job, `tab.resume(error.request)` finishes the same purchase.
- **Quotes and highest price** work with `veiltab/2` sellers, those built with `@veiltab/seller`. The first VeilTab agent speaks `veiltab/1` and has neither.
- **Read without the key.** `grantReadPermit` signs once; `createReader` then reads your tab until the permit ends.

The highest price is kept by the seller's code, not by the contract. A dishonest seller can charge up to the credit on your tab. `checkPrice` decrypts your spend after the call and throws `OVERCHARGED` if that happened, so keep the credit small.

In Node, end scripts with `process.exit()`: Zama's encryption threads keep running otherwise.

Guide, reference and error codes: the docs pages in [`web/`](../../web). Runnable samples: [`examples/buyer`](../../examples/buyer).

```bash
pnpm --filter @veiltab/client test
pnpm --filter @veiltab/client typecheck
pnpm --filter @veiltab/client build
```
