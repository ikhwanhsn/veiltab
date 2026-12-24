import { bscTestnet as fheBscTestnet } from "@zama-fhe/sdk/chains";
import { type Address, type Hex, isAddressEqual, keccak256, maxUint256, parseAbi, toBytes } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { directoryListing, erc20Abi, registryAbi, USDC } from "./chain.js";
import { type VeilTabAgent, withRetry } from "./service.js";
import { recall, remember } from "./store.js";
import { type Trial, TRIAL_VIEWER } from "./trial.js";

/**
 * What is left of the agent's one-time setup after a deploy: open the demo clients' tabs, appoint the demo auditor, list
 * the agent. This file only reads and decides; the transactions are fixed code in signing.ts (`continueSetup`).
 *
 * The chain is the only memory that several server instances can trust, so everything is decided from one snapshot of one
 * block, wallet nonces included. A step is signed for exactly the nonce in its snapshot. If anything else was sent from
 * that wallet since, by another instance or by an admin command, the network rejects the step and it is decided again.
 */

/** The public demo auditor. Its key is on the site on purpose, so anyone can open its reports. */
export const DEMO_AUDITOR = privateKeyToAccount(keccak256(toBytes("veiltab:demo-auditor:v1"))).address;

/** What a demo client gets for its own setup transactions, once ever. */
export const TRIAL_GAS = 500_000_000_000_000n;
/** Setup waits while gas is dearer than this: three times BSC testnet's usual 0.1 gwei. */
export const MAX_GAS_PRICE = 300_000_000n;
/** The most gas one auditor or listing transaction may use. */
export const MAX_STEP_GAS = 400_000n;
/** Tries to appoint the auditor, and to list, that are ever paid for. Counted on-chain. */
export const MAX_TRIES = 3n;
/** Failures after which this deployment stops trying. */
export const MAX_FAILURES = 5;

export const aclAbi = parseAbi([
  "function delegateForUserDecryption(address delegate, address contractAddress, uint64 expirationDate)",
  "function getUserDecryptionDelegationExpirationDate(address delegator, address delegate, address contractAddress) view returns (uint64)",
]);
export const ACL = fheBscTestnet.aclContractAddress as Address;
const allowanceAbi = parseAbi(["function allowance(address owner, address spender) view returns (uint256)"]);

/** A demo client signs these in this order and nothing else, so its nonce says which one is next and none can repeat. */
const FUNDED_SCRIPT = ["mint", "approve", "shield", "operator", "deposit", "delegate"] as const;
const EMPTY_SCRIPT = ["delegate"] as const;
export type ClientStep = (typeof FUNDED_SCRIPT)[number];

export interface ClientState {
  funded: boolean;
  nonce: number;
  balance: bigint;
  hasTab: boolean;
  readable: boolean;
}

export interface SetupSnapshot {
  gasPrice: bigint;
  agent: { nonce: number; balance: bigint };
  clients: ClientState[];
  auditorSet: boolean;
  listed: boolean;
  /** Tries so far, or maxUint256 once a step that needed one is finished for good. */
  tries: { auditor: bigint; list: bigint };
}

export type Once = "auditor" | "list";
export type SetupStep =
  | { do: "gas"; client: number }
  | { do: ClientStep; client: number }
  | { do: "count"; once: Once; value: bigint; client: number }
  | { do: "auditor" }
  | { do: "list" };

export interface SetupPlan {
  done: boolean;
  next: SetupStep | null;
  waiting: "gas" | "gas_price" | null;
}

const clientDone = (c: ClientState) => c.readable && (c.hasTab || !c.funded);
export const trialDone = (s: SetupSnapshot) => s.clients.every(clientDone);

/**
 * The next step, or why there is none. `paid` holds the steps whose try this run has already counted on-chain, and
 * `failed` what this run leaves alone, so that one broken part does not hold up the others.
 *
 * What bounds the spending: a client gets gas only while it has never signed anything and holds less than the gift, so once;
 * the client with the empty tab counts each auditor and listing try in a public token allowance that only its own key can
 * change. Neither can be reset by a stranger, a restart or a lost cache.
 */
export function planSetup(s: SetupSnapshot, paid: ReadonlySet<Once> = new Set(), failed: ReadonlySet<Once | number> = new Set()): SetupPlan {
  const counter = s.clients.findIndex((c) => !c.funded);
  const doable: SetupStep[] = [];
  const setUpClient = (i: number) => {
    const c = s.clients[i]!;
    if (clientDone(c) || failed.has(i)) return;
    if (c.nonce === 0 && c.balance < TRIAL_GAS) doable.push({ do: "gas", client: i });
    else {
      const step = (c.funded ? FUNDED_SCRIPT : EMPTY_SCRIPT)[c.nonce];
      if (step) doable.push({ do: step, client: i });
    }
  };
  setUpClient(counter);
  const counterReady = s.clients[counter]!.nonce > 0;
  for (const [once, finished] of [["auditor", s.auditorSet], ["list", s.listed]] as const) {
    if (failed.has(once)) continue;
    const tries = s.tries[once];
    if (finished) {
      if (counterReady && tries > 0n && tries !== maxUint256) doable.push({ do: "count", once, value: maxUint256, client: counter });
    } else if (paid.has(once)) doable.push({ do: once } as SetupStep);
    else if (counterReady && tries < MAX_TRIES) doable.push({ do: "count", once, value: tries + 1n, client: counter });
  }
  s.clients.forEach((c, i) => c.funded && setUpClient(i));

  const done = trialDone(s) && s.auditorSet && s.listed;
  if (doable.length === 0) return { done, next: null, waiting: null };
  if (s.gasPrice > MAX_GAS_PRICE) return { done, next: null, waiting: "gas_price" };
  const gifts = s.clients.filter((c) => !clientDone(c) && c.nonce === 0 && c.balance < TRIAL_GAS).length;
  const affordable = s.agent.balance >= BigInt(gifts) * TRIAL_GAS + 2n * MAX_TRIES * MAX_STEP_GAS * s.gasPrice;
  const next = doable.find((step) => affordable || !(step.do === "gas" || step.do === "auditor" || step.do === "list" || (step.do === "count" && step.value !== maxUint256)));
  return { done, next: next ?? null, waiting: next ? null : "gas" };
}

export async function readSetup(agent: VeilTabAgent, trial: Trial): Promise<SetupSnapshot> {
  const clients = await trial.all();
  const { publicClient, tab, abi } = agent;
  const registry = directoryListing().address;
  const counter = clients.find((c) => !c.funded)!.account.address;
  return withRetry("read setup state", async () => {
    const block = await publicClient.getBlock();
    const blockNumber = block.number;
    const allowance = (spender: Address) => ({ address: USDC, abi: allowanceAbi, functionName: "allowance", args: [counter, spender] }) as const;
    const wallet = async (address: Address) => {
      const [nonce, balance] = await Promise.all([publicClient.getTransactionCount({ address, blockNumber }), publicClient.getBalance({ address, blockNumber })]);
      return { nonce, balance };
    };
    const [gasPrice, own, wallets, [auditor, auditorTries, listTries], credits, delegations, listed] = await Promise.all([
      publicClient.getGasPrice(),
      wallet(agent.account.address),
      Promise.all(clients.map((c) => wallet(c.account.address))),
      publicClient.multicall({ blockNumber, allowFailure: false, contracts: [{ address: tab, abi, functionName: "auditor" }, allowance(tab), allowance(registry)] }) as Promise<[Address, bigint, bigint]>,
      publicClient.multicall({ blockNumber, allowFailure: false, contracts: clients.map((c) => ({ address: tab, abi, functionName: "creditOf", args: [c.account.address] })) }) as Promise<Hex[]>,
      publicClient.multicall({
        blockNumber,
        allowFailure: false,
        contracts: clients.map((c) => ({ address: ACL, abi: aclAbi, functionName: "getUserDecryptionDelegationExpirationDate", args: [c.account.address, TRIAL_VIEWER.address, tab] }) as const),
      }) as Promise<bigint[]>,
      isListed(agent, registry, blockNumber),
    ]);
    return {
      gasPrice,
      agent: own,
      clients: clients.map((c, i) => ({ funded: c.funded, ...wallets[i]!, hasTab: BigInt(credits[i]!) !== 0n, readable: delegations[i]! > block.timestamp })),
      auditorSet: BigInt(auditor) !== 0n,
      listed,
      tries: { auditor: auditorTries, list: listTries },
    };
  }, 4, 500);
}

/** An expired listing still counts as listed: renewing is an admin command. */
async function isListed(agent: VeilTabAgent, registry: Address, blockNumber: bigint): Promise<boolean> {
  const [out] = await agent.publicClient.multicall({ blockNumber, allowFailure: true, contracts: [{ address: registry, abi: registryAbi, functionName: "listingOf", args: [agent.tab] }] });
  if (out!.status === "success") return isAddressEqual((out!.result as { listing: { tab: Address } }).listing.tab, agent.tab);
  if (String(out!.error).includes("NotListed")) return false;
  throw out!.error;
}

export interface SetupProgress {
  state: "done" | "in_progress" | "waiting_gas" | "stopped";
  trial: { done: number; of: number };
  auditor: boolean;
  listing: boolean;
}

interface Failures {
  count: number;
  at: number;
}

/** Where the setup stands, as the site shows it, and the count of failures that ends it. */
export class Setup {
  private cached: { at: number; snapshot: Promise<SetupSnapshot> } | null = null;
  private finished: SetupProgress | null = null;
  private own: Failures = { count: 0, at: 0 };

  constructor(
    readonly agent: VeilTabAgent,
    readonly trial: Trial,
  ) {}

  read(maxAgeMs = 0): Promise<SetupSnapshot> {
    if (!this.cached || Date.now() - this.cached.at > maxAgeMs) {
      const entry = { at: Date.now(), snapshot: readSetup(this.agent, this.trial) };
      this.cached = entry;
      entry.snapshot.catch(() => this.cached === entry && (this.cached = null));
    }
    return this.cached.snapshot;
  }

  async progress(): Promise<SetupProgress> {
    if (this.finished) return this.finished;
    const [s, failures] = await Promise.all([this.read(5_000), this.failures()]);
    const { done, next, waiting } = planSetup(s);
    const progress: SetupProgress = {
      state: done ? "done" : failures.count >= MAX_FAILURES || (!next && !waiting) ? "stopped" : waiting ? "waiting_gas" : "in_progress",
      trial: { done: s.clients.filter(clientDone).length, of: s.clients.length },
      auditor: s.auditorSet,
      listing: s.listed,
    };
    if (done) this.finished = progress;
    return progress;
  }

  private readonly key = () => `setup:failures:${this.agent.tab}:${process.env.VERCEL_DEPLOYMENT_ID ?? "local"}`;

  /** Shared between instances when the cache works, and at least remembered here when it does not. */
  async failures(): Promise<Failures> {
    const shared = await recall<Failures>(this.key());
    return shared && shared.count > this.own.count ? shared : this.own;
  }

  async mayTry(): Promise<boolean> {
    const { count, at } = await this.failures();
    return count === 0 || (count < MAX_FAILURES && Date.now() - at > 30_000 * 2 ** count);
  }

  async failed(): Promise<void> {
    this.own = { count: (await this.failures()).count + 1, at: Date.now() };
    await remember(this.key(), this.own, 30 * 86_400);
  }

  /** Keeps other instances from doing the same work. Only a courtesy: wallet nonces are what prevents a double send. */
  async claim(ms: number): Promise<(() => Promise<void>) | null> {
    const key = `setup:lease:${this.agent.tab}`;
    const held = await recall<{ id: string; until: number }>(key);
    if (held && held.until > Date.now()) return null;
    const id = crypto.randomUUID();
    await remember(key, { id, until: Date.now() + ms }, Math.ceil(ms / 1000));
    const now = await recall<{ id: string; until: number }>(key);
    if (now && now.id !== id) return null;
    return () => remember(key, { id, until: 0 }, 1);
  }
}
