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

const RPC = "https://bsc-testnet-rpc.publicnode.com";
const SCAN = "https://testnet.bscscan.com";
const DEFAULT_TAB: Address = "0x8fae508e2211df38b969afb9809082fd8bb2488e";
const tabParam = new URLSearchParams(location.search).get("tab") ?? "";
/** `?tab=0x…` points the dashboard at another VeilTab deployment (staging); defaults to the live one. */
const TAB: Address = isAddress(tabParam) ? getAddress(tabParam) : DEFAULT_TAB;
/** Public demo auditor: anyone can derive this key, so anyone can play the auditor on testnet. */
export const DEMO_AUDITOR_PHRASE = "veiltab:demo-auditor:v1";

const tabAbi = parseAbi([
  "function auditor() view returns (address)",
  "function agent() view returns (address)",
  "function revenue() view returns (bytes32)",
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

async function loadPolicy() {
  const [auditor, agent, revenue, lifetime] = await Promise.all([
    publicClient.readContract({ address: TAB, abi: tabAbi, functionName: "auditor" }),
    publicClient.readContract({ address: TAB, abi: tabAbi, functionName: "agent" }),
    publicClient.readContract({ address: TAB, abi: tabAbi, functionName: "revenue" }),
    publicClient.readContract({ address: TAB, abi: tabAbi, functionName: "lifetimeRevenue" }),
  ]);
  onChainAuditor = getAddress(auditor);
  policyLoaded = true;
  const none = onChainAuditor === zeroAddress;
  kv("policy", [
    ["Contract", shortLink(TAB)],
    ["Agent", shortLink(getAddress(agent))],
    ["Auditor", none ? `<span class="muted">none appointed</span>` : shortLink(onChainAuditor)],
    ["Shared with auditor", "revenue, lifetime revenue"],
  ]);
  $("pub-revenue").innerHTML = sealed(revenue);
  $("pub-lifetime").innerHTML = sealed(lifetime);
  const tab = $("tab-status");
  tab.innerHTML = `<span class="mono">${short(TAB)}</span>${TAB === DEFAULT_TAB ? " on BSC testnet" : " (from ?tab=, not the live deployment)"}`;
  tab.dataset.state = "ready";
  const aud = $("auditor-status");
  aud.innerHTML = none ? "None appointed yet" : `<span class="mono">${short(onChainAuditor)}</span>`;
  aud.dataset.state = none ? "idle" : "ready";
  const note = $("policy-note");
  note.hidden = !none;
  note.textContent = none
    ? "The agent has not appointed an auditor on this contract yet. Until it does, the KMS refuses to decrypt revenue for every wallet, including the demo key. Step 3 works either way."
    : "";
  $("chain-alert").hidden = true;
  return { revenue, lifetime };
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
    : `<span class="bad">not the appointed auditor</span> (the KMS will refuse revenue too)`;
  kv("wallet", [
    ["Address", link(address)],
    ["Role", role],
  ]);
  const status = $("wallet-status");
  status.textContent = `${short(address)} (${kind})`;
  status.dataset.state = appointed ? "ready" : "idle";
  $("prv-revenue").innerHTML = $("prv-lifetime").innerHTML = `<span class="muted">not decrypted</span>`;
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
    const { revenue, lifetime } = await loadPolicy();
    say("revenue", "Signing the decryption permit (EIP-712) and waiting for the Zama KMS. This takes a few seconds.", "wait");
    const fmt = async (h: Hex) => (BigInt(h) === 0n ? "0 cUSDC" : `${formatUnits(await decrypt(h), 6)} cUSDC`);
    let r: string, l: string;
    try {
      [r, l] = [await fmt(revenue), await fmt(lifetime)];
    } catch (e) {
      const appointed = onChainAuditor !== zeroAddress;
      const why = appointed
        ? `this wallet is not the appointed auditor (${short(onChainAuditor)})`
        : "the agent has not appointed an auditor yet";
      const detail = esc(((e as Error).message ?? "").split("\n")[0]!.slice(0, 160));
      $("prv-revenue").innerHTML = $("prv-lifetime").innerHTML = `<span class="bad">refused</span>`;
      cell("revenue", "seal", "refused");
      cell("lifetime", "seal", "refused");
      say("revenue", `<b>Refused by the KMS:</b> ${why}.${detail ? ` <span class="muted">${detail}</span>` : ""}`, "bad");
      setStep("revenue", "refused");
      return;
    }
    $("prv-revenue").innerHTML = `<span class="clear">${r}</span>`;
    $("prv-lifetime").innerHTML = `<span class="clear">${l}</span>`;
    cell("revenue", "clear", "decrypted ✓");
    cell("lifetime", "clear", "decrypted ✓");
    say("revenue", `Revenue decrypted in this browser, for the auditor ${short(me!)} only.`, "ok");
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
    say("denied", "Asking the Zama KMS for the client's credit with the auditor's permit…", "wait");
    let outcome: string;
    let leaked = false;
    try {
      const v = await decrypt(handle);
      leaked = true;
      outcome = `<span class="bad">decrypted ${formatUnits(v, 6)} cUSDC: the ACL was not enforced</span>`;
      cell("credit", "bad", "LEAKED");
    } catch (e) {
      const reason = ((e as Error).message ?? "").split("\n")[0]!.slice(0, 160);
      outcome = `<span class="ok">refused ✓</span> <span class="muted">${esc(reason)}</span>`;
      cell("credit", "seal", "refused ✓");
    }
    kv("denied", [
      ["Client", link(client)],
      ["Credit handle", `<span class="seal" title="${handle}">${handle.slice(0, 18)}…</span>`],
      ["Auditor's request", outcome],
    ]);
    if (leaked) {
      say("denied", "The KMS decrypted a client's credit for this wallet. That should not happen: please report it.", "bad");
      setStep("denied", "error");
    } else {
      say("denied", "Refused, as intended: this wallet cannot read a client's tab.", "ok");
      setStep("denied", "done");
    }
  });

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
