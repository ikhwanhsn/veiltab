import "./app.css";
import "./trial.css";
import { moveFocus, type Outcome, paidCall, remembered, secs, type Stage, STAGES, stageTracker } from "./paidCall.js";
import { PREFLIGHT_EXAMPLE, RUN } from "./recorded.js";
import { esc, reportDetails, reportHtml } from "./report.js";

type Hex = `0x${string}`;
interface Receipt {
  at: number;
  client: Hex;
  name: string;
  price: string;
  chargeTx: Hex | null;
  covered: boolean | null;
  alone: boolean;
  handles: { creditBefore: Hex; creditAfter: Hex; spentBefore: Hex; spentAfter: Hex; outcome: Hex };
}
interface TrialInfo {
  available: boolean;
  reason: string | null;
  setup: "done" | "in_progress" | "waiting_gas" | "stopped";
  tab: Hex;
  agent: Hex;
  last: Receipt | null;
}

const root = document.querySelector<HTMLElement>("[data-trial]");
if (root) mount(root);

function mount(root: HTMLElement) {
  const part = <T extends HTMLElement>(name: string) => root.querySelector<T>(`[data-trial-${name}]`)!;
  const run = part<HTMLButtonElement>("run");
  const refuse = part<HTMLButtonElement>("refuse");
  const target = part<HTMLInputElement>("target");
  const state = part("state");
  const title = root.querySelector<HTMLElement>("#trial-title")!;
  const link = document.querySelector<HTMLAnchorElement>("[data-trial-link]");
  let info: TrialInfo | null = null;
  let round = 0;

  const say = (html: string, tone = "") => {
    const el = part("msg");
    el.innerHTML = html;
    el.dataset.tone = tone;
    el.hidden = !html;
  };

  async function load(): Promise<TrialInfo> {
    const res = await fetch("/veiltab/trial", { cache: "no-store" });
    if (!res.ok) throw new Error(`trial returned ${res.status}`);
    return (info = (await res.json()) as TrialInfo);
  }

  /** The title, and the link that leads here, promise only what this box can do now. */
  const offer = (heading: string, label: string) => {
    title.textContent = heading;
    if (link) link.textContent = label;
  };

  /** A demo call that was charged while Zama's decryption was delayed. The same request finishes it, without a new charge. */
  const unfinished = remembered<{ target: string; refuse: boolean; requestId: Hex }>("veiltab-trial-unfinished");
  const finishOffer = (text: string) => `<span>${text}</span><span class="actions"><button class="btn btn--sm" type="button" data-trial-finish>Finish my call</button></span>`;
  part("msg").addEventListener("click", (e) => {
    const call = unfinished.get();
    if (call && !run.classList.contains("is-busy") && (e.target as HTMLElement).closest("[data-trial-finish]")) void go(call.refuse, call);
  });

  /** A live call is not possible: say why, and open the last real one instead of an empty box, or else the recorded run. */
  async function fallBack(why: string, from?: HTMLElement) {
    if (from) from.hidden = true;
    if (unfinished.get()) {
      say(finishOffer(`${why} Your last demo call is waiting for its result.`), "wait");
      if (from) moveFocus(part("msg"), from);
      return;
    }
    const last = info?.last;
    if (!last || !info) {
      showRecorded(why);
      if (from) moveFocus(part("msg"), from);
      return;
    }
    say(`${why} Here is the last real demo call instead, made ${when(last.at)}. Your browser reads its values from the chain now.`, "wait");
    if (from) moveFocus(part("msg"), from);
    part("out").hidden = false;
    part("receipt").hidden = true;
    part("report").innerHTML = "";
    offer("The last payment made here", "See the last payment");
    part("result").innerHTML = `<div class="result__verdict"><b>The last demo call, by ${last.name}</b>${last.chargeTx ? `Charge transaction: ${txLink(last.chargeTx)}.` : ""}</div>`;
    await showViews(info, last, ++round);
  }

  /** Our buyer agent's last call of 22 December, with its real timings and values. Labelled as a recording wherever it shows. */
  function showRecorded(why: string) {
    round++;
    const { stages, price, outcome, credit, spent } = RUN.last;
    const last = RUN.calls.at(-1)!;
    const total = Object.values(stages).reduce((a, b) => a + b, 0);
    setState("recorded", "Recorded call");
    offer("A recorded payment, step by step", "Watch a recorded payment");
    part("live").hidden = true;
    part("form").hidden = part("samples").hidden = true;
    say(`<span><b>${why}</b> Below is a real paid call from our buyer agent, recorded on 22 Dec 2026.</span><span class="actions"><button class="btn btn--sm" type="button" data-trial-replay>Replay it in real time</button><a class="btn btn--sm" href="./app.html">Pay from your own wallet</a></span>`, "wait");
    part("out").hidden = false;
    const receipt = part("receipt");
    const settle = () => {
      receipt.hidden = false;
      for (const stage of STAGES) {
        const li = receipt.querySelector<HTMLElement>(`[data-stage="${stage}"]`)!;
        li.classList.add("is-done");
        li.querySelector("time")!.textContent = secs(stages[stage]);
      }
      receipt.querySelector(".receipt__total time")!.textContent = secs(total);
    };
    settle();
    part("result").innerHTML = `<div class="result__verdict"><b>Paid and served in ${secs(total)}</b>Charge transaction: ${txLink(last.tx)}. Open it: there is no amount in it.</div>`;
    part("report").innerHTML = `<details class="trial__report"><summary>What the agent sells today <span>Read an example</span></summary><p class="hint">The recorded call bought an older report. This example is for GOATED, read from BNB Chain mainnet on 23 Dec 2026.</p>${reportHtml(PREFLIGHT_EXAMPLE)}</details>`;
    const shut = (v: { handle: string }) => sealed(v.handle as Hex);
    part("rows").innerHTML = [
      viewRow("who", "Who paid whom, and when", "public by design", [clear("visible"), clear("visible"), clear("visible"), clear("visible")]),
      viewRow("price", "Price of this call", "never on-chain in clear", [shut(price), clear(price.clear, 0), clear(price.clear), shut(price)]),
      viewRow("outcome", "Was it covered?", "one encrypted yes or no", [shut(outcome), clear(outcome.clear, 1), clear(outcome.clear), shut(outcome)]),
      viewRow("credit", "Credit left in the tab", "", [shut(credit), clear(credit.clear, 2), shut(credit), shut(credit)]),
      viewRow("spent", "Client's total spend", "", [shut(spent), clear(spent.clear, 3), clear(spent.clear), shut(spent)]),
    ].join("");
    part("views").hidden = false;
    part("proof").hidden = true;
    part("foot").innerHTML = `Recorded on the first VeilTab contract, <a class="mono" href="https://testnet.bscscan.com/address/${RUN.contract}" target="_blank" rel="noopener">${RUN.contract.slice(0, 6)}…${RUN.contract.slice(-4)}</a>. Buyer and seller are both ours. A client works out its price from its own spend. <a href="./demo.html">The whole run</a>`;
    const replay = part<HTMLButtonElement>("replay");
    replay.onclick = async () => {
      replay.disabled = true;
      part("result").hidden = part("views").hidden = part("report").hidden = true;
      const tracker = stageTracker(receipt);
      for (const stage of STAGES) {
        tracker.enter(stage as Stage);
        await new Promise((r) => setTimeout(r, stages[stage]));
      }
      tracker.finish("served");
      settle();
      part("result").hidden = part("views").hidden = part("report").hidden = false;
      replay.disabled = false;
    };
    if (link) link.onclick = () => replay.click();
  }

  const REASONS: Record<string, string> = {
    low_gas: "Live calls are paused: the agent's gas wallet needs a top-up.",
    busy: "Live calls have reached their limit for this hour.",
    decryption_delayed: "Live calls are paused: Zama's decryption service is delayed on BSC testnet, so the agent could not learn whether a payment was covered.",
  };
  const SETUP: Record<string, string> = {
    in_progress: "The live trial is being set up. The agent is opening its demo tabs on-chain. Come back in a while to try it.",
    waiting_gas: "The live trial is being set up, but it is waiting for gas.",
    stopped: "The live trial is not set up: the agent's automatic setup stopped before it was finished.",
  };
  const reason = (code: string | null) => (code === "not_set_up" ? SETUP[info?.setup ?? ""] : REASONS[code ?? ""]);

  async function go(refused: boolean, earlier?: { target: string; requestId: Hex }) {
    const address = earlier?.target ?? target.value.trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
      say("Enter an address: 0x followed by 40 letters and digits.", "bad");
      target.focus();
      return;
    }
    const mine = ++round;
    say("");
    run.disabled = refuse.disabled = true;
    run.classList.add("is-busy");
    part("out").hidden = false;
    part("views").hidden = true;
    part("result").innerHTML = part("report").innerHTML = "";
    const stages = stageTracker(part("receipt"));
    const receipt = part("receipt");
    if (document.activeElement !== target) moveFocus(receipt, document.activeElement as HTMLElement);
    stages.enter("signing");
    const started = performance.now();
    let outcome: Outcome = "failed";
    try {
      const { status, body } = await paidCall("/veiltab/trial", { target: address, refuse: refused, requestId: earlier?.requestId }, (stage) => stages.enter(stage));
      const took = performance.now() - started;
      if (body.code === "decryption_pending") {
        unfinished.set({ target: address, refuse: refused, requestId: body.requestId });
        say(finishOffer(`<b>Charged, result not here yet.</b> Zama's decryption service is delayed, so the agent does not know yet whether the payment was covered. Charge transaction: ${txLink(body.chargeTx)}. Try again in a few minutes, or come back within a day: this call is not charged twice.`), "wait");
        moveFocus(part("msg"), receipt);
        return;
      }
      if (status === 500 && body.requestId) {
        unfinished.set({ target: address, refuse: refused, requestId: body.requestId });
        say(finishOffer(`<b>${body.chargeTx ? "Charged, but the check did not finish" : "The call did not finish, and may have been charged"}.</b>${body.chargeTx ? ` Charge transaction: ${txLink(body.chargeTx)}.` : ""} Finish it here within a day: this call is not charged twice.`), "bad");
        moveFocus(part("msg"), receipt);
        return;
      }
      if (earlier && status < 500 && status !== 429) unfinished.set(null);
      if (body.code) {
        await load().catch(() => {});
        await fallBack(body.code === "visitor_limit" ? `${esc(body.error)} You can make another in about ${Math.ceil(body.retryAfterSeconds / 60)} min.` : (reason(body.code) ?? esc(body.error)), receipt);
        return;
      }
      if (status !== 200 && status !== 402) throw new Error(body.error);
      outcome = status === 200 ? "served" : "refused";
      const tx = txLink(body.chargeTx);
      part("result").innerHTML =
        status === 200
          ? `<div class="result__verdict"><b>Paid and served in ${secs(took)}</b>Charge transaction: ${tx}. Open it: there is no amount in it.</div>`
          : `<div class="result__verdict" data-tone="bad"><b>Refused in ${secs(took)}, nothing deducted</b>This demo client has no credit, so the agent did no work (HTTP 402). Charge transaction: ${tx}. It never made a deposit, and anyone can see that. Once a tab has had a deposit, a refused charge looks the same on-chain as a paid one.</div>`;
      if (status === 200) part("report").innerHTML = reportDetails(body.result);
      stages.finish(outcome);
      moveFocus(part("result"), receipt);
      const known = info ?? (await load());
      if (body.receipt) await showViews(known, body.receipt as Receipt, mine);
    } catch (e) {
      console.error(e);
      say("The call did not finish. Try again in a moment.", "bad");
      moveFocus(part("msg"), receipt);
      await load().catch(() => {});
    } finally {
      stages.finish(outcome);
      run.classList.remove("is-busy");
      run.disabled = refuse.disabled = false;
    }
  }

  /** The table fills in as facts arrive: handles at once, then the on-chain access list, then what this browser decrypts. */
  async function showViews(t: TrialInfo, r: Receipt, mine: number) {
    const stale = () => mine !== round;
    const h = r.handles;
    const price = `${units(r.price)} cUSDC`;
    const wait = `<span class="muted">reading…</span>`;
    const cell = (row: string, who: string) => root.querySelector<HTMLElement>(`[data-cell="${row}-${who}"]`)!;
    part("rows").innerHTML = [
      viewRow("who", "Who paid whom, and when", "public by design", [clear("visible"), clear("visible"), clear("visible"), clear("visible")]),
      viewRow("price", "Price of this call", "never on-chain in clear", [sealed(), sealed(), clear(price), sealed()]),
      viewRow("outcome", "Was it covered?", "one encrypted yes or no", [sealed(h.outcome), sealed(h.outcome), sealed(h.outcome), wait]),
      viewRow("credit", "Credit left in the tab", "", [sealed(h.creditAfter), sealed(h.creditAfter), wait, wait]),
      viewRow("spent", "Client's total spend", "", [sealed(h.spentAfter), sealed(h.spentAfter), sealed(h.spentAfter), wait]),
      viewRow("period", "Agent's revenue", "one total per closed period", [sealed(), sealed(), clear("can read"), wait]),
    ].join("");
    part("views").hidden = false;
    const proof = part("proof");
    proof.dataset.tone = "wait";
    proof.textContent = "Your browser is decrypting the client's values with Zama. This takes a few seconds.";

    const chain = await import("./trialChain.js");
    const values = { outcome: h.outcome, credit: h.creditAfter, spent: h.spentAfter };
    const lists = (async () => {
      for (const [name, handle] of Object.entries(values)) {
        const [agent, auditor] = await Promise.all([chain.mayRead(handle, t.agent), chain.mayRead(handle, chain.DEMO_AUDITOR)]);
        if (stale()) return;
        cell(name, "agent").innerHTML = agent ? clear("can read") : sealed(handle);
        cell(name, "auditor").innerHTML = auditor ? clear("can read") : sealed(handle);
      }
    })();
    const audit = chain.auditorView(t.tab).then((v) => {
      if (stale()) return;
      cell("period", "auditor").innerHTML =
        v.state === "read" ? clear(`${units(v.total)} cUSDC, period ${v.period}`) : v.state === "held" ? `<span class="muted">period ${v.period} held back: too few clients paid</span>` : `<span class="muted">${v.state === "none" ? "no period closed yet" : "held by another auditor"}</span>`;
    });
    const own = chain.decryptAsClient(t.tab, r.client, Object.values(h)).then(async (v) => {
      await lists;
      if (stale()) return;
      const n = (x: Hex) => (BigInt(x) === 0n ? 0n : BigInt(v[x] as bigint));
      const covered = v[h.outcome] === true;
      const paid = n(h.spentAfter) - n(h.spentBefore);
      cell("outcome", "client").innerHTML = clear(covered ? "yes" : "no", 1);
      cell("credit", "client").innerHTML = clear(`${units(n(h.creditAfter))} cUSDC`, 2);
      cell("spent", "client").innerHTML = clear(`${units(n(h.spentAfter))} cUSDC`, 3);
      cell("price", "client").innerHTML = !covered ? `<span class="muted">not told: nothing was deducted</span>` : r.alone ? clear(`${units(paid)} cUSDC`, 0) : `<span class="muted">another visitor used this tab in the same block</span>`;
      // The agent decrypts these two itself; the chain just confirmed that it may, and it is the same ciphertext.
      for (const name of ["outcome", "spent"]) if (cell(name, "agent").querySelector(".clear")) cell(name, "agent").innerHTML = clear(cell(name, "client").textContent!);
    });
    const done = await Promise.allSettled([lists, own, audit]);
    if (stale()) return;
    const failed = done.some((d) => d.status === "rejected");
    for (const d of done) if (d.status === "rejected") console.error(d.reason);
    root.querySelectorAll("[data-trial-rows] .muted").forEach((el) => {
      if (el.textContent === "reading…") el.textContent = "could not be read";
    });
    proof.dataset.tone = failed ? "bad" : "ok";
    proof.innerHTML = failed
      ? "Some values could not be read just now. The call itself was made; its transaction is above."
      : `The client column was decrypted in this browser for ${r.name}. Red seals are values that the reader has no access to on-chain, checked just now.`;
  }

  run.onclick = () => void go(false);
  refuse.onclick = () => void go(true);
  target.onkeydown = (e) => {
    if (e.key === "Enter" && !run.disabled) void go(false);
  };
  root.querySelectorAll<HTMLElement>("[data-trial-sample]").forEach((b) => (b.onclick = () => (target.value = b.dataset.trialSample!)));

  const setState = (s: string, text: string) => {
    state.dataset.state = s;
    state.textContent = text;
  };
  setState("warming", "Waking the agent…");
  const warm = fetch("/veiltab/warm", { cache: "no-store" }).then((r) => r.ok);
  void load().then(
    async (t) => {
      if (!t.available) {
        setState("bad", t.reason !== "not_set_up" ? "Live calls paused" : t.setup === "stopped" ? "Not set up" : "Being set up");
        await fallBack(reason(t.reason) ?? "Live calls are paused right now.");
        return;
      }
      run.disabled = refuse.disabled = false;
      part("live").hidden = false;
      offer("Now make your own payment", "Make your own payment, no wallet");
      if (unfinished.get()) say(finishOffer("Your last demo call is waiting for its result."), "wait");
      setState((await warm.catch(() => false)) ? "ready" : "bad", (await warm.catch(() => false)) ? "Agent ready" : "Agent slow to wake; a call may take longer");
    },
    () => {
      setState("down", "Agent not reachable");
      void fallBack("The agent can't be reached right now.");
    },
  );
}

const viewRow = (id: string, title: string, note: string, cells: [string, string, string, string]) =>
  `<tr><th scope="row">${title}<small>${note}</small></th>${["public", "client", "agent", "auditor"].map((who, i) => `<td data-label="${who[0]!.toUpperCase()}${who.slice(1)}" data-cell="${id}-${who}">${cells[i]}</td>`).join("")}</tr>`;
const sealed = (h?: Hex) => (h ? `<span class="seal" title="On-chain handle ${esc(h)}">${esc(h.slice(0, 10))}…</span>` : `<span class="seal">sealed</span>`);
/** A readable value. With a place in the row order, the marker runs over it when it appears. */
const clear = (text: string, order?: number) => `<span class="clear${order === undefined ? "" : " lift"}"${order ? ` style="--lift-delay:${order * 160}ms"` : ""}>${esc(text)}</span>`;
const units = (v: bigint | string) => {
  const n = BigInt(v);
  return `${n / 1_000_000n}.${(n % 1_000_000n).toString().padStart(6, "0").replace(/0{1,4}$/, "")}`;
};
const txLink = (h: string) => (/^0x[0-9a-f]{64}$/i.test(h) ? `<a class="mono" href="https://testnet.bscscan.com/tx/${h}" target="_blank" rel="noopener">${h.slice(0, 10)}…${h.slice(-4)}</a>` : "");
const when = (ms: number) => new Date(ms).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "UTC" }) + " UTC";
