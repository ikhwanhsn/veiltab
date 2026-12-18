# VeilTab contracts

`contracts/VeilTab.sol`: confidential prepaid tabs on Zama FHEVM, paid in an ERC-7984 token (cUSDCMock on BSC testnet).
`contracts/mocks/`: a 6-decimals ERC-20 and its ERC-7984 wrapper, used only by the tests.

```bash
npm install
npx hardhat test     # FHEVM mock: deposit, charge, refused charge, replay/ACL, withdraw + refund, auditor
npm run export       # production build, writes ../shared/veiltab-artifact.json for the agent's deploy script
```

Based on the [Zama FHEVM Hardhat template](https://github.com/zama-ai/fhevm-hardhat-template) (BSD-3-Clause-Clear, see LICENSE).
