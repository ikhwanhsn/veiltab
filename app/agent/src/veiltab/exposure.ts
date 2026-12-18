import { type Address, formatEther, formatUnits, parseAbi, type PublicClient } from "viem";
import { CUSDC, USDC } from "./chain.js";

const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const cToken = parseAbi(["function confidentialBalanceOf(address) view returns (bytes32)"]);

export interface ExposureReport {
  address: Address;
  network: string;
  blockNumber: string;
  visibleToEveryone: {
    nativeBalanceTBNB: string;
    transactionsSent: number;
    isContract: boolean;
    publicUSDCMock: string;
  };
  hiddenByConfidentialTokens: {
    cUSDCMockBalanceHandle: `0x${string}`;
    note: string;
  };
  exposureScore: number;
  advice: string[];
}

/** The paid work: what a public BSC address reveals, and what an ERC-7984 balance hides. */
export async function exposureReport(client: PublicClient, address: Address): Promise<ExposureReport> {
  const [blockNumber, balance, nonce, code, usdc, cHandle] = await Promise.all([
    client.getBlockNumber(),
    client.getBalance({ address }),
    client.getTransactionCount({ address }),
    client.getCode({ address }),
    client.readContract({ address: USDC, abi: erc20, functionName: "balanceOf", args: [address] }),
    client.readContract({ address: CUSDC, abi: cToken, functionName: "confidentialBalanceOf", args: [address] }),
  ]);

  const advice: string[] = [];
  let score = 0;
  if (balance > 0n) {
    score += 25;
    advice.push("Native balance is public: keep operating funds in a fresh wallet.");
  }
  if (nonce > 10) {
    score += 25;
    advice.push(`${nonce} sent transactions link this address to its counterparties.`);
  } else if (nonce > 0) {
    score += 10;
  }
  if (usdc > 0n) {
    score += 30;
    advice.push("Public stablecoin balance is readable by anyone: shield it into cUSDC (ERC-7984).");
  }
  if (BigInt(cHandle) !== 0n) {
    advice.push("Confidential cUSDC balance found: the amount is an FHE ciphertext only you can decrypt.");
  } else {
    score += 20;
  }

  return {
    address,
    network: "bsc-testnet",
    blockNumber: blockNumber.toString(),
    visibleToEveryone: {
      nativeBalanceTBNB: formatEther(balance),
      transactionsSent: nonce,
      isContract: Boolean(code && code !== "0x"),
      publicUSDCMock: formatUnits(usdc, 6),
    },
    hiddenByConfidentialTokens: {
      cUSDCMockBalanceHandle: cHandle,
      note: "Observers see only this handle. The cleartext needs the holder's EIP-712 permit and the Zama KMS.",
    },
    exposureScore: Math.min(score, 100),
    advice,
  };
}
