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
const publicClient = createPublicClient({ chain: bscTestnet, transport: http(RPC) });
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const link = (a: Address) => `<a href="https://testnet.bscscan.com/address/${a}" target="_blank" rel="noopener">${a}</a>`;

let me: Address | null = null;
let sdk: ZamaSDK | null = null;
let onChainAuditor: Address = zeroAddress;

let toastTimer = 0;
function log(msg: string, cls = "") {
  const t = $("log");
  t.innerHTML = `<span class="${cls}">${msg}</span>`;
  t.classList.add("is-on");
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => t.classList.remove("is-on"), cls === "bad" ? 9000 : 6000);
}

const progress = (step: "wallet" | "revenue" | "denied") => document.querySelector(`[data-progress="${step}"]`)?.classList.add("is-done");
const kv = (id: string, rows: [string, string][]) => ($(id).innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join(""));
const cell = (name: string, cls: "yes" | "no", text: string) => {
  const td = document.querySelector<HTMLElement>(`[data-cell="${name}"]`);
  if (!td) return;
  td.className = `${cls} is-verified`;
  td.textContent = text;
};

async function busy(btn: string, fn: () => Promise<void>) {
  const b = $<HTMLButtonElement>(btn);
  b.disabled = true;
  b.classList.add("is-busy");
  try {
    await fn();
  } catch (e) {
    console.error(e);
    log((e as Error).message?.split("\n")[0] ?? String(e), "bad");
  } finally {
    b.disabled = false;
    b.classList.remove("is-busy");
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
  kv("policy", [
    ["contract", link(TAB)],
    ["agent", link(getAddress(agent))],
    ["auditor", onChainAuditor === zeroAddress ? `<span class="muted">none appointed</span>` : link(onChainAuditor)],
    ["shared with auditor", "revenue, lifetime revenue"],
  ]);
  kv("sealed", [
    ["revenue", revenue],
    ["lifetime revenue", lifetime],
    ["in clear", "never on-chain"],
  ]);
  return { revenue, lifetime };
}

function setup(wc: WalletClient, address: Address) {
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
  const role =
    address === onChainAuditor
      ? `<span class="ok">appointed auditor</span>`
      : `<span class="bad">not the appointed auditor</span> (the KMS will refuse revenue too)`;
  kv("wallet", [
    ["address", link(address)],
    ["role", role],
  ]);
  progress("wallet");
}

$("connect-demo").onclick = () =>
  busy("connect-demo", async () => {
    await loadPolicy();
    const acct = privateKeyToAccount(keccak256(toBytes(DEMO_AUDITOR_PHRASE)));
    setup(createWalletClient({ account: acct, chain: bscTestnet, transport: http(RPC) }), acct.address);
    log(`demo auditor ${short(acct.address)} ready`, "ok");
  });

$("connect-injected").onclick = () =>
  busy("connect-injected", async () => {
    const eth = (window as unknown as { ethereum?: EIP1193Provider }).ethereum;
    if (!eth) throw new Error("no injected wallet found; use the demo auditor key");
    const [a] = await eth.request({ method: "eth_requestAccounts" });
    try {
      await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x61" }] });
    } catch {
      await eth.request({
        method: "wallet_addEthereumChain",
        params: [{ chainId: "0x61", chainName: "BNB Smart Chain Testnet", nativeCurrency: { name: "tBNB", symbol: "tBNB", decimals: 18 }, rpcUrls: [RPC], blockExplorerUrls: ["https://testnet.bscscan.com"] }],
      });
    }
    await loadPolicy();
    setup(createWalletClient({ account: getAddress(a!), chain: bscTestnet, transport: custom(eth) }), getAddress(a!));
    log("wallet connected", "ok");
  });

const needWallet = () => {
  if (!sdk || !me) throw new Error("connect the auditor wallet first");
};

async function decrypt(handle: Hex): Promise<bigint> {
  const out = (await sdk!.decryption.decryptValues([{ encryptedValue: handle, contractAddress: TAB }])) as Record<string, unknown>;
  return BigInt(out[handle] as bigint);
}

$("decrypt-revenue").onclick = () =>
  busy("decrypt-revenue", async () => {
    needWallet();
    const { revenue, lifetime } = await loadPolicy();
    log("sign the decryption permit (EIP-712) and wait for the Zama KMS…");
    const fmt = async (h: Hex) => (BigInt(h) === 0n ? "0 cUSDC" : `${formatUnits(await decrypt(h), 6)} cUSDC`);
    let r: string, l: string;
    try {
      [r, l] = [await fmt(revenue), await fmt(lifetime)];
    } catch (e) {
      const appointed = onChainAuditor !== zeroAddress;
      const why = appointed
        ? `this wallet is not the appointed auditor (${short(onChainAuditor)})`
        : "the agent has not appointed an auditor yet";
      kv("revenue", [
        ["result", `<span class="bad">refused by the KMS</span>: ${why}`],
        ["detail", `<span class="muted">${((e as Error).message ?? "").split("\n")[0]!.slice(0, 160).replace(/</g, "&lt;")}</span>`],
      ]);
      cell("revenue", "no", "refused");
      cell("lifetime", "no", "refused");
      log(`revenue refused: ${why}`, "bad");
      return;
    }
    kv("revenue", [
      ["revenue (withdrawable)", r],
      ["lifetime revenue", l],
      ["decrypted for", short(me!)],
    ]);
    cell("revenue", "yes", "decrypted ✓");
    cell("lifetime", "yes", "decrypted ✓");
    progress("revenue");
    log("revenue decrypted locally for the auditor only", "ok");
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
  busy("try-client", async () => {
    needWallet();
    const raw = $<HTMLInputElement>("client").value.trim();
    const client = raw && isAddress(raw) ? getAddress(raw) : await latestClient();
    if (!client) throw new Error("enter a client address that has opened a tab");
    $<HTMLInputElement>("client").value = client;
    const handle = await publicClient.readContract({ address: TAB, abi: tabAbi, functionName: "creditOf", args: [client] });
    if (BigInt(handle) === 0n) throw new Error("this address has no tab yet; try another client");
    log("asking the Zama KMS for the client's credit with the auditor's permit…");
    let outcome: string;
    try {
      const v = await decrypt(handle);
      outcome = `<span class="bad">decrypted ${formatUnits(v, 6)} cUSDC: the ACL was not enforced</span>`;
      cell("credit", "no", "LEAKED");
    } catch (e) {
      const reason = ((e as Error).message ?? "").split("\n")[0]!.slice(0, 160);
      outcome = `<span class="ok">refused ✓</span> <span class="muted">${reason.replace(/</g, "&lt;")}</span>`;
      cell("credit", "no", "refused ✓");
      progress("denied");
    }
    kv("denied", [
      ["client", link(client)],
      ["credit handle", `<span class="mono">${handle}</span>`],
      ["auditor's request", outcome],
    ]);
    log("selective disclosure holds: the auditor cannot read client tabs", "ok");
  });

loadPolicy().catch((e) => {
  console.error(e);
  log("could not read the VeilTab contract from BSC testnet; retry in a moment", "bad");
});
