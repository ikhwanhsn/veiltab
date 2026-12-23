# HackQuest submission draft

**Project name:** VeilTab

**Track:** Zama: Confidential Onchain Finance (BSC testnet)

**One-liner:** Confidential prepaid tabs for AI agents on BNB Chain: pay per call without revealing prices, balances, spend or revenue.

**Description (short):**
AI agents on BNB Chain sell services over fully public rails: anyone can read an agent's prices, revenue and best customers, and a client's remaining balance. VeilTab fixes that with Zama FHE. A client shields USDC into ERC-7984 cUSDC and deposits an encrypted amount into a tab. A BNB Agent Studio seller agent charges each call with an encrypted, per-client price; the contract checks `price <= credit` homomorphically and deducts an encrypted zero when the tab can't cover it, so an observer can't tell a refusal from a paid call. The agent decrypts only the yes/no outcome before serving, the client decrypts its own credit and spend, and the agent can appoint an auditor who gets one revenue total per closed period, only when at least three clients paid in it. Deposits, payouts and refunds move real cUSDC.

**What stays encrypted and who can decrypt:**
- Tab credit: client only
- Per-call price: never on-chain in clear (agent encrypts it)
- Total spend: client + agent
- Charge outcome: client + agent
- Running agent revenue: agent only
- Revenue of a closed period: agent + the auditor appointed at that time, if at least three clients paid
Public by design: addresses, call counts, timing, the amount shielded into cUSDC (so KYT/AML still works).

**Tech:** Solidity 0.8.27, @fhevm/solidity 0.14, OpenZeppelin Confidential Contracts (ERC-7984), Hardhat 3 FHEVM mock tests, @zama-fhe/sdk 3.9 (node + web), BNB Agent Studio (bag 0.0.17, Studio keystore wallet, ERC-8004 identity #3319), viem, Vite.

**Deployed (BSC testnet):**
- VeilTab: 0x9A47f0f2021EeDfddB28Fba4ab314ad8B25a030F
- cUSDCMock: 0xbD875FBC6048461f703691793049Da082CeF9e78
- Agent: 0x6b2027a8d303d6eDB45916338A41cbabaaefF84f (ERC-8004 agent id 3319, endpoint https://veiltab.vercel.app/.well-known/agent-card.json)
- Hosted agent API: https://veiltab.vercel.app/veiltab

**Required links (fill in before submitting):**
- Project codebase: https://github.com/ikhwanhsn/veiltab
- App website: https://veiltab.vercel.app (dApp: https://veiltab.vercel.app/app.html)
- X post: _TODO_
- Video pitch (3 min): _TODO, follow the demo script in README_

**Draft X thread:**
1/ AI agents on BNB Chain get paid on public rails. Anyone can see what they charge, who pays them and how much they earn. Meet VeilTab: confidential prepaid tabs for AI agents, built with @zama_fhe on @BNBCHAIN. 🧵
2/ Clients shield USDC into confidential cUSDC (ERC-7984) and deposit an encrypted amount. The agent charges every call with an encrypted, per-client price.
3/ The contract checks price ≤ credit on ciphertexts. Can't cover it? It deducts an encrypted zero. Nothing reverts, so an observer can't tell a refusal from a paid call.
4/ The agent decrypts only "covered: yes/no". The client decrypts its own balance. An auditor gets one revenue total per closed period, never a running total.
5/ Live on BSC testnet with BNB Agent Studio. Try it: https://veiltab.vercel.app · Code: https://github.com/ikhwanhsn/veiltab #BNBPrivacyHackathon
