import { memoryStorage, ZamaSDK } from "@zama-fhe/sdk";
import { bscTestnet as fheBscTestnet, type FheChain } from "@zama-fhe/sdk/chains";
import { node } from "@zama-fhe/sdk/node";
import { createConfig } from "@zama-fhe/sdk/viem";
import { type Account, type Address, createPublicClient, createWalletClient, http, type PublicClient } from "viem";
import { bscTestnet } from "viem/chains";
import { Worker } from "node:worker_threads";

const chain = bscTestnet;

export function publicClientFor(rpcUrl: string): PublicClient {
  // BSC testnet lands blocks in under a second; viem's 4 s default would idle most of that.
  return createPublicClient({ chain, transport: http(rpcUrl, { retryCount: 4 }), pollingInterval: 250 }) as PublicClient;
}
/** Zama SDK on BSC testnet: the shared testnet relayer needs no API key. */
export function zamaSdk(account: Account, publicClient: PublicClient, rpcUrl: string): ZamaSDK {
  const walletClient = createWalletClient({ account, chain, transport: http(rpcUrl, { retryCount: 4 }) });
  const fheChain = { ...fheBscTestnet, network: rpcUrl } as const satisfies FheChain;
  return new ZamaSDK(
    createConfig({
      chains: [fheChain],
      publicClient,
      walletClient,
      storage: memoryStorage,
      relayers: { [fheChain.id]: node() },
    }),
  );
}

export async function encryptU64(
  sdk: ZamaSDK,
  value: bigint,
  contractAddress: Address,
  userAddress: Address,
): Promise<{ handle: `0x${string}`; inputProof: `0x${string}` }> {
  const { encryptedValues, inputProof } = await sdk.encrypt({
    values: [{ value, type: "euint64" }],
    contractAddress,
    userAddress,
  });
  return { handle: encryptedValues[0]! as `0x${string}`, inputProof };
}

export async function decryptHandles(
  sdk: ZamaSDK,
  contractAddress: Address,
  handles: `0x${string}`[],
): Promise<Record<string, bigint | boolean | string>> {
  const live = handles.filter((h) => BigInt(h) !== 0n);
  if (live.length === 0) return {};
  const out = await sdk.decryption.decryptValues(
    live.map((encryptedValue) => ({ encryptedValue, contractAddress })),
  );
  return out as Record<string, bigint | boolean | string>;
}

/**
 * Encrypting an input generates a ZK proof in WASM, which pins the event loop for seconds on a
 * one-vCPU serverless instance. Background pre-encryption runs here, in a worker thread, so the
 * charge path (RPC and KMS polling) never waits behind it. The worker needs no key: an input is
 * bound to (contract, user address), and the agent's address is public.
 */
const workerSource = `
const { parentPort, workerData } = require("node:worker_threads");
(async () => {
  const [{ memoryStorage, ZamaSDK }, { bscTestnet: fheBscTestnet }, { node }, { createConfig }, viem, accounts, chains] = await Promise.all(
    workerData.modules.map((m) => import(m)),
  );
  const transport = viem.http(workerData.rpcUrl, { retryCount: 4 });
  const account = accounts.privateKeyToAccount(accounts.generatePrivateKey());
  const publicClient = viem.createPublicClient({ chain: chains.bscTestnet, transport });
  const walletClient = viem.createWalletClient({ account, chain: chains.bscTestnet, transport });
  const fheChain = { ...fheBscTestnet, network: workerData.rpcUrl };
  const sdk = new ZamaSDK(createConfig({ chains: [fheChain], publicClient, walletClient, storage: memoryStorage, relayers: { [fheChain.id]: node() } }));
  parentPort.on("message", async ({ id, value, contractAddress, userAddress }) => {
    try {
      const { encryptedValues, inputProof } = await sdk.encrypt({ values: [{ value: BigInt(value), type: "euint64" }], contractAddress, userAddress });
      parentPort.postMessage({ id, handle: encryptedValues[0], inputProof });
    } catch (e) {
      parentPort.postMessage({ id, error: String((e && e.message) || e) });
    }
  });
  parentPort.postMessage({ ready: true });
})().catch((e) => parentPort.postMessage({ fatal: String((e && e.message) || e) }));
`;

type Pending = { resolve: (v: { handle: `0x${string}`; inputProof: `0x${string}` }) => void; reject: (e: Error) => void };
let worker: { post: (msg: object) => void; pending: Map<number, Pending> } | null = null;
let workerBroken = false;
let nextId = 0;

function encryptWorker(rpcUrl: string) {
  if (worker || workerBroken) return worker;
  try {
    const modules = [
      "@zama-fhe/sdk",
      "@zama-fhe/sdk/chains",
      "@zama-fhe/sdk/node",
      "@zama-fhe/sdk/viem",
      "viem",
      "viem/accounts",
      "viem/chains",
    ].map((m) => import.meta.resolve(m));
    const w = new Worker(workerSource, { eval: true, workerData: { modules, rpcUrl } });
    w.unref();
    const pending = new Map<number, Pending>();
    const fail = (why: string) => {
      workerBroken = true;
      worker = null;
      for (const p of pending.values()) p.reject(new Error(`encrypt worker: ${why}`));
      pending.clear();
      void w.terminate();
    };
    w.on("message", (m: { id?: number; fatal?: string; error?: string; handle?: `0x${string}`; inputProof?: `0x${string}` }) => {
      if (m.fatal) return fail(m.fatal);
      if (m.id === undefined) return;
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) p?.reject(new Error(m.error));
      else p?.resolve({ handle: m.handle!, inputProof: m.inputProof! });
    });
    w.on("error", (e) => fail(e.message));
    w.on("exit", (code) => code !== 0 && fail(`exited ${code}`));
    worker = { post: (msg) => w.postMessage(msg), pending };
  } catch (e) {
    console.warn("[veiltab] encrypt worker unavailable, encrypting on the main thread", (e as Error).message);
    workerBroken = true;
  }
  return worker;
}

/** Off-thread encryption for background pre-encryption; falls back to the calling thread. */
export async function encryptU64Background(
  sdk: ZamaSDK,
  value: bigint,
  contractAddress: Address,
  userAddress: Address,
  rpcUrl: string,
): Promise<{ handle: `0x${string}`; inputProof: `0x${string}` }> {
  const w = encryptWorker(rpcUrl);
  if (!w) return encryptU64(sdk, value, contractAddress, userAddress);
  try {
    return await new Promise((resolve, reject) => {
      const id = nextId++;
      w.pending.set(id, { resolve, reject });
      w.post({ id, value: value.toString(), contractAddress, userAddress });
    });
  } catch (e) {
    if (!workerBroken) throw e;
    console.warn("[veiltab] encrypt worker failed, encrypting on the main thread", (e as Error).message);
    return encryptU64(sdk, value, contractAddress, userAddress);
  }
}
