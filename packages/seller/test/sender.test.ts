import assert from "node:assert/strict";
import { test } from "node:test";
import { type Hex, keccak256, parseAbi, parseTransaction, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { TransactionRevertedError, TxSender } from "../src/sender.js";

const account = privateKeyToAccount(generatePrivateKey());
const abi = parseAbi(["function charge(uint256 id)"]);
const call = (id: number) => ({ address: account.address, abi, functionName: "charge", args: [BigInt(id)] });

/** One account's nonces on a chain whose nodes keep separate mempools until a block is mined. */
function fakeChain({ reverts = false } = {}) {
  const mined = new Map<number, Hex>();
  const node = () => {
    const pool = new Map<number, Hex>();
    const nextNonce = () => {
      let n = mined.size;
      while (pool.has(n)) n++;
      return n;
    };
    const client = {
      getGasPrice: async () => 1n,
      estimateContractGas: async () => 21_000n,
      getTransactionCount: async ({ blockTag }: { blockTag: string }) => (blockTag === "latest" ? mined.size : nextNonce()),
      sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: Hex }) => {
        const nonce = parseTransaction(serializedTransaction).nonce ?? 0;
        const hash = keccak256(serializedTransaction);
        if (nonce < mined.size) throw new Error("nonce too low");
        if (pool.has(nonce)) throw new Error("replacement transaction underpriced");
        pool.set(nonce, hash);
        setTimeout(() => {
          while (pool.has(mined.size)) mined.set(mined.size, pool.get(mined.size)!);
          for (const n of pool.keys()) if (n < mined.size) pool.delete(n);
        }, 100);
        return hash;
      },
      getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
        if (![...mined.values()].includes(hash)) throw new Error("not found");
        return { status: reverts ? "reverted" : "success", transactionHash: hash };
      },
    };
    return client as unknown as PublicClient;
  };
  return { mined, node };
}

test("overlapping sends in one instance all land, one nonce each", async () => {
  const chain = fakeChain();
  const sender = new TxSender(account, chain.node());
  const receipts = await Promise.all([1, 2, 3, 4, 5].map((id) => sender.send(call(id))));
  assert.equal(new Set(receipts.map((r) => r.transactionHash)).size, 5);
  assert.equal(chain.mined.size, 5);
});

test("an instance that loses the nonce at broadcast sends again with a fresh one", async () => {
  const chain = fakeChain();
  const node = chain.node();
  const [a, b] = [new TxSender(account, node), new TxSender(account, node)];
  await Promise.all([a.send(call(1)), b.send(call(2)), a.send(call(3)), b.send(call(4))]);
  assert.equal(chain.mined.size, 4);
});

test("a transaction accepted by one node but beaten to its nonce on another is sent again", async () => {
  const chain = fakeChain();
  const [a, b] = [new TxSender(account, chain.node()), new TxSender(account, chain.node())];
  const receipts = await Promise.all([a.send(call(1)), b.send(call(2))]);
  assert.equal(chain.mined.size, 2);
  assert.deepEqual(new Set(chain.mined.values()), new Set(receipts.map((r) => r.transactionHash)));
});

test("a reverted transaction is reported, not repeated", async () => {
  const chain = fakeChain({ reverts: true });
  await assert.rejects(new TxSender(account, chain.node()).send(call(1)), TransactionRevertedError);
  assert.equal(chain.mined.size, 1);
});

test("leaves room above the gas estimate, since an earlier charge can make this one dearer", async () => {
  const chain = fakeChain();
  const node = chain.node();
  const limits: bigint[] = [];
  const broadcast = node.sendRawTransaction;
  node.sendRawTransaction = (async (args: { serializedTransaction: Hex }) => {
    limits.push(parseTransaction(args.serializedTransaction).gas ?? 0n);
    return broadcast(args);
  }) as typeof node.sendRawTransaction;
  await new TxSender(account, node).send(call(1));
  // On BSC testnet a client's second charge of a period took 20,281 gas more than the first one's estimate of 809,428.
  assert.deepEqual(limits, [25_200n]);
});
