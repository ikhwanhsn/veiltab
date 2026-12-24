import "./app.css";
import { secs } from "./paidCall.js";
import { RUN } from "./recorded.js";
import { esc } from "./report.js";

interface Status {
  checkedAt: string;
  tab: string;
  agent: string;
  chain: { block: string; blockAgeSeconds: number };
  server: { ready: boolean; upSince: string };
  warmUps: { at: number; cold: boolean; ms: number }[];
  gas: { tbnb: string; chargesLeft: number; level: "ok" | "low" | "empty"; warnBelow: number };
  lastHour: { charges: number; demo: number; limits: { demo: number; other: number; perClient: number } };
  trialReady: boolean;
  setup: { state: "done" | "in_progress" | "waiting_gas" | "stopped"; trial: { done: number; of: number }; auditor: boolean; listing: boolean };
  decryptionDelayedSince: string | null;
  taking: { demo: boolean; other: boolean };
  demoCalls: { at: number; chargeTx: string | null; covered: boolean | null; timings: Record<string, number> }[];
  period: { closed: number; openSince: string; closableFrom: string; auditor: string | null; last: { number: number; closedAt: string; auditor: string } | null };
}

const $ = (id: string) => document.getElementById(id)!;
const at = (v: number | string) => new Date(v).toISOString().slice(0, 16).replace("T", " ");
const scan = (kind: "tx" | "address", v: string) => `<a class="mono" href="https://testnet.bscscan.com/${kind}/${esc(v)}" target="_blank" rel="noopener">${esc(v.slice(0, 8))}…${esc(v.slice(-4))}</a>`;
const mark = (tone: string, text: string) => `<b class="${tone}">${text}</b>`;
const SLOW_BLOCK_S = 30;
/** The agent's one-time setup after a deploy. The row disappears once it is finished. */
const setupRow = ({ state, trial, auditor, listing }: Status["setup"]) =>
  `${state === "in_progress" ? "in progress" : mark("bad", state === "stopped" ? "stopped before it was finished" : "waiting for gas")}: ${trial.done} of ${trial.of} demo clients ready, demo auditor ${auditor ? "appointed" : "not appointed yet"}, ${listing ? "listed" : "not listed yet"} in the directory`;

async function check() {
  const button = $("refresh") as HTMLButtonElement;
  button.disabled = true;
  button.classList.add("is-busy");
  try {
    const began = performance.now();
    const warm = (await (await fetch("/veiltab/warm", { cache: "no-store" })).json()) as { warm?: boolean; cold?: boolean };
    const answered = performance.now() - began;
    const res = await fetch("/veiltab/status", { cache: "no-store" });
    if (!res.ok) throw new Error(`status returned ${res.status}`);
    show((await res.json()) as Status, warm, answered);
  } catch (e) {
    console.error(e);
    $("headline").textContent = "The agent can't be reached";
    $("headline-note").textContent = "This page got no answer from the agent. The contract and all balances are on-chain and unaffected.";
    $("now").innerHTML = `<dt>Status</dt><dd>${mark("bad", "no answer")}</dd>`;
    for (const id of ["calls", "warmups"]) $(id).innerHTML = `<tr><td colspan="6" class="muted">No data.</td></tr>`;
  } finally {
    button.disabled = false;
    button.classList.remove("is-busy");
  }
}

function show(s: Status, warm: { warm?: boolean; cold?: boolean }, answered: number) {
  const chainSlow = s.chain.blockAgeSeconds > SLOW_BLOCK_S;
  const [head, note] = !warm.warm
    ? ["The agent did not finish waking up", "Calls may take longer or fail for a few minutes."]
    : s.gas.level === "empty"
      ? ["Calls are paused: the agent is out of gas", "The agent pays for every charge. Calls resume after its wallet is topped up."]
      : s.decryptionDelayedSince
        ? ["Paid calls are paused: Zama's decryption is delayed", `Since ${at(s.decryptionDelayedSince)} UTC the agent cannot read whether new payments were covered. Calls open again when it can. Calls charged before that can still be finished within a day.`]
      : chainSlow
        ? ["BSC testnet looks slow", `The newest block is ${s.chain.blockAgeSeconds} s old, so charges may take longer.`]
        : !s.trialReady && s.taking.other
          ? ["The agent is taking calls from funded clients", `The live trial on the home page is ${s.setup.state === "stopped" ? "not set up" : "being set up"}. Anyone can open a tab in the dApp and call the agent.`]
        : !s.taking.demo || !s.taking.other
          ? [s.taking.other ? "Demo calls are paused for now" : s.taking.demo ? "Only demo calls are open right now" : "Calls are paused for now", "The agent has reached an hourly limit or is saving gas. Calls open again as the hour passes or after a top-up."]
          : ["The agent is taking calls", "These figures are read from the chain or measured by the agent when you open this page."];
  $("headline").textContent = head!;
  $("headline-note").textContent = note!;
  $("checked").textContent = `Checked ${at(s.checkedAt)} UTC`;

  const totals = s.demoCalls.map((c) => c.timings.total ?? 0).filter(Boolean).sort((a, b) => a - b);
  const median = totals.length ? totals[Math.floor((totals.length - 1) / 2)]! : null;
  const gasTone = s.gas.level === "ok" ? "ok" : "bad";
  const last = s.period.last;
  const rows: [string, string][] = [
    ["Agent", warm.warm ? `${mark("ok", "ready")}, ${warm.cold ? `woken up for you in ${secs(answered)}` : `answered in ${secs(answered)}`}` : mark("bad", "not ready")],
    ...(s.setup.state === "done" ? [] : [["First setup", setupRow(s.setup)] as [string, string]]),
    ["Call time", median === null ? "no demo call measured yet" : `${secs(median)} median of the last ${totals.length} demo call${totals.length === 1 ? "" : "s"}`],
    ["Gas left", `${mark(gasTone, `${(Number(s.gas.tbnb) / 1e18).toFixed(4)} tBNB`)}, about ${s.gas.chargesLeft} charges at the current gas price${s.gas.level === "ok" ? "" : `; a top-up is due below ${s.gas.warnBelow}`}`],
    ["Open for", [s.taking.demo ? "demo calls" : "", s.taking.other ? "calls by funded clients" : ""].filter(Boolean).join(" and ") || mark("bad", "nothing right now")],
    ["Charges in the past hour", `${s.lastHour.charges}, of which ${s.lastHour.demo} demo calls`],
    ["Limits per hour", `${s.lastHour.limits.demo} demo calls, ${s.lastHour.limits.other} other calls, ${s.lastHour.limits.perClient} per client. Lower when gas runs low.`],
    ["Last closed period", last ? `period ${last.number}, closed ${at(last.closedAt)}, total readable by auditor ${scan("address", last.auditor)}` : "none closed yet"],
    ["Open period", `since ${at(s.period.openSince)}, can close from ${at(s.period.closableFrom)}`],
    ["BSC testnet", `block ${esc(s.chain.block)}, ${s.chain.blockAgeSeconds} s old`],
    ["Contract", scan("address", s.tab)],
    ["Agent wallet", scan("address", s.agent)],
  ];
  $("now").innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("");
  $("calls").innerHTML = s.demoCalls.length
    ? s.demoCalls
        .map(
          (c) =>
            `<tr><td>${at(c.at)}</td><td class="num mono">${secs(c.timings.total ?? 0)}</td><td class="num mono">${secs(c.timings.charge ?? 0)}</td><td class="num mono">${secs(c.timings.decrypt ?? 0)}</td><td>${c.covered ? "paid" : "refused on purpose"}</td><td>${c.chargeTx ? scan("tx", c.chargeTx) : ""}</td></tr>`,
        )
        .join("")
    : `<tr><td colspan="6"><span class="status status--now">Recorded</span> No demo call yet${s.taking.demo ? `. <a href="./index.html#trial">Make one</a>` : ""}. For comparison, our buyer agent's paid calls of 22 Dec on the first contract:</td></tr>${RUN.calls
        .map((c) => `<tr><td>${at(c.at)}</td><td class="num mono">${secs(c.total)}</td><td class="num mono">${secs(c.charge)}</td><td class="num mono">${secs(c.decrypt)}</td><td>paid</td><td>${scan("tx", c.tx)}</td></tr>`)
        .join("")}`;
  $("warmups").innerHTML = s.warmUps.length
    ? s.warmUps.slice(0, 10).map((w) => `<tr><td>${at(w.at)}</td><td>${w.cold ? "cold" : "warm"}</td><td class="num mono">${w.cold ? secs(w.ms) : "at once"}</td></tr>`).join("")
    : `<tr><td colspan="3" class="muted">No warm-up has been recorded yet.</td></tr>`;
}

$("refresh").onclick = () => void check();
void check();
