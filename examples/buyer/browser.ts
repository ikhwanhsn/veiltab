import { createVeilTab } from "@veiltab/client";
import { createWalletClient, custom, type EIP1193Provider } from "viem";
import { bscTestnet } from "viem/chains";

export async function connect(ethereum: EIP1193Provider) {
  const [account] = await ethereum.request({ method: "eth_requestAccounts" });
  await ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x61" }] });
  const walletClient = createWalletClient({ account: account!, chain: bscTestnet, transport: custom(ethereum) });
  return createVeilTab({ walletClient, budget: "0.5" });
}
