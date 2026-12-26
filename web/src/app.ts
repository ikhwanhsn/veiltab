import "./app.css";
import { bscTestnet } from "./chain.js";
import "./trial.css";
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
  type WalletClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { BAD_AMOUNT, cusdcUnits } from "./amount.js";
import { moveFocus, type Outcome, paidCall, remembered, secs, stageTracker } from "./paidCall.js";
import { RUN } from "./recorded.js";
import { esc, reportHtml } from "./report.js";
import { confirmed, connectAccount, FAUCET, forgetSite, injectedWallet, RPC, SCAN, switchToTestnet, walletProblem } from "./wallet.js";

const USDC: Address = "0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC";
const CUSDC: Address = "0xbD875FBC6048461f703691793049Da082CeF9e78";
/**
 * What a wallet needs in hand before a first deposit. The transactions cost less, but MetaMask reserves up to 0.0007 tBNB for
 * the last of them, after paying about 0.0005 for the others.
 */
const minGas = () => parseEther(injected ? "0.0012" : "0.0004");
const GAS_ADVICE = "0.002";
/** Which wallet to bring back after a reload. */
const REMEMBER = "veiltab-wallet";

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
type StepState = "locked" | "ready" | "busy" | "done" | "error" | "refused" | "uncharged";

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

/** Raised whenever another account takes over, so that work started for the earlier one stops. */
let session = 0;
function sameAccount(since: number) {
  if (since !== session) throw new Error("Your wallet changed while this was running, so it stopped here. Anything already sent belongs to the earlier account.");
}

const addr = () => (typeof account === "string" ? account : account!.address) as Address;
const shortHex = (h: string) => `${h.slice(0, 10)}…${h.slice(-4)}`;
const tx = (h: Hex) => `<a class="mono" href="${SCAN}/tx/${h}" target="_blank" rel="noopener">${shortHex(h)}</a>`;

/** Turn a wallet, RPC or network error into one sentence a person can act on. */
function explain(e: unknown): string {
  return walletProblem(e, account ? addr() : null, GAS_ADVICE) ?? esc(((e as { shortMessage?: string }).shortMessage ?? (e as Error).message ?? String(e)).split("\n")[0]!);
}

const FLOW = ["wallet", "fund", "call", "close"] as const;
/** One step is open at a time. The others keep their title, their state and a way to open them. */
function openStep(open: (typeof FLOW)[number]) {
  for (const scope of FLOW) {
    $(`body-${scope}`).hidden = scope !== open;
    document.querySelector(`[data-open-step="${scope}"]`)!.setAttribute("aria-expanded", String(scope === open));
  }
}
document.querySelectorAll<HTMLElement>("[data-open-step]").forEach((b) => (b.onclick = () => openStep(b.dataset.openStep as (typeof FLOW)[number])));

/** Opens the step this wallet needs next: gas first, then a funded tab, then a call. */
let hasTab = false;
let gas = 0n;
function openNext() {
  if (lockReason()) return openStep("wallet");
  if (hasTab) setStep("fund", "done");
  openStep(hasTab || ownUnfinished() ? "call" : gas < minGas() ? "wallet" : "fund");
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
    if (stepEl(scope).dataset.state === "busy") setStep(scope, before === "error" || before === "refused" || before === "uncharged" ? "ready" : before);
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
    if (scope === "call") moveFocus($("result").hasChildNodes() ? $("result") : msgEl("call"), $("call-receipt"));
  }
}

function needWallet() {
  if (!walletClient || !sdk || !account) throw new Error("Connect a wallet first.");
  if (!info) throw new Error("The agent API is unreachable, so the tab contract is unknown.");
  if (wrongChain) throw new Error("Your wallet is on another network. Switch it to BSC testnet first.");
}

function setup(wc: WalletClient, acct: Account | Address, kind: "browser wallet" | "throwaway key") {
  session++;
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
  $("wallet-more").hidden = false;
  localStorage.setItem(REMEMBER, kind);
  void warmAgent();
  hasTab = false;
  setStep("wallet", "done");
  showUnfinished();
  if (stepEl("fund").dataset.state === "done") setStep("fund", "ready");
  refreshLocks();
  return showWallet().then(openNext);
}

function kv(id: string, rows: [string, string][]) {
  $(id).innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("");
}

async function showWallet() {
  const a = addr();
  const at = session;
  const [bnb, usdc] = await Promise.all([
    publicClient.getBalance({ address: a }),
    publicClient.readContract({ address: USDC, abi: usdcAbi, functionName: "balanceOf", args: [a] }),
  ]);
  if (at !== session) return;
  kv("wallet", [
    ["Address", `<a href="${SCAN}/address/${a}" target="_blank" rel="noopener">${a}</a>`],
    ["Gas", `${formatEther(bnb)} tBNB`],
    ["Public test USDC", `${formatUnits(usdc, 6)} USDCMock`],
    ["Tab contract", info ? `<a href="${SCAN}/address/${info.tab}" target="_blank" rel="noopener">${info.tab}</a>` : "unknown: agent API unreachable"],
  ]);
  gas = bnb;
  if (bnb < minGas()) {
    say("wallet", `One thing left: gas. This address has ${formatEther(bnb)} tBNB. Get about ${GAS_ADVICE} for it from the ${FAUCET}, then press Refresh balances.`, "wait");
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
  return confirmed(publicClient, hash, functionName);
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
  if (wrongChain) openStep("wallet");
}

function disconnect(why: string) {
  session++;
  walletClient = null;
  account = null;
  sdk = null;
  wrongChain = false;
  $("net-alert").hidden = true;
  $("wallet").innerHTML = "";
  $("wallet-more").hidden = true;
  localStorage.removeItem(REMEMBER);
  for (const scope of ["fund", "call", "tab", "close"] as const) say(scope, "");
  $("result").innerHTML = "";
  $("call-receipt").hidden = $("fund-steps").hidden = true;
  for (const cell of ["credit", "spent", "ok", "count", "wallet"]) $(`pub-${cell}`).innerHTML = `<span class="muted">–</span>`;
  for (const id of PRIVATE_CELLS) $(id).innerHTML = `<span class="muted">–</span>`;
  const net = $("net-status");
  net.textContent = "BSC testnet, chain 97";
  net.dataset.state = "idle";
  const status = $("wallet-status");
  status.textContent = "Not connected";
  status.dataset.state = "idle";
  $("tab-owner").textContent = "Connect a wallet to load it.";
  setStep("wallet", "ready");
  showUnfinished();
  say("wallet", why);
  refreshLocks();
  openStep("wallet");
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

async function useInjected(eth: EIP1193Provider, a: Address) {
  injected = eth;
  watchWallet(eth);
  say("wallet", "Wallet connected.", "ok");
  await setup(createWalletClient({ account: a, chain: bscTestnet, transport: custom(eth) }), a, "browser wallet");
  await checkChain();
}

async function useThrowaway() {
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
  say("wallet", `${fresh ? "New key created" : "Key loaded"}. It is stored in this browser only: use it for test funds and nothing else.`, "ok");
  await setup(createWalletClient({ account: acct, chain: bscTestnet, transport: http(RPC) }), acct, "throwaway key");
}

$("connect-injected").onclick = () =>
  busy("connect-injected", "wallet", async () => {
    const eth = injectedWallet();
    if (!eth) {
      say("wallet", "No browser wallet was found. Install MetaMask or another EVM wallet and reload, or use a throwaway key.", "bad");
      return;
    }
    say("wallet", "Your wallet asks for up to two approvals: BSC testnet first, then your account.", "wait");
    await useInjected(eth, await connectAccount(eth));
  });

$("connect-burner").onclick = () => busy("connect-burner", "wallet", useThrowaway);

$("wallet-forget").onclick = () =>
  busy("wallet-forget", "wallet", async () => {
    const eth = injected;
    injected = null;
    disconnect("Disconnected.");
    if (eth) await forgetSite(eth);
  });

$("wallet-refresh").onclick = () =>
  busy("wallet-refresh", "wallet", async () => {
    if (msgEl("wallet").dataset.tone === "bad") say("wallet", "");
    await showWallet();
    setStep("wallet", "done");
    openNext();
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
  if (!wrongChain) openNext();
};

type FundStep = "mint" | "shield" | "operator" | "deposit";
const FUND_STEPS: FundStep[] = ["mint", "shield", "operator", "deposit"];
function fundStep(name: FundStep, state: "todo" | "active" | "done" | "failed", note = "") {
  const li = document.querySelector<HTMLElement>(`#fund-steps [data-sub="${name}"]`)!;
  li.dataset.state = state;
  li.querySelector("em")!.innerHTML = note;
}

const fundAmounts = () => ({ shield: cusdcUnits($<HTMLInputElement>("shield").value), deposit: cusdcUnits($<HTMLInputElement>("amount").value) });

/** Says what the two amounts give away together, before anything is sent. */
function fundHint() {
  const { shield, deposit } = fundAmounts();
  $("fund-hint").textContent =
    shield < 0n || deposit < 0n
      ? BAD_AMOUNT
      : shield === 0n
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
    if (shield < 0n || units < 0n) throw new Error(BAD_AMOUNT);
    if (units === 0n) throw new Error("Enter a deposit above zero.");
    const at = session;
    if ((await publicClient.getBalance({ address: addr() })) < minGas()) throw new Error("insufficient funds");
    if (shield < units) {
      say("fund", "Checking that your wallet holds enough cUSDC for this deposit…", "wait");
      const held = await walletCusdc();
      if (held + shield < units) throw new Error(`Your wallet holds ${formatUnits(held, 6)} cUSDC. Shield at least ${formatUnits(units - held, 6)} USDC to make this deposit.`);
    }
    $("fund-steps").hidden = false;
    FUND_STEPS.forEach((s) => fundStep(s, "todo"));
    say("fund", injected ? "Confirm each transaction in your wallet as it appears." : "Sending up to five transactions. Keep this page open.", "wait");
    let current: FundStep = "mint";
    const enter = (s: FundStep, note: string) => {
      sameAccount(at);
      fundStep((current = s), "active", note);
    };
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
      enter("deposit", "waiting for the transaction…");
      const h = await send(info!.tab, tabAbi, "deposit", [encryptedValues[0], inputProof]);
      fundStep("deposit", "done", tx(h));
      sameAccount(at);
      hasTab = true;
      say("fund", `Tab funded. The deposit ${tx(h)} carries a sealed value instead of an amount.`, "ok");
      say("call", `Your tab is funded. Open the <a href="${SCAN}/tx/${h}" target="_blank" rel="noopener">deposit</a>: there is no amount in it.`, "ok");
      setStep("fund", "done");
      window.setTimeout(openNext, 1200);
    } catch (e) {
      fundStep(current, "failed", "failed");
      throw e;
    } finally {
      await showWallet().catch(() => {});
      void loadEvents();
    }
  });

/** The paid job's output, laid out for reading; the raw response stays one click away. */
function renderResult(outcome: Outcome, status: number, ms: number, body: Record<string, any>) {
  const raw = `<details><summary>Raw response</summary><pre>${esc(`HTTP ${status} · ${Math.round(ms)} ms\n\n${JSON.stringify(body, null, 2)}`)}</pre></details>`;
  const charge = typeof body.chargeTx === "string" && /^0x[0-9a-f]{64}$/i.test(body.chargeTx) ? ` Charge transaction: ${tx(body.chargeTx as Hex)}.` : "";
  if (outcome === "uncharged") {
    $("result").innerHTML = `<div class="result__verdict" data-tone="wait"><b>Not charged</b>${esc(body.error ?? "The agent is not taking this call right now.")}${body.retryAfterSeconds ? ` Try again in about ${Math.ceil(body.retryAfterSeconds / 60)} min.` : ""}</div>${raw}`;
    return;
  }
  if (status !== 200) {
    $("result").innerHTML = `<div class="result__verdict" data-tone="bad">${refusalText(status, body, charge)}</div>${raw}`;
    return;
  }
  $("result").innerHTML = `<div class="result__verdict"><b>Paid and served in ${secs(ms)}</b>The charge was covered and deducted from your tab.${charge}${body.resumed ? " This request had already been charged, so it was not charged again." : ""}</div>
${reportHtml(body.result ?? {})}
${raw}`;
}

function refusalText(status: number, body: Record<string, any>, charge: string): string {
  if (body.code === "no_tab") return "<b>You have no tab yet</b>Nothing was charged (HTTP 402). <a href='#step-fund' data-to-fund>Put money in it</a>, then try again.";
  if (body.code === "unchanged_since_refusal") return `<b>Refused: your tab cannot cover this call</b>Your tab has not changed since it was last refused, so the agent sent no new charge. <a href='#step-fund' data-to-fund>Put money in it</a>, then try again.${charge.replace("Charge transaction", "Last charge")}`;
  if (status === 402) return `<b>Refused: your tab cannot cover this call</b>Nothing was deducted (HTTP 402). <a href='#step-fund' data-to-fund>Put money in it</a>, then try again.${charge} Once a tab has had a deposit, a refused charge looks the same on-chain as a paid one.`;
  if (body.code === "decryption_pending") return `<b>Charged, result not here yet</b>Zama's decryption service is delayed, so the agent does not know yet whether your tab covered this call.${charge} Try again in a few minutes, or come back within a day: this call is not charged twice. <button class="btn btn--sm" type="button" data-finish-call>Finish this call</button>`;
  if (status === 429 || status === 503) return `<b>The agent is not taking this call right now</b>${esc(body.error ?? "")}${body.retryAfterSeconds ? ` Try again in about ${Math.ceil(body.retryAfterSeconds / 60)} min.` : ""}${ownUnfinished() ? ' <button class="btn btn--sm" type="button" data-finish-call>Finish this call</button>' : ""}`;
  if (status >= 500) return `<b>The call did not finish (HTTP ${status})</b>It may have been charged already.${charge} Finish it here instead of paying again: it is charged once at most. <button class="btn btn--sm" type="button" data-finish-call>Finish this call</button>`;
  return `<b>The call failed (HTTP ${status})</b>${esc(body.error ?? "The agent returned an error.")}`;
}

/** Signed requests that were sent and have no result yet. Sending one again finishes it and never charges it twice. */
type PaidRequest = { client: Address; target: Address; requestId: Hex; signature: Hex; service: string };
type Unfinished = { request: PaidRequest; charged: boolean };
const kept = remembered<{ calls: Unfinished[] }>("veiltab-unfinished-calls");
const unfinishedCalls = () => kept.get()?.calls ?? [];
/** Keeps a request, or with `charged` null forgets it. */
function keep(request: PaidRequest, charged: boolean | null) {
  const others = unfinishedCalls().filter((c) => c.request.requestId !== request.requestId);
  const calls = charged === null ? others : [...others, { request, charged }].slice(-20);
  kept.set(calls.length ? { calls } : null);
}
const ownUnfinished = (target?: Address) => (account ? unfinishedCalls().filter((c) => c.request.client === addr() && (!target || c.request.target === target)).at(-1) : undefined);

/** Tells a visitor who has not connected the paying wallet that the call exists, and offers to finish it to one who has. */
function showUnfinished() {
  const call = ownUnfinished() ?? unfinishedCalls().at(-1);
  $("unfinished-alert").hidden = !call || Boolean(ownUnfinished());
  if (!call) return;
  const why = call.charged ? "It was charged while Zama's decryption was delayed." : "It was sent, but this page never got the answer, so it may have been charged.";
  $("unfinished-text").textContent = `${why} ${account ? "This is another wallet: connect" : "Connect"} ${shortHex(call.request.client)}, the wallet that signed it, to finish it. It is not charged twice.`;
  if (!$("result").querySelector("[data-finish-call]"))
    $("result").innerHTML = `<div class="result__verdict"><b>A call is waiting for its result</b>${why} Finishing it never charges it twice. <button class="btn btn--sm" type="button" data-finish-call>Finish this call</button></div>`;
}
showUnfinished();

$("result").addEventListener("click", (e) => {
  const earlier = ownUnfinished();
  if (unfinishedCalls().length && !earlier) $("unfinished-alert").scrollIntoView({ block: "center" });
  if (earlier && (e.target as HTMLElement).closest("[data-finish-call]")) void busy("call", "call", () => sendPaid(earlier.request));
  if (!(e.target as HTMLElement).closest("[data-to-fund]")) return;
  e.preventDefault();
  openStep("fund");
  document.querySelector<HTMLElement>('[data-open-step="fund"]')!.focus();
});

$("call").onclick = () =>
  busy("call", "call", async () => {
    needWallet();
    const raw = $<HTMLInputElement>("target").value.trim();
    if (!isAddress(raw)) throw new Error("Enter the address of a token, contract or wallet on BNB Chain.");
    const target = getAddress(raw);
    // The same check was already sent and may be paid: finish that one instead of paying again.
    const earlier = ownUnfinished(target);
    if (earlier) return sendPaid(earlier.request);
    const client = addr();
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const requestId = `0x${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}` as Hex;
    const message = `VeilTab call\ntab: ${getAddress(info!.tab)}\nrequest: ${requestId}\ntarget: ${target}\nservice: preflight`;
    await sendPaid(async () => {
      say("call", injected ? "Confirm the signature in your wallet." : "Signing the request…", "wait");
      const signature = await walletClient!.signMessage({ account: account as never, message });
      return { client, target, requestId, signature, service: "preflight" };
    });
  });

async function sendPaid(request: PaidRequest | (() => Promise<PaidRequest>)) {
  const stages = stageTracker($("call-receipt"));
  $("result").innerHTML = "";
  moveFocus($("call-receipt"), $("call"));
  stages.enter("signing");
  let outcome: Outcome = "failed";
  try {
    const signed = typeof request === "function" ? await request() : request;
    const started = performance.now(); // the time you took to confirm is not the agent's
    say("call", "Request sent. Most of the wait is Zama decrypting the outcome.", "wait");
    // Kept before it is sent, so that a reload or a lost connection cannot lose a call that was charged.
    if (typeof request === "function") keep(signed, false);
    const { status, body } = await paidCall("/veiltab/call", signed, (stage) => stages.enter(stage));
    const held = typeof request === "function" && (status === 429 || status === 503) && body.code !== "decryption_pending";
    outcome = status === 200 ? "served" : status === 402 ? "refused" : held ? "uncharged" : "failed";
    if (body.code === "decryption_pending") keep(signed, true);
    else if ((status < 500 && status !== 429) || held) keep(signed, null);
    renderResult(outcome, status, performance.now() - started, body);
    say("call", outcome === "served" ? "Now press Decrypt my tab: only you can read what this cost." : "", "ok");
    setStep("call", outcome === "served" ? "done" : outcome === "failed" ? "error" : outcome);
  } finally {
    stages.finish(outcome);
    if (!$("result").hasChildNodes()) showUnfinished();
    await showPublic().catch(() => {});
    void loadEvents();
  }
}

const sealed = (h: Hex) => (BigInt(h) === 0n ? `<span class="muted">none yet</span>` : `<span class="seal" title="${h}">${h.slice(0, 10)}…</span>`);

async function showPublic() {
  if (!info || !account) return;
  const a = addr();
  const at = session;
  const read = (fn: "creditOf" | "spentOf" | "lastChargeOk") => publicClient.readContract({ address: info!.tab, abi: tabAbi, functionName: fn, args: [a] });
  const [credit, spent, lastOk, count, held] = await Promise.all([
    read("creditOf"),
    read("spentOf"),
    read("lastChargeOk"),
    publicClient.readContract({ address: info.tab, abi: tabAbi, functionName: "chargeCount", args: [a] }),
    publicClient.readContract({ address: CUSDC, abi: cTokenAbi, functionName: "confidentialBalanceOf", args: [a] }),
  ]);
  if (at !== session) return;
  hasTab = BigInt(credit) !== 0n;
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
    const at = session;
    const handles = await Promise.all(
      (["creditOf", "spentOf", "lastChargeOk"] as const).map((fn) =>
        publicClient.readContract({ address: info!.tab, abi: tabAbi, functionName: fn, args: [a] }),
      ),
    );
    const held = await publicClient.readContract({ address: CUSDC, abi: cTokenAbi, functionName: "confidentialBalanceOf", args: [a] });
    const live = handles.filter((h) => BigInt(h) !== 0n);
    if (live.length === 0 && BigInt(held) === 0n) throw new Error("There is nothing to decrypt yet. Put money in the tab first.");
    say("tab", `${injected ? "Sign the decryption permit (EIP-712) in your wallet, then wait" : "Signing the decryption permit (EIP-712) and waiting"} for the Zama KMS. This takes a few seconds.`, "wait");
    const entries: { encryptedValue: Hex; contractAddress: Address }[] = live.map((encryptedValue) => ({ encryptedValue, contractAddress: info!.tab }));
    if (BigInt(held) !== 0n) entries.push({ encryptedValue: held, contractAddress: CUSDC });
    const clear = (await sdk!.decryption.decryptValues(entries)) as Record<string, unknown>;
    sameAccount(at);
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
    const credit = await publicClient.readContract({ address: info!.tab, abi: tabAbi, functionName: "creditOf", args: [addr()] });
    if (BigInt(credit) === 0n) throw new Error("This wallet has never put money in this tab, so there is nothing to take back.");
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
    else {
      const row = (event: string, tx: string, block: number, payload: string) =>
        `<tr><td><a href="${SCAN}/tx/${tx}" target="_blank" rel="noopener">${event}</a></td><td>${block}</td><td>${RUN.client.slice(0, 10)}…</td><td>${payload}</td></tr>`;
      $("feed-range").textContent = "Nothing happened on this contract recently. These are the events of a recorded run, 22 Dec 2026, on the first VeilTab contract.";
      tbody.innerHTML = [...RUN.calls.map((c) => row("Charged", c.tx, c.block, `ok: ${c.ok}`)).reverse(), row("TabFunded", RUN.deposit.tx, RUN.deposit.block, `credited: ${RUN.deposit.credited}`)].join("");
    }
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

let wakes = 0;
/**
 * Wake the serverless agent while the visitor is still reading. With a wallet connected, it also prepares the encrypted
 * prices a real client's call needs, which takes the agent about 15 s, so it is not done for every visitor.
 */
async function warmAgent() {
  const wake = ++wakes;
  const pill = $("agent-pill");
  const text = $("agent-pill-text");
  const started = performance.now();
  pill.dataset.state = "warming";
  text.textContent = account ? "Encrypting prices, about 20 s…" : "Waking up…";
  try {
    const res = await fetch(account ? "/veiltab/warm?for=wallet" : "/veiltab/warm", { cache: "no-store" });
    const body = (await res.json()) as { warm?: boolean; cold?: boolean };
    if (wake !== wakes) return;
    if (!res.ok || !body.warm) throw new Error();
    const took = ((performance.now() - started) / 1000).toFixed(1);
    pill.dataset.state = "ready";
    text.textContent = body.cold ? `Ready, woken up in ${took} s` : "Ready";
  } catch {
    if (wake !== wakes) return;
    pill.dataset.state = "down";
    text.textContent = "Slow to wake; the first call may take longer";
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

void warmAgent();
await loadInfo();

/** After a reload, bring back the wallet that was connected, without asking for anything. */
async function restore() {
  const kind = localStorage.getItem(REMEMBER);
  if (kind === "throwaway key") return useThrowaway();
  const eth = injectedWallet();
  if (kind !== "browser wallet" || !eth) return;
  const [a] = await eth.request({ method: "eth_accounts" });
  if (a) await useInjected(eth, getAddress(a));
}

/** Wallets inject a little after load. With none present, lead with the throwaway key. */
window.setTimeout(async () => {
  await restore().catch(console.error);
  if (injectedWallet() || account) return;
  $("connect-burner").classList.add("btn--primary");
  $("connect-injected").classList.remove("btn--primary");
  if (msgEl("wallet").hidden) say("wallet", "No browser wallet found. A throwaway key works for everything on this page.");
}, 600);
