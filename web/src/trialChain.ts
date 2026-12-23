import { memoryStorage, ZamaSDK } from "@zama-fhe/sdk";
import { bscTestnet as fheBscTestnet, type FheChain } from "@zama-fhe/sdk/chains";
import { createConfig } from "@zama-fhe/sdk/viem";
import { web } from "@zama-fhe/sdk/web";
import { type Address, createPublicClient, createWalletClient, type Hex, http, keccak256, parseAbi, toBytes } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { bscTestnet } from "viem/chains";

/** The chain side of the live trial, loaded only when someone runs it. */

const RPC = "https://bsc-testnet-rpc.publicnode.com";
const publicClient = createPublicClient({ chain: bscTestnet, transport: http(RPC) });
const aclAbi = parseAbi(["function persistAllowed(bytes32 handle, address account) view returns (bool)"]);
const tabAbi = parseAbi([
  "function auditor() view returns (address)",
  "function reportCount() view returns (uint256)",
  "struct Report { bytes32 total; bytes32 released; address auditor; uint64 openedAt; uint64 closedAt; }",
  "function reportOf(uint256 period) view returns (Report)",
]);

/** Both keys are public on purpose. The viewer can read the demo clients' values and nothing else; the auditor reads closed periods. */
const viewer = privateKeyToAccount(keccak256(toBytes("veiltab:trial-viewer:v1")));
const demoAuditor = privateKeyToAccount(keccak256(toBytes("veiltab:demo-auditor:v1")));

const sdks = new Map<Address, ZamaSDK>();
function sdkFor(account: typeof viewer): ZamaSDK {
  const known = sdks.get(account.address);
  if (known) return known;
  const fheChain = { ...fheBscTestnet, network: RPC } as const satisfies FheChain;
  const walletClient = createWalletClient({ account, chain: bscTestnet, transport: http(RPC) });
  const sdk = new ZamaSDK(
    createConfig({ chains: [fheChain], publicClient, walletClient, storage: memoryStorage, relayers: { [fheChain.id]: web() }, runtime: { singleThread: true } }),
  );
  sdks.set(account.address, sdk);
  return sdk;
}

const live = (handles: Hex[]) => [...new Set(handles)].filter((h) => BigInt(h) !== 0n);

async function patiently<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= 3) throw e;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
}

/** The client's own values, decrypted in this browser through the client's on-chain delegation to the viewer key. */
export async function decryptAsClient(tab: Address, client: Address, handles: Hex[]): Promise<Record<string, unknown>> {
  const wanted = live(handles);
  return patiently(() =>
    sdkFor(viewer).decryption.delegatedDecryptValues(
      wanted.map((encryptedValue) => ({ encryptedValue, contractAddress: tab })),
      client,
    ),
  );
}

/** Zama's on-chain access list: may this address decrypt this value? */
export async function mayRead(handle: Hex, reader: Address): Promise<boolean> {
  return publicClient.readContract({ address: fheBscTestnet.aclContractAddress as Address, abi: aclAbi, functionName: "persistAllowed", args: [handle, reader] });
}

export type AuditorView = { state: "none" } | { state: "other" } | { state: "held"; period: number } | { state: "read"; period: number; total: bigint };

/** What the public demo auditor holds: the total of the last closed period. */
export async function auditorView(tab: Address): Promise<AuditorView> {
  const count = await publicClient.readContract({ address: tab, abi: tabAbi, functionName: "reportCount" });
  if (count === 0n) return { state: "none" };
  const report = await publicClient.readContract({ address: tab, abi: tabAbi, functionName: "reportOf", args: [count - 1n] });
  if (report.auditor !== demoAuditor.address) return { state: "other" };
  const clear = (await patiently(() => sdkFor(demoAuditor).decryption.decryptValues([report.total, report.released].map((encryptedValue) => ({ encryptedValue, contractAddress: tab }))))) as Record<string, unknown>;
  return clear[report.released] === true ? { state: "read", period: Number(count), total: BigInt(clear[report.total] as bigint) } : { state: "held", period: Number(count) };
}

export const DEMO_AUDITOR = demoAuditor.address;
