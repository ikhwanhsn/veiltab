# VeilTab

**Confidential prepaid tabs for AI agents on BNB Chain.**
Clients prepay an agent in a confidential stablecoin. The agent meters every call against the tab with an encrypted price. Balances, per-client prices, total spend and agent revenue stay encrypted on-chain with Zama FHE; anyone can still verify that the rules were followed.

Built for the [BNB Privacy Hackathon](https://www.hackquest.io/hackathons/BNB-Privacy-Hackathon) (Zama track: Confidential Onchain Finance) on **BNB Agent Studio** + **Zama Protocol** + **ERC-7984 cUSDC**, live on BSC testnet.

**Live:** https://veiltab.vercel.app (site) · https://veiltab.vercel.app/app.html (dApp) · https://veiltab.vercel.app/demo.html (buyer-agent demo) · https://veiltab.vercel.app/auditor.html (auditor view) · https://veiltab.vercel.app/veiltab (agent API) · [agent card](https://veiltab.vercel.app/.well-known/agent-card.json)

Repository: https://github.com/ikhwanhsn/veiltab

![VeilTab landing page](docs/site-landing.png)

![VeilTab dApp](docs/web-app.png)

## Why

AI agents are starting to sell services on BNB Chain (Agent Studio, ERC-8004, ERC-8183, x402). Every payment rail they use today is public:

- a competitor can read an agent's revenue, its price list and its biggest customers;
- anyone can watch a company's agent bill and infer what it is building;
- a client's remaining prepaid balance tells the agent (and everyone else) how much more it can charge.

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
| Tab credit per client | `euint64` | the client |
| Price of each call (can differ per client) | encrypted input, never stored in clear | the agent (it chose it) |
| Client's total spend | `euint64` | the client and the agent |
| Outcome of each charge (covered or not) | `ebool` | the client and the agent |
| Agent revenue (unwithdrawn and lifetime) | `euint64` | the agent, plus an auditor the agent appoints |
| Deposits, payouts, refunds | ERC-7984 cUSDC transfers | sender and receiver |

**What stays public (threat model):** client and agent addresses, the fact that a tab was funded, the number of charged calls per client, request ids, and timing. Confidential tokens hide amounts, not identities; that is what keeps KYT/AML screening working. A client who wants unlinkability should fund the tab from a fresh address.

**Safety properties**

- Only the agent can charge; each `requestId` can be charged once (`RequestAlreadyCharged`).
- A charge the tab cannot cover deducts an encrypted zero; nothing reverts on encrypted state, so failure leaks nothing.
- The agent only serves after decrypting `ok == true` for that exact charge; retries with the same signed request reuse the existing charge instead of charging again.
- Requests are signed by the client (EIP-191), so nobody can spend someone else's tab.
- Real custody: deposits, withdrawals and refunds move cUSDC with `confidentialTransferFrom` / `confidentialTransfer`, crediting the amount actually transferred.
- The agent's Studio wallet signing policy is widened only for Zama's user-decryption permit (`UserDecryptRequestVerification` on the Zama Decryption contract); token approvals stay blocked.

## Live on BSC testnet

| Item | Value |
| --- | --- |
| VeilTab contract | [`0x8fae508e2211df38b969afb9809082fd8bb2488e`](https://testnet.bscscan.com/address/0x8fae508e2211df38b969afb9809082fd8bb2488e) |
| Confidential token | cUSDCMock [`0xbD875FBC6048461f703691793049Da082CeF9e78`](https://testnet.bscscan.com/address/0xbD875FBC6048461f703691793049Da082CeF9e78) (Zama registry) |
| Agent wallet (Studio keystore) | [`0x6b2027a8d303d6eDB45916338A41cbabaaefF84f`](https://testnet.bscscan.com/address/0x6b2027a8d303d6eDB45916338A41cbabaaefF84f) |
| ERC-8004 agent id | 3319 (endpoint `https://veiltab.vercel.app/.well-known/agent-card.json`) |
| Hosted app + agent API | https://veiltab.vercel.app (Vercel, auto-deploys from `main`) |

Verified end-to-end runs (18 Dec 2026):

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

A warm paid call usually takes about 8 s end to end on production. When no pre-encrypted price is ready it is slower: 12.4 s and 24.6 s in the two cases measured. See [Speed](#speed).

## Auditor view (selective disclosure)

[`/auditor.html`](https://veiltab.vercel.app/auditor.html) plays the auditor the agent appointed on-chain. It reads the contract's disclosure policy and decrypts the agent's revenue and lifetime revenue with the auditor's EIP-712 permit. It then asks the Zama KMS for a client's tab credit with the same permit, and the KMS refuses because the contract never granted that handle. The demo auditor key is derived from the public phrase `veiltab:demo-auditor:v1` so anyone can play the auditor on testnet. A real auditor connects its own wallet.

The agent appoints the auditor through fixed code, `setVeilTabAuditor()` in [`app/agent/src/signing.ts`](app/agent/src/signing.ts). The only way to reach it is `POST /veiltab/admin/auditor` with `Authorization: Bearer $VEILTAB_ADMIN_SECRET`; the bearer is compared in constant time, and if the secret is unset the route returns 404. It is not an LLM or MCP tool. Locally, `pnpm --filter veiltab-agent veiltab:books auditor <addr>` does the same with the keystore.

```bash
# the secret is read from a file into a header, never placed in argv or shell history
curl -sS -X POST https://veiltab.vercel.app/veiltab/admin/auditor \
  -H @admin-auth.header -H 'content-type: application/json' \
  -d '{"auditor":"0x…"}'   # admin-auth.header holds one line: Authorization: Bearer <secret>
```

## Buyer-agent demo

An autonomous buyer agent ([`client/src/buyer.ts`](client/src/buyer.ts)) pays VeilTab per call with no human in the loop:

```bash
git clone https://github.com/ikhwanhsn/veiltab && cd veiltab && pnpm install && pnpm demo
```

1. **Discovers the seller** from its ERC-8004 identity (agent #3319 in the registry `0x8004A818…BD9e`): registration → agent card → `/veiltab`, then checks that the tab's on-chain `agent()` matches the API.
2. **Opens or refills its tab** when its own decrypted credit is below a floor: mint USDCMock, shield to cUSDC, encrypted deposit.
3. **Pays per job** (a privacy exposure report per address), streaming the agent's stages. On HTTP 402 (charge refused, an encrypted zero was deducted) it tops up and retries; on 500 it retries the same signed request, which is never charged twice.
4. **Reconciles privately**: decrypts its spend and derives its own per-call price, which no observer can see.

The first run creates a throwaway key in `client/.buyer.env` (gitignored) and prints its address to fund with ~0.002 tBNB. Flags: `pnpm demo --jobs 3 --budget 0.5 --top-up 0.3 --targets 0xA,0xB`; env `BUYER_PRIVATE_KEY`, `VEILTAB_AGENT_URL` (skip discovery). `pnpm --filter veiltab-client buyer:record` rewrites the run log replayed on [`/demo.html`](https://veiltab.vercel.app/demo.html).

## Speed

| Production, BSC testnet | Calls | Time |
| --- | --- | --- |
| Before (21 Dec), warm paid call | | 19.7–23.1 s |
| After (22 Dec), paid, the recorded demo run | 4 | 8.1–8.3 s |
| After, refused charge (HTTP 402), pre-encrypted price ready | 17 of 19 | 7.5–8.4 s |
| After, refused charge (HTTP 402), no price ready | 2 of 19 | 12.4 s and 24.6 s |
| After, `GET /veiltab/warm` on a cold instance | 2 | about 22 s |

Calls were made one at a time. Refused charges run the same encrypt, charge and decrypt stages as paid ones, without the final report. The recorded run started right after a successful `/veiltab/warm`. The 24.6 s call most likely reached a new instance, which starts with an empty price pool. A first call on a cold instance took 28–36 s before and has not been re-measured.

Where the time went and what changed:

- **Encrypting the price** (~4 s on a laptop, 14–15 s on the one-vCPU production function: local ZK proof + relayer input proof). The agent now keeps two pre-encrypted, single-use ciphertexts per price and refills them in a worker thread, starting while the KMS decrypts the charge and finishing after the response. Vercel's `waitUntil` keeps the instance up for that, because a suspended instance makes no progress. If the refill still falls behind, the call takes the next ciphertext as soon as it is made. Ciphertexts are keyed by price, never by client, and used once, so two charges can't be linked by a repeated handle.
- **Waiting for the receipt** (up to 4 s): viem's default polling interval; BSC testnet blocks land in under a second, so the agent polls every 250 ms. The separate `simulateContract` round-trip is gone (gas estimation still surfaces `RequestAlreadyCharged` before broadcast).
- **KMS user-decryption of `covered`** (~7 s) is the floor and stays: the agent must learn the outcome before it serves.
- **Cold start**: `GET /veiltab/warm` loads the wallet, the FHE public key and the agent's decryption permit, and encrypts one price; the rest of the pool fills after the response. It is public, so it reports only that the agent is ready, nothing about prices. Every site page calls it in the background, and the dApp shows its status. Vercel Hobby crons run once a day, so [`.github/workflows/keep-warm.yml`](.github/workflows/keep-warm.yml) pings it every 5 minutes instead (best-effort GitHub schedule, no gas).
- **Progress**: `POST /veiltab/call` with `Accept: application/x-ndjson` streams one line per real stage (`encrypting`, `charging`, `decrypting`, `serving`, then `done` with the usual status and body). The dApp turns it into a five-step tracker with per-step timings; plain JSON clients are unchanged and now also get a `timings` object.

## Repository

| Path | What |
| --- | --- |
| [`contracts/`](contracts) | `VeilTab.sol` (Hardhat 3 + `@fhevm/solidity` + OpenZeppelin Confidential Contracts) and tests on the FHEVM mock |
| [`app/agent/`](app/agent) | BNB Agent Studio seller agent (`bag init`). VeilTab lives in [`src/veiltab/`](app/agent/src/veiltab): Studio-wallet viem account, Zama SDK (node), charge + decrypt service, HTTP routes, the paid work (wallet exposure report) |
| [`client/`](client) | CLI client (fund, call, status, close) and the autonomous buyer agent (`pnpm demo`) |
| [`web/`](web) | Vite multi-page site served by the agent at `/veiltab/app/`: landing (`index.html`, a tab statement read as public, client, agent or auditor), `how-it-works.html`, `security.html`, `roadmap.html` (roadmap and about; `about.html` redirects there), `demo.html` (recorded buyer-agent run), `auditor.html` (auditor decrypts revenue only), and the dApp (`app.html`, `@zama-fhe/sdk` web: connect or burner wallet, fund, pay, decrypt, close, observer feed). Shared nav/footer live in `web/partials/`, design tokens in `web/src/styles/base.css`. `vite dev` and `vite preview` proxy `/veiltab` to a local agent, or to `VEILTAB_API=https://veiltab.vercel.app` |
| [`shared/`](shared) | ABI + bytecode export and the testnet deployment record |

## Run it

Requirements: Node 22+, pnpm 10, `npm i -g @bnbagent/studio-cli` (bag 0.0.17).

```bash
pnpm install                       # agent, client, web
(cd contracts && npm install && npx hardhat test)   # 6 FHE tests on the mock

# agent wallet (encrypted keystore under .studio/, never committed)
cd app/agent && bag wallet new --generate-password && bag wallet show
# fund it with tBNB: send "I would like to get tBNB to my wallet <address>" to https://t.me/bnbchain_official_bot

# deploy your own VeilTab (or keep the address in shared/deployments/bsc-testnet.json)
(cd contracts && npm run export) && pnpm --filter veiltab-agent veiltab:deploy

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

`vercel.json` builds the static site from `web/` and runs the `/veiltab` API as one Node function ([`api/veiltab.ts`](api/veiltab.ts) → [`app/agent/src/veiltab/server.ts`](app/agent/src/veiltab/server.ts)), which also serves `/.well-known/agent-card.json` for the ERC-8004 endpoint. The agent still signs with its Studio keystore wallet and signing policy. The Studio runtime reads these production env vars (all secret, never committed):

| Variable | Value |
| --- | --- |
| `WALLET_KEYSTORE_JSON` | the encrypted keystore JSON from `.studio/wallets/<address>.json` |
| `WALLET_PASSWORD` | its unlock password |
| `VEILTAB_PRICEBOOK_JSON` | optional private price book (same shape as above) |
| `VEILTAB_ADMIN_SECRET` | 32+ char bearer for `POST /veiltab/admin/auditor`; unset disables admin routes |

The A2A / ERC-8183 faces of the Studio agent run only under `bag dev` / `bag deploy`; the hosted function serves the VeilTab HTTP API.

## Demo script (3 minutes)

1. Open https://veiltab.vercel.app/app.html (or `http://localhost:9000/veiltab/app/app.html` locally), click **Use burner key**, send the burner ~0.005 tBNB.
2. **Fund tab** with 1 USDC: mint, shield to cUSDC, set operator, encrypted deposit.
3. **Call agent**: the agent charges an encrypted price and returns the exposure report.
4. Compare **What everyone sees** (ciphertext handles) with **Decrypt my tab** (0.95 credit, 0.05 spent).
5. Show the **Public observer feed**: no amounts anywhere.
6. Agent side: `pnpm --filter veiltab-agent veiltab:books` decrypts revenue; `veiltab:books withdraw` pays it out; `veiltab:books auditor <addr>` grants an accountant read access to revenue only.

CLI equivalent:

```bash
cd client
pnpm veiltab address      # creates a throwaway client key in client/.env (gitignored); fund it with tBNB
pnpm veiltab fund 2       # mint, shield, operator, encrypted deposit
pnpm veiltab call 0xAnyBscAddress
pnpm veiltab status       # public handles vs decrypted values
pnpm veiltab close        # refund the rest
```

## Path to mainnet

- Zama Protocol mainnet on BSC is planned for Q1 2027; `ZamaMultiChainConfig` already resolves chain 56, so the contract deploys unchanged against cUSDT/cUSDC wrappers.
- Swap the burner/local flows for the Zama React SDK permit UX, and move the agent behind `bag deploy`.
- Next: batch charges per block to cut gas, encrypted usage caps per client, and an ERC-8183 job adapter so Agent Studio buyers can pay through VeilTab natively.

## License

MIT
