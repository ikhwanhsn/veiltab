import "./app.css";
import "./auditor.css";
import { ZamaSDK, indexedDBStorage } from "@zama-fhe/sdk";
import { bscTestnet as fheBscTestnet, type FheChain } from "@zama-fhe/sdk/chains";
import { createConfig } from "@zama-fhe/sdk/viem";
import { web } from "@zama-fhe/sdk/web";
import {
  type Address,
  createPublicClient,
  createWalletClient,
  custom,
  type EIP1193Provider,
  formatUnits,
  getAddress,
  type Hex,
  http,
  isAddress,
  keccak256,
  parseAbi,
  toBytes,
  type WalletClient,
  zeroAddress,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { bscTestnet } from "viem/chains";
import live from "../../shared/deployments/bsc-testnet.json";

const RPC = "https://bsc-testnet-rpc.publicnode.com";
const SCAN = "https://testnet.bscscan.com";
const DEFAULT_TAB = getAddress(live.veilTab);
const tabParam = new URLSearchParams(location.search).get("tab") ?? "";
/** `?tab=0x…` points the dashboard at another VeilTab deployment (staging); defaults to the live one. */
const TAB: Address = isAddress(tabParam) ? getAddress(tabParam) : DEFAULT_TAB;
/** Public demo auditor: anyone can derive this key, so anyone can play the auditor on testnet. */
export const DEMO_AUDITOR_PHRASE = "veiltab:demo-auditor:v1";

const tabAbi = parseAbi([
  "function auditor() view returns (address)",
  "function agent() view returns (address)",
  "function MIN_PAYING_CLIENTS() view returns (uint32)",
  "function minPeriod() view returns (uint64)",
  "function periodOpenedAt() view returns (uint64)",
  "function reportCount() view returns (uint256)",
  "struct Report { bytes32 total; bytes32 released; address auditor; uint64 openedAt; uint64 closedAt; }",
  "function reportOf(uint256 period) view returns (Report)",
  "function lifetimeRevenue() view returns (bytes32)",
  "function creditOf(address) view returns (bytes32)",
]);

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: unknown) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const publicClient = createPublicClient({ chain: bscTestnet, transport: http(RPC) });
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const link = (a: Address) => `<a href="${SCAN}/address/${a}" target="_blank" rel="noopener">${a}</a>`;
const shortLink = (a: Address) => `<a href="${SCAN}/address/${a}" target="_blank" rel="noopener" title="${a}">${short(a)}</a>`;
const sealed = (h: Hex) => (BigInt(h) === 0n ? `<span class="muted">none yet</span>` : `<span class="seal" title="${h}">${h.slice(0, 10)}…</span>`);

let me: Address | null = null;
let sdk: ZamaSDK | null = null;
let onChainAuditor: Address = zeroAddress;
let policyLoaded = false;

interface Report {
  total: Hex;
  released: Hex;
  auditor: Address;
  openedAt: bigint;
  closedAt: bigint;
}
const MAX_REPORTS = 12;
/** Newest first, with their on-chain index. */
let reports: { period: bigint; report: Report }[] = [];
/** What this wallet decrypted, by period. */
const opened = new Map<bigint, string>();

type Scope = "wallet" | "revenue" | "denied";
type Tone = "" | "ok" | "bad" | "wait";

/** One message per section, next to the action it is about. Takes HTML: escape anything not written here. */
function say(scope: Scope, html: string, tone: Tone = "") {
  const el = document.querySelector<HTMLElement>(`[data-msg="${scope}"]`)!;
  el.innerHTML = html;
  el.dataset.tone = tone;
  el.hidden = !html;
}
const setStep = (scope: Scope, state: "locked" | "ready" | "busy" | "done" | "error" | "refused") => ($(`step-${scope}`).dataset.state = state);
const kv = (id: string, rows: [string, string][]) => ($(id).innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join(""));
/** Update one auditor cell of the matrix once a check has actually run. */
const cell = (name: string, kind: "clear" | "seal" | "bad", text: string) => {
  const td = document.querySelector<HTMLElement>(`[data-cell="${name}"]`);
  if (!td) return;
  td.classList.add("is-checked");
  td.innerHTML = `<span class="${kind}">${esc(text)}</span>`;
};

function explain(e: unknown): string {
  const err = e as { code?: number; shortMessage?: string; message?: string; cause?: { code?: number } };
  const raw = (err.shortMessage ?? err.message ?? String(e)).split("\n")[0]!;
  if (err.code === 4001 || err.cause?.code === 4001 || /user rejected|user denied|rejected the request/i.test(raw)) return "You rejected the request in your wallet. Nothing was sent.";
  if (/failed to fetch|networkerror|load failed/i.test(raw)) return "A network request failed. Check your connection and try again.";
  return esc(raw);
}

function refreshLocks() {
  const reason = sdk && me ? "" : "Connect a wallet first";
  for (const scope of ["revenue", "denied"] as const) {
    const el = $(`step-${scope}`);
    if (reason) el.dataset.state = "locked";
    else if (el.dataset.state === "locked") el.dataset.state = "ready";
    el.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button, input").forEach((c) => {
      if (!c.classList.contains("is-busy")) c.disabled = Boolean(reason);
    });
    el.querySelector<HTMLElement>(".lock")!.textContent = reason;
  }
}

async function busy(btn: string, scope: Scope, fn: () => Promise<void>) {
  const b = $<HTMLButtonElement>(btn);
  const before = $(`step-${scope}`).dataset.state!;
  b.disabled = true;
  b.classList.add("is-busy");
  b.setAttribute("aria-busy", "true");
  setStep(scope, "busy");
  try {
    await fn();
    if ($(`step-${scope}`).dataset.state === "busy") setStep(scope, before === "done" ? "done" : "ready");
  } catch (e) {
    console.error(e);
    say(scope, explain(e), "bad");
    setStep(scope, "error");
  } finally {
    b.classList.remove("is-busy");
    b.removeAttribute("aria-busy");
    b.disabled = false;
    refreshLocks();
  }
}

const day = (seconds: bigint) => new Date(Number(seconds) * 1000).toISOString().slice(0, 16).replace("T", " ");

function showReports() {
  $("reports").innerHTML = reports.length
    ? reports
        .map(({ period, report }) => {
          const mine = me !== null && getAddress(report.auditor) === me;
          const clear = opened.get(period) ?? `<span class="muted">${!me ? "–" : mine ? "not decrypted" : `granted to ${short(report.auditor)}`}</span>`;
          return `<tr><th scope="row">Period ${period + 1n}<br><span class="muted" title="open since ${day(report.openedAt)}">closed ${day(report.closedAt)}</span></th><td>${sealed(report.total)}</td><td>${clear}</td></tr>`;
        })
        .join("")
    : `<tr><td colspan="3" class="muted">No period has been closed yet, so no auditor has received anything.</td></tr>`;
}

async function loadPolicy() {
  const read = { address: TAB, abi: tabAbi } as const;
  const [auditor, agent, count, openedAt, minPeriod, minClients] = await Promise.all([
    publicClient.readContract({ ...read, functionName: "auditor" }),
    publicClient.readContract({ ...read, functionName: "agent" }),
    publicClient.readContract({ ...read, functionName: "reportCount" }),
    publicClient.readContract({ ...read, functionName: "periodOpenedAt" }),
    publicClient.readContract({ ...read, functionName: "minPeriod" }),
    publicClient.readContract({ ...read, functionName: "MIN_PAYING_CLIENTS" }),
  ]);
  const periods = Array.from({ length: Math.min(Number(count), MAX_REPORTS) }, (_, i) => count - 1n - BigInt(i));
  reports = await Promise.all(
    periods.map(async (period) => ({ period, report: await publicClient.readContract({ ...read, functionName: "reportOf", args: [period] }) })),
  );
  onChainAuditor = getAddress(auditor);
  policyLoaded = true;
  const none = onChainAuditor === zeroAddress;
  kv("policy", [
    ["Contract", shortLink(TAB)],
    ["Agent", shortLink(getAddress(agent))],
    ["Auditor", none ? `<span class="muted">none appointed</span>` : shortLink(onChainAuditor)],
    ["Periods closed", `${count}${Number(count) > MAX_REPORTS ? ` (the last ${MAX_REPORTS} are listed)` : ""}`],
    ["Open period", `since ${day(openedAt)}, can close from ${day(openedAt + minPeriod)}`],
    ["Released only if", `${minClients} different clients paid`],
  ]);
  showReports();
  const tab = $("tab-status");
  tab.innerHTML = `<span class="mono">${short(TAB)}</span>${TAB === DEFAULT_TAB ? " on BSC testnet" : " (from ?tab=, not the live deployment)"}`;
  tab.dataset.state = "ready";
  const aud = $("auditor-status");
  aud.innerHTML = none ? "None appointed yet" : `<span class="mono">${short(onChainAuditor)}</span>`;
  aud.dataset.state = none ? "idle" : "ready";
  const note = $("policy-note");
  note.hidden = !none;
  note.textContent = none
    ? "The agent has not appointed an auditor on this contract yet. Until it does, no period can be closed and there is no report to decrypt. Step 3 works either way."
    : "";
  $("chain-alert").hidden = true;
}

function setup(wc: WalletClient, address: Address, kind: string) {
  me = address;
  const fheChain = { ...fheBscTestnet, network: RPC } as const satisfies FheChain;
  sdk = new ZamaSDK(
    createConfig({
      chains: [fheChain],
      publicClient,
      walletClient: wc,
      storage: indexedDBStorage,
      relayers: { [fheChain.id]: web() },
      runtime: { singleThread: true },
    }),
  );
  const appointed = address === onChainAuditor;
  const role = appointed
    ? `<span class="ok">appointed auditor</span>`
    : `<span class="bad">not the appointed auditor</span> (it can only read reports closed while it was)`;
  kv("wallet", [
    ["Address", link(address)],
    ["Role", role],
  ]);
  const status = $("wallet-status");
  status.textContent = `${short(address)} (${kind})`;
  status.dataset.state = appointed ? "ready" : "idle";
  opened.clear();
  showReports();
  setStep("wallet", "done");
  refreshLocks();
}

$("connect-demo").onclick = () =>
  busy("connect-demo", "wallet", async () => {
    await loadPolicy();
    const acct = privateKeyToAccount(keccak256(toBytes(DEMO_AUDITOR_PHRASE)));
    setup(createWalletClient({ account: acct, chain: bscTestnet, transport: http(RPC) }), acct.address, "demo key");
    say("wallet", `Demo auditor ${short(acct.address)} ready.`, "ok");
  });

$("connect-injected").onclick = () =>
  busy("connect-injected", "wallet", async () => {
    const eth = (window as unknown as { ethereum?: EIP1193Provider }).ethereum;
    if (!eth) {
      say("wallet", "No browser wallet was found. Use the demo auditor key, or install an EVM wallet and reload.", "bad");
      return;
    }
    say("wallet", "Approve the connection in your wallet. If it asks, also approve switching to BSC testnet.", "wait");
    const [a] = await eth.request({ method: "eth_requestAccounts" });
    try {
      await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x61" }] });
    } catch {
      await eth.request({
        method: "wallet_addEthereumChain",
        params: [{ chainId: "0x61", chainName: "BNB Smart Chain Testnet", nativeCurrency: { name: "tBNB", symbol: "tBNB", decimals: 18 }, rpcUrls: [RPC], blockExplorerUrls: [SCAN] }],
      });
    }
    await loadPolicy();
    setup(createWalletClient({ account: getAddress(a!), chain: bscTestnet, transport: custom(eth) }), getAddress(a!), "browser wallet");
    say("wallet", "Wallet connected.", "ok");
  });

const needWallet = () => {
  if (!sdk || !me) throw new Error("Connect the auditor wallet first.");
};

async function decrypt(handle: Hex): Promise<bigint> {
  const out = (await sdk!.decryption.decryptValues([{ encryptedValue: handle, contractAddress: TAB }])) as Record<string, unknown>;
  return BigInt(out[handle] as bigint);
}

$("decrypt-revenue").onclick = () =>
  busy("decrypt-revenue", "revenue", async () => {
    needWallet();
    await loadPolicy();
    const mine = reports.filter(({ report }) => getAddress(report.auditor) === me);
    if (!mine.length) {
      const why = reports.length ? "None of the listed reports was granted to this wallet." : "The agent has not closed a reporting period yet.";
      say("revenue", `${why} There is nothing for this wallet to decrypt.`, "wait");
      return;
    }
    say("revenue", "Signing the decryption permit (EIP-712) and waiting for the Zama KMS. This takes a few seconds.", "wait");
    const handles = mine.flatMap(({ report }) => [report.total, report.released]);
    const clear = (await sdk!.decryption.decryptValues(handles.map((encryptedValue) => ({ encryptedValue, contractAddress: TAB })))) as Record<string, unknown>;
    for (const { period, report } of mine) {
      opened.set(
        period,
        clear[report.released] === true
          ? `<span class="clear">${formatUnits(BigInt(clear[report.total] as bigint), 6)} cUSDC</span>`
          : `<span class="muted">held back: fewer than 3 clients paid</span>`,
      );
    }
    showReports();
    cell("report", "clear", "decrypted ✓");
    say("revenue", `${mine.length === 1 ? "One report" : `${mine.length} reports`} decrypted in this browser, for ${short(me!)} only.`, "ok");
    setStep("revenue", "done");
  });

async function latestClient(): Promise<Address | null> {
  try {
    const res = await fetch("/veiltab/observer");
    const data = (await res.json()) as { events: { args: Record<string, string> }[] };
    const c = data.events.find((e) => e.args.client)?.args.client;
    return c && isAddress(c) ? getAddress(c) : null;
  } catch {
    return null;
  }
}

$("try-client").onclick = () =>
  busy("try-client", "denied", async () => {
    needWallet();
    const raw = $<HTMLInputElement>("client").value.trim();
    const client = raw && isAddress(raw) ? getAddress(raw) : await latestClient();
    if (!client) throw new Error("Enter the address of a client that has opened a tab. The public feed has no recent one to fall back on.");
    $<HTMLInputElement>("client").value = client;
    const handle = await publicClient.readContract({ address: TAB, abi: tabAbi, functionName: "creditOf", args: [client] });
    if (BigInt(handle) === 0n) throw new Error("This address has no tab yet. Try another client.");
    say("denied", "Asking the Zama KMS for both values with this wallet's permit…", "wait");
    const running = await publicClient.readContract({ address: TAB, abi: tabAbi, functionName: "lifetimeRevenue" });
    const results = [await attempt("running", running), await attempt("credit", handle)];
    kv("denied", [
      ["Running revenue", `<span class="seal" title="${running}">${running.slice(0, 18)}…</span>`],
      ["Request", results[0]!.html],
      ["Client", link(client)],
      ["Client's credit", `<span class="seal" title="${handle}">${handle.slice(0, 18)}…</span>`],
      ["Request", results[1]!.html],
    ]);
    if (results.some((r) => r.state === "leaked")) {
      say("denied", "The KMS decrypted a value for this wallet. If it is not the agent or that client, that should not happen: please report it.", "bad");
      setStep("denied", "error");
    } else if (results.some((r) => r.state === "failed")) {
      say("denied", "A request failed before the KMS could answer, so this proves nothing yet. Try again.", "bad");
      setStep("denied", "error");
    } else {
      say("denied", "Both refused, as intended.", "ok");
      setStep("denied", "done");
    }
  });

/** Ask for one handle. A network failure is not a refusal, so the two are told apart. */
async function attempt(name: "running" | "credit", handle: Hex): Promise<{ state: "refused" | "leaked" | "failed"; html: string }> {
  try {
    const v = await decrypt(handle);
    cell(name, "bad", "LEAKED");
    return { state: "leaked", html: `<span class="bad">decrypted ${formatUnits(v, 6)} cUSDC</span>` };
  } catch (e) {
    const reason = esc(((e as Error).message ?? "").split("\n")[0]!.slice(0, 160));
    if (!/not entitled|not authorized|not allowed/i.test(reason)) return { state: "failed", html: `<span class="bad">request failed</span> <span class="muted">${reason}</span>` };
    cell(name, "seal", "refused ✓");
    return { state: "refused", html: `<span class="ok">refused ✓</span> <span class="muted">${reason}</span>` };
  }
}

async function firstLoad() {
  try {
    await loadPolicy();
  } catch (e) {
    console.error(e);
    if (!policyLoaded) {
      $("tab-status").textContent = "Could not be read";
      $("tab-status").dataset.state = "down";
      $("auditor-status").textContent = "Unknown";
      $("auditor-status").dataset.state = "idle";
    }
    $("chain-alert").hidden = false;
  }
}
$("chain-retry").onclick = async () => {
  const b = $<HTMLButtonElement>("chain-retry");
  b.disabled = true;
  b.classList.add("is-busy");
  await firstLoad();
  b.classList.remove("is-busy");
  b.disabled = false;
};
void firstLoad();
