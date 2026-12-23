/** Read the public directory of sellers. Browser-safe, needs only viem. */
import { type Address, getAddress, isAddressEqual, maxUint256, type PublicClient } from "viem";
import { registryAbi, veilTabAbi } from "./abi.js";
import { PROTOCOL, type SellerInfo } from "./protocol.js";

export { registryAbi, veilTabAbi };

/** Pass as `agentId` to `list` when the agent has no ERC-8004 identity. Zero is a real identity. */
export const NO_IDENTITY = maxUint256;
/** ERC-8004 identity registry on BSC testnet. */
export const IDENTITY_REGISTRY: Address = "0x8004A818BFB912233c491871b3d84c89A494BD9e";

export interface Listing {
  tab: Address;
  agent: Address;
  name: string;
  endpoint: string;
  /** ERC-8004 id, or null when the agent listed without one. */
  agentId: bigint | null;
  /** The agent holds that identity now. */
  identityHeld: boolean;
  /** The registry deployed this tab, so its code is an unmodified VeilTab. */
  createdHere: boolean;
  listedAt: Date;
  expiresAt: Date;
  expired: boolean;
}

/** Every listing, expired ones included. Order means nothing. */
export async function readListings(client: PublicClient, registry: Address): Promise<Listing[]> {
  const page = 50n;
  const count = await client.readContract({ address: registry, abi: registryAbi, functionName: "listingCount" });
  const offsets = Array.from({ length: Math.ceil(Number(count) / Number(page)) }, (_, i) => BigInt(i) * page);
  const pages = await Promise.all(offsets.map((offset) => client.readContract({ address: registry, abi: registryAbi, functionName: "listings", args: [offset, page] })));
  const now = Date.now();
  return pages.flat().map(({ listing, createdHere, identityHeld }) => {
    const expiresAt = new Date(Number(listing.expiresAt) * 1000);
    return {
      tab: listing.tab,
      agent: listing.agent,
      name: listing.name,
      endpoint: listing.endpoint,
      agentId: listing.agentId === NO_IDENTITY ? null : listing.agentId,
      identityHeld,
      createdHere,
      listedAt: new Date(Number(listing.listedAt) * 1000),
      expiresAt,
      expired: expiresAt.getTime() < now,
    };
  });
}

export type EndpointCheck =
  | { state: "confirmed"; info: SellerInfo | (Partial<SellerInfo> & { tab: Address; agent: Address }) }
  | { state: "mismatch"; reason: string }
  | { state: "unreachable"; reason: string };

/**
 * Ask the listed endpoint which tab and agent it serves. Only `confirmed` ties the endpoint to the listing: anyone can
 * list somebody else's URL. `info.protocol` is missing on sellers that still speak the first protocol.
 */
export async function checkEndpoint(listing: Pick<Listing, "endpoint" | "tab" | "agent">, timeoutMs = 10_000): Promise<EndpointCheck> {
  let info: Partial<SellerInfo>;
  try {
    const res = await fetch(listing.endpoint, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" }, credentials: "omit", referrerPolicy: "no-referrer" });
    if (!res.ok) return { state: "unreachable", reason: `it answered HTTP ${res.status}` };
    info = (await res.json()) as Partial<SellerInfo>;
  } catch (e) {
    return { state: "unreachable", reason: (e as Error).name === "TimeoutError" ? "it did not answer in time" : "it could not be reached or did not answer with JSON" };
  }
  try {
    if (!isAddressEqual(info.tab!, listing.tab)) return { state: "mismatch", reason: "it serves a different tab" };
    if (!isAddressEqual(info.agent!, listing.agent)) return { state: "mismatch", reason: "it names a different agent" };
  } catch {
    return { state: "mismatch", reason: "it does not describe a VeilTab seller" };
  }
  return { state: "confirmed", info: { ...info, tab: getAddress(info.tab!), agent: getAddress(info.agent!) } };
}

export const speaksCurrentProtocol = (info: { protocol?: string }) => info.protocol === PROTOCOL;
