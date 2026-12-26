import { type Address, getAddress, type Hex, toFunctionSelector } from "viem";

/** Functions that let an owner act against holders, by the usual names. Finding one proves the function exists, not that it was used. */
const POWERS: Record<string, string[]> = {
  "create new tokens": ["mint(address,uint256)", "mint(uint256)", "issue(uint256)"],
  "pause transfers": ["pause()", "pause(bool)", "setPaused(bool)"],
  "block addresses": [
    "blacklist(address)",
    "addBlackList(address)",
    "addToBlacklist(address)",
    "blacklistAddress(address,bool)",
    "setBlacklist(address,bool)",
    "setBlackList(address,bool)",
    "setIsBlacklisted(address,bool)",
    "setBots(address[])",
    "addBots(address[])",
    "setBot(address,bool)",
    "freeze(address)",
    "destroyBlackFunds(address)",
  ],
  "change taxes": [
    "setTaxFeePercent(uint256)",
    "setLiquidityFeePercent(uint256)",
    "setFee(uint256)",
    "setFees(uint256,uint256)",
    "setTax(uint256,uint256)",
    "setTaxes(uint256,uint256)",
    "setBuyFee(uint256)",
    "setSellFee(uint256)",
    "setBuyTax(uint256)",
    "setSellTax(uint256)",
    "updateBuyFees(uint256,uint256,uint256)",
    "updateSellFees(uint256,uint256,uint256)",
  ],
  "switch trading on or off": ["setTradingEnabled(bool)", "setTrading(bool)", "setSwapEnabled(bool)", "enableTrading()", "openTrading()"],
  "limit how much you can move": ["setMaxTxAmount(uint256)", "setMaxTxPercent(uint256)", "setMaxTransactionAmount(uint256)", "setMaxWalletSize(uint256)", "updateMaxTxnAmount(uint256)"],
};

const SELECTORS = new Map(Object.entries(POWERS).flatMap(([power, fns]) => fns.map((fn) => [toFunctionSelector(fn), power] as const)));
const GRANT_ROLE = toFunctionSelector("grantRole(bytes32,address)");

/** Every 4-byte constant the code pushes, which is where a Solidity dispatcher keeps its function selectors. */
export function pushedSelectors(code: Hex): Set<Hex> {
  const bytes = code.slice(2);
  const found = new Set<Hex>();
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    const op = parseInt(bytes.slice(i, i + 2), 16);
    if (op < 0x60 || op > 0x7f) continue;
    const size = op - 0x5f;
    if (size === 4) found.add(`0x${bytes.slice(i + 2, i + 10)}`);
    i += size * 2;
  }
  return found;
}

export function powersIn(code: Hex): { powers: string[]; roleBased: boolean } {
  const selectors = pushedSelectors(code);
  const powers = new Set<string>();
  for (const s of selectors) {
    const power = SELECTORS.get(s);
    if (power) powers.add(power);
  }
  return { powers: [...powers], roleBased: selectors.has(GRANT_ROLE) };
}

/** Longest known proxies are about 2,100 bytes. Bigger contracts use the same instruction for libraries. */
const PROXY_MAX_BYTES = 3_000;

/** A small contract that can run another contract's code (DELEGATECALL), which is what a proxy is. */
export function looksLikeProxy(code: Hex): boolean {
  const all = code.slice(2);
  if (all.length / 2 > PROXY_MAX_BYTES) return false;
  // The compiler ends the code with a hash of the source, where any byte can appear. The last two bytes are its length.
  const note = all.length - 4 - parseInt(all.slice(-4), 16) * 2;
  const bytes = /^a[1-4]6/.test(all.slice(note)) && note > 0 ? all.slice(0, note) : all;
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    const op = parseInt(bytes.slice(i, i + 2), 16);
    if (op === 0xf4) return true;
    if (op >= 0x60 && op <= 0x7f) i += (op - 0x5f) * 2;
  }
  return false;
}

/** EIP-1167: a minimal proxy whose whole code forwards to one fixed address. */
export function minimalProxyTarget(code: Hex): Address | null {
  const m = /^0x363d3d373d3d3d363d73([0-9a-f]{40})5af43d82803e903d91602b57fd5bf3/i.exec(code);
  return m ? getAddress(`0x${m[1]}`) : null;
}

/** EIP-7702: a wallet that currently runs the code of a contract. */
export function delegatedTo(code: Hex | undefined): Address | null {
  const m = /^0xef0100([0-9a-f]{40})$/i.exec(code ?? "");
  return m ? getAddress(`0x${m[1]}`) : null;
}
