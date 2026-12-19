import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ZamaSDK } from "@zama-fhe/sdk";
import {
  type Abi,
  type Address,
  BaseError,
  ContractFunctionRevertedError,
  getAddress,
  type Hex,
  type LocalAccount,
  parseEventLogs,
  type PublicClient,
  type WalletClient,
} from "viem";
import { agentAccount } from "./account.js";
import { CUSDC, deployment, type Deployment, veilTabAbi } from "./chain.js";
import { clients, decryptHandles, encryptU64, zamaSdk } from "./zama.js";

const here = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PRICE = 50_000n;

export class RequestAlreadyChargedError extends Error {}

interface DecodedLog {
  eventName: string;
  args: Record<string, unknown>;
}

/**
 * Private price book: per-client negotiated prices in cUSDCMock base units (6 decimals).
 * Lives under the gitignored .studio/ folder; prices only ever reach the chain encrypted.
 */
export function priceFor(client: Address): bigint {
  const file =
    process.env.VEILTAB_PRICEBOOK ?? resolve(here, "../../../../.studio/veiltab-pricebook.json");
  const raw = process.env.VEILTAB_PRICEBOOK_JSON ?? (existsSync(file) ? readFileSync(file, "utf8") : null);
  if (!raw) return DEFAULT_PRICE;
  const book = JSON.parse(raw) as Record<string, string>;
  const entry = Object.entries(book).find(([k]) => k.toLowerCase() === client.toLowerCase());
  return BigInt(entry?.[1] ?? book.default ?? DEFAULT_PRICE);
}

export function requestMessage(tab: Address, requestId: Hex, target: Address): string {
  return `VeilTab call\ntab: ${getAddress(tab)}\nrequest: ${requestId}\ntarget: ${getAddress(target)}`;
}

export async function withRetry<T>(label: string, fn: () => Promise<T>, tries = 12, delayMs = 4000): Promise<T> {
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

export class VeilTabAgent {
  readonly account: LocalAccount;
  readonly dep: Deployment;
  readonly abi: Abi;
  readonly publicClient: PublicClient;
  readonly walletClient: WalletClient;
  readonly sdk: ZamaSDK;

  constructor() {
    this.account = agentAccount();
    this.dep = deployment();
    this.abi = veilTabAbi();
    const c = clients(this.account);
    this.publicClient = c.publicClient as PublicClient;
    this.walletClient = c.walletClient;
    this.sdk = zamaSdk(this.account);
  }

  get tab(): Address {
    return this.dep.veilTab;
  }

  async send(functionName: string, args: unknown[]): Promise<{ hash: Hex; logs: DecodedLog[] }> {
    const gasPrice = await this.publicClient.getGasPrice();
    try {
      await this.publicClient.simulateContract({
        address: this.tab,
        abi: this.abi,
        functionName,
        args,
        account: this.account,
      });
    } catch (e) {
      const revert = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
      const name = (revert as ContractFunctionRevertedError | null)?.data?.errorName;
      if (name === "RequestAlreadyCharged") throw new RequestAlreadyChargedError("request already charged");
      throw e;
    }
    const hash = await this.walletClient.writeContract({
      address: this.tab,
      abi: this.abi,
      functionName,
      args,
      account: this.account,
      chain: this.walletClient.chain,
      type: "legacy",
      gasPrice,
    });
    const receipt = await this.publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`${functionName} reverted: ${hash}`);
    return { hash, logs: parseEventLogs({ abi: this.abi, logs: receipt.logs }) as unknown as DecodedLog[] };
  }

  /**
   * Charge one call with an encrypted price, then decrypt only the yes/no outcome.
   * Idempotent per requestId: if this client's request was already charged (for example the
   * outcome decryption failed last time), the existing charge is reused instead of charging twice.
   */
  async charge(client: Address, requestId: Hex): Promise<{ ok: boolean; txHash: Hex; okHandle: Hex; resumed: boolean }> {
    const chargedFor = await this.read<Address>("chargedRequest", [requestId]);
    let txHash: Hex;
    let okHandle: Hex;
    let resumed = false;
    if (BigInt(chargedFor) !== 0n) {
      if (getAddress(chargedFor) !== getAddress(client)) throw new RequestAlreadyChargedError("request already charged");
      ({ txHash, okHandle } = await this.findCharge(requestId));
      resumed = true;
    } else {
      const price = priceFor(client);
      const enc = await encryptU64(this.sdk, price, this.tab, this.account.address);
      const { hash, logs } = await this.send("charge", [client, enc.handle, enc.inputProof, requestId]);
      const charged = logs.find((l) => l.eventName === "Charged");
      if (!charged) throw new Error(`no Charged event in ${hash}`);
      txHash = hash;
      okHandle = charged.args.ok as Hex;
    }
    const clear = await withRetry("decrypt charge outcome", () => decryptHandles(this.sdk, this.tab, [okHandle]));
    return { ok: clear[okHandle] === true, txHash, okHandle, resumed };
  }

  private async findCharge(requestId: Hex): Promise<{ txHash: Hex; okHandle: Hex }> {
    const latest = await this.publicClient.getBlockNumber();
    const event = this.abi.find((x) => x.type === "event" && x.name === "Charged");
    for (let to = latest; to > 0n && latest - to < 200_000n; to -= 5_000n) {
      const from = to > 4_999n ? to - 4_999n : 0n;
      const logs = await this.publicClient.getLogs({
        address: this.tab,
        event: event as never,
        args: { requestId } as never,
        fromBlock: from,
        toBlock: to,
      });
      const hit = logs[0] as unknown as { transactionHash: Hex; args: { ok: Hex } } | undefined;
      if (hit) return { txHash: hit.transactionHash, okHandle: hit.args.ok };
    }
    throw new Error(`charge for ${requestId} not found in recent blocks`);
  }

  async read<T>(functionName: string, args: unknown[] = []): Promise<T> {
    return (await this.publicClient.readContract({ address: this.tab, abi: this.abi, functionName, args })) as T;
  }

  /** Agent-only view: revenue figures the agent may decrypt. */
  async revenueView(): Promise<{ revenue: bigint; lifetimeRevenue: bigint }> {
    const revenue = await this.read<Hex>("revenue");
    const lifetime = await this.read<Hex>("lifetimeRevenue");
    const clear = await withRetry("decrypt revenue", () => decryptHandles(this.sdk, this.tab, [revenue, lifetime]));
    return { revenue: BigInt(clear[revenue] ?? 0n), lifetimeRevenue: BigInt(clear[lifetime] ?? 0n) };
  }

  async clientSpend(client: Address): Promise<bigint> {
    const spent = await this.read<Hex>("spentOf", [client]);
    const clear = await withRetry("decrypt spend", () => decryptHandles(this.sdk, this.tab, [spent]));
    return BigInt(clear[spent] ?? 0n);
  }

  /** What any observer of BSC testnet can see about this tab. */
  async observerView(fromBlocksAgo = 40_000n) {
    const latest = await this.publicClient.getBlockNumber();
    const fromBlock = latest > fromBlocksAgo ? latest - fromBlocksAgo : 0n;
    const raw = await getLogsChunked(this.publicClient, this.tab, fromBlock, latest);
    const events = parseEventLogs({ abi: this.abi, logs: raw }).map((l) => ({
      event: l.eventName,
      block: l.blockNumber.toString(),
      tx: l.transactionHash,
      args: Object.fromEntries(
        Object.entries((l as unknown as { args: Record<string, unknown> }).args).map(([k, v]) => [k, String(v)]),
      ),
    }));
    return {
      tab: this.tab,
      token: CUSDC,
      agent: this.dep.agent,
      fromBlock: fromBlock.toString(),
      toBlock: latest.toString(),
      events: events.reverse(),
    };
  }
}

async function getLogsChunked(client: PublicClient, address: Address, from: bigint, to: bigint) {
  const out = [];
  const step = 5_000n;
  for (let start = from; start <= to; start += step) {
    const end = start + step - 1n > to ? to : start + step - 1n;
    out.push(...(await client.getLogs({ address, fromBlock: start, toBlock: end })));
  }
  return out;
}
