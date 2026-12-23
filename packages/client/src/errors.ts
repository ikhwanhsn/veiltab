import type { SignedQuote } from "@veiltab/seller/protocol";
import type { Hex } from "viem";
import type { Job } from "./call.js";

export type VeilTabErrorCode =
  | "INVALID_ARGUMENT"
  | "INSUFFICIENT_GAS"
  | "INSUFFICIENT_BALANCE"
  | "BUDGET_EXCEEDED"
  | "SELLER_UNREACHABLE"
  | "SELLER_INVALID"
  | "REQUEST_REJECTED"
  | "PAYMENT_REQUIRED"
  | "PRICE_ABOVE_MAX"
  | "OVERCHARGED"
  | "NO_QUOTES"
  | "ALREADY_CHARGED"
  | "SELLER_BUSY"
  | "CALL_FAILED"
  | "TRANSACTION_FAILED"
  | "NO_READ_PERMIT"
  | "DECRYPTION_FAILED";

/**
 * One purchase, before or after it is sent. It is plain JSON, so it can be stored. Sending it again finishes the same
 * purchase: the seller charges one nonce at most once.
 */
export interface PendingCall {
  job: Job;
  nonce: Hex;
  /** In cUSDC base units. */
  maxPrice?: string;
  quote?: SignedQuote;
}

export interface VeilTabErrorDetails {
  /** HTTP status of the seller's answer, when there was one. */
  status?: number;
  /** The seller's own error code, from sellers that send one. */
  sellerCode?: string;
  /** How long the seller asked to wait, on SELLER_BUSY. */
  retryAfterSeconds?: number;
  /** What the seller delivered, on OVERCHARGED. */
  result?: unknown;
  /** The charge, when one was sent. On PAYMENT_REQUIRED it deducted an encrypted zero. */
  chargeTx?: Hex;
  /** Pass it to `tab.resume()` to finish a call that failed after it was signed. */
  request?: PendingCall;
  cause?: unknown;
}

export class VeilTabError extends Error {
  override readonly name = "VeilTabError";
  declare readonly status?: number;
  declare readonly sellerCode?: string;
  declare readonly retryAfterSeconds?: number;
  declare readonly result?: unknown;
  declare readonly chargeTx?: Hex;
  declare readonly request?: PendingCall;

  constructor(
    readonly code: VeilTabErrorCode,
    message: string,
    { cause, ...details }: VeilTabErrorDetails = {},
  ) {
    super(message, cause === undefined ? undefined : { cause });
    Object.assign(this, Object.fromEntries(Object.entries(details).filter(([, v]) => v !== undefined)));
  }
}
