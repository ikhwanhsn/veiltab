/**
 * Appoint the VeilTab revenue auditor through the hosted agent's admin route.
 *
 *   pnpm appoint-auditor                       # demo auditor, https://veiltab.vercel.app
 *   pnpm appoint-auditor --auditor 0x… --url https://…
 *
 * The admin secret is read from a hidden prompt (or piped stdin), never from argv or env, and is
 * only ever sent in the Authorization header of one HTTPS request.
 */
import { createPublicClient, getAddress, http, isAddress, keccak256, parseAbi, toBytes, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { bscTestnet } from "viem/chains";

const DEMO_AUDITOR_PHRASE = "veiltab:demo-auditor:v1";
const DEFAULT_TAB: Address = "0x8fae508e2211df38b969afb9809082fd8bb2488e";

function flag(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

async function readSecret(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    let piped = "";
    for await (const chunk of stdin) piped += chunk;
    return piped.trim();
  }
  stdin.setRawMode(true);
  process.stderr.write(prompt);
  stdin.resume();
  stdin.setEncoding("utf8");
  return new Promise((resolve, reject) => {
    let value = "";
    const done = (err?: Error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener("data", onData);
      process.stderr.write("\n");
      if (err) reject(err);
      else resolve(value.trim());
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") return done();
        if (ch === "\u0003") return done(new Error("cancelled"));
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

const base = (flag("url") ?? "https://veiltab.vercel.app").replace(/\/+$/, "");
const tab = getAddress(flag("tab") ?? DEFAULT_TAB);
const rawAuditor = flag("auditor");
if (rawAuditor && !isAddress(rawAuditor)) throw new Error(`--auditor is not an address: ${rawAuditor}`);
const auditor = rawAuditor ? getAddress(rawAuditor) : privateKeyToAccount(keccak256(toBytes(DEMO_AUDITOR_PHRASE))).address;

const chain = createPublicClient({ chain: bscTestnet, transport: http(flag("rpc") ?? "https://bsc-testnet-rpc.publicnode.com") });
const abi = parseAbi(["function auditor() view returns (address)"]);
const before = await chain.readContract({ address: tab, abi, functionName: "auditor" });
console.log(`tab ${tab}\ncurrent auditor ${before}\nappointing      ${auditor}${rawAuditor ? "" : " (public demo auditor)"}\nvia             ${base}/veiltab/admin/auditor`);
if (getAddress(before) === auditor) {
  console.log("already appointed; nothing to do");
  process.exit(0);
}

const secret = await readSecret("VEILTAB_ADMIN_SECRET (hidden): ");
if (secret.length < 32) throw new Error("the admin secret must be at least 32 characters");

const res = await fetch(`${base}/veiltab/admin/auditor`, {
  method: "POST",
  headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
  body: JSON.stringify({ auditor }),
});
const body = (await res.json().catch(() => ({}))) as { txHash?: string; error?: string };
if (!res.ok) {
  const hint = res.status === 404 ? " (VEILTAB_ADMIN_SECRET is not set on this deployment yet)" : res.status === 401 ? " (secret does not match)" : "";
  console.error(`admin route answered ${res.status}: ${body.error ?? "no body"}${hint}`);
  process.exit(1);
}
console.log(`setAuditor tx  https://testnet.bscscan.com/tx/${body.txHash}`);
const after = await chain.readContract({ address: tab, abi, functionName: "auditor" });
console.log(getAddress(after) === auditor ? `on-chain auditor is now ${after}` : `warning: on-chain auditor reads ${after}; check the tx`);
