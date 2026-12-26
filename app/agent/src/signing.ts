/**
 * Deterministic signing — the Agent is the SOLE key-holder/signer.
 *
 * Every on-chain WRITE the Agent performs lives here as FIXED code:
 *
 *     signQuote(...)    EIP-191 sign the validated negotiated offer
 *     submitResult(...) build manifest → upload → on-chain `submit`
 *     settle(...)       claim payment after the dispute window
 *     setVeilTabAuditor(...) appoint the VeilTab revenue auditor (admin route only)
 *     closeVeilTabPeriod(...) close the VeilTab reporting period (admin route only)
 *     listVeilTab()          list this agent's tab in the seller directory (admin route only)
 *     setUpTrialClient(...)  open or refill one demo tab of the live trial (admin route only)
 *     continueSetup(...)     the one-time setup after a deploy: demo tabs, demo auditor, listing (no request input)
 *
 * These functions are NEVER registered as LLM-callable tools (`tools.ts` holds
 * only read-only tools). The price is FIXED by studio.toml — canonical
 * `[payments.seller].price_usd` per asset, or legacy `[payments.erc8183].price`
 * checked against independent bounds (`listPrice()`) — and `signQuote` picks
 * the right one; the LLM only produces the work text and never moves money or
 * sets a price.
 *
 * The key is loaded by `@bnbagent/studio-runtime/wallet` `getWallet()` (local
 * keystore, unlocked by `WALLET_PASSWORD`). It is injected into the AgentCore
 * runtime via the secret store, never bundled into the code package.
 *
 * You own this file — edit the pricing clamp source / manifest shape if your
 * domain needs it, but keep these ops OUT of the LLM tool list.
 */

import {
  JobDescription,
  NegotiationHandler,
  type NegotiationResult,
  type QuoteSigner,
} from "@bnbagent/sdk/erc8183";
import type { AssetId } from "@bnbagent/sdk/networks";
import {
  type TomlTable,
  loadStudioToml,
} from "@bnbagent/studio-runtime/config";
import {
  type SubmitResult,
  type Verdict,
  erc8183Network,
  get8183Client,
  settleWorkflow,
  submitWorkflow,
  verifiedJobSpec,
  verifySignedJob as verifySignedJobCore,
} from "@bnbagent/studio-runtime/erc8183";
import { usdPriceToAtomic } from "@bnbagent/studio-runtime/networks";
import {
  type ResolvedSellerPolicy,
  resolveSellerPolicy,
} from "@bnbagent/studio-runtime/policy";
import { getWallet } from "@bnbagent/studio-runtime/wallet";
import { type Abi, type Address, encodeFunctionData, getAddress, type Hex, keccak256, type LocalAccount } from "viem";
import { agentAccount } from "./veiltab/account.js";
import { chain, CUSDC, cTokenAbi, deployment, directoryListing, erc20Abi, gasPriceOf, USDC, veilTabAbi } from "./veiltab/chain.js";
import { type VeilTabAgent, withRetry } from "./veiltab/service.js";
import { ACL, aclAbi, DEMO_AUDITOR, MAX_STEP_GAS, type Once, planSetup, type Setup, type SetupSnapshot, type SetupStep, TRIAL_GAS } from "./veiltab/setup.js";
import { type Trial, TRIAL_VIEWER } from "./veiltab/trial.js";
import { clients, decryptHandles, encryptU64, encryptU64Background, zamaSdk } from "./veiltab/zama.js";

const MAX_UINT256 = (1n << 256n) - 1n;

// ── test seams (mirror the studio-runtime `_set*` convention) ────────────────
type StudioTomlLoader = () => TomlTable;
const defaultTomlLoader: StudioTomlLoader = () => loadStudioToml();
let tomlLoader: StudioTomlLoader = defaultTomlLoader;

/** Test seam: replace the studio.toml loader. Pass null to restore. */
export function _setStudioTomlLoader(loader: StudioTomlLoader | null): void {
  tomlLoader = loader ?? defaultTomlLoader;
  handler = null; // config feeds the cached handler — rebuild it
  handlerKey = null;
}

/** The narrow NegotiationHandler surface signQuote drives (test-fakeable). */
export interface NegotiationHandlerLike {
  negotiate(
    request: Record<string, unknown>,
    opts?: { price?: string; estimatedCompletionSeconds?: number },
  ): Promise<NegotiationResult> | NegotiationResult;
}

let handler: NegotiationHandlerLike | Promise<NegotiationHandlerLike> | null =
  null;
const INJECTED_HANDLER_KEY = Symbol("injected-handler");
let handlerKey: string | typeof INJECTED_HANDLER_KEY | null = null;

type RuntimeWallet = ReturnType<typeof getWallet>;
type SessionQuoteWallet = RuntimeWallet & {
  sessionQuoteSigner(): QuoteSigner;
};

/** Select the narrow quote-only authority when the wallet exposes one. */
export function negotiationSignerOptions(
  wallet: RuntimeWallet,
): { quoteSigner: QuoteSigner } | { walletProvider: RuntimeWallet } {
  const candidate = wallet as Partial<SessionQuoteWallet>;
  return typeof candidate.sessionQuoteSigner === "function"
    ? { quoteSigner: candidate.sessionQuoteSigner.call(wallet) }
    : { walletProvider: wallet };
}

/** Test seam: replace the cached NegotiationHandler. Pass null to restore. */
export function _setNegotiationHandler(h: NegotiationHandlerLike | null): void {
  handler = h;
  handlerKey = h === null ? null : INJECTED_HANDLER_KEY;
}

// ── config readers ────────────────────────────────────────────────────────────

/** Read studio.toml once for one quote/config operation. */
function studioCfg(): TomlTable {
  try {
    return tomlLoader();
  } catch {
    // No studio.toml here; use the safe empty-config fallback.
    return {};
  }
}

/** Read `[payments.erc8183]` from studio.toml ({} when absent). */
function erc8183Cfg(cfg: TomlTable = studioCfg()): Record<string, unknown> {
  const payments = (cfg.payments ?? {}) as Record<string, unknown>;
  return (payments.erc8183 ?? {}) as Record<string, unknown>;
}

/**
 * Bind provider_sig to the same Commerce deployment used by the runtime
 * client. QA/custom stacks override the canonical SDK registry via env.
 */
export function commerceVerifyingContract(networkName: string): `0x${string}` {
  return erc8183Network(networkName).commerceContract as `0x${string}`;
}

/**
 * Return `[minPrice, maxPrice]` in raw wei from studio.toml.
 *
 * These are the required independent bounds checked against the list price BEFORE
 * signing. `min_price`/`max_price` are raw uint256 strings in
 * `[payments.erc8183]`.
 */
export function priceBounds(): [bigint, bigint] {
  const cfg = erc8183Cfg();
  const raw = (key: string): bigint => {
    const value = cfg[key];
    const s = String(value ?? "").trim();
    if (typeof value !== "string" || !/^[0-9]+$/.test(s) || BigInt(s) > MAX_UINT256) {
      throw new Error(`[payments.erc8183].${key} must be an explicit uint256 amount in token base units.`);
    }
    return BigInt(s);
  };
  const lo = raw("min_price");
  const hi = raw("max_price");
  if (lo > hi) throw new Error("min_price must not exceed max_price");
  return [lo, hi];
}

/**
 * Return the seller's list price in raw wei from studio.toml.
 *
 * Reads `[payments.erc8183].price` — the deterministic asking price every
 * quote uses (rule-based pricing; no LLM in the quote path). Empty/absent is rejected; write "0" explicitly for free work.
 * Edit `price` in studio.toml to change what you charge. The value is still
 * checked against `[minPrice, maxPrice]` by {@link clampPrice} before signing.
 */
export function listPrice(): bigint {
  const value = erc8183Cfg().price;
  const s = String(value ?? "").trim();
  if (typeof value !== "string" || !/^[0-9]+$/.test(s) || BigInt(s) > MAX_UINT256) {
    throw new Error("[payments.erc8183].price must be an explicit uint256 amount; use 0 for free work.");
  }
  return clampPrice(BigInt(s));
}

/** Validate a price against `[minPrice, maxPrice]`; retained name for callers. */
export function clampPrice(proposedWei: bigint): bigint {
  const [lo, hi] = priceBounds();
  if (proposedWei < lo || proposedWei > hi) {
    throw new Error(`[payments.erc8183].price ${proposedWei} is outside [min_price=${lo}, max_price=${hi}]; correct the configuration before quoting.`);
  }
  return proposedWei;
}

type MultiAssetClient = Parameters<
  typeof NegotiationHandler.fromErc8183ClientMulti
>[0];

interface HandlerPlan {
  readonly key: string;
  readonly source: ResolvedSellerPolicy["source"];
  readonly networkName: string;
  readonly chainId: number;
  readonly commerceContract: string;
  readonly ttl: number;
  readonly estimatedCompletionSeconds: number;
  readonly currency: string;
  readonly servicePrices: Partial<Record<AssetId, string>> | null;
}

function normalizeContractAddress(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(value)) {
    throw new Error(`multi-asset ERC-8183 client ${field} is invalid`);
  }
  return value.toLowerCase();
}

/** Validate the SDK surface hidden by Studio's legacy narrow facade. */
function requireMultiAssetClient(
  client: unknown,
  plan: HandlerPlan,
): MultiAssetClient {
  if (client === null || typeof client !== "object") {
    throw new Error("multi-asset ERC-8183 client is unavailable");
  }
  const candidate = client as Record<string, unknown>;
  const network = candidate.network;
  if (network === null || typeof network !== "object") {
    throw new Error("multi-asset ERC-8183 client network is unavailable");
  }
  const networkRecord = network as Record<string, unknown>;
  if (networkRecord.chainId !== plan.chainId) {
    throw new Error("multi-asset ERC-8183 client chain mismatch");
  }
  const expectedCommerce = normalizeContractAddress(
    plan.commerceContract,
    "expected Commerce address",
  );
  if (
    normalizeContractAddress(
      networkRecord.commerceContract,
      "network Commerce address",
    ) !== expectedCommerce
  ) {
    throw new Error("multi-asset ERC-8183 client Commerce domain mismatch");
  }
  const commerce = candidate.commerce;
  if (commerce === null || typeof commerce !== "object") {
    throw new Error("multi-asset ERC-8183 client commerce is unavailable");
  }
  if (
    normalizeContractAddress(
      (commerce as Record<string, unknown>).address,
      "commerce.address",
    ) !== expectedCommerce
  ) {
    throw new Error("multi-asset ERC-8183 client Commerce domain mismatch");
  }
  if (typeof candidate.isPaymentTokenSupported !== "function") {
    throw new Error(
      "multi-asset ERC-8183 client isPaymentTokenSupported is unavailable",
    );
  }
  return client as MultiAssetClient;
}

function handlerPlan(
  cfg: TomlTable,
  resolved: ResolvedSellerPolicy,
): HandlerPlan {
  const railCfg = erc8183Cfg(cfg);
  const ttl = Number(railCfg.quote_ttl_seconds ?? 900);
  const estimatedCompletionSeconds = Number(
    railCfg.default_estimated_completion_seconds ?? 600,
  );
  const domain = erc8183Network(resolved.policy.network);
  let currency = "";
  let servicePrices: Partial<Record<AssetId, string>> | null = null;
  let policyFacts: readonly unknown[];

  if (resolved.source === "canonical") {
    if (resolved.policy.price.kind !== "usd") {
      throw new Error("canonical seller policy must use a USD price");
    }
    const priceUsd = resolved.policy.price.value;
    servicePrices = Object.fromEntries(
      resolved.policy.assets.map((assetId) => [
        assetId,
        usdPriceToAtomic(resolved.policy.network, assetId, priceUsd).toString(),
      ]),
    ) as Partial<Record<AssetId, string>>;
    policyFacts = [
      "canonical",
      priceUsd,
      [...resolved.policy.assets],
      Object.entries(servicePrices),
    ];
  } else {
    currency = String(railCfg.currency ?? "");
    policyFacts = ["legacy", currency, "servicePrice=0"];
  }

  const key = JSON.stringify({
    source: resolved.source,
    network: resolved.policy.network,
    policyFacts,
    ttl: String(ttl),
    estimatedCompletionSeconds: String(estimatedCompletionSeconds),
    chainId: domain.chainId,
    commerceContract: domain.commerceContract.toLowerCase(),
    routerContract: domain.routerContract.toLowerCase(),
    policyContract: domain.policyContract.toLowerCase(),
  });
  return {
    key,
    source: resolved.source,
    networkName: resolved.policy.network,
    chainId: domain.chainId,
    commerceContract: domain.commerceContract,
    ttl,
    estimatedCompletionSeconds,
    currency,
    servicePrices,
  };
}

/**
 * Return the process-wide NegotiationHandler (lazy, cached).
 *
 * Canonical `[payments.seller]` builds the SDK's catalog-bound multi-asset
 * handler. Every configured AssetId receives the same USD price converted
 * exactly to that asset's atomic units; the SDK refreshes the Commerce
 * allowlist before each negotiation and owns requested-currency selection.
 *
 * Legacy `[payments.erc8183]` keeps its original raw atomic price/currency
 * behavior. Its per-request clamp remains in {@link signQuote}; canonical USD
 * prices are never reinterpreted as legacy atomic units.
 */
async function getHandler(plan: HandlerPlan): Promise<NegotiationHandlerLike> {
  if (handlerKey === INJECTED_HANDLER_KEY && handler !== null) {
    return await handler;
  }
  if (handler === null || handlerKey !== plan.key) {
    const pending = (async (): Promise<NegotiationHandlerLike> => {
      const wallet = getWallet();

      if (plan.source === "canonical") {
        if (plan.servicePrices === null) {
          throw new Error("canonical seller handler has no service prices");
        }
        const client = requireMultiAssetClient(
          await get8183Client(plan.networkName),
          plan,
        );
        return NegotiationHandler.fromErc8183ClientMulti(client, {
          servicePrices: plan.servicePrices,
          estimatedCompletionSeconds: plan.estimatedCompletionSeconds,
          ...negotiationSignerOptions(wallet),
          quoteTtlSeconds: plan.ttl,
        });
      }

      return new NegotiationHandler({
        servicePrice: "0", // legacy placeholder — overridden per quote
        currency: plan.currency,
        estimatedCompletionSeconds: plan.estimatedCompletionSeconds,
        ...negotiationSignerOptions(wallet),
        quoteTtlSeconds: plan.ttl,
        chainId: plan.chainId,
        verifyingContract: plan.commerceContract as `0x${string}`,
      });
    })();
    handler = pending;
    handlerKey = plan.key;
    try {
      return await pending;
    } catch (error) {
      // A transient initial allowlist/RPC failure must not poison the process
      // cache forever; the next request may safely retry construction.
      if (handler === pending && handlerKey === plan.key) {
        handler = null;
        handlerKey = null;
      }
      throw error;
    }
  }
  return await handler;
}

/**
 * Negotiate + EIP-191-sign a quote; return the SDK envelope.
 *
 * Reuses a process-wide NegotiationHandler. Legacy config quotes
 * `clampedPriceWei`, defaulting to the configured {@link listPrice}; canonical
 * multi-asset config deliberately does not pass a single-price override
 * because each token has its own atomic amount. Callers therefore never need
 * a price of their own — reading one would drag legacy `[payments.erc8183]`
 * requirements into canonical projects that have no such section.
 *
 * Returns the SDK's `NegotiationResult.toDict()` envelope **verbatim** — the
 * exact wire structure a buyer parses and feeds to `buildJobDescription` to
 * anchor on-chain (see docs/design/erc8183-reference.md §2). On accept it
 * carries `response.terms.price`/`currency`, `quote_expires_at`,
 * `negotiation_hash`, `response_hash`, `provider_sig`, `chain_id`,
 * `verifying_contract`; on reject it carries `response.reason_code` /
 * `reason` (empty hash + sig). We do NOT invent a custom shape.
 */
export async function signQuote(
  request: Record<string, unknown>,
  clampedPriceWei?: bigint,
): Promise<Record<string, unknown>> {
  const cfg = studioCfg();
  const resolved = resolveSellerPolicy(cfg, "erc8183");
  const plan = handlerPlan(cfg, resolved);
  // Validate the entire custom contract trio before signing, including when
  // tests inject a handler or a previously cached handler is reused.
  commerceVerifyingContract(plan.networkName);
  let legacyPriceWei = 0n;
  if (plan.source !== "canonical") {
    // Legacy single-price config still has to prove its own bounds: the
    // canonical seller policy is what supersedes them, nothing else.
    const configuredPriceWei = listPrice();
    legacyPriceWei = clampedPriceWei ?? configuredPriceWei;
    clampPrice(legacyPriceWei);
  }

  const activeHandler = await getHandler(plan);
  const result = await activeHandler.negotiate(
    request,
    plan.source === "canonical"
      ? { estimatedCompletionSeconds: plan.estimatedCompletionSeconds }
      : {
          price: String(legacyPriceWei),
          estimatedCompletionSeconds: plan.estimatedCompletionSeconds,
        },
  );

  // SDK 0.5.4 throws QuoteSigningError when signing fails. Keep this shape
  // check as defense in depth for injected handlers and mixed deployments.
  if (result.accepted && (!result.negotiationHash || !result.providerSig)) {
    throw new Error(
      "quote accepted but provider_sig is missing (wallet sign failed); " +
        "refusing to relay an unsigned offer",
    );
  }

  return result.toDict();
}

/**
 * Verify funded `jobId` carries the quote THIS agent signed.
 *
 * Thin wrapper over `@bnbagent/studio-runtime/erc8183` `verifySignedJob` with
 * `expectedSigner` = our own wallet address. Returns a `Verdict` `{ ok,
 * reason, permanent }`: `ok` → safe to work; otherwise `permanent`
 * distinguishes a job to skip-forever (record + tell the client) from a
 * transient retry.
 */
export async function verifySignedJob(
  jobId: number,
  minimumRemainingSeconds = 0,
): Promise<Verdict> {
  return verifySignedJobCore(jobId, getWallet().address, {
    minimumRemainingSeconds,
    includeExpiry: true,
  });
}

/**
 * Return the authenticated `JobDescription` for funded `jobId`.
 *
 * The task + terms this agent's `provider_sig` covers are the authoritative
 * work spec — never the root fields of the on-chain envelope, which a buyer
 * can set to anything outside the signed content. The work hook reads the
 * task from HERE, so the Agent delivers exactly the deal it signed. The job
 * is re-verified first; a job that no longer verifies throws
 * `JobNotVerifiedError` (its `permanent` flag says whether to retry).
 */
export async function jobSpec(jobId: number): Promise<JobDescription> {
  return verifiedJobSpec(jobId, getWallet().address);
}

/**
 * Sign + broadcast the on-chain `submit` for `jobId`.
 *
 * Delegates to `@bnbagent/studio-runtime/erc8183` `submitWorkflow`, which
 * re-verifies the job is genuinely FUNDED + assigned to us (via the SDK's
 * `ERC8183JobOps.verifyJob`), builds the `DeliverableManifest`, uploads it
 * to storage, and calls on-chain `submit` — all `auditedOp`-wrapped.
 * Returns the `SubmitResult` (`.submitTx` + `.deliverableUrl`);
 * `deliverableUrl` is published on-chain by the submit, so the buyer fetches
 * the canonical manifest from storage without an on-chain log scan.
 */
export async function submitResult(
  jobId: number,
  responseContent: string,
  metadata?: Record<string, unknown> | null,
): Promise<SubmitResult> {
  return submitWorkflow(jobId, responseContent, { metadata: metadata ?? null });
}

/**
 * Sign + broadcast `settle` (claim payment) for `jobId`.
 *
 * Delegates to `@bnbagent/studio-runtime/erc8183` `settleWorkflow` with the
 * default `approve` action → SDK `router.settle(jobId)`, `auditedOp`-wrapped.
 * Returns the settle tx hash.
 */
export async function settle(jobId: number): Promise<string> {
  return settleWorkflow(jobId, { action: "approve" });
}

// ── VeilTab selective disclosure ─────────────────────────────────────────────

/**
 * Appoint the auditor who receives the revenue total of each reporting period closed from now on.
 * The appointment itself discloses nothing. Fixed code: the only input is the auditor address, the target and function are
 * hard-wired. Reached only from the secret-protected admin route, never from an LLM tool.
 */
export async function setVeilTabAuditor(auditor: Address): Promise<{ txHash: Hex; auditor: Address }> {
  const account = agentAccount();
  const { publicClient, walletClient } = clients(account);
  const tab = deployment().veilTab;
  const target = getAddress(auditor);
  const request = { address: tab, abi: veilTabAbi(), functionName: "setAuditor", args: [target], account } as const;
  await publicClient.simulateContract(request);
  const gasPrice = await gasPriceOf(publicClient);
  const txHash = await walletClient.writeContract({ ...request, chain: walletClient.chain, type: "legacy", gasPrice });
  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
  if (receipt.status !== "success") throw new Error(`setAuditor reverted: ${txHash}`);
  return { txHash, auditor: target };
}

/**
 * List this agent's tab in the public seller directory, or renew its listing for another 90 days. Fixed code without
 * inputs: registry, tab, name, endpoint and identity come from files checked in under shared/deployments. Reached only
 * from the secret-protected admin route, never from an LLM tool.
 */
export async function listVeilTab(): Promise<{ txHash: Hex; registry: Address; tab: Address }> {
  const account = agentAccount();
  const { publicClient, walletClient } = clients(account);
  const request = { ...directoryListing(), account };
  await publicClient.simulateContract(request);
  const gasPrice = await gasPriceOf(publicClient);
  const txHash = await walletClient.writeContract({ ...request, chain: walletClient.chain, type: "legacy", gasPrice });
  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
  if (receipt.status !== "success") throw new Error(`list reverted: ${txHash}`);
  return { txHash, registry: request.address, tab: request.args[0] };
}

/** The contract, or the agent's own check, says this period cannot be closed yet. Safe to show to the admin. */
export class PeriodNotClosableError extends Error {}

/**
 * Close the VeilTab reporting period: the contract gives its revenue total to the auditor. Fixed
 * code without inputs, reached only from the secret-protected admin route, never from an LLM tool.
 *
 * The contract reports zero for a period in which too few clients paid, and still starts a new
 * period. The agent may decrypt that count, so it checks first and leaves such a period open.
 */
export async function closeVeilTabPeriod(
  agent: VeilTabAgent,
): Promise<{ txHash: Hex; period: number; auditor: Address; total: Hex }> {
  const [auditor, openedAt, minPeriod, minClients, payers, block] = await Promise.all([
    agent.read<Address>("auditor"),
    agent.read<bigint>("periodOpenedAt"),
    agent.read<bigint>("minPeriod"),
    agent.read<number>("MIN_PAYING_CLIENTS"),
    agent.read<Hex>("periodPayers"),
    agent.publicClient.getBlock(),
  ]);
  if (BigInt(auditor) === 0n) throw new PeriodNotClosableError("no auditor is appointed; appoint one first");
  const closableAt = openedAt + minPeriod;
  if (block.timestamp < closableAt) {
    throw new PeriodNotClosableError(`the period can be closed from ${new Date(Number(closableAt) * 1000).toISOString()}`);
  }
  const patience = AbortSignal.timeout(25_000);
  const clear = await withRetry("decrypt paying clients", () => decryptHandles(agent.sdk, agent.tab, [payers], patience), 10, 1000).catch((e) => {
    console.error("[veiltab] paying clients not decrypted:", (e as Error).message);
    throw new PeriodNotClosableError("Zama has not decrypted the number of paying clients; nothing was sent and the period stays open, so try again later");
  });
  const paid = Number(clear[payers]);
  if (!(paid >= minClients)) {
    throw new PeriodNotClosableError(`${paid} client(s) paid in this period and the contract needs ${minClients}; the period stays open`);
  }
  const { hash, logs } = await agent.send("closePeriod", []);
  const closed = logs.find((l) => l.eventName === "PeriodClosed");
  if (!closed) throw new Error(`no PeriodClosed event in ${hash}`);
  return {
    txHash: hash,
    period: Number(closed.args.period),
    auditor: closed.args.auditor as Address,
    total: closed.args.total as Hex,
  };
}

const TRIAL_DEPOSIT = 500_000_000n;
const TRIAL_SHIELD = 2_000_000_000n;
/** A demo tab with less credit than this gets another deposit: 100 cUSDC, over a thousand calls. */
const TRIAL_REFILL_BELOW = 100_000_000n;

export interface TrialSetup {
  client: Address;
  name: string;
  credit: string;
  steps: { step: string; tx: Hex }[];
  remaining: number;
}

/**
 * Open or refill the tab of one demo client and let the public viewer key read it. Fixed code: the only input is which of
 * the fixed demo clients to work on. Amounts, addresses and functions are hard-wired, and a client that needs nothing
 * costs nothing. Reached only from the secret-protected admin route, never from an LLM tool.
 */
export async function setUpTrialClient(agent: VeilTabAgent, trial: Trial, index: number): Promise<TrialSetup> {
  const all = await trial.all();
  const client = all[index];
  if (!client) throw new Error(`no demo client ${index}`);
  const address = client.account.address;
  const { publicClient, walletClient } = clients(client.account);
  const sdk = zamaSdk(client.account);
  const steps: TrialSetup["steps"] = [];

  try {
    const [creditHandle, canRead] = await Promise.all([
      agent.read<Hex>("creditOf", [address]),
      sdk.delegations.isActive({ contractAddress: agent.tab, delegatorAddress: address, delegateAddress: TRIAL_VIEWER.address }),
    ]);
    let credit = 0n;
    if (client.funded && BigInt(creditHandle) !== 0n) {
      const clear = await withRetry("decrypt demo credit", () => decryptHandles(sdk, agent.tab, [creditHandle]), 5, 1000);
      credit = BigInt(clear[creditHandle] ?? 0n);
    }
    const refill = client.funded && credit < TRIAL_REFILL_BELOW;

    if ((refill || !canRead) && (await publicClient.getBalance({ address })) < TRIAL_GAS / 2n) {
      steps.push({ step: "send gas", tx: await agent.sendGas(address, TRIAL_GAS) });
    }
    const send = async (step: string, to: Address, abi: typeof erc20Abi | typeof cTokenAbi | ReturnType<typeof veilTabAbi>, functionName: string, args: unknown[]) => {
      const hash = await walletClient.writeContract({ address: to, abi: abi as ReturnType<typeof veilTabAbi>, functionName, args, account: client.account, chain });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new Error(`demo client ${step} reverted: ${hash}`);
      steps.push({ step, tx: hash });
    };
    if (refill) {
      await send("mint test USDC", USDC, erc20Abi, "mint", [address, TRIAL_SHIELD]);
      steps.push({ step: "shield", tx: (await sdk.createWrappedToken(CUSDC).shield(TRIAL_SHIELD)).txHash });
      if (!(await publicClient.readContract({ address: CUSDC, abi: cTokenAbi, functionName: "isOperator", args: [address, agent.tab] }))) {
        await send("let the tab pull cUSDC", CUSDC, cTokenAbi, "setOperator", [agent.tab, Math.floor(Date.now() / 1000) + 365 * 86_400]);
      }
      const enc = await encryptU64(sdk, TRIAL_DEPOSIT, agent.tab, address);
      await send("deposit", agent.tab, agent.abi, "deposit", [enc.handle, enc.inputProof]);
      credit += TRIAL_DEPOSIT;
    }
    if (!canRead) {
      const { txHash } = await sdk.delegations.delegateDecryption({ contractAddress: agent.tab, delegateAddress: TRIAL_VIEWER.address });
      steps.push({ step: "let the public viewer key read", tx: txHash });
    }
    return { client: address, name: client.name, credit: credit.toString(), steps, remaining: all.length - index - 1 };
  } finally {
    sdk.terminate?.();
  }
}

const MAX_UINT64 = (1n << 64n) - 1n;
const NONCE_POLL_MS = 400;
let settingUp = false;
/** Encrypting a deposit can outlast one invocation; the next one on this instance picks up the same work. */
const encryptedDeposits = new Map<Address, ReturnType<typeof encryptU64Background>>();

/**
 * The one-time setup after a deploy, continued from wherever the chain says it stands: open the demo clients' tabs, appoint
 * the demo auditor while there is none, and list this agent while it is not listed. Fixed code: every address and amount
 * comes from checked-in files and nothing from a request. The caller only says when to stop. It never replaces an auditor,
 * closes a period, withdraws, refills a demo tab or renews a listing; those stay behind the admin routes.
 *
 * Safe to start at any moment and on several instances at once; see setup.ts for what prevents a double send and what
 * bounds the gas. It steps aside for paid calls and leaves encryption until `poolFull`, so visitors do not wait for it.
 */
export async function continueSetup(setup: Setup, time: { startBy: number; endBy: number; poolFull: Promise<unknown> }): Promise<void> {
  if (settingUp || !(await setup.mayTry())) return;
  settingUp = true;
  let release: Awaited<ReturnType<Setup["claim"]>> = null;
  try {
    release = await setup.claim(Math.max(1_000, time.endBy - Date.now()));
    if (!release) return;
    const paid = new Set<Once>();
    const failed = new Set<Once | number>();
    while (Date.now() < time.startBy) {
      if (setup.agent.busy) {
        await sleep(NONCE_POLL_MS);
        continue;
      }
      const snapshot = await setup.read();
      const { next } = planSetup(snapshot, paid, failed);
      if (!next) return;
      let result: Awaited<ReturnType<typeof runSetupStep>>;
      try {
        result = await runSetupStep(setup, snapshot, next, time);
      } catch (e) {
        console.error(`[veiltab] setup step ${next.do} failed:`, (e as Error).message);
        failed.add("once" in next ? next.once : "client" in next ? next.client : next.do);
        await setup.failed();
        continue;
      }
      if (result === "timeout") return;
      if (result === "lost") {
        await sleep(NONCE_POLL_MS);
        continue;
      }
      if (next.do === "count" && next.value !== MAX_UINT256) paid.add(next.once);
      if (next.do === "auditor" || next.do === "list") paid.delete(next.do);
      console.log(`[veiltab] setup: ${next.do}${"client" in next ? ` client ${next.client}` : ""} ${result}`);
    }
  } catch (e) {
    console.error("[veiltab] setup stopped early:", (e as Error).message);
    await setup.failed();
  } finally {
    settingUp = false;
    await release?.();
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The transaction hash once mined, "lost" if another transaction took the nonce, "timeout" if the time ran out. */
async function runSetupStep(setup: Setup, s: SetupSnapshot, step: SetupStep, time: { endBy: number; poolFull: Promise<unknown> }): Promise<Hex | "lost" | "timeout"> {
  const { agent, trial } = setup;
  const send = (from: LocalAccount, nonce: number, to: Address, tx: { data?: Hex; value?: bigint }, maxGas?: bigint) =>
    sendAtNonce(agent, { from, nonce, to, gasPrice: s.gasPrice, maxGas, ...tx }, time.endBy);
  const call = (abi: Abi, functionName: string, args: unknown[]) => ({ data: encodeFunctionData({ abi, functionName, args }) });

  if (step.do === "auditor") return send(agent.account, s.agent.nonce, agent.tab, call(agent.abi, "setAuditor", [DEMO_AUDITOR]), MAX_STEP_GAS);
  if (step.do === "list") {
    const { address, abi, functionName, args } = directoryListing();
    return send(agent.account, s.agent.nonce, address, call(abi, functionName, [...args]), MAX_STEP_GAS);
  }
  const { account } = (await trial.all())[step.client]!;
  const me = account.address;
  if (step.do === "gas") return send(agent.account, s.agent.nonce, me, { value: TRIAL_GAS });
  const own = (to: Address, abi: Abi, functionName: string, args: unknown[]) => send(account, s.clients[step.client]!.nonce, to, call(abi, functionName, args));
  switch (step.do) {
    case "count":
      return own(USDC, erc20Abi, "approve", [step.once === "auditor" ? agent.tab : directoryListing().address, step.value]);
    case "mint":
      return own(USDC, erc20Abi, "mint", [me, TRIAL_SHIELD]);
    case "approve":
      return own(USDC, erc20Abi, "approve", [CUSDC, TRIAL_SHIELD]);
    case "shield":
      return own(CUSDC, cTokenAbi, "wrap", [me, TRIAL_SHIELD]);
    case "operator":
      return own(CUSDC, cTokenAbi, "setOperator", [agent.tab, Math.floor(Date.now() / 1000) + 365 * 86_400]);
    case "delegate":
      return own(ACL, aclAbi, "delegateForUserDecryption", [TRIAL_VIEWER.address, agent.tab, MAX_UINT64]);
    case "deposit": {
      const inTime = async <T>(work: Promise<T>) => Promise.race([work, sleep(Math.max(0, time.endBy - Date.now())).then(() => null)]);
      if ((await inTime(time.poolFull.then(() => true))) === null) return "timeout";
      let encrypted = encryptedDeposits.get(me);
      if (!encrypted) {
        encrypted = encryptU64Background(agent.sdk, TRIAL_DEPOSIT, agent.tab, me);
        encryptedDeposits.set(me, encrypted);
        encrypted.catch(() => encryptedDeposits.delete(me));
      }
      const enc = await inTime(encrypted);
      return enc ? own(agent.tab, agent.abi, "deposit", [enc.handle, enc.inputProof]) : "timeout";
    }
  }
}

/**
 * Sends one transaction with one nonce and never moves it to another, unlike TxSender. If that nonce is gone, the snapshot
 * behind this step is out of date and the step must be decided again.
 */
async function sendAtNonce(
  agent: VeilTabAgent,
  tx: { from: LocalAccount; nonce: number; to: Address; data?: Hex; value?: bigint; gasPrice: bigint; maxGas?: bigint },
  endBy: number,
): Promise<Hex | "lost" | "timeout"> {
  const { publicClient } = agent;
  const { from, nonce, to, data, value = 0n, gasPrice } = tx;
  const count = (blockTag: "latest" | "pending") => publicClient.getTransactionCount({ address: from.address, blockTag });
  // A paid call may be on its way with this nonce. Let it pass.
  if ((await count("pending")) > nonce) return "lost";
  let gas: bigint;
  try {
    const estimate = await publicClient.estimateGas({ account: from.address, to, data, value });
    gas = data ? (estimate * 120n) / 100n : estimate;
  } catch (e) {
    if ((await count("latest")) > nonce) return "lost";
    throw e;
  }
  if (tx.maxGas && gas > tx.maxGas) throw new Error(`a setup step needs ${gas} gas, more than its limit`);
  if (Date.now() >= endBy) return "timeout";
  const raw = await from.signTransaction({ to, data, value, gas, gasPrice, nonce, chainId: chain.id, type: "legacy" });
  const hash = keccak256(raw);
  try {
    await publicClient.sendRawTransaction({ serializedTransaction: raw });
  } catch (e) {
    if (!/already known|already imported|nonce too low|nonce is too low|replacement transaction underpriced|lower than the current nonce/i.test(String(e))) throw e;
  }
  while (Date.now() < endBy) {
    if ((await count("latest").catch(() => 0)) > nonce) {
      const receipt = await withRetry("setup receipt", () => publicClient.getTransactionReceipt({ hash }), 6, NONCE_POLL_MS).catch(() => null);
      if (!receipt) return "lost";
      if (receipt.status !== "success") throw new Error(`a setup step reverted: ${hash}`);
      return hash;
    }
    await sleep(NONCE_POLL_MS);
  }
  return "timeout";
}
