export const esc = (s: unknown) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

const DECISION: Record<string, [string, string]> = {
  stop: ["Stop", "bad"],
  review: ["Look closer first", "wait"],
  proceed: ["No red flags found", "ok"],
};
const LEVEL: Record<string, string> = { danger: "Danger", caution: "Caution", ok: "Good", info: "Note" };
const link = (a: unknown) => `<a class="mono" href="https://bscscan.com/address/${esc(a)}" target="_blank" rel="noopener">${esc(String(a).slice(0, 8))}…${esc(String(a).slice(-4))}</a>`;
const pct = (v: unknown) => (typeof v === "number" ? `${v}%` : "not measured");
const usd = (v: number) => `$${v.toLocaleString("en-US")}`;

/** The report, closed: its verdict is the line that opens it. */
export const reportDetails = (r: Record<string, any>, note = "") =>
  `<details class="trial__report"><summary>The agent's answer: ${(DECISION[r.decision] ?? ["report"])[0]}. ${esc(r.token?.symbol ?? "")} <span>Read the report</span></summary>${note}${reportHtml(r)}</details>`;

/** A Preflight report, the paid job's result. Everything in it comes from the agent or the chain, so all of it is escaped. */
export function reportHtml(r: Record<string, any>): string {
  const [verdict, tone] = DECISION[r.decision] ?? ["Report", "wait"];
  const facts: [string, string][] = [];
  if (r.trade) {
    facts.push(["Test buy and sell", `buy ${esc(r.trade.buy)}, sell ${esc(r.trade.sell)}`]);
    facts.push(["Taken on buy / sell", `${pct(r.trade.buyTaxPct)} / ${pct(r.trade.sellTaxPct)}`]);
    facts.push(["Pool", `${esc(r.trade.venue)}, ${usd(Number(r.trade.quoteInPoolUsd) || 0)} in ${esc(r.trade.quote)} ${link(r.trade.pool)}`]);
    if (typeof r.trade.priceImpact1000UsdPct === "number") facts.push(["Buying for $1,000 moves the price", pct(r.trade.priceImpact1000UsdPct)]);
  }
  if (r.control?.owner) facts.push(["Owner", r.control.ownerType === "renounced" ? "given up" : `${link(r.control.owner)} (${r.control.ownerType === "wallet" ? "one wallet" : "a contract"})`]);
  if (r.control?.implementation) facts.push(["Runs code of", link(r.control.implementation)]);
  if (r.wallet) facts.push(["Transactions sent", esc(r.wallet.transactionsSent)], ["Balance", `${esc(String(r.wallet.balanceBNB).slice(0, 10))} BNB`]);
  const name = r.token ? `${esc(r.token.name)} (${esc(r.token.symbol)})` : r.kind === "wallet" ? "Wallet" : "Contract";
  return `<div class="sheet report">
  <h3>${name} ${link(r.target)}</h3>
  <p class="report__verdict" data-tone="${tone}"><b>${verdict}</b><span>${esc(r.summary ?? "")}</span></p>
  <ul class="findings">${(Array.isArray(r.findings) ? r.findings : [])
    .map((f: Record<string, unknown>) => `<li data-level="${esc(f.level)}"><span class="findings__level">${LEVEL[String(f.level)] ?? "Note"}</span><div><b>${esc(f.title)}</b><p>${esc(f.detail)}</p></div></li>`)
    .join("")}</ul>
  ${facts.length ? `<dl class="kv">${facts.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl>` : ""}
  <p class="hint">Read from BNB Chain mainnet at block ${esc(r.blockNumber ?? "?")}. ${(Array.isArray(r.limits) ? r.limits : []).map(esc).join(" ")}</p>
</div>`;
}
