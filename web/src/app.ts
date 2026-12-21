import "./app.css";
import { ZamaSDK, indexedDBStorage } from "@zama-fhe/sdk";
import { bscTestnet as fheBscTestnet, type FheChain } from "@zama-fhe/sdk/chains";
import { createConfig } from "@zama-fhe/sdk/viem";
import { web } from "@zama-fhe/sdk/web";
import {
  type Account,
  type Address,
  createPublicClient,
  createWalletClient,
  custom,
  type EIP1193Provider,
  formatEther,
  formatUnits,
  getAddress,
  type Hex,
  http,
  isAddress,
  parseAbi,
  parseUnits,
  type WalletClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { bscTestnet } from "viem/chains";

const RPC = "https://bsc-testnet-rpc.publicnode.com";
const USDC: Address = "0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC";
const CUSDC: Address = "0xbD875FBC6048461f703691793049Da082CeF9e78";

const tabAbi = parseAbi([
  "function deposit(bytes32 encAmount, bytes inputProof) returns (bytes32)",
  "function closeTab() returns (bytes32)",
  "function creditOf(address) view returns (bytes32)",
  "function spentOf(address) view returns (bytes32)",
  "function lastChargeOk(address) view returns (bytes32)",
  "function chargeCount(address) view returns (uint256)",
]);
const usdcAbi = parseAbi(["function mint(address to, uint256 amount)", "function balanceOf(address) view returns (uint256)"]);
const cTokenAbi = parseAbi(["function setOperator(address operator, uint48 until)", "function isOperator(address holder, address spender) view returns (bool)"]);

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const publicClient = createPublicClient({ chain: bscTestnet, transport: http(RPC) });

let info: { tab: Address; agent: Address } | null = null;
let account: Account | Address | null = null;
let walletClient: WalletClient | null = null;
let sdk: ZamaSDK | null = null;

let toastTimer = 0;
function log(msg: string, cls = "") {
  const t = $("log");
  t.innerHTML = `<span class="${cls}">${msg}</span>`;
  t.classList.add("is-on");
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => t.classList.remove("is-on"), cls === "bad" ? 9000 : 6000);
}

function progress(step: "wallet" | "fund" | "call" | "decrypt") {
  document.querySelector(`[data-progress="${step}"]`)?.classList.add("is-done");
}

function kv(id: string, rows: [string, string][]) {
  $(id).innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("");
}

const addr = () => (typeof account === "string" ? account : account!.address) as Address;
const tx = (h: Hex) => `<a href="https://testnet.bscscan.com/tx/${h}" target="_blank">${h.slice(0, 10)}…</a>`;

async function busy<T>(btn: string, fn: () => Promise<T>): Promise<T | undefined> {
  const b = $<HTMLButtonElement>(btn);
  b.disabled = true;
  b.classList.add("is-busy");
  try {
    return await fn();
  } catch (e) {
    console.error(e);
    log((e as Error).message?.split("\n")[0] ?? String(e), "bad");
  } finally {
    b.disabled = false;
    b.classList.remove("is-busy");
  }
}

function needWallet() {
  if (!walletClient || !sdk || !account) throw new Error("connect a wallet first");
  if (!info) throw new Error("agent info not loaded");
}

function setup(wc: WalletClient, acct: Account | Address) {
  walletClient = wc;
  account = acct;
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
  progress("wallet");
  void showWallet();
}

async function showWallet() {
  const a = addr();
  const [bnb, usdc] = await Promise.all([
    publicClient.getBalance({ address: a }),
    publicClient.readContract({ address: USDC, abi: usdcAbi, functionName: "balanceOf", args: [a] }),
  ]);
  kv("wallet", [
    ["address", `<a href="https://testnet.bscscan.com/address/${a}" target="_blank">${a}</a>`],
    ["tBNB", formatEther(bnb)],
    ["public USDCMock", formatUnits(usdc, 6)],
    ["tab", info ? info.tab : "…"],
  ]);
  await showPublic();
}

async function send(address: Address, abi: readonly unknown[], functionName: string, args: unknown[]): Promise<Hex> {
  const hash = await walletClient!.writeContract({
    address,
    abi: abi as never,
    functionName: functionName as never,
    args: args as never,
    account: account as never,
    chain: bscTestnet,
  });
  const r = await publicClient.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`${functionName} reverted`);
  return hash;
}

$("connect-injected").onclick = () =>
  busy("connect-injected", async () => {
    const eth = (window as unknown as { ethereum?: EIP1193Provider }).ethereum;
    if (!eth) throw new Error("no injected wallet found; use the burner key");
    const [a] = await eth.request({ method: "eth_requestAccounts" });
    try {
      await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x61" }] });
    } catch {
      await eth.request({
        method: "wallet_addEthereumChain",
        params: [{ chainId: "0x61", chainName: "BNB Smart Chain Testnet", nativeCurrency: { name: "tBNB", symbol: "tBNB", decimals: 18 }, rpcUrls: [RPC], blockExplorerUrls: ["https://testnet.bscscan.com"] }],
      });
    }
    setup(createWalletClient({ account: getAddress(a!), chain: bscTestnet, transport: custom(eth) }), getAddress(a!));
    log("wallet connected", "ok");
  });

$("connect-burner").onclick = () =>
  busy("connect-burner", async () => {
    let key = localStorage.getItem("veiltab-burner") as Hex | null;
    if (!key) {
      key = generatePrivateKey();
      localStorage.setItem("veiltab-burner", key);
    }
    const acct = privateKeyToAccount(key);
    setup(createWalletClient({ account: acct, chain: bscTestnet, transport: http(RPC) }), acct);
    log(`burner ${acct.address} ready; send it ~0.005 tBNB for gas`, "ok");
  });

$("fund").onclick = () =>
  busy("fund", async () => {
    needWallet();
    const units = parseUnits($<HTMLInputElement>("amount").value || "1", 6);
    log("1/4 minting test USDC…");
    await send(USDC, usdcAbi, "mint", [addr(), units]);
    log("2/4 shielding into cUSDC (ERC-7984)…");
    await sdk!.createWrappedToken(CUSDC).shield(units);
    const isOp = await publicClient.readContract({ address: CUSDC, abi: cTokenAbi, functionName: "isOperator", args: [addr(), info!.tab] });
    if (!isOp) {
      log("3/4 letting the tab pull cUSDC…");
      await send(CUSDC, cTokenAbi, "setOperator", [info!.tab, Math.floor(Date.now() / 1000) + 30 * 86400]);
    }
    log("4/4 encrypting the amount in your browser and depositing…");
    const { encryptedValues, inputProof } = await sdk!.encrypt({
      values: [{ value: units, type: "euint64" }],
      contractAddress: info!.tab,
      userAddress: addr(),
    });
    const h = await send(info!.tab, tabAbi, "deposit", [encryptedValues[0], inputProof]);
    log(`tab funded with an encrypted deposit: ${tx(h)}`, "ok");
    progress("fund");
    await showWallet();
    void loadEvents();
  });

type Stage = "signing" | "encrypting" | "charging" | "decrypting" | "serving";
const STAGES: Stage[] = ["signing", "encrypting", "charging", "decrypting", "serving"];

/** Drives the five-step tracker from the agent's streamed stage lines; each step shows its own duration. */
function stageTracker() {
  const list = $("stages");
  list.hidden = false;
  const items = new Map(STAGES.map((s) => [s, list.querySelector<HTMLElement>(`[data-stage="${s}"]`)!]));
  for (const li of items.values()) {
    li.classList.remove("is-active", "is-done", "is-failed");
    li.querySelector("time")!.textContent = "";
  }
  let current: Stage | null = null;
  let since = performance.now();
  const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
  const tick = window.setInterval(() => {
    if (current) items.get(current)!.querySelector("time")!.textContent = secs(performance.now() - since);
  }, 100);
  const close = (cls: "is-done" | "is-failed") => {
    if (!current) return;
    const li = items.get(current)!;
    li.classList.remove("is-active");
    li.classList.add(cls);
    li.querySelector("time")!.textContent = secs(performance.now() - since);
  };
  return {
    enter(stage: Stage, note?: string) {
      if (stage === current) return;
      close("is-done");
      current = stage;
      since = performance.now();
      const li = items.get(stage)!;
      li.classList.add("is-active");
      if (note) li.title = note;
    },
    finish(ok: boolean) {
      close(ok ? "is-done" : "is-failed");
      current = null;
      clearInterval(tick);
    },
  };
}

/** POST /veiltab/call asking for NDJSON stage lines; falls back to a plain JSON body (errors, older agents). */
async function paidCall(payload: object, onStage: (stage: Stage, line: Record<string, unknown>) => void) {
  const res = await fetch("/veiltab/call", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/x-ndjson" },
    body: JSON.stringify(payload),
  });
  if (!res.headers.get("content-type")?.includes("ndjson") || !res.body) {
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (value) buf += value;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = JSON.parse(buf.slice(0, nl)) as Record<string, any>;
      buf = buf.slice(nl + 1);
      if (line.stage === "done") return { status: line.status as number, body: line.body as Record<string, any> };
      onStage(line.stage as Stage, line);
    }
    if (done) throw new Error("agent closed the stream before the call finished; retry (requests are idempotent)");
  }
}

$("call").onclick = () =>
  busy("call", async () => {
    needWallet();
    const raw = $<HTMLInputElement>("target").value.trim();
    const target = raw && isAddress(raw) ? getAddress(raw) : addr();
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const requestId = `0x${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}` as Hex;
    const message = `VeilTab call\ntab: ${getAddress(info!.tab)}\nrequest: ${requestId}\ntarget: ${target}`;
    const stages = stageTracker();
    $("result").textContent = "";
    stages.enter("signing");
    const started = performance.now();
    let ok = false;
    try {
      const signature = await walletClient!.signMessage({ account: account as never, message });
      const { status, body } = await paidCall({ client: addr(), target, requestId, signature }, (stage, line) =>
        stages.enter(stage, stage === "encrypting" && line.pooled ? "pre-encrypted ciphertext, used once" : undefined),
      );
      ok = status === 200;
      $("result").textContent = `HTTP ${status} · ${Math.round(performance.now() - started)} ms\n\n${JSON.stringify(body, null, 2)}`;
      log(ok ? `paid call served: ${tx(body.chargeTx)}` : body.error, ok ? "ok" : "bad");
    } finally {
      stages.finish(ok);
    }
    if (ok) progress("call");
    await showPublic();
    void loadEvents();
  });

async function showPublic() {
  if (!info || !account) return;
  const a = addr();
  const read = (fn: "creditOf" | "spentOf" | "lastChargeOk") => publicClient.readContract({ address: info!.tab, abi: tabAbi, functionName: fn, args: [a] });
  const [credit, spent, count] = await Promise.all([
    read("creditOf"),
    read("spentOf"),
    publicClient.readContract({ address: info.tab, abi: tabAbi, functionName: "chargeCount", args: [a] }),
  ]);
  kv("public", [
    ["tab credit", credit],
    ["total spent", spent],
    ["calls charged", count.toString()],
    ["price per call", "never on-chain in clear"],
  ]);
}

$("decrypt").onclick = () =>
  busy("decrypt", async () => {
    needWallet();
    const a = addr();
    const handles = await Promise.all(
      (["creditOf", "spentOf", "lastChargeOk"] as const).map((fn) =>
        publicClient.readContract({ address: info!.tab, abi: tabAbi, functionName: fn, args: [a] }),
      ),
    );
    const live = handles.filter((h) => BigInt(h) !== 0n);
    if (live.length === 0) throw new Error("nothing to decrypt yet: fund the tab first");
    log("sign the decryption permit (EIP-712) and wait for the Zama KMS…");
    const clear = (await sdk!.decryption.decryptValues(live.map((encryptedValue) => ({ encryptedValue, contractAddress: info!.tab })))) as Record<string, unknown>;
    const fmt = (h: Hex) => (BigInt(h) === 0n ? "0" : `${formatUnits(BigInt(clear[h] as bigint), 6)} cUSDC`);
    const ok = BigInt(handles[2]) === 0n ? "n/a" : String(clear[handles[2]]);
    kv("private", [
      ["tab credit", fmt(handles[0])],
      ["total spent", fmt(handles[1])],
      ["last call covered", `<span class="${ok === "true" ? "ok" : "bad"}">${ok}</span>`],
    ]);
    log("decrypted locally for your address only", "ok");
    progress("decrypt");
  });

$("close").onclick = () =>
  busy("close", async () => {
    needWallet();
    const h = await send(info!.tab, tabAbi, "closeTab", []);
    log(`tab closed, remaining credit refunded as cUSDC: ${tx(h)}`, "ok");
    await showPublic();
    void loadEvents();
  });

async function loadEvents() {
  const res = await fetch("/veiltab/observer");
  const data = (await res.json()) as { events: { event: string; block: string; tx: Hex; args: Record<string, string> }[] };
  const rows = data.events.slice(0, 25).map((e) => {
    const who = e.args.client ?? e.args.to ?? e.args.auditor ?? "";
    const payload = Object.entries(e.args)
      .filter(([k]) => !["client", "to", "auditor"].includes(k))
      .map(([k, v]) => `${k}: ${v}`)
      .join("<br>");
    return `<tr><td><a href="https://testnet.bscscan.com/tx/${e.tx}" target="_blank">${e.event}</a></td><td>${e.block}</td><td class="mono">${who.slice(0, 10)}…</td><td class="mono">${payload}</td></tr>`;
  });
  document.querySelector("#events tbody")!.innerHTML = rows.join("") || `<tr><td colspan="4" class="muted">no events yet</td></tr>`;
}
$("refresh").onclick = () => busy("refresh", loadEvents);

/** Wake the serverless agent while the visitor is still reading, so their first paid call is a warm one. */
async function warmAgent() {
  const pill = $("agent-pill");
  const text = $("agent-pill-text");
  const started = performance.now();
  try {
    const res = await fetch("/veiltab/warm", { cache: "no-store" });
    const body = (await res.json()) as { warm?: boolean; cold?: boolean };
    if (!res.ok || !body.warm) throw new Error();
    const secs = ((performance.now() - started) / 1000).toFixed(1);
    pill.dataset.state = "ready";
    text.textContent = body.cold ? `Agent ready: cold start absorbed in ${secs} s, before your first call` : `Agent warm (${secs} s): wallet, FHE key and permit loaded`;
  } catch {
    pill.dataset.state = "down";
    text.textContent = "Agent warm-up failed; the first call may take longer";
  }
}

void warmAgent();
try {
  const res = await fetch("/veiltab");
  if (!res.ok) throw new Error(`agent API returned ${res.status}`);
  info = await res.json();
  void loadEvents();
} catch {
  log("agent API not reachable: start the agent (bag dev) to use the dApp", "bad");
}
