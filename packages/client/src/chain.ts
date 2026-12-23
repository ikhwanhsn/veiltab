import { type Address, parseAbi } from "viem";

export { veilTabAbi as tabAbi } from "@veiltab/seller/registry";

export const CHAIN_ID = 97;
export const DEFAULT_RPC_URL = "https://bsc-testnet-rpc.publicnode.com";
/** The VeilTab agent's id in the ERC-8004 identity registry on BSC testnet. */
export const DEFAULT_AGENT_ID = 3319n;
/** The VeilTab directory: it creates tab contracts and lists sellers. */
export const DIRECTORY: Address = "0x066F013Ef6f227167e443f0A122a1Ef783F51447";
/** Zama's mock USDC on BSC testnet (anyone can mint it) and its confidential ERC-7984 wrapper. */
export const USDC: Address = "0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC";
export const CUSDC: Address = "0xbD875FBC6048461f703691793049Da082CeF9e78";

export const usdcAbi = parseAbi(["function mint(address to, uint256 amount)", "function balanceOf(address) view returns (uint256)"]);

export const cusdcAbi = parseAbi([
  "function setOperator(address operator, uint48 until)",
  "function isOperator(address holder, address spender) view returns (bool)",
  "function confidentialBalanceOf(address) view returns (bytes32)",
]);

export const identityAbi = parseAbi(["function tokenURI(uint256) view returns (string)"]);
