import type { Address } from "viem";

export type Level = "danger" | "caution" | "info" | "ok";
export type Decision = "stop" | "review" | "proceed";
export type AccountType = "none" | "renounced" | "wallet" | "contract";

export type Source = "verified on Sourcify" | "not on Sourcify" | "unknown";

export interface Finding {
  id: string;
  level: Level;
  title: string;
  detail: string;
}

export interface Control {
  owner: Address | null;
  ownerType: AccountType;
  upgradeable: boolean;
  /** It runs some other contract's code, and which one could not be found. */
  unknownProxy?: boolean;
  implementation: Address | null;
  upgradeAdmin: Address | null;
  upgradeAdminType: AccountType;
  powers: string[];
  roleBased: boolean;
}

export interface Trade {
  venue: "PancakeSwap V2" | "PancakeSwap V3";
  pool: Address;
  quote: string;
  quoteInPoolUsd: number;
  liquidityLockedPct: number | null;
  buy: "ok" | "failed" | "not run";
  sell: "ok" | "limited" | "failed" | "not run";
  buyTaxPct: number | null;
  sellTaxPct: number | null;
  failure: string | null;
  priceImpact1000UsdPct: number | null;
  recentSellers: number | null;
}

/** Above this a simulated tax or price impact needs a second look; above the second one it is a stop. */
export const TAX_CAUTION_PCT = 5;
export const TAX_STOP_PCT = 50;
export const IMPACT_CAUTION_PCT = 10;
/** A pool smaller than this usually has one owner, who can take the money out unless it is locked. */
export const SMALL_POOL_USD = 50_000;
export const LOCKED_ENOUGH_PCT = 80;
/** Different recent sellers that outweigh a failed sell simulation: some tokens only block same-block trades. */
export const SELLERS_THAT_PROVE_EXIT = 3;

export function decide(findings: Finding[]): Decision {
  if (findings.some((f) => f.level === "danger")) return "stop";
  if (findings.some((f) => f.level === "caution")) return "review";
  return "proceed";
}

/** Addresses used to destroy tokens. Nobody has a key for them. */
const BURN = new Set(["0x0000000000000000000000000000000000000000", "0x000000000000000000000000000000000000dead", "0xdead000000000000000042069420694206942069"]);
/** Below this, addresses without code are the chain's built-in functions, not wallets. */
const RESERVED_BELOW = 0x10000n;

/** An address without a contract of its own. `balanceBNB` is a decimal string, already shortened for reading. */
export function walletFindings(target: Address, sent: number, balanceBNB: string): Finding[] {
  if (BURN.has(target.toLowerCase())) {
    return [{ id: "burn_address", level: "danger", title: "This is a burn address", detail: "Nobody holds its key. Whatever you send there is lost for good." }];
  }
  if (BigInt(target) < RESERVED_BELOW) {
    return [{ id: "reserved_address", level: "danger", title: "This address is reserved by the chain", detail: "It belongs to the chain's built-in functions, not to a person or a company. Money sent there cannot be recovered." }];
  }
  if (sent > 0) return [{ id: "wallet", level: "ok", title: "A wallet with history", detail: `It has sent ${sent} transactions and holds ${balanceBNB} BNB.` }];
  if (balanceBNB === "0") {
    return [{ id: "unused", level: "caution", title: "This address has never been used on BSC mainnet", detail: "It has sent nothing and holds no BNB. Check for a typing mistake before you pay it." }];
  }
  return [{ id: "never_sent", level: "caution", title: "This address has never sent a transaction", detail: `It holds ${balanceBNB} BNB, but nothing on-chain shows that anyone can use it. Confirm the address with its owner before you pay it.` }];
}

export function tradeFindings(trade: Trade | null): Finding[] {
  if (!trade) {
    return [{ id: "no_pool", level: "caution", title: "No PancakeSwap pool found", detail: "There is no V2 or V3 pool with money in it against BNB or a major stablecoin, so buying and selling could not be tested. A token still on a launchpad's bonding curve looks like this." }];
  }
  const out: Finding[] = [];
  const why = trade.failure ? ` The call answered: ${trade.failure}.` : "";
  if (trade.buy === "failed") {
    out.push({ id: "buy_failed", level: "caution", title: "A test buy fails", detail: `The live pool rejects a small buy. Trading may be closed or limited to chosen wallets.${why}` });
  } else if (trade.sell === "failed") {
    const others = trade.recentSellers ?? 0;
    out.push(
      others >= SELLERS_THAT_PROVE_EXIT
        ? { id: "sell_failed_same_block", level: "caution", title: "A test sell fails, but others are selling", detail: `Selling in the same block as the buy is rejected, while ${others} other addresses sold recently. The token may only block instant round trips.${why}` }
        : { id: "honeypot", level: "danger", title: "You could buy this token but not sell it", detail: `A small buy works and selling it back is rejected. ${trade.recentSellers === null ? "Recent sells by others could not be read." : `Recent sells by others found: ${others}.`}${why}` },
    );
  } else if (trade.sell === "limited") {
    out.push({ id: "sell_limited", level: "caution", title: "You cannot sell everything at once", detail: `Selling the whole test amount is rejected, a tenth of it goes through. The token limits how much one address may sell.${why}` });
  } else if (trade.sell === "ok") {
    out.push({ id: "sellable", level: "ok", title: "A test buy and sell both work", detail: "Simulated against the live pool, with a small amount, in one block." });
  } else {
    out.push({ id: "trade_untested", level: "caution", title: "Buying and selling could not be tested", detail: `The simulation did not get as far as a trade.${why}` });
  }
  for (const [side, tax] of [["buy", trade.buyTaxPct], ["sell", trade.sellTaxPct]] as const) {
    if (tax === null && (trade[side] === "ok" || trade[side] === "limited")) {
      out.push({ id: `${side}_tax_unknown`, level: "caution", title: `What is taken on a ${side} could not be measured`, detail: "The trade went through, but the pool gave no price to compare it with." });
    }
    if (tax === null || tax <= TAX_CAUTION_PCT) continue;
    out.push({
      id: `${side}_tax`,
      level: tax >= TAX_STOP_PCT ? "danger" : "caution",
      title: `${tax}% is taken on every ${side}`,
      detail: `Measured in the simulation: the pool's quote minus what actually arrived.`,
    });
  }
  const impact = trade.priceImpact1000UsdPct;
  if (impact !== null && impact > IMPACT_CAUTION_PCT) {
    out.push({ id: "thin_pool", level: "caution", title: "The pool is thin", detail: `Buying for 1,000 USD would move the price by about ${impact}%.` });
  } else if (impact === null) {
    out.push({ id: "impact_unknown", level: "caution", title: "The size of the pool could not be tested", detail: "The pool gave no price for buying 1,000 USD at once. It may be too small for that." });
  }
  const locked = trade.liquidityLockedPct;
  if (locked !== null && locked >= LOCKED_ENOUGH_PCT) {
    out.push({ id: "liquidity_locked", level: "ok", title: "The pool's money is locked", detail: `${locked}% of the pool's shares are burned or in a known locker.` });
  } else if (trade.quoteInPoolUsd < SMALL_POOL_USD) {
    const known = locked === null ? "Whether it is locked cannot be read for this kind of pool." : `Only ${locked}% of the pool's shares are burned or in a known locker.`;
    out.push({ id: "liquidity_withdrawable", level: "caution", title: "The pool's money may be taken out", detail: `The pool is small, about ${trade.quoteInPoolUsd.toLocaleString("en-US")} USD on the ${trade.quote} side. ${known} If its owner withdraws, the token can't be sold.` });
  } else {
    out.push({ id: "liquidity_open", level: "info", title: "The pool's money is not locked", detail: `${locked === null ? "Whether it is locked cannot be read for this kind of pool." : `${locked}% of the pool's shares are burned or in a known locker.`} It holds about ${trade.quoteInPoolUsd.toLocaleString("en-US")} USD on the ${trade.quote} side, and whoever put that in may take it out.` });
  }
  return out;
}

/** `forwards` is true when the address runs code stored elsewhere, which then had to be published as well. */
export function sourceFinding(source: Source, forwards: boolean): Finding {
  if (source === "verified on Sourcify") return { id: "source", level: "ok", title: "Source code is published", detail: "The code on the chain matches source code on Sourcify." };
  if (source === "unknown") return { id: "source", level: "caution", title: "Source code could not be looked up", detail: "Sourcify did not answer, so whether anyone can review this code is not known. Try again later." };
  return {
    id: "source",
    level: "caution",
    title: "Source code not found on Sourcify",
    detail: `${forwards ? "That is the case for this address or for the code it runs. " : ""}It may still be published on BscScan, which this check does not read. Without source code nobody can review what the contract does.`,
  };
}

export function controlFindings(c: Control): Finding[] {
  const out: Finding[] = [];
  const held = (type: AccountType) => (type === "wallet" ? "a single wallet" : "a contract, for example a multisig or timelock");
  if (c.upgradeable) {
    if (c.upgradeAdminType === "renounced") {
      out.push({ id: "upgradeable", level: "info", title: "This is a proxy", detail: "It runs code stored at another address. The address that could replace that code is the zero or dead address." });
    } else if (c.upgradeAdminType === "wallet" || c.upgradeAdminType === "contract") {
      out.push({ id: "upgradeable", level: c.upgradeAdminType === "wallet" ? "caution" : "info", title: "The code can be replaced", detail: `This is a proxy, and whoever may replace its code is ${held(c.upgradeAdminType)}.` });
    } else {
      out.push({ id: "upgradeable", level: "caution", title: "Unknown who can replace the code", detail: "This is a proxy: it runs code stored at another address. No upgrade admin or owner was found, so who can replace that code is unknown." });
    }
  } else if (c.unknownProxy) {
    out.push({ id: "unknown_proxy", level: "caution", title: "It runs code that was not found", detail: "This small contract can run code stored at another address, and that address is not in a standard place. What it really does, and who can change that, was not checked." });
  }
  if (c.powers.length) {
    const list = c.powers.join(", ");
    if (c.ownerType === "renounced" && !c.roleBased) {
      out.push({ id: "powers_renounced", level: "info", title: "Ownership was given up", detail: `The code contains owner functions (${list}), and the owner is the zero or dead address.` });
    } else if (c.ownerType === "wallet") {
      out.push({ id: "owner_powers", level: "caution", title: "One wallet holds special powers", detail: `The code contains functions to ${list}, and the owner is a single wallet.` });
    } else {
      const known = c.ownerType === "contract" && !c.roleBased;
      const who = c.roleBased ? "Access is managed with roles, which this check does not list." : known ? `The owner is ${held("contract")}.` : "Who may call them could not be read.";
      out.push({ id: "owner_powers", level: known ? "info" : "caution", title: known ? "Someone holds special powers" : "Unknown who holds special powers", detail: `The code contains functions to ${list}. ${who}` });
    }
  } else if (c.ownerType === "wallet") {
    out.push({ id: "owner_wallet", level: "caution", title: "One wallet owns this contract", detail: "None of the owner functions this check knows by name were found, but the owner may have others. Read the source code to see what it can do." });
  } else if (c.ownerType === "contract") {
    out.push({ id: "owner_contract", level: "info", title: "Another contract owns this one", detail: "None of the owner functions this check knows by name were found, but the owner may have others. Who controls the owning contract was not checked." });
  }
  return out;
}
