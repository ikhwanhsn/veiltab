import { indexedDBStorage } from "@zama-fhe/sdk";
import { web } from "@zama-fhe/sdk/web";

export const relayer = () => web();
export const storage = () => indexedDBStorage;
/** Threads need cross-origin isolation headers, which most sites do not send. */
export const runtime: { singleThread?: boolean } = { singleThread: true };
