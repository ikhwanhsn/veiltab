import type { Chain, Client } from "viem";
import { getGasPrice } from "viem/actions";
import { bscTestnet as viemBscTestnet } from "viem/chains";

const MIN_GAS_PRICE = 100_000_000n;

/**
 * BSC testnet, never paying less than its own nodes accept. Others sometimes suggest half of the 0.1 gwei minimum, and such a
 * transaction can wait half a minute. Browser wallets set their own fee; this is for keys that sign here.
 */
export const bscTestnet: Chain = {
  ...viemBscTestnet,
  fees: {
    maxPriorityFeePerGas: async ({ client }: { client: { request: unknown } }) => {
      const suggested = await getGasPrice(client as Client);
      return suggested > MIN_GAS_PRICE ? suggested : MIN_GAS_PRICE;
    },
  },
};
