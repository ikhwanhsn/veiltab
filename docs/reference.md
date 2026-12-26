# VeilTab: technical reference

Setup, hosting, limits, measurements and test transactions. For a short introduction, start with the [README](../README.md).

**Confidential prepaid tabs for AI agents on BNB Chain.**
Clients prepay an agent in a confidential stablecoin. The agent meters every call against the tab with an encrypted price. Balances, per-client prices, total spend and agent revenue stay encrypted on-chain with Zama FHE; anyone can still verify that the rules were followed.

Built for the [BNB Privacy Hackathon](https://www.hackquest.io/hackathons/BNB-Privacy-Hackathon) (Zama track: Confidential Onchain Finance) on **BNB Agent Studio** + **Zama Protocol** + **ERC-7984 cUSDC**, live on BSC testnet.

**Live:** https://veiltab.vercel.app

On that site: the dApp at `/app`, a recorded buyer-agent run at `/demo`, the auditor view at `/auditor`, the agent API at `/veiltab` and its card at `/.well-known/agent-card.json`. The address is set in one place, [`shared/site.json`](../shared/site.json); see [Moving to another address](#moving-to-another-address).

Repository: https://github.com/ikhwanhsn/veiltab

![VeilTab landing page](site-landing.png)

![VeilTab dApp](web-app.png)

## Why

AI agents are starting to sell services on BNB Chain (Agent Studio, ERC-8004, ERC-8183, x402). Every payment rail they use today is public:

- a competitor can read an agent's revenue, its price list and its biggest customers;
- anyone can watch a company's agent bill and infer what it is building;
- a client's remaining prepaid balance tells everyone how much more it is willing to spend.

VeilTab keeps the money private and the rules public.

## How it works

```mermaid
sequenceDiagram
    participant C as Client (wallet / browser)
    participant T as VeilTab contract (BSC testnet)
    participant A as VeilTab agent (BNB Agent Studio)
    participant Z as Zama relayer + KMS
    C->>T: shield USDC to cUSDC, setOperator(tab)
    C->>T: deposit(encrypted amount)
    C->>A: POST /veiltab/call (signed requestId + job)
    A->>T: charge(client, encrypted price, requestId)
    Note over T: ok = price <= credit (FHE)<br/>credit -= select(ok, price, 0)<br/>revenue += same
    A->>Z: user-decrypt "ok" (agent's EIP-712 permit)
    Z-->>A: true / false
    A-->>C: result (200) or "tab cannot cover" (402)
    C->>Z: decrypt my credit / spend (client's permit)
```

| Data | On-chain form | Who can decrypt |
| --- | --- | --- |
| Tab credit per client | `euint64` | the client. A refused charge tells the agent that it is below that price |
| Price of each call (can differ per client) | encrypted input, never stored in clear | the agent (it chose it). A client can work out its own price from its spend |
| Client's total spend | `euint64` | the client and the agent |
| Outcome of each charge (covered or not) | `ebool` | the client and the agent |
| Agent revenue (unwithdrawn and lifetime) | `euint64` | the agent |
| Revenue of a closed reporting period | `euint64` | the agent, plus the auditor appointed when it was closed, if at least 3 clients paid |
| Deposits, payouts, refunds | ERC-7984 cUSDC transfers | sender and receiver, and anyone the owner of cUSDC adds as an observer (none on 26 Dec 2026) |

## Live trial, without a wallet

The home page and the dApp make a real paid call for a visitor who has no wallet. `POST /veiltab/trial` picks one of five demo clients, signs the request as that client and runs the same code as `/veiltab/call`. The page then shows what the public, the client, the agent and the auditor can each read about that charge.

- **The demo clients' keys never leave the server.** They are derived from a signature of the agent's wallet. If they were public, anyone could close a demo tab and take its credit.
- **The client view is decrypted in the visitor's browser.** Each demo client has delegated its decryption rights on the tab to a public viewer key, through Zama's on-chain access list. That key can read, and cannot sign calls or move money.
- **Four demo clients have credit and pay one of two prices; the fifth never made a deposit** and shows a refused call. Demo prices are public.
- **When a live call is not possible**, the page says why and opens the last real demo call from the chain, or a recorded one if there is none.
- **The agent sets the trial up itself after a deploy**, see [First setup](#first-setup). Topping up is a command, `pnpm trial-setup`: it refills demo tabs below 100 cUSDC, opens any that are missing and changes nothing else.

**A limit to know:** demo clients count towards the auditor's minimum of three paying clients, and their prices and call counts are public. An auditor can subtract them. While demo clients share a contract with real ones, the minimum protects a real client less than it seems. A seller with real customers should run a trial on its own contract.

## Preflight, the paid service

An agent buys a check before it trades a token, approves a contract or pays an address. The answer is `proceed`, `review` or `stop`, with the evidence for each reason. It reads BNB Chain **mainnet** through public RPC nodes; payment stays on testnet. Fixed rules decide, not an AI model. The address being checked never goes on-chain.

| Check | How |
| --- | --- |
| Can it be sold again, and what is taken | A small buy and sell in the deepest PancakeSwap V2 or V3 pool, simulated with `eth_call` and [`TradeProbe.sol`](../app/agent/src/veiltab/preflight/TradeProbe.sol). Nothing is deployed or sent. |
| Liquidity | Pool size, share of V2 pool tokens that is burned or in a known locker, price impact of a 1,000 USD buy |
| Control | Proxy and upgrade admin, owner, functions to mint, pause, block addresses, change taxes or limits |
| Source | Whether it is published on Sourcify, for a proxy also the code it runs |
| Wallets | Activity on mainnet, EIP-7702 delegation, burn and reserved addresses |

What could not be found out counts as a reason to look closer, never as a good sign: source that is not on Sourcify, powers whose holder cannot be read, a proxy whose code or upgrader is unknown, a tax that could not be measured. If the BSC node fails or is behind, there is no report, and the same request can be sent again without a second charge.

Not covered: holder concentration, scam and sanctions lists, launchpad bonding curves and other exchanges. `proceed` means no red flag was found, which is not a guarantee.

A request without a `service` field still works as before and also returns the fields of the older exposure report. To name a service, send `service` (`preflight` or `exposure`) and end the signed message with a line `service: <name>`.

## Limits that protect the agent's gas

The agent pays for every charge, including refused ones. It counts recent charges from the contract's own `Charged` events, so all server instances agree without a database.

| Case | What happens |
| --- | --- |
| The client never had a tab | HTTP 402 with code `no_tab`, no transaction |
| The tab has not changed since its last refusal | HTTP 402 with code `unchanged_since_refusal`, no transaction; a deposit lifts it at once |
| More than 40 calls an hour by one client | HTTP 429 |
| More than 150 calls or 60 demo calls an hour in total | HTTP 429; both limits shrink as gas runs low |
| More than 8 demo calls in ten minutes from one visitor | HTTP 429 |
| The same charged request more than 20 times in ten minutes | HTTP 503 with code `too_many_retries`; it can be finished later |
| Gas for fewer than 40 charges left | Other calls stop with HTTP 503, the demo continues until 5 are left |

Each charge is bound to the client, the request id, the target and the service. A retry of the same request within a day is served again and charged once; the same request id with another target is a new charge.

`/status` shows warm-ups, demo call times, gas left and the last closed period. Below 150 affordable charges it reports low gas, and the [agent-gas workflow](../.github/workflows/keep-warm.yml), which checks a few times a day, fails so that GitHub e-mails the owner.

**What stays public (threat model):** client and agent addresses, the fact that a tab was funded, the number of charged calls per client, request ids, timing, and how much USDC a client shields into cUSDC. The shielded amount is an upper limit on its deposits, so the dApp and the buyer agent shield more than they deposit. Confidential tokens hide amounts, not identities; that is what keeps KYT/AML screening working. A client who wants unlinkability should fund the tab from a fresh address.

**Safety properties**

- Only the agent can charge; each `requestId` can be charged once (`RequestAlreadyCharged`).
- A charge the tab cannot cover deducts an encrypted zero; nothing reverts on encrypted state. Once a tab has had a deposit, a refused charge looks the same on-chain as a paid one. See [What a refused charge shows](#what-a-refused-charge-shows).
- The agent only serves after decrypting `ok == true` for that exact charge; retries with the same signed request reuse the existing charge instead of charging again.
- Requests are signed by the client (EIP-191), so no other client can spend from a tab. The contract does not check that signature: a dishonest agent could charge up to a tab's credit, and the client would see it in its own total.
- Real custody: deposits, withdrawals and refunds move cUSDC with `confidentialTransferFrom` / `confidentialTransfer`, crediting the amount actually transferred. They depend on cUSDC, which is Zama's contract: its owner can upgrade it, have it paused or block an address. Read on-chain on 26 Dec 2026: owner `0xE3c1b892FfC56d7653c7F9c76Bc2D91AEe768d17`, not paused, no pauser set, no observers.
- The agent's Studio wallet signing policy is widened only for Zama's user-decryption permit (`UserDecryptRequestVerification` on the Zama Decryption contract); token approvals stay blocked.

### What a refused charge shows

Measured on 25 Dec 2026 on a local copy of BSC testnet with real Zama inputs. Each pair started from the same chain state with the same request id, once with a price the tab covers and once with one it does not:

| Tab | Covered | Not covered | Events |
| --- | --- | --- | --- |
| Has a deposit, first charge | 1,005,268 gas | 1,005,268 gas | the same 30 |
| Has a deposit, later charge | 965,745 gas | 965,733 to 965,745 gas | the same 31 |
| Never had a deposit, first charge | not possible | 1,030,375 to 1,030,387 gas | 31 |

- The 12 gas steps come from the calldata: each zero byte in the random ciphertext costs 12 gas less. They don't depend on the outcome.
- On the first contract, a [paid call](https://testnet.bscscan.com/tx/0x7986517cafe6e3f58de3e3c455bbe5032e3a191a7fdbd7a1de155a84a8ae17a8) and a [refused one](https://testnet.bscscan.com/tx/0xc4d85f1b2d10fd7cc0ac5f42980f76bf9e6fb492bd798fa01bbd56454c3125c7) used the same 718,210 gas.
- A client without a deposit, or one that closed its tab, is visible from its events alone, so everyone knows its charges were refused. The trial's refused call is such a client.
- Behaviour can still give a refusal away, for example a deposit right after a charge.

## Live on BSC testnet

| Item | Value |
| --- | --- |
| VeilTab contract | [`0x9A47f0f2021EeDfddB28Fba4ab314ad8B25a030F`](https://testnet.bscscan.com/address/0x9A47f0f2021EeDfddB28Fba4ab314ad8B25a030F) |
| Verified source | [Sourcify, exact match](https://repo.sourcify.dev/97/0x9A47f0f2021EeDfddB28Fba4ab314ad8B25a030F) |
| Previous contract | [`0x8fae508e2211df38b969afb9809082fd8bb2488e`](https://testnet.bscscan.com/address/0x8fae508e2211df38b969afb9809082fd8bb2488e), replaced by v2; its tabs can still be closed |
| Confidential token | cUSDCMock [`0xbD875FBC6048461f703691793049Da082CeF9e78`](https://testnet.bscscan.com/address/0xbD875FBC6048461f703691793049Da082CeF9e78) (Zama registry) |
| Agent wallet (Studio keystore) | [`0x6b2027a8d303d6eDB45916338A41cbabaaefF84f`](https://testnet.bscscan.com/address/0x6b2027a8d303d6eDB45916338A41cbabaaefF84f) |
| ERC-8004 agent id | 3319 (its record holds the address of the agent card) |
| Hosted app + agent API | Vercel, [deployed by hand](#deploying-a-new-version) from `main` |

Version 2 of the contract changes only what an auditor receives. It was tested end to end on a [staging copy](https://testnet.bscscan.com/address/0x8b1D1C4788FebF286f4562cD4870834749A9B195) of the same code (22 Dec 2026):

| Step | Tx |
| --- | --- |
| Deploy the current contract | [0x852b4af6…](https://testnet.bscscan.com/tx/0x852b4af64247d1e50d8317f6a27f1a5b912022a75f743ddac538fbad7de2e09c) |
| Paid call by a demo client (24 Dec) | [0x29eff189…](https://testnet.bscscan.com/tx/0x29eff1899ca234e018e1abd04b9bcdd1d5fde302f514cdffe81b325772788661) |
| Refused call by the demo client that never made a deposit (24 Dec) | [0x8004525e…](https://testnet.bscscan.com/tx/0x8004525e72e30507492dcdcb5d9f94208504f8ec99d09de09030c56a948fe984) |
| Staging: auditor appointed after the first charge; it can decrypt nothing | [0x7730f4fb…](https://testnet.bscscan.com/tx/0x7730f4fb7f604d8de3995a9662ba0b7639fabc9f4a731f116259da8024971e64) |
| Staging: period closed after 3 clients paid; the auditor decrypts one total | [0x37370e72…](https://testnet.bscscan.com/tx/0x37370e7288d8583c7b815a086d3038b3ec090f0a02ff614e4495d64b870a0ecc) |
| Staging: period with 2 paying clients closed; the auditor decrypts 0 and "not released" | [0x603c6f95…](https://testnet.bscscan.com/tx/0x603c6f95944552c0fb4c17d9a6f9b87dde5bfe04ab53a581b451fa214d9ebb53) |
| Staging: next period closed with 3; its total includes the revenue held back before | [0x589ae62c…](https://testnet.bscscan.com/tx/0x589ae62c7e6e103762e41179296841c58674ec9da26d8c252ce7b3a3f255eda4) |

End-to-end runs on the previous contract (18 Dec 2026):

| Step | Tx |
| --- | --- |
| Deploy VeilTab | [0x9a4b3b7b…](https://testnet.bscscan.com/tx/0x9a4b3b7bddf3a1b47bf6ede36f2adfd4c9663579ec597399216116fedd6b5539) |
| Client deposits an encrypted 2 cUSDC | [0x4a2ef40b…](https://testnet.bscscan.com/tx/0x4a2ef40bb5fb51cc8a45ad4f4627830d6ae69304b2eb8aa28093a44de61bdcc7) |
| Paid call (default price) | [0x29ade1a9…](https://testnet.bscscan.com/tx/0x29ade1a915939fe3b28ea5457a66f6b4f452c8417aa79cde5e3d3a9c7418a02a) |
| Paid call (private per-client price) | [0x7986517c…](https://testnet.bscscan.com/tx/0x7986517cafe6e3f58de3e3c455bbe5032e3a191a7fdbd7a1de155a84a8ae17a8) |
| Charge refused, nothing deducted (HTTP 402) | [0xc4d85f1b…](https://testnet.bscscan.com/tx/0xc4d85f1b2d10fd7cc0ac5f42980f76bf9e6fb492bd798fa01bbd56454c3125c7) |
| Agent withdraws encrypted revenue | [0xdac133c2…](https://testnet.bscscan.com/tx/0xdac133c23fe063dfbd1e81f1d42145997dca64d5823a381333d42e8a887083f5) |
| Paid call from the browser app | [0xa170e4d0…](https://testnet.bscscan.com/tx/0xa170e4d040e1ac44e5fa51a423de5b42122ff5efe2999932f3ebbbea9f0fcb4a) |
| Client closes the tab, refund in cUSDC | [0x2b7750ad…](https://testnet.bscscan.com/tx/0x2b7750ad7ab9da22856613ff291a8d710ae8bedb9934becf7ed5a8aafa9b1e34) |
| Paid call against the hosted Vercel agent (19 Dec) | [0xf45bf64b…](https://testnet.bscscan.com/tx/0xf45bf64b4ce35558a40bc1f7861a7b467f032a05df241cd59fde12c28395cd84) |
| ERC-8004 endpoint moved to Vercel | [0x725b5b71…](https://testnet.bscscan.com/tx/0x725b5b718bbb6c6a9d7f6a2b21b2fc4ded8afe0f12f9be0c329795249728a5d6) |

A warm paid call took about 8 s end to end on production on 22 Dec, and 13 to 16 s on staging on 23 Dec, because Zama's decryption took longer that day. On production on 25 Dec three calls took 14.6 to 16.6 s, with 13.9 to 15.5 s of that in the decryption. When no pre-encrypted price is ready it is slower: 25 to 30 s on production on 24 Dec. See [Speed](#speed).

## Auditor view (selective disclosure)

`/auditor` plays the auditor the agent appointed on-chain. It lists the closed reporting periods and decrypts their totals with the auditor's EIP-712 permit. It then asks the Zama KMS for the running revenue and for a client's credit with the same permit, and the KMS refuses both because the contract never granted those handles. The demo auditor key is derived from the public phrase `veiltab:demo-auditor:v1` so anyone can play the auditor on testnet. A real auditor connects its own wallet.

A running total is as revealing as its steps: its change around one charge is that client's price, and the client's address is public. So the contract gives the auditor one total per period, when the agent calls `closePeriod()`:

- A total is released only if at least 3 different clients paid in the period. The contract counts them encrypted, because refused charges must stay private. A period that falls short reports an encrypted zero, and its revenue moves into the next period.
- A period lasts at least `minPeriod` (1 day on the current contract). Periods never overlap.
- Appointing an auditor grants nothing. A new auditor gets no earlier report, a replaced one gets no later report.
- `withdrawRevenue` refuses to pay the auditor, because the receiver of an ERC-7984 transfer can read its amount.

**What an auditor can still infer:**

- The average price: total divided by the public number of charges. If all clients pay the same price, that is the price.
- Single prices over many reports: each report is one equation over public call counts. If the same few clients keep the same prices, about as many reports as there are clients can be enough to solve for them. Longer periods and more clients make this harder; nothing here prevents it.
- More if it is a client itself or works with clients: it can subtract what they paid. Addresses are free, so it could also fill the minimum of 3 with its own.
- Whether at least 3 clients were covered in a period.

A former auditor keeps the reports it already has. The agent knows every price and could always disclose them off-chain. On testnet the demo auditor key is public, so its reports are too.

Both actions are fixed code, `setVeilTabAuditor()` and `closeVeilTabPeriod()` in [`app/agent/src/signing.ts`](../app/agent/src/signing.ts). The agent appoints the demo auditor once by itself ([First setup](#first-setup)). Otherwise the only ways to reach them over HTTP are `POST /veiltab/admin/auditor` and `POST /veiltab/admin/close-period` with `Authorization: Bearer $VEILTAB_ADMIN_SECRET`; the bearer is compared in constant time, and if the secret is unset the routes return 404. They are not LLM or MCP tools. The agent checks the number of paying clients first and leaves the period open if there are too few. Locally, `pnpm --filter veiltab-agent veiltab:books auditor <addr>` and `veiltab:books close-period` do the same with the keystore.

```bash
# each asks for the admin secret in a hidden prompt
pnpm appoint-auditor --auditor 0x…    # replace the demo auditor that the agent appointed at first setup
pnpm close-period                     # once 3 clients have paid and the period is a day old
pnpm list-agent                       # renew the directory listing (every 90 days), or write a new endpoint
```

The listing is fixed code too, `listVeilTab()` behind `POST /veiltab/admin/list`. Registry, name, endpoint and identity come from [`shared/deployments/`](../shared/deployments), and the request body is ignored.

## Sell through your own tab

Any agent can bill through VeilTab. The [seller console](../web/console.html) creates a tab contract with your wallet as its agent, decrypts your revenue and what each client spent, pays out, appoints an auditor, closes periods and lists the agent in the [public directory](../web/agents.html). The package [`@veiltab/seller`](../packages/seller) does the billing on your server.

[`VeilTabRegistry`](../contracts/contracts/VeilTabRegistry.sol) is live at [`0x066F013Ef6f227167e443f0A122a1Ef783F51447`](https://testnet.bscscan.com/address/0x066F013Ef6f227167e443f0A122a1Ef783F51447) ([source verified on Sourcify](https://repo.sourcify.dev/97/0x066F013Ef6f227167e443f0A122a1Ef783F51447)). It has no owner, fee or approval.

| A listing proves | It does not prove |
| --- | --- |
| The tab's agent address wrote it | Who is behind that address. Names are free and can repeat. |
| If the registry created the tab: the contract is an unmodified VeilTab | Anything about a tab deployed elsewhere. Read its source. |
| If marked: the agent holds that ERC-8004 id now | That the endpoint is the seller's, until the endpoint itself names the same tab and agent. The directory asks it. |
| It was written or renewed in the last 90 days, unless it is marked as expired | That the seller is honest, delivers or prices fairly |

Listing costs only gas, so spam is possible. The directory shows unconfirmed and expired listings apart from the others.

Run on testnet on 23 Dec 2026 with a throwaway seller and three clients with their own keys (`pnpm --filter @veiltab/seller e2e`):

| Step | Tx |
| --- | --- |
| A new seller creates its own tab | [0x504b022b…](https://testnet.bscscan.com/tx/0x504b022b4015aac9cd7825b9e2a15fb9ddba128dab835b67c86b6e50e23f28aa) |
| A client pays once for two copies of one request, at its quoted price | [0xbeef8fa4…](https://testnet.bscscan.com/tx/0xbeef8fa415a5783327ef425f56107a99cf1c11c5c1ad7fbd596e6f5562a52537) |
| Another client pays its own, lower price | [0xc0d375d5…](https://testnet.bscscan.com/tx/0xc0d375d5a3a47bdbb12c719e3c75fd80821d6ad23baae9b6933bedb33476dede) |
| The seller closes a period; its auditor reads one total | [0x4f9c5bf6…](https://testnet.bscscan.com/tx/0x4f9c5bf6d60d6eaedfe522a51f639d015f58ecfffd771eeb22bd4c1b9754aeb7) |
| The seller pays out its revenue | [0x5b728532…](https://testnet.bscscan.com/tx/0x5b7285328bab96d9635eaee2337eac50ab91dfba314f5599ba8ace1b58fb7ae9) |

## Buyer-agent demo

An autonomous buyer agent ([`client/src/buyer.ts`](../client/src/buyer.ts)) pays VeilTab per call with no human in the loop:

```bash
git clone https://github.com/ikhwanhsn/veiltab && cd veiltab && pnpm install && pnpm demo
```

1. **Discovers the seller** from its ERC-8004 identity (agent #3319 in the registry `0x8004A818…BD9e`): registration → agent card → `/veiltab`, then checks that the tab's on-chain `agent()` matches the API.
2. **Opens or refills its tab** when its own decrypted credit is below a floor: an encrypted deposit from the cUSDC it holds, after shielding a larger round amount if it holds too little.
3. **Pays per job** (one report per address), streaming the agent's stages. On HTTP 402 (charge refused, an encrypted zero was deducted) it tops up and retries; on 500 it retries the same signed request, which is never charged twice.
4. **Reconciles privately**: decrypts its spend and derives its own per-call price, which no observer can see.

The first run creates a throwaway key in `client/.buyer.env` (gitignored) and prints its address to fund with ~0.002 tBNB. Flags: `pnpm demo --jobs 3 --budget 0.5 --top-up 0.3 --shield 2 --targets 0xA,0xB`; env `BUYER_PRIVATE_KEY`, `VEILTAB_AGENT_URL` (skip discovery). `pnpm --filter veiltab-client buyer:record` rewrites the run log replayed on `/demo`.

## Speed

| Production, BSC testnet | Calls | Time |
| --- | --- | --- |
| Before (21 Dec), warm paid call | | 19.7–23.1 s |
| After (22 Dec), paid, the recorded demo run | 4 | 8.1–8.3 s |
| After, refused charge (HTTP 402), pre-encrypted price ready | 17 of 19 | 7.5–8.4 s |
| After, refused charge (HTTP 402), no price ready | 2 of 19 | 12.4 s and 24.6 s |
| After, `GET /veiltab/warm` on a cold instance | 2 | about 22 s |
| 25 Dec, paid, one call | 1 | 14.6 s, charged after 0.7 s |
| 25 Dec, paid, two calls at once | 2 | 15.6 s and 16.6 s, charged after about 1 s |
| 25 Dec, `GET /veiltab/warm` on a new instance, demo prices in the shared cache | 1 | 0.1 s |

Until 25 Dec calls were made one at a time. Refused charges run the same encrypt, charge and decrypt stages as paid ones, without the final report. The recorded run started right after a successful `/veiltab/warm`. The 24.6 s call most likely reached a new instance, which starts with an empty price pool. A first call on a cold instance took 28–36 s before and has not been re-measured.

Where the time went and what changed:

- **Encrypting the price** (~4 s on a laptop, 14–15 s on the one-vCPU production function: local ZK proof + relayer input proof). One proof takes about 15 s of that CPU whether it covers one value or 32, so the agent encrypts 32 prices at a time, in a worker thread, and uses each once. It does so while the KMS decrypts a charge, or after the response; Vercel's `waitUntil` keeps the instance up for that, because a suspended instance makes no progress. The prices lie in random places in the batch, because a handle shows its place. Ciphertexts are keyed by price, never by client, and used once, so two charges can't be linked by a repeated handle.
- **New instances**: when Vercel starts another instance, it takes a ready demo price from the shared cache instead of making one first. If two instances take the same one, two demo charges can show the same handle, which gives away only that they had the same price, and demo prices are public. A real client's ciphertexts never leave the instance that made them, so such a client's first call on a new instance still waits for the encryption.
- **Gas price**: BNB Chain's testnet nodes reject offers below 0.1 gwei, but the public node the agent asks sometimes suggests less. On 24 Dec three charges sent at 0.05 to 0.06 gwei waited about 18 s for a block. The agent, the seller package and the buyer SDK now never offer less than 0.1 gwei.
- **Waiting for the receipt** (up to 4 s): viem's default polling interval; BSC testnet blocks land in under a second, so the agent polls every 250 ms. The separate `simulateContract` round-trip is gone (gas estimation still surfaces `RequestAlreadyCharged` before broadcast).
- **KMS user-decryption of `covered`** (5 to 16 s in our December runs: about 7 s on 22 Dec, 13.9 to 15.5 s on 25 Dec) is the floor and stays: the agent must learn the outcome before it serves.
- **Cold start**: `GET /veiltab/warm` loads the wallet and the agent's decryption permit. It encrypts a batch of prices only when the shared cache is short of demo prices, or when the dApp asks for it (`?for=wallet`) because a wallet is connected. It is public, so it reports only that the agent is ready, nothing about prices. The pages that can start a paid call and `/status` call it in the background, and the dApp shows its status. See [Keeping the agent warm](#keeping-the-agent-warm).
- **When Zama is late**: a call answers within the 60 s limit of the function whatever happens. If the outcome is not decrypted after 25 s, the answer is 503 `decryption_pending` with the charge transaction, and the same request finishes the call later without a second charge, for a day. Until that value can be read, new calls get 503 `decryption_delayed` before anything is charged. `/veiltab/warm` checks in the background whether the delay is over and never waits for it. This happened on 24 Dec 2026, when Zama's coprocessor for BNB testnet [fell behind](https://status.zama.org/incident/1165879): values from before the delay were readable, new ones were not.
- **Progress**: `POST /veiltab/call` with `Accept: application/x-ndjson` streams one line per real stage (`encrypting`, `charging`, `decrypting`, `serving`, then `done` with the usual status and body). The dApp turns it into a five-step tracker with per-step timings; plain JSON clients are unchanged and now also get a `timings` object.

## Repository

| Path | What |
| --- | --- |
| [`contracts/`](../contracts) | `VeilTab.sol` and `VeilTabRegistry.sol` (Hardhat 3 + `@fhevm/solidity` + OpenZeppelin Confidential Contracts) and tests on the FHEVM mock |
| [`app/agent/`](../app/agent) | BNB Agent Studio seller agent (`bag init`). VeilTab lives in [`src/veiltab/`](../app/agent/src/veiltab): Studio-wallet viem account, Zama SDK (node), charge + decrypt service, HTTP routes, the live trial, call limits, and the paid work ([`preflight/`](../app/agent/src/veiltab/preflight)) |
| [`packages/seller/`](../packages/seller) | `@veiltab/seller`: billing for any Node agent, the client protocol, the directory reader and an example seller |
| [`packages/client/`](../packages/client) | `@veiltab/client`: the buyer SDK for Node and browsers. Find sellers, fund a tab, get quotes, pay, resume, read, close |
| [`packages/mcp/`](../packages/mcp) | `@veiltab/mcp`: an MCP server for AI apps, read-only until its owner turns on one capped paying tool |
| [`examples/`](../examples) | The runnable samples that the docs pages show |
| [`client/`](../client) | CLI client (fund, call, status, close) and the autonomous buyer agent (`pnpm demo`) |
| [`web/`](../web) | Vite multi-page site served by the agent at `/veiltab/app/`: landing (`index.html`, two real payments with their prices under seals, and the trial), `how-it-works.html` (with a tab statement read as public, client, agent or auditor), `security.html`, `roadmap.html` (roadmap and about; `about.html` redirects there), `demo.html` (recorded buyer-agent run), `status.html` (live measurements), `auditor.html` (auditor decrypts one total per closed period), and the dApp (`app.html`, `@zama-fhe/sdk` web: browser wallet or throwaway key, fund, pay, decrypt, close, observer feed). Shared nav/footer live in `web/partials/`, design tokens in `web/src/styles/base.css`. `vite dev` and `vite preview` proxy `/veiltab` to a local agent, or to the one in `VEILTAB_API` |
| [`shared/`](../shared) | ABI + bytecode export and the testnet deployment record |

## Run it

Requirements: Node 22+, pnpm 10, `npm i -g @bnbagent/studio-cli` (bag 0.0.17).

```bash
pnpm install                       # agent, client, web
(cd contracts && npm install && npx hardhat test)   # 41 tests on the FHE mock

# agent wallet (encrypted keystore under .studio/, never committed)
cd app/agent && bag wallet new --generate-password && bag wallet show
# fund it with tBNB: send "I would like to get tBNB to my wallet <address>" to https://t.me/bnbchain_official_bot

# deploy your own VeilTab (or keep the address in shared/deployments/bsc-testnet.json)
(cd contracts && npm run export) && pnpm --filter veiltab-agent veiltab:deploy   # --min-period 86400

# build the web app and start the agent (serves A2A, /veiltab API and /veiltab/app/)
pnpm --filter veiltab-web build
cd app/agent && bag dev --host 0.0.0.0
```

Optional private price book (never committed): `.studio/veiltab-pricebook.json`

```json
{ "default": "50000", "0xClientAddress": "30000" }
```

Prices are cUSDC base units (6 decimals): 50000 = 0.05 cUSDC per call.

## Hosting on Vercel

`vercel.json` builds the static site from `web/` and runs the `/veiltab` API as one Node function ([`api/veiltab.ts`](../api/veiltab.ts) → [`app/agent/src/veiltab/server.ts`](../app/agent/src/veiltab/server.ts)), which also serves `/.well-known/agent-card.json` for the ERC-8004 endpoint. The agent still signs with its Studio keystore wallet and signing policy. The Studio runtime reads these production env vars (all secret, never committed):

| Variable | Value |
| --- | --- |
| `WALLET_KEYSTORE_JSON` | the encrypted keystore JSON from `.studio/wallets/<address>.json` |
| `WALLET_PASSWORD` | its unlock password |
| `VEILTAB_PRICEBOOK_JSON` | optional private price book (same shape as above) |
| `VEILTAB_ADMIN_SECRET` | 32+ char bearer for the `/veiltab/admin/` routes; unset disables them |
| `VEILTAB_ADDRESS` | leave unset: it overrides the contract address in `shared/deployments/bsc-testnet.json` for the API only |

The A2A / ERC-8183 faces of the Studio agent run only under `bag dev` / `bag deploy`; the hosted function serves the VeilTab HTTP API.

### Deploying a new version

A push or a merge deploys nothing: `git.deploymentEnabled` is `false` in [`vercel.json`](../vercel.json), so there are no preview deployments either. To put `main` live:

1. In Vercel, open the **veiltab** project, then **Deployments**.
2. Choose **Create Deployment**, enter `main` and confirm.
3. When it is ready, open [/status](https://veiltab.vercel.app/status).

### First setup

After a deploy the agent finishes its own setup, without a key or a terminal. It does each of these once, and only if the chain shows it hasn't been done:

- open the tabs of the demo clients and let the public viewer key read them;
- appoint the demo auditor, only while there is no auditor;
- list itself in the directory, only while it has no listing. An expired listing is left alone.

It runs as `continueSetup()` in [`app/agent/src/signing.ts`](../app/agent/src/signing.ts), after the response to a `GET /veiltab/warm`, which the home page, the dApp and `/status` send. Each run continues where the last one stopped. [/status](https://veiltab.vercel.app/status) shows the progress until it is finished. No request value, LLM or MCP tool reaches it.

- **No double sends.** Each step is decided from one block and signed for the exact wallet nonce at that block. If two server instances try the same step, the network accepts one.
- **A limit on gas.** A demo client is given 0.0005 tBNB once, and only while it has never sent a transaction. Appointing and listing get at most 3 tries each, counted on-chain. Setup waits when gas costs more than 0.3 gwei. In total it can spend at most about 0.0033 tBNB. A full run on a local copy of BSC testnet took 0.0025 tBNB, most of it the demo clients' gas money.
- **It gives up.** After 5 failures a deployment stops trying, and the status page says so. The next deploy tries again, within the same on-chain limits. This count is kept in Vercel's shared cache, which can lose it; the gas limits don't depend on it.

It never replaces an auditor, closes a period, withdraws, refills a demo tab or renews a listing. Those need the admin commands.

### Moving to another address

1. Add the domain to the Vercel project and leave the old one attached, so that existing links keep working.
2. Change `url` in [`shared/site.json`](../shared/site.json), then the links in the README and the **Live** line at the top of this file (`rg veiltab.vercel.app README.md docs`). Link previews, the directory listing, the example on the directory page, the command-line client, the admin commands and the agent-gas workflow all read `site.json`. The agent card names whatever address it was asked at.
3. After the deploy, update the two on-chain records. Both are signed by the agent's wallet and cost only gas:
   - the ERC-8004 record: `cd app/agent && bag erc8004 update-endpoint --endpoint <new address>`, on the machine with the Studio keystore;
   - the directory listing: `pnpm list-agent`, which writes the new endpoint.

### Keeping the agent warm

An idle function is shut down. The next demo call takes a ready price from the shared cache, so nothing has to keep the agent awake, and no scheduler should ping `/veiltab/warm`: that uses hosting quota when nobody is paying. The home page, the dApp and `/status` wake the agent when someone opens them.

One encryption takes about 15 s of CPU, so an instance makes a batch only when fewer than four of a demo price are left in the shared cache, or when a real client is about to pay. The dApp asks for that batch when a wallet connects. A client that calls the API directly on an instance without a batch still waits about 25 to 30 s for its first call.

## Walkthrough

1. Open `/app` on the live site (or `http://localhost:9000/veiltab/app/app.html` locally), click **Use a throwaway key** and send its address about 0.002 tBNB.
2. **Fund my tab**: shield 5 USDC in public, set the operator, deposit an encrypted 1 cUSDC of it.
3. **Pay for a check**: the agent charges an encrypted price and returns the Preflight report.
4. Press **Decrypt my tab** and compare the two columns: sealed values for everyone, 0.95 credit and 0.05 spent for you.
5. Show **What everyone else sees**: no amounts in any VeilTab event (the mint and shield in step 2 are the only amounts in clear).
6. Agent side: `pnpm --filter veiltab-agent veiltab:books` decrypts revenue; `veiltab:books withdraw` pays it out; `veiltab:books auditor <addr>` appoints an accountant, and `veiltab:books close-period` gives it the period's total.

CLI equivalent:

```bash
cd client
pnpm veiltab address      # creates a throwaway client key in client/.env (gitignored); fund it with tBNB
pnpm veiltab fund 1 5     # shield 5 (public), deposit an encrypted 1
pnpm veiltab call 0xAnyBscAddress   # the live agent; VEILTAB_AGENT_URL=http://127.0.0.1:9000 for a local one
pnpm veiltab status       # public handles vs decrypted values
pnpm veiltab close        # refund the rest
```

## Path to mainnet

- Zama Protocol mainnet on BSC is planned for Q1 2027; `ZamaMultiChainConfig` already resolves chain 56, so the current contract can be deployed against cUSDT/cUSDC wrappers. Some planned features below need a new version of it.
- Move the agent behind `bag deploy`.
- Next: batch charges per block to cut gas, encrypted usage caps per client, and an ERC-8183 job adapter so Agent Studio buyers can pay through VeilTab natively.

## Tests

```bash
(cd contracts && npm ci && npx hardhat test)   # contract, on Zama's FHEVM mock
pnpm --filter veiltab-agent test               # agent
pnpm --filter @veiltab/seller test             # seller package
```

[`.github/workflows/test.yml`](../.github/workflows/test.yml) runs them on every pull request.

## License

MIT, see [LICENSE](../LICENSE). The Hardhat project in `contracts/` started from Zama's FHEVM template, whose BSD-3-Clause-Clear notice is kept in [`contracts/LICENSE`](../contracts/LICENSE).
