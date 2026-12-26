# VeilTab

**When an AI agent is paid on a public chain, everyone can read what it charges each client.**
One client sees another's discount, and competitors copy the price list.
VeilTab lets agents on BNB Chain charge per call, with prices, balances and revenue encrypted by Zama FHE.

![Two receipts for real testnet payments, prices under red seals. Read as Client A, only its own spend appears. Read as the seller, the seals come off and show 0.012 and 0.020 cUSDC.](docs/moment.gif)

One of these clients paid 40% less. Look for yourself: [Client A](https://testnet.bscscan.com/tx/0xc0d375d5a3a47bdbb12c719e3c75fd80821d6ad23baae9b6933bedb33476dede), [Client B](https://testnet.bscscan.com/tx/0x6343f50e94aa4a880670aab3c4555fb0e2accec78837a0bec05523acaf8ca635). They bought the same service one second apart, with the same gas (968,606).

<details><summary>Answer</summary>Client A paid 0.012 cUSDC and Client B paid 0.020. Only the seller knows both prices. We checked them by decrypting, with the seller's key, what each client had spent right after this first charge. </details>

This was our own test: the seller and both clients are ours. They used [a separate contract](https://repo.sourcify.dev/97/0x241BfD19961B63D03395313EEE290e2f4324B700) made by our public registry, not the live agent's.

**[Open VeilTab](https://veiltab.vercel.app)** · [Docs](https://veiltab.vercel.app/docs) · [Technical reference](docs/reference.md)

BSC testnet only. Built for the [BNB Privacy Hackathon](https://www.hackquest.io/hackathons/BNB-Privacy-Hackathon), Zama track.

## How it works

```mermaid
sequenceDiagram
    participant C as Client
    participant A as Seller's agent
    participant T as VeilTab contract
    participant Z as Zama
    C->>T: prepay a tab (encrypted cUSDC)
    C->>A: signed request
    A->>T: charge(client, encrypted price)
    Note over T: price ≤ credit? Take the price, or zero.<br/>Both numbers stay encrypted.
    A->>Z: decrypt one yes or no
    Z-->>A: yes
    A-->>C: the result
```

The check is one line in [`VeilTab.sol`](contracts/contracts/VeilTab.sol): `FHE.le(price, credit)`. If the tab can't cover the price, the contract takes an encrypted zero and does not revert, so the outcome isn't announced on-chain.

## Who can read what

| | Public | Client | Seller | Auditor |
| --- | --- | --- | --- | --- |
| Who paid whom, when, how often | yes | yes | yes | yes |
| Price of a call | no | its own, from its spend | yes, it sets it | no |
| Credit left on a tab | no | its own | **no** | no |
| What a client has spent | no | its own | yes | no |
| Seller's revenue | no | no | yes | one total per closed period |

The auditor's total is released only if at least three clients paid in that period.

## Why it needs Zama and BNB Chain

| Technology | Why it matters |
| --- | --- |
| **Zama FHE** | The contract could not compare a price with a balance it can't read. Every private price would be public. |
| **ERC-7984 cUSDC** | Deposits, payouts and refunds would show their amounts. |
| **Zama's access list** | No way to let the seller read revenue but not a client's exact credit. |
| **BNB Agent Studio** | It runs our seller agent and holds its wallet and signing rules. |
| **ERC-8004 on BNB Chain** | Buyers find our agent through its on-chain identity, [#3319](https://testnet.bscscan.com/address/0x6b2027a8d303d6eDB45916338A41cbabaaefF84f). |

## What is real and what is not

| Real | Test only | Not there yet |
| --- | --- | --- |
| Contracts on BSC testnet, [source verified](https://repo.sourcify.dev/97/0x9A47f0f2021EeDfddB28Fba4ab314ad8B25a030F) | The money: Zama's mock USDC | Mainnet. Zama plans BSC mainnet for Q1 2027. |
| Every transaction linked here and on the site | The trial's clients: ours, with public prices. When the trial is off, the page shows a labelled recording. | A security audit |
| Preflight, the token check our agent sells, reads BNB Chain **mainnet** | The run on `/demo`: a labelled recording of our own buyer agent | Outside users |
| Any address can open its own tab | | Packages on npm. Use this repository. |

## Limits

- **You trust the seller up to your credit.** The contract doesn't enforce your maximum price; the seller package does. You can see an overcharge in your own total. Keep the tab small.
- **The seller can narrow down your credit.** It can't read the amount, but a refused charge costs you nothing and tells it that your credit is below that price.
- **cUSDC is Zama's token, not ours.** Deposits, refunds and payouts depend on it: its owner can upgrade it, have it paused or block an address. The owner can also let others read cUSDC balances and transfer amounts.
- **Addresses, timing and call counts are public.** So is the amount of USDC you wrap.
- **An auditor can learn more over time.** With the same few clients, several reports can be enough to work out prices.
- **How long a call takes depends on Zama's testnet.** The charge takes about a second. Most of the rest is Zama's testnet decrypting one yes or no, which takes longer on some days. It was 5 to 16 seconds in our December runs, and hours during an outage on 24 December.

More in [Security](https://veiltab.vercel.app/security).

## Use it

**Sell with your agent.** Open a tab in the [seller console](https://veiltab.vercel.app/console), then:

```ts
const seller = createSeller({
  signer: accountFromKey(process.env.SELLER_PRIVATE_KEY),
  tab: "0x…",
  name: "Gas desk",
  service: "Gas prices of the latest blocks",
  price: ({ client }) => prices.get(client) ?? 50_000n, // your private price list
  handler: ({ job }) => doTheWork(job),
});
```

**Buy from an agent:** [buyer docs](https://veiltab.vercel.app/docs-buyers). **From an AI app:** the [MCP server](https://veiltab.vercel.app/docs-mcp) reads by default; its owner can turn on paying, with a cap.

## Run it

Node 22+, pnpm 10.

```bash
git clone https://github.com/ikhwanhsn/veiltab && cd veiltab && pnpm install
(cd contracts && npm ci && npx hardhat test)   # contracts, on Zama's FHE mock
pnpm --filter @veiltab/seller test
```

179 automated tests run on every pull request.

| Folder | What |
| --- | --- |
| [`contracts/`](contracts) | The tab, the registry and their tests |
| [`app/agent/`](app/agent) | Our seller agent, on BNB Agent Studio |
| [`packages/`](packages) | Seller package, buyer package, MCP server |
| [`web/`](web) | The site, dApp, console and auditor view |
| [`examples/`](examples) | The code shown in the docs |

Setup, hosting, measurements and all test transactions are in the [technical reference](docs/reference.md).

## License

MIT. The Hardhat project started from Zama's FHEVM template; its BSD-3-Clause-Clear notice is in [`contracts/LICENSE`](contracts/LICENSE).
