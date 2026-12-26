/** Shared by the owner's admin commands: they call the hosted agent's secret-protected routes. */
import { createPublicClient, getAddress, http, isAddress } from "viem";
import { bscTestnet } from "viem/chains";
import { deployment, siteUrl, veilTabAbi } from "../src/veiltab/chain.js";

export function flag(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

/** The agent's base URL and the tab it serves, which must be the one this checkout knows or the one in --tab. */
export async function target() {
  const base = (flag("url") ?? siteUrl()).replace(/\/+$/, "");
  const chain = createPublicClient({ chain: bscTestnet, transport: http(flag("rpc") ?? "https://bsc-testnet-rpc.publicnode.com") });
  const info = (await (await fetch(`${base}/veiltab`)).json()) as { tab?: string };
  if (!isAddress(info.tab ?? "")) throw new Error(`${base}/veiltab did not name a tab contract`);
  const tab = getAddress(info.tab!);
  const expected = getAddress(flag("tab") ?? deployment().veilTab);
  if (tab !== expected) {
    throw new Error(`${base} serves tab ${tab}, not ${expected}. Update this checkout, or pass --tab ${tab} if that contract is intended.`);
  }
  const read = <T>(functionName: string) => chain.readContract({ address: tab, abi: veilTabAbi(), functionName }) as Promise<T>;
  return { base, tab, read };
}

/** Reads the admin secret from a hidden prompt or piped stdin, never from argv or env. */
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

let entered: string | null = null;

/** One request with the secret in its Authorization header. Exits with the agent's reason when refused. */
export async function adminPost<T>(url: string, body: object): Promise<T> {
  const { protocol, hostname } = new URL(url);
  if (protocol !== "https:" && !(protocol === "http:" && ["localhost", "127.0.0.1"].includes(hostname))) throw new Error("the admin secret is only sent over HTTPS");
  const secret = (entered ??= await readSecret("VEILTAB_ADMIN_SECRET (hidden): "));
  if (secret.length < 32) throw new Error("the admin secret must be at least 32 characters");
  const res = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const out = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    const hint =
      res.status === 404 ? " (VEILTAB_ADMIN_SECRET is not set on this deployment, or it runs an older version)" : res.status === 401 ? " (secret does not match)" : "";
    console.error(`the agent answered ${res.status}: ${out.error ?? "no body"}${hint}`);
    process.exit(1);
  }
  return out;
}
