import { createVeilTab } from "@veiltab/client";
import { createWalletClient, custom, type EIP1193Provider } from "viem";
import { bscTestnet } from "viem/chains";

export async function connect(ethereum: EIP1193Provider) {
  // Network first: MetaMask can refuse to sign if the network is added after the account is connected.
  await ethereum
    .request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x61" }] })
    .catch((e: { code?: number }) => {
      if (e.code === 4001) throw e; // the user said no
      return createWalletClient({ transport: custom(ethereum) }).addChain({ chain: bscTestnet });
    });
  const [account] = await ethereum.request({ method: "eth_requestAccounts" });
  const walletClient = createWalletClient({ account: account!, chain: bscTestnet, transport: custom(ethereum) });
  return createVeilTab({ walletClient, budget: "0.5" });
}
