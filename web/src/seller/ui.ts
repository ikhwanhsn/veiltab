import type { Address, Hex } from "viem";
import { SCAN } from "../wallet";

export const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
export const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
export const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
export const addressLink = (a: Address) => `<a class="mono" href="${SCAN}/address/${a}" target="_blank" rel="noopener" title="${a}">${short(a)}</a>`;
export const txLink = (h: Hex) => `<a class="mono" href="${SCAN}/tx/${h}" target="_blank" rel="noopener">${h.slice(0, 10)}…${h.slice(-4)}</a>`;
export const sealed = (h: Hex) => (BigInt(h) === 0n ? `<span class="muted">none yet</span>` : `<span class="seal" title="${h}">${h.slice(0, 10)}…</span>`);
export const day = (seconds: bigint | number) => new Date(Number(seconds) * 1000).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
export const kv = (rows: [string, string][]) => rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("");
