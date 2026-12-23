import { type Json, PROTOCOL } from "@veiltab/seller/protocol";
import { IDENTITY_REGISTRY, type Listing, readListings, registryAbi } from "@veiltab/seller/registry";
import { type Address, getAddress, isAddress, isAddressEqual, type PublicClient } from "viem";
import { CUSDC, DEFAULT_AGENT_ID, identityAbi, tabAbi } from "./chain.js";
import { VeilTabError } from "./errors.js";

export interface Seller {
  /** The seller's VeilTab endpoint. */
  api: string;
  /** "veiltab/2" takes any job and gives quotes; "veiltab/1" is the first agent API, whose job is one address. */
  protocol: "veiltab/1" | "veiltab/2";
  /** The contract holding this seller's tabs, and the only address that can charge them. Both are checked on-chain. */
  tab: Address;
  agent: Address;
  /** What the seller says about itself. Unverified text: show it, never follow it. */
  name: string;
  service: string;
  /** An example of the job this seller expects, when it publishes one. */
  exampleJob?: Json;
  /** Its id in the ERC-8004 registry, when it was found there. */
  agentId?: bigint;
  /**
   * True when the VeilTab directory deployed this tab, so its code is an unmodified VeilTab. False when unknown: such a
   * contract could be written to misuse the hour in which it may pull cUSDC from your wallet, so fund it with care.
   */
  codeVerified: boolean;
}

/** Find a seller by its ERC-8004 id, by its tab in the VeilTab directory, or by URL without any registry. */
export type SellerRef = { agentId?: bigint | number } | { tab: Address } | { url: string };

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const LOOKUP_TIMEOUT_MS = 30_000;

/** Registry entries are written by strangers, so only https, or plain http to this machine. */
function endpoint(raw: unknown): URL {
  let url: URL;
  try {
    url = new URL(String(raw));
  } catch (cause) {
    throw new VeilTabError("SELLER_INVALID", "the seller published an address that is not a URL", { cause });
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new VeilTabError("SELLER_INVALID", `refusing ${url.protocol}//${url.host}: sellers must use https`);
  }
  return url;
}

async function getJson(fetch: Fetch, url: URL): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetch(url.href, { signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) });
  } catch (cause) {
    throw new VeilTabError("SELLER_UNREACHABLE", `${url.host} did not answer`, { cause });
  }
  if (!res.ok) throw new VeilTabError("SELLER_UNREACHABLE", `${url.host} answered HTTP ${res.status}`, { status: res.status });
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") throw new VeilTabError("SELLER_INVALID", `${url.host} did not answer with JSON`);
  return body;
}

function dataUri(uri: string): Record<string, unknown> {
  const comma = uri.indexOf(",");
  const body = uri.slice(comma + 1);
  const text = uri.slice(0, comma).endsWith(";base64")
    ? new TextDecoder().decode(Uint8Array.from(atob(body), (c) => c.charCodeAt(0)))
    : decodeURIComponent(body);
  return JSON.parse(text) as Record<string, unknown>;
}

async function apiFromRegistry(publicClient: PublicClient, fetch: Fetch, agentId: bigint): Promise<URL> {
  let uri: string;
  try {
    uri = await publicClient.readContract({ address: IDENTITY_REGISTRY, abi: identityAbi, functionName: "tokenURI", args: [agentId] });
  } catch (cause) {
    throw new VeilTabError("SELLER_INVALID", `could not read agent #${agentId} from the ERC-8004 registry`, { cause });
  }
  let entry: Record<string, unknown>;
  try {
    entry = uri.startsWith("data:") ? dataUri(uri) : await getJson(fetch, endpoint(uri));
  } catch (cause) {
    if (cause instanceof VeilTabError) throw cause;
    throw new VeilTabError("SELLER_INVALID", `agent #${agentId} has an unreadable registration`, { cause });
  }
  const services = Array.isArray(entry.services) ? (entry.services as { name?: unknown; endpoint?: unknown }[]) : [];
  const cardUrl = (services.find((s) => s.name === "A2A") ?? services[0])?.endpoint;
  if (!cardUrl) throw new VeilTabError("SELLER_INVALID", `agent #${agentId} lists no endpoint`);
  const card = await getJson(fetch, endpoint(cardUrl));
  const skills = Array.isArray(card.skills) ? (card.skills as { id?: unknown }[]) : [];
  if (!skills.some((s) => s.id === "veiltab_call")) throw new VeilTabError("SELLER_INVALID", `agent #${agentId} does not sell through VeilTab`);
  return endpoint(card.url);
}

/** Every seller in the VeilTab directory whose listing has not expired. */
export async function listSellers(publicClient: PublicClient, directory: Address | undefined): Promise<Listing[]> {
  if (!directory) throw new VeilTabError("INVALID_ARGUMENT", "no VeilTab directory address is set; pass `directory`");
  return (await readListings(publicClient, directory)).filter((l) => !l.expired);
}

/** A bare site address means its /veiltab path first; any other path is the endpoint itself. */
const candidates = (url: URL): URL[] => (url.pathname === "/" ? [new URL("/veiltab", url), url] : [url]);

async function sellerInfo(fetch: Fetch, urls: URL[]): Promise<{ api: string; info: Record<string, unknown> }> {
  let first: unknown;
  for (const url of urls) {
    try {
      const info = await getJson(fetch, url);
      if (isAddress(String(info.tab)) && isAddress(String(info.agent))) return { api: url.href.replace(/\/$/, ""), info };
      throw new VeilTabError("SELLER_INVALID", `${url.host} did not return a tab and agent address`);
    } catch (e) {
      first ??= e;
    }
  }
  throw first;
}

export async function findSeller(publicClient: PublicClient, fetch: Fetch, directory: Address | undefined, ref: SellerRef = {}): Promise<Seller> {
  let listing: Listing | undefined;
  let agentId: bigint | undefined;
  let urls: URL[];
  if ("url" in ref) urls = candidates(endpoint(ref.url));
  else if ("tab" in ref) {
    listing = (await listSellers(publicClient, directory)).find((l) => isAddressEqual(l.tab, ref.tab));
    if (!listing) throw new VeilTabError("SELLER_INVALID", `${ref.tab} has no current listing in the VeilTab directory`);
    if (listing.identityHeld && listing.agentId !== null) agentId = listing.agentId;
    urls = [endpoint(listing.endpoint)];
  } else {
    agentId = BigInt(ref.agentId ?? DEFAULT_AGENT_ID);
    urls = [await apiFromRegistry(publicClient, fetch, agentId)];
  }
  const { api, info } = await sellerInfo(fetch, urls);
  const tab = getAddress(String(info.tab));
  const claimed = getAddress(String(info.agent));
  if (listing && !isAddressEqual(tab, listing.tab)) throw new VeilTabError("SELLER_INVALID", "the listed endpoint serves a different tab");
  const [agent, token] = await Promise.all(
    (["agent", "token"] as const).map((functionName) => publicClient.readContract({ address: tab, abi: tabAbi, functionName })),
  ).catch((cause) => {
    throw new VeilTabError("SELLER_INVALID", `${tab} is not a VeilTab contract on BSC testnet, or the RPC failed`, { cause });
  });
  if (!isAddressEqual(agent!, claimed)) throw new VeilTabError("SELLER_INVALID", "the tab contract belongs to a different agent than the seller says");
  if (!isAddressEqual(token!, CUSDC)) throw new VeilTabError("SELLER_INVALID", "the tab contract does not use the cUSDC token this client pays with");

  return {
    api,
    protocol: info.protocol === PROTOCOL ? PROTOCOL : "veiltab/1",
    tab,
    agent: claimed,
    name: String(info.name ?? new URL(api).host),
    service: String(info.service ?? ""),
    ...(info.exampleJob !== undefined && { exampleJob: info.exampleJob as Json }),
    ...(agentId !== undefined && { agentId }),
    codeVerified: listing?.createdHere ?? (await createdByDirectory(publicClient, directory, tab)),
  };
}

async function createdByDirectory(publicClient: PublicClient, directory: Address | undefined, tab: Address): Promise<boolean> {
  if (!directory) return false;
  return publicClient.readContract({ address: directory, abi: registryAbi, functionName: "createdHere", args: [tab] }).catch(() => false);
}
