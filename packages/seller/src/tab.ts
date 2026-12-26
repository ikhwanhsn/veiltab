import type { ZamaSDK } from "@zama-fhe/sdk";
import {
  type Address,
  BaseError,
  type ContractFunctionName,
  type ContractFunctionReturnType,
  ContractFunctionRevertedError,
  type Hex,
  isAddressEqual,
  type LocalAccount,
  parseEventLogs,
  type PublicClient,
} from "viem";
import { veilTabAbi } from "./abi.js";
import type { EncryptedInput } from "./pricePool.js";
import { TransactionRevertedError, TxSender } from "./sender.js";
import { decryptHandles, encryptU64Background, publicClientFor, zamaSdk } from "./zama.js";

type ReadName = ContractFunctionName<typeof veilTabAbi, "view">;
export type ClearValue = bigint | boolean | string | undefined;

export interface FoundCharge {
  txHash: Hex;
  okHandle: Hex;
  /** Unix seconds. */
  chargedAt: number;
}

/** What billing needs from the chain and the KMS. `Tab` is the real one; tests pass a fake. */
export interface TabPort {
  readonly address: Address;
  readonly agent: LocalAccount;
  /** Throws when the signer is not this tab's agent. */
  assertAgent(): Promise<void>;
  /** Whether this client has ever funded the tab. Public information. */
  hasTab(client: Address): Promise<boolean>;
  isCharged(requestId: Hex): Promise<boolean>;
  encryptPrice(price: bigint): Promise<EncryptedInput>;
  /** Sends the charge. Returns null if this request was charged first by another transaction. */
  charge(client: Address, price: EncryptedInput, requestId: Hex): Promise<FoundCharge | null>;
  findCharge(requestId: Hex): Promise<FoundCharge>;
  wasCovered(okHandle: Hex): Promise<boolean>;
  /** Signs the agent's decryption permit and loads the public key ahead of the first call. */
  prime(): Promise<void>;
}

export async function withRetry<T>(label: string, fn: () => Promise<T>, tries: number, delayMs: number): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (i < tries - 1) await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw new Error(`${label} failed after ${tries} tries: ${(last as Error)?.message ?? last}`);
}

/** How far back a charge is looked for: about a day of BSC testnet blocks. */
const SEARCH_BLOCKS = 200_000n;
const LOG_RANGE = 5_000n;

export class Tab implements TabPort {
  readonly client: PublicClient;
  readonly sdk: ZamaSDK;
  private readonly sender: TxSender;
  private checked = false;

  constructor(
    readonly address: Address,
    readonly agent: LocalAccount,
    private readonly rpcUrl: string,
  ) {
    this.client = publicClientFor(rpcUrl);
    this.sdk = zamaSdk(agent, this.client, rpcUrl);
    this.sender = new TxSender(agent, this.client);
  }

  read<N extends ReadName>(functionName: N, ...args: unknown[]): Promise<ContractFunctionReturnType<typeof veilTabAbi, "view", N>> {
    return this.client.readContract({ address: this.address, abi: veilTabAbi, functionName, args } as never) as never;
  }

  async send(functionName: ContractFunctionName<typeof veilTabAbi, "nonpayable">, args: unknown[]) {
    const receipt = await this.sender.send({ address: this.address, abi: veilTabAbi, functionName, args });
    return { txHash: receipt.transactionHash, logs: parseEventLogs({ abi: veilTabAbi, logs: receipt.logs }) };
  }

  /** Transactions to other contracts share this queue, because they share the agent's nonces. */
  sendTo: TxSender["send"] = (call) => this.sender.send(call);

  async decrypt(handles: Hex[], tries = 30): Promise<ClearValue[]> {
    const clear = await withRetry("decryption", () => decryptHandles(this.sdk, this.address, handles), tries, 1000);
    return handles.map((h) => clear[h]);
  }

  async assertAgent(): Promise<void> {
    if (this.checked) return;
    const agent = await this.read("agent");
    if (!isAddressEqual(agent, this.agent.address)) throw new Error(`the signer ${this.agent.address} is not the agent of tab ${this.address}; that is ${agent}`);
    this.checked = true;
  }

  async hasTab(client: Address): Promise<boolean> {
    // Nodes behind one RPC URL can lag each other by a block or two, and a client may call right after its deposit.
    for (let i = 0; ; i++) {
      if (BigInt(await this.read("creditOf", client)) !== 0n) return true;
      if (i === 2) return false;
      await new Promise((r) => setTimeout(r, 700));
    }
  }

  async isCharged(requestId: Hex): Promise<boolean> {
    return BigInt(await this.read("chargedRequest", requestId)) !== 0n;
  }

  encryptPrice(price: bigint): Promise<EncryptedInput> {
    return encryptU64Background(this.sdk, price, this.address, this.agent.address, this.rpcUrl);
  }

  async charge(client: Address, price: EncryptedInput, requestId: Hex): Promise<FoundCharge | null> {
    try {
      const { txHash, logs } = await this.send("charge", [client, price.handle, price.inputProof, requestId]);
      const charged = logs.find((l) => l.eventName === "Charged");
      if (!charged) throw new Error(`no Charged event in ${txHash}`);
      return { txHash, okHandle: charged.args.ok, chargedAt: Math.floor(Date.now() / 1000) };
    } catch (e) {
      const revert = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
      const twice = (revert as ContractFunctionRevertedError | null)?.data?.errorName === "RequestAlreadyCharged";
      if (twice) return null;
      if (e instanceof TransactionRevertedError && (await this.isCharged(requestId))) return null;
      throw e;
    }
  }

  /** `chargedAt` is 0 when the charge is older than the search. */
  async findCharge(requestId: Hex): Promise<FoundCharge> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const latest = await this.client.getBlockNumber();
      // Logs can lag the state that says the request is charged, so a miss is repeated on the newest blocks.
      const depth = attempt === 0 ? SEARCH_BLOCKS : LOG_RANGE;
      for (let to = latest; to > 0n && latest - to < depth; to -= LOG_RANGE) {
        const fromBlock = to >= LOG_RANGE ? to - LOG_RANGE + 1n : 0n;
        const [hit] = await this.client.getContractEvents({ address: this.address, abi: veilTabAbi, eventName: "Charged", args: { requestId }, fromBlock, toBlock: to });
        if (!hit) continue;
        const block = await this.client.getBlock({ blockNumber: hit.blockNumber });
        return { txHash: hit.transactionHash, okHandle: hit.args.ok!, chargedAt: Number(block.timestamp) };
      }
      await new Promise((r) => setTimeout(r, 700));
    }
    return { txHash: "0x", okHandle: "0x", chargedAt: 0 };
  }

  async wasCovered(okHandle: Hex): Promise<boolean> {
    const [covered] = await this.decrypt([okHandle]);
    // Anything else read as "not covered" would tell a client that paid that nothing was deducted.
    if (typeof covered !== "boolean") throw new Error(`the outcome ${okHandle} did not decrypt to a boolean`);
    return covered;
  }

  async prime(): Promise<void> {
    await this.decrypt([await this.read("lifetimeRevenue")], 3);
  }
}
