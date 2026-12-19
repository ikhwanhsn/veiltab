import { ensureKeystoreMaterialized, getWallet } from "@bnbagent/studio-runtime/wallet";
import {
  type Hex,
  type LocalAccount,
  type TransactionSerializable,
  type TypedDataDefinition,
} from "viem";
import { toAccount } from "viem/accounts";
import { chain } from "./chain.js";

/**
 * A viem account backed by the Studio wallet (encrypted keystore, signing policy).
 * The private key never leaves the Studio WalletProvider.
 */
export function agentAccount(): LocalAccount {
  ensureKeystoreMaterialized();
  const wallet = getWallet() as ReturnType<typeof getWallet> & {
    signTransaction(tx: Record<string, unknown>): Promise<{ rawTransaction: Hex }>;
    signMessage(message: string): Promise<{ signature: Hex }>;
    signTypedData(
      domain: Record<string, unknown>,
      types: Record<string, { name: string; type: string }[]>,
      message: Record<string, unknown>,
    ): Promise<{ signature: Hex }>;
  };
  return toAccount({
    address: wallet.address as `0x${string}`,
    async signMessage({ message }) {
      if (typeof message !== "string") {
        throw new Error("agent account only signs text messages");
      }
      return (await wallet.signMessage(message)).signature;
    },
    async signTransaction(tx: TransactionSerializable) {
      const legacy = tx as TransactionSerializable & { gasPrice?: bigint; maxFeePerGas?: bigint };
      const signed = await wallet.signTransaction({
        to: legacy.to,
        data: legacy.data,
        value: legacy.value ?? 0n,
        gas: legacy.gas,
        gasPrice: legacy.gasPrice ?? legacy.maxFeePerGas,
        nonce: legacy.nonce,
        chainId: legacy.chainId ?? chain.id,
        type: "legacy",
      });
      return signed.rawTransaction;
    },
    async signTypedData(def) {
      const { domain, types, message } = def as TypedDataDefinition & {
        types: Record<string, { name: string; type: string }[]>;
      };
      const { EIP712Domain: _ignored, ...rest } = types;
      return (
        await wallet.signTypedData(
          (domain ?? {}) as Record<string, unknown>,
          rest,
          message as Record<string, unknown>,
        )
      ).signature;
    },
  });
}
