import "./app.css";
import "./auditor.css";
import "./console.css";
import { checkEndpoint, NO_IDENTITY, registryAbi, veilTabAbi } from "@veiltab/seller/registry";
import { type Address, BaseError, ContractFunctionRevertedError, formatEther, formatUnits, getAddress, type Hex, isAddress, isAddressEqual, parseEther, parseEventLogs, zeroAddress } from "viem";
import live from "../../shared/deployments/bsc-testnet.json";
import registryRecord from "../../shared/deployments/bsc-testnet-registry.json";
import { type Clear, decrypt, findClients, read } from "./seller/tabdata";
import { $, addressLink, day, esc, kv, sealed, short, txLink } from "./seller/ui";
import { connectBrowserWallet, connectTestKey, hasBrowserWallet, publicClient, type Session, testKey } from "./seller/wallet";
import { FAUCET, walletProblem } from "./wallet";

const REGISTRY = getAddress(registryRecord.registry);
const CUSDC = getAddress(live.token);
const LISTING_TTL_DAYS = 90;
const MAX_REPORTS = 12;

type Scope = "wallet" | "tab" | "serve" | "list" | "audit" | "payout" | "books";
type Tone = "" | "ok" | "bad" | "wait";

interface Report {
  total: Hex;
  released: Hex;
  auditor: Address;
  openedAt: bigint;
  closedAt: bigint;
}
interface TabState {
  auditor: Address;
  openedAt: bigint;
  minPeriod: bigint;
  minClients: number;
  revenue: Hex;
  lifetime: Hex;
  payers: Hex;
  reports: { period: bigint; report: Report }[];
  listing: { name: string; endpoint: string; agentId: bigint; expiresAt: bigint } | null;
}
interface ClientRow {
  client: Address;
  calls: bigint;
  spent: Hex;
  lastOk: Hex;
}

let me: Session | null = null;
let tab: Address | null = null;
let state: TabState | null = null;
let clients: ClientRow[] = [];
/** What this wallet decrypted, by handle. A new charge writes new handles, so old values never show as current. */
let clear = new Map<Hex, Clear>();
/** Raised on every change of wallet or tab, so that answers for the previous one are dropped. */
let generation = 0;

/** While true, the marker runs over each opened value, one after the other. Later renders show the values without motion. */
let lifting = false;
let lifted = 0;
const open = (text: string) => `<span class="clear${lifting ? " lift" : ""}"${lifting ? ` style="--lift-delay:${lifted++ * 160}ms"` : ""}>${text}</span>`;
const cusdc = (v: Clear) => open(`${formatUnits(BigInt(v ?? 0n), 6)} cUSDC`);
const amount = (h: Hex) => (BigInt(h) === 0n ? `<span class="muted">0</span>` : clear.has(h) ? cusdc(clear.get(h)) : `<span class="seal">sealed</span>`);

/** One message per section, next to the action it is about. Takes HTML: escape anything not written here. */
function say(scope: Scope, html: string, tone: Tone = "") {
  const el = document.querySelector<HTMLElement>(`[data-msg="${scope}"]`)!;
  el.innerHTML = html;
  el.dataset.tone = tone;
  el.hidden = !html;
}

const REVERTS: Record<string, string> = {
  NotTheAgent: "This wallet is not the agent of that tab, so it cannot list it.",
  NotAgent: "This wallet is not the agent of this tab.",
  WrongToken: "That tab uses another token. The directory lists cUSDC tabs only.",
  InvalidName: "Use 1 to 48 plain Latin characters for the name, without spaces at either end.",
  InvalidEndpoint: "The endpoint must start with https:// and have at most 200 characters and no spaces.",
  IdentityNotHeld: "This wallet neither owns nor operates that ERC-8004 id.",
  NotListed: "This tab is not listed.",
  NoAuditor: "Appoint an auditor first.",
  PayoutToAuditor: "Revenue cannot be paid to the auditor: the receiver can read the amount.",
};

/** Turn a wallet, contract or network error into one sentence a person can act on. */
function explain(e: unknown): string {
  const err = e as { code?: number; shortMessage?: string; message?: string };
  if (e instanceof BaseError) {
    const revert = e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
    const known = REVERTS[revert?.data?.errorName ?? ""];
    if (known) return known;
  }
  const raw = (err.shortMessage ?? err.message ?? String(e)).split("\n")[0]!;
  const known = walletProblem(e, me && esc(me.address), "0.005");
  if (known) return known;
  return esc(raw);
}

const lockReason = (scope: Scope) => (scope === "wallet" ? "" : !me ? "Connect the agent wallet first" : scope !== "tab" && !tab ? "Choose or create a tab first" : "");

function refreshLocks() {
  for (const scope of ["tab", "serve", "list", "audit", "payout", "books"] as const) {
    const el = $(`step-${scope}`);
    const reason = lockReason(scope);
    if (reason) el.dataset.state = "locked";
    else if (el.dataset.state === "locked") el.dataset.state = "ready";
    el.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>("button, input, select").forEach((c) => {
      if (!c.classList.contains("is-busy")) c.disabled = Boolean(reason);
    });
    el.querySelector<HTMLElement>(".lock")!.textContent = reason;
  }
  if (!tab || !state) return;
  $<HTMLButtonElement>("renew").disabled = $<HTMLButtonElement>("unlist").disabled = !state.listing;
  const closableAt = Number(state.openedAt + state.minPeriod);
  $<HTMLButtonElement>("close-period").disabled = state.auditor === zeroAddress || Date.now() / 1000 < closableAt;
}

async function busy(id: string, scope: Scope, fn: () => Promise<void>) {
  const b = $<HTMLButtonElement>(id);
  const step = $(`step-${scope}`);
  b.disabled = true;
  b.classList.add("is-busy");
  b.setAttribute("aria-busy", "true");
  step.dataset.state = "busy";
  try {
    await fn();
    if (step.dataset.state === "busy") step.dataset.state = "done";
  } catch (e) {
    console.error(e);
    say(scope, explain(e), "bad");
    step.dataset.state = "error";
  } finally {
    b.classList.remove("is-busy");
    b.removeAttribute("aria-busy");
    b.disabled = false;
    refreshLocks();
  }
}

const wallet = () => {
  if (!me) throw new Error("Connect the agent wallet first.");
  return me;
};
const chosen = () => {
  if (!tab || !state) throw new Error("Choose or create a tab first.");
  return { tab, state };
};
const field = (id: string) => $<HTMLInputElement>(id).value.trim();
const addressField = (id: string, what: string): Address => {
  const v = field(id);
  if (!isAddress(v)) throw new Error(`Enter ${what} as a full 0x address.`);
  return getAddress(v);
};

// ---------- 1. wallet ----------

async function start(session: Session) {
  generation++;
  me = session;
  tab = null;
  state = null;
  clients = [];
  clear = new Map();
  render();
  $("wallet-status").textContent = `${short(session.address)} (${session.kind})`;
  $("wallet-status").dataset.state = "ready";
  $("copy-key").hidden = session.kind !== "test key";
  await showGas();
  await loadTabs();
}

async function showGas() {
  const { address } = wallet();
  const gas = await publicClient.getBalance({ address });
  $("wallet").innerHTML = kv([
    ["Address", `<span class="mono">${address}</span>`],
    ["Gas", `${formatEther(gas)} tBNB`],
  ]);
  if (gas < parseEther("0.0005")) say("wallet", `This wallet needs tBNB for gas: about 0.005 for a tab and 40 charges. Get it from the ${FAUCET}, then reload the balance.`, "wait");
  else say("wallet", "Wallet connected.", "ok");
  $("wallet-refresh").hidden = false;
}

function end(why: string) {
  generation++;
  me = null;
  tab = null;
  state = null;
  clients = [];
  clear = new Map();
  $("wallet").innerHTML = "";
  $("wallet-refresh").hidden = $("copy-key").hidden = true;
  $("wallet-status").textContent = "Not connected";
  $("wallet-status").dataset.state = "idle";
  $("step-wallet").dataset.state = "ready";
  $("tabs").innerHTML = "";
  $("tabs-field").hidden = true;
  say("wallet", why, "wait");
  render();
}

$("connect-injected").onclick = () =>
  busy("connect-injected", "wallet", async () => {
    say("wallet", "Your wallet asks for up to two approvals: BSC testnet first, then your account.", "wait");
    let mine: Session | null = null;
    mine = await connectBrowserWallet(() => {
      if (me === mine) end("Your wallet changed its account or network. Connect again to continue.");
    });
    await start(mine);
  });
$("connect-test").onclick = () => busy("connect-test", "wallet", () => start(connectTestKey()));
$("wallet-refresh").onclick = () => busy("wallet-refresh", "wallet", showGas);
$("copy-key").onclick = () =>
  busy("copy-key", "wallet", async () => {
    await navigator.clipboard.writeText(testKey()!);
    say("wallet", "Test key copied. Put it in SELLER_PRIVATE_KEY on your server. Anyone who has it controls this tab, so never use it for real funds.", "wait");
  });

// ---------- 2. tab ----------

async function loadTabs(select?: Address) {
  const { address } = wallet();
  const mine = await publicClient.readContract({ address: REGISTRY, abi: registryAbi, functionName: "tabsOf", args: [address] });
  const all = select && !mine.includes(select) ? [...mine, select] : [...mine];
  $("tabs-field").hidden = all.length === 0;
  $("tabs").innerHTML = all.map((t) => `<option value="${t}">${t}</option>`).join("");
  const pick = select ?? all.at(-1);
  if (!pick) return say("tab", "This wallet has no tab yet. Create one below.");
  $<HTMLSelectElement>("tabs").value = pick;
  await openTab(pick);
}

async function openTab(address: Address) {
  generation++;
  tab = address;
  state = null;
  clients = [];
  clear = new Map();
  for (const s of ["list", "audit", "payout", "books", "serve"] as const) say(s, "");
  for (const id of ["list-name", "list-endpoint", "list-id"]) $<HTMLInputElement>(id).value = "";
  await loadState();
  $("step-tab").dataset.state = "done";
  say("tab", `Tab ${addressLink(address)} is open. Everything on this page refers to it.`, "ok");
  void loadClients();
}

/** Reads the tab again after a transaction. That can fail while the transaction is done, so it must not look like a failure of it. */
async function reload(): Promise<string> {
  try {
    await loadState();
    return "";
  } catch (e) {
    console.error(e);
    return " The transaction is done, but this page could not read the new state yet. Press Refresh in your books.";
  }
}

async function loadState() {
  const at = tab!;
  const run = generation;
  const [auditor, openedAt, minPeriod, minClients, revenue, lifetime, payers, count] = await Promise.all([
    read<Address>(at, "auditor"),
    read<bigint>(at, "periodOpenedAt"),
    read<bigint>(at, "minPeriod"),
    read<number>(at, "MIN_PAYING_CLIENTS"),
    read<Hex>(at, "revenue"),
    read<Hex>(at, "lifetimeRevenue"),
    read<Hex>(at, "periodPayers"),
    read<bigint>(at, "reportCount"),
  ]);
  const periods = Array.from({ length: Math.min(Number(count), MAX_REPORTS) }, (_, i) => count - 1n - BigInt(i));
  const [reports, listing] = await Promise.all([
    Promise.all(periods.map(async (period) => ({ period, report: await read<Report>(at, "reportOf", [period]) }))),
    publicClient.readContract({ address: REGISTRY, abi: registryAbi, functionName: "listingOf", args: [at] }).then(
      (v) => v.listing,
      (e) => {
        const revert = e instanceof BaseError && (e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null);
        if (revert && revert.data?.errorName === "NotListed") return null;
        throw e;
      },
    ),
  ]);
  if (run !== generation) return;
  state = { auditor, openedAt, minPeriod, minClients, revenue, lifetime, payers, reports, listing };
  if (listing) {
    $<HTMLInputElement>("list-name").value = listing.name;
    $<HTMLInputElement>("list-endpoint").value = listing.endpoint;
    $<HTMLInputElement>("list-id").value = listing.agentId === NO_IDENTITY ? "" : String(listing.agentId);
  }
  render();
}

$("tabs").onchange = () => busy("create-tab", "tab", () => openTab(getAddress($<HTMLSelectElement>("tabs").value)));

$("create-tab").onclick = () =>
  busy("create-tab", "tab", async () => {
    const w = wallet();
    say("tab", "Creating your tab. This is one transaction.", "wait");
    const period = BigInt(document.querySelector<HTMLInputElement>('input[name="period"]:checked')!.value);
    const hash = await w.send(REGISTRY, registryAbi, "createTab", [period]);
    const { logs } = await publicClient.waitForTransactionReceipt({ hash });
    const [created] = parseEventLogs({ abi: registryAbi, logs, eventName: "TabCreated" });
    const at = created!.args.tab;
    // The node that answers next may not have the new contract yet.
    for (let i = 1; ; i++) {
      try {
        await loadTabs(at);
        break;
      } catch (e) {
        if (i === 5) throw new Error(`Your tab ${at} was created, but this page could not read it yet. Do not create another: reload the page.`, { cause: e });
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
    say("tab", `Tab created: ${txLink(hash)}. Next, start your server with it.`, "ok");
  });

$("use-tab").onclick = () =>
  busy("use-tab", "tab", async () => {
    const address = addressField("other-tab", "the tab contract");
    const agent = await read<Address>(address, "agent").catch(() => null);
    if (!agent) throw new Error("There is no VeilTab contract at that address on BSC testnet.");
    if (!isAddressEqual(agent, wallet().address)) throw new Error(`The agent of that tab is ${short(agent)}, not this wallet.`);
    await loadTabs(address);
  });

// ---------- 3. server ----------

$("check-endpoint").onclick = () =>
  busy("check-endpoint", "serve", async () => {
    const endpoint = field("serve-endpoint");
    if (!/^https?:\/\/\S+$/.test(endpoint)) throw new Error("Enter the full URL of your server.");
    say("serve", "Asking your server which tab it serves…", "wait");
    const check = await checkEndpoint({ endpoint, tab: chosen().tab, agent: wallet().address });
    if (check.state !== "confirmed") throw new Error(check.state === "mismatch" ? `Your server answers, but ${check.reason}.` : `No usable answer: ${check.reason}.`);
    if (endpoint.startsWith("https://") && !state!.listing) $<HTMLInputElement>("list-endpoint").value = endpoint;
    say("serve", "Your server answers for this tab and this agent. Buyers can call it.", "ok");
  });

// ---------- 4. listing ----------

$("list").onclick = () =>
  busy("list", "list", async () => {
    const { tab: at } = chosen();
    const [name, endpoint, id] = [field("list-name"), field("list-endpoint"), field("list-id")];
    if (id && !/^\d+$/.test(id)) throw new Error("An ERC-8004 id is a whole number.");
    say("list", "Checking your endpoint, then sending one transaction.", "wait");
    const check = endpoint.startsWith("https://") ? await checkEndpoint({ endpoint, tab: at, agent: wallet().address }) : null;
    const hash = await wallet().send(REGISTRY, registryAbi, "list", [at, name, endpoint, id ? BigInt(id) : NO_IDENTITY]);
    const note = await reload();
    const warning = check?.state === "confirmed" ? "" : ` The directory will show it as unconfirmed, because ${esc(check?.reason ?? "the endpoint was not checked")}.`;
    say("list", `Listed for ${LISTING_TTL_DAYS} days: ${txLink(hash)}. <a href="./agents.html">See the directory</a>.${warning}${note}`, warning ? "wait" : "ok");
  });
for (const [id, action, done] of [
  ["renew", "renew", "Listing renewed"],
  ["unlist", "unlist", "Listing removed. The tab itself keeps working"],
] as const)
  $(id).onclick = () =>
    busy(id, "list", async () => {
      const hash = await wallet().send(REGISTRY, registryAbi, action, [chosen().tab]);
      const note = await reload();
      say("list", `${done}: ${txLink(hash)}.${note}`, "ok");
    });

// ---------- 5. auditor and reports ----------

$("set-auditor").onclick = () =>
  busy("set-auditor", "audit", async () => {
    const auditor = addressField("auditor", "the auditor");
    if (isAddressEqual(auditor, wallet().address)) throw new Error("The agent can already read everything an auditor gets. Enter another address.");
    const hash = await wallet().send(chosen().tab, veilTabAbi, "setAuditor", [auditor]);
    const note = await reload();
    say("audit", `Auditor appointed: ${txLink(hash)}. It gets the total of each period you close from now on, and nothing before.${note}`, "ok");
  });

$("close-period").onclick = () =>
  busy("close-period", "audit", async () => {
    const { tab: at, state: s } = chosen();
    say("audit", "Counting the clients that paid in this period…", "wait");
    const payers = await read<Hex>(at, "periodPayers");
    const paid = Number((await decrypt(wallet().sdk, at, [payers])).get(payers) ?? 0n);
    if (paid < s.minClients) {
      throw new Error(`${paid} of ${s.minClients} clients have paid in this period. Closing it now would report zero, so it stays open. Nothing was sent.`);
    }
    const hash = await wallet().send(at, veilTabAbi, "closePeriod", []);
    const note = await reload();
    say("audit", `Period closed: ${txLink(hash)}. The auditor can now decrypt its total.${note}`, "ok");
  });

// ---------- 6. payout ----------

$("withdraw").onclick = () =>
  busy("withdraw", "payout", async () => {
    const to = field("payout-to") ? addressField("payout-to", "the receiver") : wallet().address;
    if ([chosen().tab, REGISTRY, CUSDC].some((contract) => isAddressEqual(contract, to))) throw new Error("That is a VeilTab or cUSDC contract. Revenue sent there could never be taken out again. Enter a wallet.");
    const hash = await wallet().send(chosen().tab, veilTabAbi, "withdrawRevenue", [to]);
    const note = await reload();
    say("payout", `Paid out to ${addressLink(to)}: ${txLink(hash)}. Only you and the receiver can read the amount.${note}`, "ok");
  });

// ---------- books ----------

async function loadClients() {
  const at = tab!;
  const run = generation;
  const note = $("clients-note");
  try {
    note.textContent = "Searching…";
    const found = await findClients(at, (p) => {
      if (run === generation) note.textContent = `Searching ${p}%`;
    });
    const rows = await Promise.all(
      found.map(async (client) => ({
        client,
        calls: await read<bigint>(at, "chargeCount", [client]),
        spent: await read<Hex>(at, "spentOf", [client]),
        lastOk: await read<Hex>(at, "lastChargeOk", [client]),
      })),
    );
    if (run !== generation) return;
    clients = rows.sort((a, b) => Number(b.calls - a.calls));
    note.textContent = clients.length ? "" : "No client has opened a tab yet.";
  } catch (e) {
    if (run !== generation) return;
    console.error(e);
    note.textContent = "Not all found. Press Refresh.";
  }
  render();
}

$("refresh").onclick = () =>
  busy("refresh", "books", async () => {
    await loadState();
    await loadClients();
  });

$("decrypt").onclick = () =>
  busy("decrypt", "books", async () => {
    const at = chosen().tab;
    const run = generation;
    say("books", "Reading the latest values, then waiting for your signature and the Zama KMS. This takes a few seconds.", "wait");
    await loadState();
    await loadClients();
    const s = chosen().state;
    const values = await decrypt(wallet().sdk, at, [s.revenue, s.lifetime, s.payers, ...clients.flatMap((c) => [c.spent, c.lastOk]), ...s.reports.flatMap(({ report }) => [report.total, report.released])]);
    if (run !== generation) return;
    clear = values;
    lifting = true;
    lifted = 0;
    render();
    lifting = false;
    say("books", "Decrypted in this browser only.", "ok");
  });

function render() {
  refreshLocks();
  $("tab-status").innerHTML = tab ? `<span class="mono">${short(tab)}</span>` : "None chosen";
  $("tab-status").dataset.state = tab ? "ready" : "idle";
  $("books-owner").innerHTML = tab ? `Tab ${addressLink(tab)}` : "Choose a tab to load them.";
  const dash = `<span class="muted">–</span>`;
  const put = (id: string, html: string) => ($(id).innerHTML = html);
  $("env-tab").textContent = tab ?? "0xYourTab";
  if (!state) {
    for (const id of ["pub-revenue", "prv-revenue", "pub-lifetime", "prv-lifetime", "pub-payers", "prv-payers", "pub-calls"]) put(id, dash);
    put("clients", `<tr><td colspan="4" class="muted">${tab ? "Loading…" : "No tab chosen."}</td></tr>`);
    put("reports", `<tr><td colspan="4" class="muted">${tab ? "Loading…" : "No tab chosen."}</td></tr>`);
    put("policy", "");
    put("listing", "");
    return;
  }
  const s = state;
  put("pub-revenue", sealed(s.revenue));
  put("prv-revenue", amount(s.revenue));
  put("pub-lifetime", sealed(s.lifetime));
  put("prv-lifetime", amount(s.lifetime));
  put("pub-payers", sealed(s.payers));
  put("prv-payers", clear.has(s.payers) ? open(`${clear.get(s.payers)} of ${s.minClients}`) : `<span class="seal">sealed</span>`);
  put("pub-calls", String(clients.reduce((n, c) => n + c.calls, 0n)));
  put(
    "clients",
    clients
      .map(
        (c) => `<tr><td>${addressLink(c.client)}</td><td class="num mono">${c.calls}</td><td>${c.calls === 0n ? `<span class="muted">nothing yet</span>` : clear.has(c.spent) ? cusdc(clear.get(c.spent)) : sealed(c.spent)}</td>
        <td>${c.calls === 0n ? dash : clear.has(c.lastOk) ? (clear.get(c.lastOk) ? `<span class="ok">covered</span>` : `<span class="bad">refused</span>`) : sealed(c.lastOk)}</td></tr>`,
      )
      .join("") || `<tr><td colspan="4" class="muted">No clients to show.</td></tr>`,
  );
  put(
    "reports",
    s.reports
      .map(({ period, report }) => {
        const total = !clear.has(report.released) ? sealed(report.total) : clear.get(report.released) ? cusdc(clear.get(report.total)) : `<span class="muted">held back: fewer than ${s.minClients} clients paid</span>`;
        return `<tr><td class="mono">${period + 1n}</td><td>${day(report.openedAt)} to ${day(report.closedAt)}</td><td>${addressLink(report.auditor)}</td><td>${total}</td></tr>`;
      })
      .join("") || `<tr><td colspan="4" class="muted">No period has been closed yet.</td></tr>`,
  );
  put(
    "policy",
    kv([
      ["Auditor", s.auditor === zeroAddress ? `<span class="muted">none appointed</span>` : addressLink(s.auditor)],
      ["Open period", `since ${day(s.openedAt)}`],
      ["Can close from", day(s.openedAt + s.minPeriod)],
    ]),
  );
  put(
    "listing",
    s.listing
      ? kv([
          ["Listed as", esc(s.listing.name)],
          [Number(s.listing.expiresAt) * 1000 < Date.now() ? "Expired" : "Until", day(s.listing.expiresAt)],
        ])
      : kv([["Status", `<span class="muted">not listed</span>`]]),
  );
  $("list").textContent = s.listing ? "Update listing" : "List this tab";
}

if (!hasBrowserWallet()) say("wallet", "No browser wallet detected. A test key works for everything on this page.");
render();
