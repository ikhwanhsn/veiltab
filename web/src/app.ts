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
  parseEther,
  parseUnits,
  type WalletClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { bscTestnet } from "viem/chains";

const RPC = "https://bsc-testnet-rpc.publicnode.com";
const SCAN = "https://testnet.bscscan.com";
const USDC: Address = "0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC";
const CUSDC: Address = "0xbD875FBC6048461f703691793049Da082CeF9e78";
const FAUCET = '<a href="https://t.me/bnbchain_official_bot" target="_blank" rel="noopener">faucet bot</a>';

const tabAbi = parseAbi([
  "function deposit(bytes32 encAmount, bytes inputProof) returns (bytes32)",
  "function closeTab() returns (bytes32)",
  "function creditOf(address) view returns (bytes32)",
  "function spentOf(address) view returns (bytes32)",
  "function lastChargeOk(address) view returns (bytes32)",
  "function chargeCount(address) view returns (uint256)",
]);
const usdcAbi = parseAbi(["function mint(address to, uint256 amount)", "function balanceOf(address) view returns (uint256)"]);
const cTokenAbi = parseAbi(["function setOperator(address operator, uint48 until)", "function isOperator(address holder, address spender) view returns (bool)", "function confidentialBalanceOf(address) view returns (bytes32)"]);

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: unknown) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const publicClient = createPublicClient({ chain: bscTestnet, transport: http(RPC) });

let info: { tab: Address; agent: Address } | null = null;
let account: Account | Address | null = null;
let walletClient: WalletClient | null = null;
let sdk: ZamaSDK | null = null;
let injected: EIP1193Provider | null = null;
let wrongChain = false;
/** Handles the "decrypted for you" column was computed from; a different on-chain handle means it is stale. */
let decryptedFrom = "";
const PRIVATE_CELLS = ["prv-credit", "prv-spent", "prv-ok", "prv-wallet"];

type Scope = "wallet" | "fund" | "call" | "tab" | "close";
type Tone = "" | "ok" | "bad" | "wait";
type StepState = "locked" | "ready" | "busy" | "done" | "error" | "refused";

const msgEl = (scope: Scope) => document.querySelector<HTMLElement>(`[data-msg="${scope}"]`)!;

/** One message per section, next to the action it is about. Takes HTML: escape anything not written here. */
function say(scope: Scope, html: string, tone: Tone = "") {
  const el = msgEl(scope);
  el.innerHTML = html;
  el.dataset.tone = tone;
  el.hidden = !html;
}

const stepEl = (scope: Scope) => $(`step-${scope}`);
function setStep(scope: Scope, state: StepState) {
  stepEl(scope).dataset.state = state;
}

const addr = () => (typeof account === "string" ? account : account!.address) as Address;
const shortHex = (h: string) => `${h.slice(0, 10)}…${h.slice(-4)}`;
const tx = (h: Hex) => `<a class="mono" href="${SCAN}/tx/${h}" target="_blank" rel="noopener">${shortHex(h)}</a>`;
const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** Turn a wallet, RPC or network error into one sentence a person can act on. */
function explain(e: unknown): string {
  const err = e as { code?: number; shortMessage?: string; message?: string; cause?: { code?: number } };
  const raw = (err.shortMessage ?? err.message ?? String(e)).split("\n")[0]!;
  if (err.code === 4001 || err.cause?.code === 4001 || /user rejected|user denied|rejected the request/i.test(raw)) return "You rejected the request in your wallet. Nothing was sent.";
  if (/insufficient funds|exceeds the balance|gas required exceeds/i.test(raw)) {
    return `Not enough tBNB for gas. Send about 0.005 tBNB to ${account ? esc(addr()) : "your address"} (${FAUCET}) and try again.`;
  }
  if (/failed to fetch|networkerror|load failed/i.test(raw)) return "A network request failed. Check your connection and try again.";
  return esc(raw);
}

/** Why the steps after "connect" cannot run yet, or "" when they can. */
function lockReason(): string {
  if (!walletClient || !sdk || !account) return "Connect a wallet first.";
  if (!info) return "The agent API is unreachable, so the tab contract is unknown.";
  if (wrongChain) return "Switch your wallet to BSC testnet first.";
  return "";
}

function refreshLocks() {
  const reason = lockReason();
  for (const scope of ["fund", "call", "tab", "close"] as const) {
    const el = stepEl(scope);
    if (reason) el.dataset.state = "locked";
    else if (el.dataset.state === "locked") el.dataset.state = "ready";
    el.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button, input").forEach((c) => {
      if (!c.classList.contains("is-busy")) c.disabled = Boolean(reason);
    });
    el.querySelector<HTMLElement>(".lock")!.textContent = scope === "tab" ? reason : reason.replace(/\.$/, "");
  }
}

async function busy<T>(btn: string, scope: Scope, fn: () => Promise<T>): Promise<T | undefined> {
  const b = $<HTMLButtonElement>(btn);
  const before = stepEl(scope).dataset.state as StepState;
  b.disabled = true;
  b.classList.add("is-busy");
  b.setAttribute("aria-busy", "true");
  setStep(scope, "busy");
  try {
    const out = await fn();
    if (stepEl(scope).dataset.state === "busy") setStep(scope, before === "error" || before === "refused" ? "ready" : before);
    return out;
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

function needWallet() {
  if (!walletClient || !sdk || !account) throw new Error("Connect a wallet first.");
  if (!info) throw new Error("The agent API is unreachable, so the tab contract is unknown.");
  if (wrongChain) throw new Error("Your wallet is on another network. Switch it to BSC testnet first.");
}

function setup(wc: WalletClient, acct: Account | Address, kind: "browser wallet" | "burner key") {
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
  decryptedFrom = "";
  for (const id of PRIVATE_CELLS) $(id).innerHTML = `<span class="muted">not decrypted</span>`;
  const status = $("wallet-status");
  status.textContent = `${shortHex(addr())} (${kind})`;
  status.dataset.state = "ready";
  $("tab-owner").innerHTML = `Tab of <span class="mono">${shortHex(addr())}</span> with the VeilTab agent`;
  $("wallet-refresh").hidden = false;
  setStep("wallet", "done");
  refreshLocks();
  return showWallet();
}

function kv(id: string, rows: [string, string][]) {
  $(id).innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("");
}

async function showWallet() {
  const a = addr();
  const [bnb, usdc] = await Promise.all([
    publicClient.getBalance({ address: a }),
    publicClient.readContract({ address: USDC, abi: usdcAbi, functionName: "balanceOf", args: [a] }),
  ]);
  kv("wallet", [
    ["Address", `<a href="${SCAN}/address/${a}" target="_blank" rel="noopener">${a}</a>`],
    ["Gas", `${formatEther(bnb)} tBNB`],
    ["Public test USDC", `${formatUnits(usdc, 6)} USDCMock`],
    ["Tab contract", info ? `<a href="${SCAN}/address/${info.tab}" target="_blank" rel="noopener">${info.tab}</a>` : "unknown: agent API unreachable"],
  ]);
  if (bnb < parseEther("0.001")) {
    say("wallet", `This address has ${formatEther(bnb)} tBNB, which is not enough for gas. Send about 0.005 tBNB to it (${FAUCET}), then press Refresh balances. Signing a call and decrypting need no gas.`, "wait");
  } else if (msgEl("wallet").dataset.tone === "wait") {
    say("wallet", "Gas received.", "ok");
  }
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

async function switchToTestnet(eth: EIP1193Provider) {
  try {
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x61" }] });
  } catch {
    await eth.request({
      method: "wallet_addEthereumChain",
      params: [{ chainId: "0x61", chainName: "BNB Smart Chain Testnet", nativeCurrency: { name: "tBNB", symbol: "tBNB", decimals: 18 }, rpcUrls: [RPC], blockExplorerUrls: [SCAN] }],
    });
  }
}

/** A browser wallet can change network at any time; say so instead of letting the next transaction fail. */
async function checkChain() {
  if (!injected) return;
  const id = Number(await injected.request({ method: "eth_chainId" }));
  wrongChain = id !== bscTestnet.id;
  $("net-alert").hidden = !wrongChain;
  $("net-alert-text").textContent = wrongChain ? `It reports chain ${id}.` : "";
  const net = $("net-status");
  net.textContent = wrongChain ? `Wrong network: chain ${id}` : "BSC testnet, chain 97";
  net.dataset.state = wrongChain ? "bad" : "ready";
  refreshLocks();
}

function disconnect(why: string) {
  walletClient = null;
  account = null;
  sdk = null;
  wrongChain = false;
  $("net-alert").hidden = true;
  $("wallet").innerHTML = "";
  $("wallet-refresh").hidden = true;
  const status = $("wallet-status");
  status.textContent = "Not connected";
  status.dataset.state = "idle";
  $("tab-owner").textContent = "Connect a wallet to load it.";
  setStep("wallet", "ready");
  say("wallet", why);
  refreshLocks();
}

let listening: EIP1193Provider | null = null;
function watchWallet(eth: EIP1193Provider) {
  if (listening === eth) return;
  listening = eth;
  eth.on?.("chainChanged", () => {
    if (injected === eth) void checkChain();
  });
  eth.on?.("accountsChanged", (accounts: string[]) => {
    if (injected !== eth || !account) return;
    if (!accounts[0]) {
      injected = null;
      disconnect("Your wallet disconnected this site. Connect again to continue.");
    } else if (getAddress(accounts[0]) !== addr()) {
      const next = getAddress(accounts[0]);
      say("wallet", "Your wallet switched to another account. Everything below now refers to that account.", "ok");
      void setup(createWalletClient({ account: next, chain: bscTestnet, transport: custom(eth) }), next, "browser wallet");
    }
  });
}

$("connect-injected").onclick = () =>
  busy("connect-injected", "wallet", async () => {
    const eth = (window as unknown as { ethereum?: EIP1193Provider }).ethereum;
    if (!eth) {
      say("wallet", "No browser wallet was found. Install MetaMask or another EVM wallet and reload, or use a burner key: it is created in this browser and needs about 0.005 tBNB for gas.", "bad");
      return;
    }
    say("wallet", "Approve the connection in your wallet. If it asks, also approve switching to BSC testnet.", "wait");
    const [a] = await eth.request({ method: "eth_requestAccounts" });
    await switchToTestnet(eth);
    injected = eth;
    watchWallet(eth);
    say("wallet", "Wallet connected.", "ok");
    await setup(createWalletClient({ account: getAddress(a!), chain: bscTestnet, transport: custom(eth) }), getAddress(a!), "browser wallet");
    await checkChain();
  });

$("connect-burner").onclick = () =>
  busy("connect-burner", "wallet", async () => {
    let key = localStorage.getItem("veiltab-burner") as Hex | null;
    const fresh = !key;
    if (!key) {
      key = generatePrivateKey();
      localStorage.setItem("veiltab-burner", key);
    }
    const acct = privateKeyToAccount(key);
    injected = null;
    wrongChain = false;
    $("net-alert").hidden = true;
    const net = $("net-status");
    net.textContent = "BSC testnet, chain 97";
    net.dataset.state = "ready";
    say("wallet", `${fresh ? "New burner key created" : "Burner key loaded"}. It is stored in this browser only: use it for test funds and nothing else.`, "ok");
    await setup(createWalletClient({ account: acct, chain: bscTestnet, transport: http(RPC) }), acct, "burner key");
  });

$("wallet-refresh").onclick = () =>
  busy("wallet-refresh", "wallet", async () => {
    await showWallet();
    setStep("wallet", "done");
  });

$("net-switch").onclick = async () => {
  if (!injected) return;
  try {
    await switchToTestnet(injected);
  } catch (e) {
    $("net-alert-text").innerHTML = explain(e);
    return;
  }
  await checkChain();
};

type FundStep = "mint" | "shield" | "operator" | "deposit";
const FUND_STEPS: FundStep[] = ["mint", "shield", "operator", "deposit"];
function fundStep(name: FundStep, state: "todo" | "active" | "done" | "failed", note = "") {
  const li = document.querySelector<HTMLElement>(`#fund-steps [data-sub="${name}"]`)!;
  li.dataset.state = state;
  li.querySelector("em")!.innerHTML = note;
}

function fundAmounts() {
  const read = (id: string) => parseUnits($<HTMLInputElement>(id).value || "0", 6);
  return { shield: read("shield"), deposit: read("amount") };
}

/** Says what the two amounts give away together, before anything is sent. */
function fundHint() {
  const { shield, deposit } = fundAmounts();
  $("fund-hint").textContent =
    shield === 0n
      ? "Nothing new to shield: the deposit comes from cUSDC already in your wallet and no amount is published."
      : shield === deposit
        ? "Both amounts are equal, so anyone can guess your deposit from the shielded amount. Shield more to hide it."
        : `Everyone sees ${formatUnits(shield, 6)} USDC being shielded. Nobody but you can read how much of your cUSDC goes into the tab.`;
}
$("shield").oninput = $("amount").oninput = fundHint;
fundHint();

async function walletCusdc(): Promise<bigint> {
  const handle = await publicClient.readContract({ address: CUSDC, abi: cTokenAbi, functionName: "confidentialBalanceOf", args: [addr()] });
  if (BigInt(handle) === 0n) return 0n;
  const clear = (await sdk!.decryption.decryptValues([{ encryptedValue: handle, contractAddress: CUSDC }])) as Record<string, unknown>;
  return BigInt(clear[handle] as bigint);
}

$("fund").onclick = () =>
  busy("fund", "fund", async () => {
    needWallet();
    const { shield, deposit: units } = fundAmounts();
    if (units <= 0n) throw new Error("Enter a deposit above zero.");
    if (shield < units) {
      say("fund", "Checking that your wallet holds enough cUSDC for this deposit…", "wait");
      const held = await walletCusdc();
      if (held + shield < units) throw new Error(`Your wallet holds ${formatUnits(held, 6)} cUSDC. Shield at least ${formatUnits(units - held, 6)} USDC to make this deposit.`);
    }
    $("fund-steps").hidden = false;
    FUND_STEPS.forEach((s) => fundStep(s, "todo"));
    say("fund", injected ? "Confirm each transaction in your wallet as it appears." : "Sending up to five transactions from the burner key. Keep this tab open.", "wait");
    let current: FundStep = "mint";
    const enter = (s: FundStep, note: string) => fundStep((current = s), "active", note);
    try {
      if (shield > 0n) {
        enter("mint", "waiting for the transaction…");
        fundStep("mint", "done", tx(await send(USDC, usdcAbi, "mint", [addr(), shield])));
        enter("shield", "wrapping into ERC-7984…");
        const shielded = await sdk!.createWrappedToken(CUSDC).shield(shield);
        fundStep("shield", "done", tx(shielded.txHash));
      } else {
        fundStep("mint", "done", "not needed");
        fundStep("shield", "done", "using cUSDC you hold");
      }
      enter("operator", "checking…");
      const isOp = await publicClient.readContract({ address: CUSDC, abi: cTokenAbi, functionName: "isOperator", args: [addr(), info!.tab] });
      if (isOp) fundStep("operator", "done", "already allowed");
      else {
        enter("operator", "waiting for the transaction…");
        fundStep("operator", "done", tx(await send(CUSDC, cTokenAbi, "setOperator", [info!.tab, Math.floor(Date.now() / 1000) + 30 * 86400])));
      }
      enter("deposit", "encrypting in your browser…");
      const { encryptedValues, inputProof } = await sdk!.encrypt({
        values: [{ value: units, type: "euint64" }],
        contractAddress: info!.tab,
        userAddress: addr(),
      });
      fundStep("deposit", "active", "waiting for the transaction…");
      const h = await send(info!.tab, tabAbi, "deposit", [encryptedValues[0], inputProof]);
      fundStep("deposit", "done", tx(h));
      say("fund", `Tab funded. The deposit ${tx(h)} carries a ciphertext handle instead of an amount.`, "ok");
      setStep("fund", "done");
    } catch (e) {
      fundStep(current, "failed", "failed");
      throw e;
    } finally {
      await showWallet().catch(() => {});
      void loadEvents();
    }
  });

type Stage = "signing" | "encrypting" | "charging" | "decrypting" | "serving";
const STAGES: Stage[] = ["signing", "encrypting", "charging", "decrypting", "serving"];

/** Drives the five-step tracker from the agent's streamed stage lines; each step shows its own duration. */
function stageTracker() {
  const list = $("stages");
  const total = $("call-total");
  $("call-receipt").hidden = false;
  const items = new Map(STAGES.map((s) => [s, list.querySelector<HTMLElement>(`[data-stage="${s}"]`)!]));
  for (const li of items.values()) {
    li.classList.remove("is-active", "is-done", "is-failed", "is-skipped");
    li.removeAttribute("aria-current");
    li.querySelector("time")!.textContent = "";
  }
  let current: Stage | null = null;
  const started = performance.now();
  let since = started;
  const tick = window.setInterval(() => {
    const now = performance.now();
    total.textContent = secs(now - started);
    if (current) items.get(current)!.querySelector("time")!.textContent = secs(now - since);
  }, 100);
  const close = (cls: "is-done" | "is-failed") => {
    if (!current) return;
    const li = items.get(current)!;
    li.classList.remove("is-active");
    li.removeAttribute("aria-current");
    li.classList.add(cls);
    li.querySelector("time")!.textContent = secs(performance.now() - since);
  };
  return {
    enter(stage: Stage, note?: string) {
      if (stage === current || !items.has(stage)) return;
      close("is-done");
      current = stage;
      since = performance.now();
      const li = items.get(stage)!;
      li.classList.add("is-active");
      li.setAttribute("aria-current", "step");
      if (note) li.title = note;
    },
    /** A refused charge is a completed decryption with the answer "no": the job is skipped, nothing failed. */
    finish(outcome: "served" | "refused" | "failed") {
      close(outcome === "failed" ? "is-failed" : "is-done");
      if (outcome === "refused") {
        const serve = items.get("serving")!;
        serve.classList.add("is-skipped");
        serve.querySelector("time")!.textContent = "not run";
      }
      current = null;
      clearInterval(tick);
      total.textContent = secs(performance.now() - started);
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
    if (done) throw new Error("The agent closed the stream before the call finished. Call again: a request is never charged twice.");
  }
}

/** The paid job's output, laid out for reading; the raw response stays one click away. */
function renderResult(status: number, ms: number, body: Record<string, any>) {
  const raw = `<details><summary>Raw response</summary><pre>${esc(`HTTP ${status} · ${Math.round(ms)} ms\n\n${JSON.stringify(body, null, 2)}`)}</pre></details>`;
  const charge = typeof body.chargeTx === "string" && /^0x[0-9a-f]{64}$/i.test(body.chargeTx) ? ` Charge transaction: ${tx(body.chargeTx as Hex)}.` : "";
  if (status !== 200) {
    const verdict =
      status === 402
        ? `<b>Refused: your tab cannot cover this call</b>Nothing was deducted (HTTP 402). Fund the tab in step 2, then call again.${charge} On-chain, this charge looks the same as a paid one.`
        : `<b>The call failed (HTTP ${status})</b>${esc(body.error ?? "The agent returned an error.")}`;
    $("result").innerHTML = `<div class="result__verdict" data-tone="bad">${verdict}</div>${raw}`;
    return;
  }
  const r = (body.result ?? {}) as Record<string, any>;
  const seen = (r.visibleToEveryone ?? {}) as Record<string, unknown>;
  const hidden = (r.hiddenByConfidentialTokens ?? {}) as Record<string, unknown>;
  const score = Math.max(0, Math.min(100, Number(r.exposureScore) || 0));
  const advice = Array.isArray(r.advice) ? (r.advice as unknown[]) : [];
  $("result").innerHTML = `<div class="result__verdict"><b>Paid and served in ${secs(ms)}</b>The charge was covered and deducted from your tab.${charge}${body.resumed ? " This request had already been charged, so it was not charged again." : ""}</div>
<div class="sheet report">
  <h3>Privacy exposure report for <span class="mono">${esc(r.address ?? "")}</span></h3>
  <p class="report__score"><b>${score}</b><span>of 100 exposed, at block ${esc(r.blockNumber ?? "?")} on ${esc(r.network ?? "bsc-testnet")}</span></p>
  <div class="meter" role="img" aria-label="Exposure score ${score} of 100"><span style="width: ${score}%"></span></div>
  <h4 class="label">Visible to everyone</h4>
  <dl class="kv">
    <dt>Native balance</dt><dd>${esc(seen.nativeBalanceTBNB ?? "?")} tBNB</dd>
    <dt>Transactions sent</dt><dd>${esc(seen.transactionsSent ?? "?")}</dd>
    <dt>Is a contract</dt><dd>${seen.isContract ? "yes" : "no"}</dd>
    <dt>Public USDCMock</dt><dd>${esc(seen.publicUSDCMock ?? "?")}</dd>
  </dl>
  <h4 class="label">Hidden by the confidential token</h4>
  <dl class="kv">
    <dt>cUSDCMock balance</dt><dd><span class="seal">${esc(shortHex(String(hidden.cUSDCMockBalanceHandle ?? "0x")))}</span></dd>
  </dl>
  <p class="hint">${esc(hidden.note ?? "")}</p>
  ${advice.length ? `<h4 class="label">Advice</h4><ul>${advice.map((a) => `<li>${esc(a)}</li>`).join("")}</ul>` : ""}
</div>
${raw}`;
}

$("call").onclick = () =>
  busy("call", "call", async () => {
    needWallet();
    const raw = $<HTMLInputElement>("target").value.trim();
    const target = raw && isAddress(raw) ? getAddress(raw) : addr();
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const requestId = `0x${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}` as Hex;
    const message = `VeilTab call\ntab: ${getAddress(info!.tab)}\nrequest: ${requestId}\ntarget: ${target}`;
    const stages = stageTracker();
    $("result").innerHTML = "";
    const fallback = raw && !isAddress(raw) ? "That is not a valid address, so the report is for your own address. " : "";
    say("call", `${fallback}${injected ? "Confirm the signature in your wallet." : "Signing the request…"}`, "wait");
    stages.enter("signing");
    const started = performance.now();
    let outcome: "served" | "refused" | "failed" = "failed";
    try {
      const signature = await walletClient!.signMessage({ account: account as never, message });
      say("call", `${fallback}Request sent. Waiting for the agent: usually about 8 s.`, "wait");
      const { status, body } = await paidCall({ client: addr(), target, requestId, signature }, (stage, line) =>
        stages.enter(stage, stage === "encrypting" && line.pooled ? "pre-encrypted ciphertext, used once" : undefined),
      );
      outcome = status === 200 ? "served" : status === 402 ? "refused" : "failed";
      renderResult(status, performance.now() - started, body);
      say("call", "");
      setStep("call", outcome === "served" ? "done" : outcome === "refused" ? "refused" : "error");
    } finally {
      stages.finish(outcome);
      await showPublic().catch(() => {});
      void loadEvents();
    }
  });

const sealed = (h: Hex) => (BigInt(h) === 0n ? `<span class="muted">none yet</span>` : `<span class="seal" title="${h}">${h.slice(0, 10)}…</span>`);

async function showPublic() {
  if (!info || !account) return;
  const a = addr();
  const read = (fn: "creditOf" | "spentOf" | "lastChargeOk") => publicClient.readContract({ address: info!.tab, abi: tabAbi, functionName: fn, args: [a] });
  const [credit, spent, lastOk, count, held] = await Promise.all([
    read("creditOf"),
    read("spentOf"),
    read("lastChargeOk"),
    publicClient.readContract({ address: info.tab, abi: tabAbi, functionName: "chargeCount", args: [a] }),
    publicClient.readContract({ address: CUSDC, abi: cTokenAbi, functionName: "confidentialBalanceOf", args: [a] }),
  ]);
  $("pub-credit").innerHTML = sealed(credit);
  $("pub-spent").innerHTML = sealed(spent);
  $("pub-ok").innerHTML = sealed(lastOk);
  $("pub-wallet").innerHTML = sealed(held);
  $("pub-count").innerHTML = `<span class="mono">${count.toString()}</span>`;
  if (decryptedFrom && decryptedFrom !== [credit, spent, lastOk, held].join()) {
    decryptedFrom = "";
    for (const id of PRIVATE_CELLS) $(id).innerHTML = `<span class="muted">changed</span>`;
    say("tab", "Your tab changed on-chain. Decrypt again to read the new values.", "wait");
    if (stepEl("tab").dataset.state === "done") setStep("tab", "ready");
  }
}

$("decrypt").onclick = () =>
  busy("decrypt", "tab", async () => {
    needWallet();
    const a = addr();
    const handles = await Promise.all(
      (["creditOf", "spentOf", "lastChargeOk"] as const).map((fn) =>
        publicClient.readContract({ address: info!.tab, abi: tabAbi, functionName: fn, args: [a] }),
      ),
    );
    const held = await publicClient.readContract({ address: CUSDC, abi: cTokenAbi, functionName: "confidentialBalanceOf", args: [a] });
    const live = handles.filter((h) => BigInt(h) !== 0n);
    if (live.length === 0 && BigInt(held) === 0n) throw new Error("There is nothing to decrypt yet. Fund the tab first.");
    say("tab", `${injected ? "Sign the decryption permit (EIP-712) in your wallet, then wait" : "Signing the decryption permit (EIP-712) and waiting"} for the Zama KMS. This takes a few seconds.`, "wait");
    const entries: { encryptedValue: Hex; contractAddress: Address }[] = live.map((encryptedValue) => ({ encryptedValue, contractAddress: info!.tab }));
    if (BigInt(held) !== 0n) entries.push({ encryptedValue: held, contractAddress: CUSDC });
    const clear = (await sdk!.decryption.decryptValues(entries)) as Record<string, unknown>;
    const fmt = (h: Hex) => (BigInt(h) === 0n ? "0" : `${formatUnits(BigInt(clear[h] as bigint), 6)} cUSDC`);
    const ok = BigInt(handles[2]) === 0n ? "n/a" : String(clear[handles[2]]);
    $("prv-credit").innerHTML = `<span class="clear">${fmt(handles[0])}</span>`;
    $("prv-spent").innerHTML = `<span class="clear">${fmt(handles[1])}</span>`;
    $("prv-ok").innerHTML = `<span class="clear">${ok === "true" ? "yes" : ok === "false" ? "no, refused" : ok}</span>`;
    $("prv-wallet").innerHTML = `<span class="clear">${fmt(held)}</span>`;
    decryptedFrom = [...handles, held].join();
    say("tab", "Decrypted in this browser, for your address only.", "ok");
    setStep("tab", "done");
  });

$("close").onclick = () =>
  busy("close", "close", async () => {
    needWallet();
    say("close", injected ? "Confirm the transaction in your wallet." : "Waiting for the transaction…", "wait");
    const h = await send(info!.tab, tabAbi, "closeTab", []);
    say("close", `Tab closed. The remaining credit is back in your wallet as cUSDC: ${tx(h)}. Decrypt your tab to see the balance.`, "ok");
    setStep("close", "done");
    await showPublic();
    void loadEvents();
  });

async function loadEvents() {
  const tbody = document.querySelector("#events tbody")!;
  const empty = (text: string) => (tbody.innerHTML = `<tr><td colspan="4" class="muted">${text}</td></tr>`);
  try {
    const res = await fetch("/veiltab/observer");
    if (!res.ok) throw new Error(`observer returned ${res.status}`);
    const data = (await res.json()) as { fromBlock?: string; toBlock?: string; events: { event: string; block: string; tx: Hex; args: Record<string, string> }[] };
    const rows = data.events.slice(0, 25).map((e) => {
      const who = e.args.client ?? e.args.to ?? e.args.auditor ?? "";
      const payload = Object.entries(e.args)
        .filter(([k]) => !["client", "to", "auditor"].includes(k))
        .map(([k, v]) => `${esc(k)}: ${esc(v)}`)
        .join("<br>");
      return `<tr><td><a href="${SCAN}/tx/${esc(e.tx)}" target="_blank" rel="noopener">${esc(e.event)}</a></td><td>${esc(e.block)}</td><td>${esc(who.slice(0, 10))}…</td><td>${payload}</td></tr>`;
    });
    $("feed-range").textContent = data.fromBlock && data.toBlock ? `Showing blocks ${data.fromBlock} to ${data.toBlock}.` : "";
    if (rows.length) tbody.innerHTML = rows.join("");
    else empty("No tab events in this block range. Fund a tab or call the agent and one appears here.");
  } catch (e) {
    console.error(e);
    empty("The feed could not be loaded. Press Refresh to try again.");
  }
}

async function withSpinner(id: string, fn: () => Promise<unknown>) {
  const b = $<HTMLButtonElement>(id);
  b.disabled = true;
  b.classList.add("is-busy");
  try {
    await fn();
  } finally {
    b.classList.remove("is-busy");
    b.disabled = false;
  }
}
$("refresh").onclick = () => withSpinner("refresh", loadEvents);

/** Wake the serverless agent while the visitor is still reading, so their first paid call is a warm one. */
async function warmAgent() {
  const pill = $("agent-pill");
  const text = $("agent-pill-text");
  const started = performance.now();
  pill.dataset.state = "warming";
  text.textContent = "Waking the agent: loading its wallet, the FHE key and its decryption permit…";
  try {
    const res = await fetch("/veiltab/warm", { cache: "no-store" });
    const body = (await res.json()) as { warm?: boolean; cold?: boolean };
    if (!res.ok || !body.warm) throw new Error();
    const took = ((performance.now() - started) / 1000).toFixed(1);
    pill.dataset.state = "ready";
    text.textContent = body.cold ? `Ready: cold start absorbed in ${took} s, before your first call` : `Warm (${took} s): wallet, FHE key and permit loaded`;
  } catch {
    pill.dataset.state = "down";
    text.textContent = "Warm-up failed; the first call may take longer";
  }
}

async function loadInfo() {
  try {
    const res = await fetch("/veiltab");
    if (!res.ok) throw new Error(`agent API returned ${res.status}`);
    info = await res.json();
    $("api-alert").hidden = true;
    void loadEvents();
    if (account) void showWallet();
  } catch {
    info = null;
    $("api-alert").hidden = false;
    document.querySelector("#events tbody")!.innerHTML = `<tr><td colspan="4" class="muted">The feed needs the agent API, which is not reachable.</td></tr>`;
  }
  refreshLocks();
}

$("api-retry").onclick = () =>
  withSpinner("api-retry", async () => {
    void warmAgent();
    await loadInfo();
  });

/** Wallets inject a little after load. With none present, lead with the burner key. */
window.setTimeout(() => {
  if ((window as unknown as { ethereum?: unknown }).ethereum || account) return;
  $("connect-burner").classList.add("btn--primary");
  $("connect-injected").classList.remove("btn--primary");
  if (msgEl("wallet").hidden) say("wallet", "No browser wallet detected. A burner key works for everything on this page.");
}, 1200);

void warmAgent();
await loadInfo();
