import {
  type Abi,
  type Address,
  encodeFunctionData,
  type Hex,
  keccak256,
  type LocalAccount,
  type PublicClient,
  type TransactionReceipt,
} from "viem";
import { CHAIN_ID } from "./protocol.js";

const POLL_MS = 250;
/** BNB Chain's testnet nodes reject less than this. Other nodes sometimes suggest half of it, and such a transaction can wait half a minute. */
const MIN_GAS_PRICE = 100_000_000n;
const CONFIRM_TIMEOUT_MS = 30_000;
const MAX_NONCE_TRIES = 8;
/** How long the last nonce sent here outranks the node's pending count, which can lag behind a load balancer. */
const NONCE_MEMORY_MS = 10_000;

export class TransactionRevertedError extends Error {}

/**
 * Sends the agent's transactions so that overlapping calls do not fight over a nonce. Within one
 * instance nonces are handed out one at a time. Another instance shares the wallet but not this
 * queue: if it wins the nonce, at broadcast or later when one of two rival transactions is mined,
 * the transaction is signed again with a fresh nonce. Every attempt estimates gas first, so a
 * charge that already landed surfaces as a contract revert instead of being sent again.
 */
export class TxSender {
  private queue: Promise<unknown> = Promise.resolve();
  private last = { nonce: -1, at: 0 };

  constructor(
    private readonly account: LocalAccount,
    private readonly client: PublicClient,
  ) {}

  async send(call: { address: Address; abi: Abi; functionName: string; args: unknown[] }): Promise<TransactionReceipt> {
    const data = encodeFunctionData(call);
    const deadline = Date.now() + CONFIRM_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const [gasPrice, estimate] = await Promise.all([
        this.client.getGasPrice().then((suggested) => (suggested > MIN_GAS_PRICE ? suggested : MIN_GAS_PRICE)),
        this.client.estimateContractGas({ ...call, account: this.account }),
      ]);
      // Another charge for the same client can land first and make this one dearer than estimated. Unused gas is not paid for.
      const gas = (estimate * 120n) / 100n;
      const sent = this.queue.then(() => this.broadcast({ to: call.address, data, gas, gasPrice }));
      this.queue = sent.catch(() => {});
      const { hash, nonce } = await sent;
      const receipt = await this.confirm(hash, nonce, deadline);
      if (receipt?.status === "reverted") throw new TransactionRevertedError(`${call.functionName} reverted: ${hash}`);
      if (receipt) return receipt;
      console.warn(`[veiltab] nonce ${nonce} was used by another transaction; sending ${call.functionName} again`);
    }
    throw new Error(`${call.functionName} not confirmed in time`);
  }

  private async broadcast(tx: { to: Address; data: Hex; gas: bigint; gasPrice: bigint }) {
    for (let i = 1; ; i++) {
      const pending = await this.client.getTransactionCount({ address: this.account.address, blockTag: "pending" });
      const nonce = Date.now() - this.last.at < NONCE_MEMORY_MS ? Math.max(pending, this.last.nonce + 1) : pending;
      const raw = await this.account.signTransaction({ ...tx, nonce, chainId: CHAIN_ID, type: "legacy" });
      const hash = keccak256(raw);
      try {
        await this.client.sendRawTransaction({ serializedTransaction: raw });
      } catch (e) {
        const known = /already known|already imported/i.test(String(e));
        if (!known && !/nonce too low|nonce is too low|replacement transaction underpriced|lower than the current nonce/i.test(String(e))) throw e;
        if (!known && !(await this.receipt(hash))) {
          this.last = { nonce, at: Date.now() };
          if (i < MAX_NONCE_TRIES) continue;
          throw e;
        }
      }
      this.last = { nonce, at: Date.now() };
      return { hash, nonce };
    }
  }

  /** The receipt, or null once the nonce is spent and this transaction is not the one that spent it. */
  private async confirm(hash: Hex, nonce: number, deadline: number): Promise<TransactionReceipt | null> {
    for (let polls = 1, spent = 0; Date.now() < deadline; polls++) {
      const receipt = await this.receipt(hash);
      if (receipt) return receipt;
      if (polls % 4 === 0) {
        const mined = await this.client.getTransactionCount({ address: this.account.address, blockTag: "latest" }).catch(() => 0);
        spent = mined > nonce ? spent + 1 : 0;
        if (spent >= 3) return null;
      }
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
    throw new Error(`transaction not confirmed in time: ${hash}`);
  }

  private receipt(hash: Hex): Promise<TransactionReceipt | null> {
    return this.client.getTransactionReceipt({ hash }).catch(() => null);
  }
}
