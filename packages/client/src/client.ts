import { randomNonce } from "@veiltab/seller/protocol";
import type { Listing } from "@veiltab/seller/registry";
import type { ZamaSDK } from "@zama-fhe/sdk";
import {
  type Account,
  type Address,
  createPublicClient,
  createWalletClient,
  getAddress,
  type Hex,
  http,
  type LocalAccount,
  type PublicClient,
  type WalletClient,
} from "viem";
import { bscTestnet } from "./bsc.js";
import { type Amount, defaultShield, formatAmount, toUnits } from "./amount.js";
import { type CallResult, firstJob, type Job, type ProtocolEvent, sendCall, type SendOptions, signCall } from "./call.js";
import { CHAIN_ID, CUSDC, cusdcAbi, DEFAULT_RPC_URL, DIRECTORY, tabAbi, USDC, usdcAbi } from "./chain.js";
import { isVeilTabCode } from "./code.js";
import { type PendingCall, VeilTabError } from "./errors.js";
import { needsPerson, type PermitStorage, readBalance, readTab, type TabState, zama } from "./fhe.js";
import { getQuote, type Quote } from "./quote.js";
import { type Fetch, findSeller, listSellers, type Seller, type SellerRef } from "./seller.js";

export type TransactionStep = "mint" | "shield" | "allow" | "deposit" | "close";

export type VeilTabEvent =
  | ProtocolEvent
  | { type: "transaction"; step: TransactionStep; hash: Hex }
  | { type: "funding"; deposit: bigint; shield: bigint; held: bigint }
  | { type: "refused"; chargeTx?: Hex };

export interface VeilTabOptions {
  /** A key held by this process, or a connected browser wallet. */
  account?: LocalAccount;
  walletClient?: WalletClient;
  /**
   * The most this client may put at a seller's disposal: credit already on the tabs it uses plus everything it
   * deposits. A seller can only charge what is on the tab, so it can never take more than this.
   */
  budget?: Amount;
  rpcUrl?: string;
  /** Another VeilTab directory contract than the public one. */
  directory?: Address;
  /** Where the read permit is kept. Default: memory in Node, IndexedDB in a browser. */
  storage?: PermitStorage;
  onEvent?: (event: VeilTabEvent) => void;
  fetch?: Fetch;
}

export interface FundOptions {
  /** Goes into the tab, encrypted. */
  deposit: Amount;
  /**
   * How much public USDC to turn into cUSDC first. This amount is visible to everyone, so make it larger than the
   * deposit. Default: nothing if the wallet already holds enough cUSDC, else a round amount at least twice the deposit.
   */
  shield?: Amount;
  /**
   * Fund a contract that is not an unmodified VeilTab. For the next hour it can take all the cUSDC in your wallet, not
   * only the deposit and whatever the budget says, so set this only for a contract you have checked yourself.
   */
  allowUnknownContract?: boolean;
}

export interface CallOptions extends SendOptions {
  /**
   * The highest price you accept. The seller's own code refuses the call above it; the contract does not know it. Use
   * `checkPrice` to find out whether a seller kept to it.
   */
  maxPrice?: Amount;
  /** A quote for this job from `tab.quote()`. Its price is also your highest price. */
  quote?: Quote;
  /**
   * Read what the call cost from your own decrypted spend, a few seconds more, and throw OVERCHARGED if it is above the
   * highest price. Other calls on this tab wait meanwhile.
   */
  checkPrice?: boolean;
  /** When the tab cannot cover the call, deposit this much and try once more. Never goes past the budget. */
  topUp?: FundOptions;
}

/** Long enough to deposit, short enough that a tab contract cannot move cUSDC later on. */
const OPERATOR_SECONDS = 3600;

interface Ledger {
  spentBefore: bigint;
  exposure: bigint;
}

export class VeilTab {
  readonly address: Address;
  readonly publicClient: PublicClient;
  readonly budget: bigint | null;
  /** @internal */ readonly sdk: ZamaSDK;
  /** @internal */ readonly fetch: Fetch;
  /** @internal */ readonly emit: (event: VeilTabEvent) => void;
  readonly #directory: Address;
  readonly #wallet: WalletClient;
  readonly #account: Account | Address;
  readonly #ledgers = new Map<Address, Promise<Ledger>>();
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: VeilTabOptions) {
    const rpcUrl = options.rpcUrl ?? DEFAULT_RPC_URL;
    const transport = http(rpcUrl, { retryCount: 4 });
    const account = options.account ?? options.walletClient?.account;
    if (!account) throw new VeilTabError("INVALID_ARGUMENT", "pass an account, or a walletClient created with one");
    this.#account = account;
    this.address = getAddress(account.address);
    this.#wallet = options.walletClient ?? createWalletClient({ account, chain: bscTestnet, transport });
    this.publicClient = createPublicClient({ chain: bscTestnet, transport, pollingInterval: 250 }) as PublicClient;
    this.budget = options.budget === undefined ? null : toUnits(options.budget);
    this.#directory = options.directory ?? DIRECTORY;
    this.fetch = options.fetch ?? ((url, init) => fetch(url, init));
    this.emit = options.onEvent ?? (() => {});
    this.sdk = zama(this.publicClient, this.#wallet, rpcUrl, options.storage);
  }

  /** Find a seller by ERC-8004 id (the VeilTab agent by default), directory listing or URL, and check its tab on-chain. */
  findSeller(ref?: SellerRef): Promise<Seller> {
    return findSeller(this.publicClient, this.fetch, this.#directory, ref);
  }

  /** Sellers in the VeilTab directory. Names are written by the sellers; pass a listing's `tab` to findSeller to check it. */
  listSellers(): Promise<Listing[]> {
    return listSellers(this.publicClient, this.#directory);
  }

  /** Your tab with a seller. An address alone is enough to read, fund or close a tab, but not to make calls. */
  tab(seller: Seller | Address): Tab {
    return new Tab(this, seller);
  }

  /** Gas left in this wallet, in wei. */
  gas(): Promise<bigint> {
    return this.publicClient.getBalance({ address: this.address });
  }

  /** cUSDC in this wallet, outside any tab. */
  balance(): Promise<bigint> {
    return readBalance(this.publicClient, this.sdk, this.address);
  }

  /** How much more this client may deposit, or null without a budget. */
  async budgetLeft(): Promise<bigint | null> {
    if (this.budget === null) return null;
    let used = 0n;
    for (const ledger of await Promise.all(this.#ledgers.values())) used += ledger.exposure;
    return used >= this.budget ? 0n : this.budget - used;
  }

  /** Release the wallet listeners and FHE resources. */
  dispose(): void {
    this.sdk.terminate();
  }

  /** @internal Funding and closing run one at a time: they share the wallet's nonce and its budget. */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn, fn);
    this.#queue = run.catch(() => {});
    return run;
  }

  /** @internal */
  ledger(tab: Address): Promise<Ledger> {
    let ledger = this.#ledgers.get(tab);
    if (!ledger) {
      ledger = readTab(this.publicClient, this.sdk, tab, this.address).then((s) => ({ spentBefore: s.spent, exposure: s.credit }));
      this.#ledgers.set(tab, ledger);
      ledger.catch(() => this.#ledgers.delete(tab));
    }
    return ledger;
  }

  /** @internal */
  async assertWithinBudget(tab: Address, deposit = 0n): Promise<void> {
    if (this.budget === null) return;
    await this.ledger(tab);
    let used = deposit;
    for (const ledger of await Promise.all(this.#ledgers.values())) used += ledger.exposure;
    if (used <= this.budget) return;
    throw new VeilTabError(
      "BUDGET_EXCEEDED",
      deposit > 0n
        ? `depositing ${formatAmount(deposit)} cUSDC would put ${formatAmount(used)} at the seller's disposal; the budget is ${formatAmount(this.budget)}`
        : `the tab gives the seller up to ${formatAmount(used)} cUSDC, more than the budget of ${formatAmount(this.budget)}; close the tab or raise the budget`,
    );
  }

  /** @internal */
  async send(step: TransactionStep, request: { address: Address; abi: readonly unknown[]; functionName: string; args: readonly unknown[] }): Promise<Hex> {
    let hash: Hex | undefined;
    let settled = false;
    try {
      hash = await this.#wallet.writeContract({ ...request, account: this.#account, chain: bscTestnet } as never);
      let dropped = false;
      const receipt = await this.publicClient.waitForTransactionReceipt({ hash, onReplaced: ({ reason }) => (dropped = reason !== "repriced") });
      settled = true;
      if (dropped) throw new Error("it was cancelled or replaced in the wallet");
      hash = receipt.transactionHash;
      if (receipt.status !== "success") throw new Error("reverted");
    } catch (cause) {
      const text = String((cause as { shortMessage?: string }).shortMessage ?? (cause as Error).message).split("\n")[0];
      if (!hash && /insufficient funds|exceeds the balance/i.test(String((cause as Error).message))) {
        throw new VeilTabError("INSUFFICIENT_GAS", `${this.address} needs tBNB for gas`, { cause });
      }
      if (hash && !settled) {
        throw new VeilTabError("TRANSACTION_FAILED", `the ${step} transaction ${hash} is not confirmed yet and may still go through; check it before you try again: ${text}`, { cause });
      }
      throw new VeilTabError("TRANSACTION_FAILED", `the ${step} transaction failed${hash ? ` (${hash})` : ""}: ${text}`, { cause });
    }
    this.emit({ type: "transaction", step, hash });
    return hash;
  }

  /** @internal */
  async sign(message: string): Promise<Hex> {
    return this.#wallet.signMessage({ account: this.#account, message });
  }

  /** @internal */
  async assertChain(): Promise<void> {
    const id = await this.#wallet.getChainId();
    if (id !== CHAIN_ID) throw new VeilTabError("INVALID_ARGUMENT", `the wallet is on chain ${id}; switch it to BSC testnet (97)`);
  }
}

export class Tab {
  readonly address: Address;
  readonly seller: Seller | null;
  readonly #veiltab: VeilTab;
  #deposits = 0;
  #checked: Promise<unknown> = Promise.resolve();

  /** @internal */
  constructor(veiltab: VeilTab, seller: Seller | Address) {
    this.#veiltab = veiltab;
    this.seller = typeof seller === "string" ? null : seller;
    this.address = getAddress(typeof seller === "string" ? seller : seller.tab);
  }

  /** Credit and spend, decrypted with your own permit. The first read asks the wallet for one signature. */
  async state(): Promise<TabState> {
    const v = this.#veiltab;
    const state = await readTab(v.publicClient, v.sdk, this.address, v.address);
    if (v.budget !== null) {
      const ledger = await v.ledger(this.address);
      const exposure = state.spent - ledger.spentBefore + state.credit;
      if (exposure > ledger.exposure) ledger.exposure = exposure;
    }
    return state;
  }

  /** Open the tab or add to it. Shields public USDC first if the wallet holds too little cUSDC. */
  fund(options: FundOptions): Promise<Hex> {
    return this.#veiltab.exclusive(() => this.#fund(options));
  }

  async #fund(options: FundOptions): Promise<Hex> {
    const v = this.#veiltab;
    const deposit = toUnits(options.deposit);
    if (deposit === 0n) throw new VeilTabError("INVALID_ARGUMENT", "deposit more than zero");
    await v.assertChain();
    if (!options.allowUnknownContract && !(await isVeilTabCode(v.publicClient, this.address))) {
      throw new VeilTabError("SELLER_INVALID", `${this.address} is not an unmodified VeilTab contract. Funding it would let it take all the cUSDC in your wallet, so nothing was sent`);
    }
    await v.assertWithinBudget(this.address, deposit);

    const held = await v.balance();
    const shield = options.shield === undefined ? (held >= deposit ? 0n : defaultShield(deposit)) : toUnits(options.shield);
    if (held + shield < deposit) {
      throw new VeilTabError("INSUFFICIENT_BALANCE", `the wallet holds ${formatAmount(held)} cUSDC; shield at least ${formatAmount(deposit - held)} more for this deposit`);
    }
    v.emit({ type: "funding", deposit, shield, held });
    if (shield > 0n) await this.#shield(shield);

    const allowed = await v.publicClient.readContract({ address: CUSDC, abi: cusdcAbi, functionName: "isOperator", args: [v.address, this.address] });
    if (!allowed) {
      const until = Math.floor(Date.now() / 1000) + OPERATOR_SECONDS;
      await v.send("allow", { address: CUSDC, abi: cusdcAbi, functionName: "setOperator", args: [this.address, until] });
    }
    const { encryptedValues, inputProof } = await v.sdk.encrypt({
      values: [{ value: deposit, type: "euint64" }],
      contractAddress: this.address,
      userAddress: v.address,
    });
    // Counted before it is sent: if the outcome is unknown, the budget must assume it went through.
    const ledger = v.budget === null ? null : await v.ledger(this.address);
    if (ledger) ledger.exposure += deposit;
    const hash = await v.send("deposit", { address: this.address, abi: tabAbi, functionName: "deposit", args: [encryptedValues[0], inputProof] }).catch((e: VeilTabError) => {
      if (ledger && (e.code === "INSUFFICIENT_GAS" || needsPerson(e))) ledger.exposure -= deposit;
      throw e;
    });
    this.#deposits++;
    return hash;
  }

  async #shield(amount: bigint): Promise<void> {
    const v = this.#veiltab;
    const usdc = await v.publicClient.readContract({ address: USDC, abi: usdcAbi, functionName: "balanceOf", args: [v.address] });
    if (usdc < amount) await v.send("mint", { address: USDC, abi: usdcAbi, functionName: "mint", args: [v.address, amount - usdc] });
    try {
      const { txHash } = await v.sdk.createWrappedToken(CUSDC).shield(amount);
      v.emit({ type: "transaction", step: "shield", hash: txHash });
    } catch (cause) {
      throw new VeilTabError("TRANSACTION_FAILED", `shielding USDC failed: ${(cause as Error).message}`, { cause });
    }
  }

  #needSeller(): Seller {
    if (!this.seller) throw new VeilTabError("INVALID_ARGUMENT", "this tab was opened by address; use findSeller() to make calls");
    return this.seller;
  }

  /** Ask for your own price for a job before buying it. Costs nothing. */
  quote(job: Job): Promise<Quote> {
    return getQuote(this.#veiltab.fetch, this.#needSeller(), this.#veiltab.address, job, (m) => this.#veiltab.sign(m));
  }

  /**
   * Buy one job. If the tab cannot cover it, nothing is deducted and this throws PAYMENT_REQUIRED, or tops the tab up
   * and tries once more when `topUp` is set.
   */
  async call<T = unknown>(job: Job, options: CallOptions = {}): Promise<CallResult<T>> {
    const v = this.#veiltab;
    const pending = this.prepare(job, options);
    await v.assertWithinBudget(this.address);
    const depositsBefore = this.#deposits;
    try {
      return await this.resume<T>(pending, options);
    } catch (e) {
      if (!options.topUp || !(e instanceof VeilTabError) || e.code !== "PAYMENT_REQUIRED") throw e;
      v.emit({ type: "refused", ...(e.chargeTx && { chargeTx: e.chargeTx }) });
      const topUp = options.topUp;
      await v.exclusive(async () => {
        // Another call that was refused at the same time may have topped the tab up already.
        if (this.#deposits > depositsBefore) return;
        const wanted = toUnits(topUp.deposit);
        const left = await v.budgetLeft();
        await this.#fund({ ...topUp, deposit: left !== null && left > 0n && left < wanted ? left : wanted });
      });
      // A refused request stays refused under its nonce, so this is a new purchase.
      return this.resume<T>(this.prepare(job, options), options);
    }
  }

  /** Describe a purchase without sending it, so you can store it first and `resume()` it even after a crash. */
  prepare(job: Job, { maxPrice, quote }: Pick<CallOptions, "maxPrice" | "quote"> = {}): PendingCall {
    const seller = this.#needSeller();
    if (seller.protocol === "veiltab/1") {
      firstJob(job);
      if (maxPrice !== undefined || quote) throw new VeilTabError("NO_QUOTES", "this seller's API knows no highest price; the most it can take is the credit on the tab");
    }
    const highest = maxPrice === undefined ? quote?.price : toUnits(maxPrice);
    if (quote && highest! < quote.price) throw new VeilTabError("PRICE_ABOVE_MAX", "the quote is above your highest price");
    return { job, nonce: randomNonce(), ...(highest !== undefined && { maxPrice: highest.toString() }), ...(quote && { quote: quote.signed }) };
  }

  /** Send a purchase from `prepare()`, or finish one from the `request` of a CALL_FAILED error. It is charged at most once. */
  resume<T = unknown>(call: PendingCall, options: SendOptions & Pick<CallOptions, "checkPrice"> = {}): Promise<CallResult<T>> {
    const v = this.#veiltab;
    const seller = this.#needSeller();
    const send = async () => sendCall<T>(v.fetch, seller.api, call, await signCall(seller, v.address, call, (m) => v.sign(m)), v.emit, options);
    if (!options.checkPrice) return send();
    const run = this.#checked.then(async () => {
      const before = (await this.state()).spent;
      const out = await send();
      const paid = await this.#paidSince(before, out.chargeTx);
      if (call.maxPrice !== undefined && paid > BigInt(call.maxPrice)) {
        throw new VeilTabError("OVERCHARGED", `the seller took ${formatAmount(paid)} cUSDC, above your highest price of ${formatAmount(BigInt(call.maxPrice))}; close the tab to stop it from taking more`, {
          chargeTx: out.chargeTx,
          request: call,
          result: out.result,
        });
      }
      // A resumed purchase may have been charged before this read, and then its price is unknown.
      return out.resumed && paid === 0n ? out : { ...out, paid };
    });
    this.#checked = run.catch(() => {});
    return run;
  }

  /** RPC nodes can lag behind the seller's, so wait for the charge and read again while the spend looks unchanged. */
  async #paidSince(before: bigint, chargeTx: Hex): Promise<bigint> {
    await this.#veiltab.publicClient.waitForTransactionReceipt({ hash: chargeTx, timeout: 15_000 }).catch(() => {});
    for (let i = 1; ; i++) {
      const paid = (await this.state()).spent - before;
      if (paid > 0n || i === 3) return paid;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  /** Move what is left on the tab back to your wallet, as cUSDC. The tab can be funded again later. */
  close(): Promise<Hex> {
    const v = this.#veiltab;
    return v.exclusive(async () => {
      await v.assertChain();
      const hash = await v.send("close", { address: this.address, abi: tabAbi, functionName: "closeTab", args: [] });
      if (v.budget !== null) {
        try {
          const ledger = await v.ledger(this.address);
          const state = await readTab(v.publicClient, v.sdk, this.address, v.address);
          if (state.credit === 0n) ledger.exposure = state.spent - ledger.spentBefore;
        } catch {
          // The refund went through. Until the tab can be read, the budget keeps counting the old credit.
        }
      }
      return hash;
    });
  }
}

export const createVeilTab = (options: VeilTabOptions): VeilTab => new VeilTab(options);
