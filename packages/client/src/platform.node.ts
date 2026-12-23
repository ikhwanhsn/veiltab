import { memoryStorage } from "@zama-fhe/sdk";
import { node } from "@zama-fhe/sdk/node";

export const relayer = () => node();
export const storage = () => memoryStorage;
export const runtime: { singleThread?: boolean } = {};
