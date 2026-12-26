import { type Address, type EIP1193Provider, getAddress, type Hex, type PublicClient } from "viem";

/** Connecting a browser wallet, for every page that needs one. */

export const RPC = "https://bsc-testnet-rpc.publicnode.com";
export const SCAN = "https://testnet.bscscan.com";
export const FAUCET = '<a href="https://t.me/bnbchain_official_bot" target="_blank" rel="noopener">BNB Chain faucet bot</a>';
const TESTNET = "0x61";

export const injectedWallet = () => (window as unknown as { ethereum?: EIP1193Provider }).ethereum;

const chainOf = async (eth: EIP1193Provider) => Number(await eth.request({ method: "eth_chainId" }));

function codes(e: unknown): number[] {
  const out: number[] = [];
  for (let x = e as { code?: number; cause?: unknown; data?: { originalError?: { code?: number } } } | undefined, i = 0; x && i < 8; x = x.cause as typeof x, i++) {
    for (const code of [x.code, x.data?.originalError?.code]) if (typeof code === "number") out.push(code);
  }
  return out;
}
const text = (e: unknown) => ((e as { shortMessage?: string }).shortMessage ?? (e as Error).message ?? String(e)).split("\n")[0]!;
export const isRejection = (e: unknown) => codes(e).includes(4001) || /user rejected|user denied|rejected the request/i.test(text(e));

export async function switchToTestnet(eth: EIP1193Provider) {
  if ((await chainOf(eth)) === Number(TESTNET)) return;
  try {
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: TESTNET }] });
  } catch (e) {
    if (isRejection(e) || codes(e).includes(-32002)) throw e; // refused, or another request is still open
    await eth.request({
      method: "wallet_addEthereumChain",
      params: [{ chainId: TESTNET, chainName: "BNB Smart Chain Testnet", nativeCurrency: { name: "tBNB", symbol: "tBNB", decimals: 18 }, rpcUrls: [RPC], blockExplorerUrls: [SCAN] }],
    });
  }
}

/**
 * Network first, account second. MetaMask 13 refuses every signature (error 4100) when a site adds a network after its
 * account was connected.
 */
export async function connectAccount(eth: EIP1193Provider): Promise<Address> {
  await switchToTestnet(eth);
  const [account] = await eth.request({ method: "eth_requestAccounts" });
  if (!account) throw new Error("Your wallet shared no account. Choose one and connect again.");
  await switchToTestnet(eth);
  return getAddress(account);
}

/** Waits for a transaction and returns the hash it was mined under, which differs when the wallet sped it up. */
export async function confirmed(client: Pick<PublicClient, "waitForTransactionReceipt">, hash: Hex, what: string): Promise<Hex> {
  let dropped = false;
  const receipt = await client.waitForTransactionReceipt({ hash, onReplaced: ({ reason }) => (dropped = reason !== "repriced") }).catch((cause) => {
    throw new Error(`The transaction ${hash} is not confirmed yet and may still go through. Check it on BscScan before you try again.`, { cause });
  });
  if (dropped) throw new Error("The transaction was cancelled or replaced in your wallet, so this step did not happen.");
  if (receipt.status !== "success") throw new Error(`${what} reverted`);
  return receipt.transactionHash;
}

/** Ends the site's permission where the wallet supports it, so that the next connection starts clean. */
export async function forgetSite(eth: EIP1193Provider) {
  await eth.request({ method: "wallet_revokePermissions", params: [{ eth_accounts: {} }] }).catch(() => {});
}

/** The wallet and network problems every page explains the same way, or null for anything else. Returns HTML. */
export function walletProblem(e: unknown, address: string | null, gas: string): string | null {
  const raw = text(e);
  if (isRejection(e)) return "You rejected the request in your wallet. Nothing was sent.";
  if (codes(e).includes(4100) || /has not been authorized/i.test(raw)) {
    return "Your wallet has not allowed this site to use the account. Open the wallet, disconnect this site under its connected sites, then connect again here. Nothing was sent.";
  }
  if (codes(e).includes(-32002)) return "Your wallet already has a request open. Open the wallet and answer it first.";
  if (/insufficient funds|exceeds the balance|gas required exceeds/i.test(raw)) return `Not enough tBNB for gas. Send about ${gas} tBNB to ${address ?? "your address"} (${FAUCET}) and try again.`;
  if (/failed to fetch|networkerror|load failed|http request failed/i.test(raw)) return "A network request failed. Check your connection and try again.";
  return null;
}
