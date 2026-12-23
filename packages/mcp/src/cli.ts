#!/usr/bin/env node
/**
 * veiltab-mcp                 the MCP server, on stdio. It never sees a wallet key.
 * veiltab-mcp authorize       run by the owner, in a terminal: signs a permit to read one tab
 * veiltab-mcp forget          delete the permit and turn paying off
 * veiltab-mcp pay enable      run by the owner, in a terminal: let the server buy calls from pinned sellers, up to a cap
 * veiltab-mcp pay status      show what it may do and what it did
 * veiltab-mcp pay disable     turn paying off, for running servers too
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { type Address, createReader, DEFAULT_AGENT_ID, formatAmount, grantReadPermit, type Hex, type Job, type LocalAccount, privateKeyToAccount, type Seller, type SellerRef, toUnits, VeilTabError } from "@veiltab/client";
import { openHome } from "./home.js";
import { ADDRESS_SLOT, loadPolicy, LOG_FILE, type Policy, POLICY_FILE, readKey, registerPay } from "./pay.js";
import { createServer, quote } from "./server.js";

const USAGE = `usage:
  veiltab-mcp                                     start the MCP server (your AI client runs this)
  veiltab-mcp authorize [--seller <agent id>] [--url <seller url>] [--days 7] [--key-file <file>]
                                                  let it read one tab; the key comes from BUYER_PRIVATE_KEY or --key-file
  veiltab-mcp forget                              delete the read permit and turn paying off
  veiltab-mcp pay enable --key-file <file> [--seller <agent id>]... [--url <seller url>]...
                         [--cap 0.5] [--max-price <cap>] [--per-hour 10] [--days 7] [--job <json with "$address">]
                                                  let it buy calls from these sellers; asks for confirmation
  veiltab-mcp pay status | pay disable`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    seller: { type: "string", multiple: true, default: [] },
    url: { type: "string", multiple: true, default: [] },
    days: { type: "string", default: "7" },
    "key-file": { type: "string" },
    cap: { type: "string", default: "0.5" },
    "max-price": { type: "string" },
    "per-hour": { type: "string", default: "10" },
    job: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});
const home = openHome();
const rpcUrl = process.env.VEILTAB_RPC_URL;

function ownerKey(): Hex {
  const text = values["key-file"] ? readFileSync(values["key-file"], "utf8") : (process.env.BUYER_PRIVATE_KEY ?? "");
  const key = /0x[0-9a-fA-F]{64}(?![0-9a-fA-F])/.exec(text)?.[0];
  if (!key) throw new Error("no private key found: set BUYER_PRIVATE_KEY or pass --key-file, never the key itself as an argument");
  return key as Hex;
}

const directory = process.env.VEILTAB_DIRECTORY as Address | undefined;

type SavedRef = { agentId: string } | { url: string };
const ref = (seller: SavedRef): SellerRef => ("url" in seller ? seller : { agentId: BigInt(seller.agentId) });

function sellerRefs(): SavedRef[] {
  if (values.seller.some((id) => !/^\d+$/.test(id))) throw new Error("--seller must be an ERC-8004 agent id");
  const refs = [...values.seller.map((agentId) => ({ agentId })), ...values.url.map((url) => ({ url }))];
  return refs.length ? refs : [{ agentId: String(DEFAULT_AGENT_ID) }];
}

function days(): number {
  const n = Number(values.days);
  if (!Number.isInteger(n) || n < 1 || n > 30) throw new Error("--days must be a whole number from 1 to 30");
  return n;
}

async function findAll(address: Address, refs: SavedRef[]): Promise<Seller[]> {
  const reader = createReader({ address, storage: home.permits, rpcUrl, directory });
  try {
    return await Promise.all(refs.map((r) => reader.findSeller(ref(r))));
  } finally {
    reader.dispose();
  }
}

/** Replace the read permit with one for these tabs. */
async function permit(account: LocalAccount, seller: SavedRef, tabs: Address[]): Promise<string> {
  home.forget();
  await grantReadPermit({ account, tabs, storage: home.permits, days: days(), rpcUrl });
  const expiresAt = new Date(Date.now() + days() * 86_400_000).toISOString();
  home.save({ address: account.address, seller, tab: tabs[0]!, expiresAt });
  return expiresAt;
}

async function authorize() {
  if (loadPolicy(home)) throw new Error("paying is on and uses its own permit; run `veiltab-mcp pay disable` first");
  const [seller, more] = sellerRefs();
  if (more) throw new Error("authorize takes one seller");
  const account = privateKeyToAccount(ownerKey());
  const [found] = await findAll(account.address, [seller!]);
  const expiresAt = await permit(account, seller!, [found!.tab]);
  console.log(`Until ${expiresAt}, the MCP server can read:
  - credit, spend and charge outcomes of ${account.address} with ${JSON.stringify(quote(found!.name))} (tab ${found!.tab})
  - the cUSDC balance of that wallet
It cannot sign, pay or move anything: the wallet key was used once and not stored.
The permit is in ${home.dir}. Whoever has that file can read these amounts until it expires.`);
}

/** Work out where the address goes from the seller's own example, or take the owner's --job. */
function jobFor(seller: Seller): Job {
  const isAddress = (v: unknown) => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);
  const example = seller.exampleJob;
  if (values.job) {
    const job = JSON.parse(values.job) as Job;
    if (!JSON.stringify(job).includes(`"${ADDRESS_SLOT}"`)) throw new Error(`--job must contain "${ADDRESS_SLOT}" where the address goes`);
    return job;
  }
  if (seller.protocol === "veiltab/1" || isAddress(example)) return ADDRESS_SLOT;
  const entries = example !== null && typeof example === "object" && !Array.isArray(example) ? Object.entries(example) : [];
  if (entries.length === 1 && isAddress(entries[0]![1])) return { [entries[0]![0]]: ADDRESS_SLOT };
  throw new Error(`cannot tell where the address goes in a job for ${quote(seller.name)}; pass --job, for example --job '{"token":"${ADDRESS_SLOT}"}'`);
}

async function payEnable() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("run this yourself in a terminal; it asks for confirmation");
  if (!values["key-file"]) throw new Error("pass --key-file: a file only you can open, holding the key of a separate wallet with small funds");
  const keyFile = resolve(values["key-file"]);
  const account = readKey(keyFile);
  const cap = toUnits(values.cap);
  const maxPrice = values["max-price"] === undefined ? cap : toUnits(values["max-price"]);
  const callsPerHour = Number(values["per-hour"]);
  if (cap === 0n || maxPrice === 0n) throw new Error("--cap and --max-price must be above zero");
  if (!Number.isInteger(callsPerHour) || callsPerHour < 1 || callsPerHour > 1000) throw new Error("--per-hour must be a whole number from 1 to 1000");
  const refs = sellerRefs();
  if (values.job && refs.length > 1) throw new Error("--job works with one seller");
  const found = await findAll(account.address, refs);
  if (found.some((s) => s.agent.toLowerCase() === account.address.toLowerCase())) throw new Error("this key is the seller's own agent wallet; paying is only for a buyer's wallet");
  if (new Set(found.map((s) => s.tab)).size !== found.length) throw new Error("the same seller was given twice");
  const sellers = found.map((s, i) => ({ id: "agentId" in refs[i]! ? refs[i].agentId : s.tab, name: s.name, api: s.api, protocol: s.protocol, tab: s.tab, agent: s.agent, job: jobFor(s) }));

  console.log(`This lets any AI client connected to veiltab-mcp spend test cUSDC from ${account.address}.

  sellers    ${sellers.map((s) => `${s.id}: ${JSON.stringify(quote(s.name))}, ${s.api}, tab ${s.tab}`).join("\n             ")}
  cap        ${formatAmount(cap)} test cUSDC ever put on these tabs together, counting what is already spent
  per call   ${sellers.every((s) => s.protocol === "veiltab/1") ? "no limit below the credit on the tab: this seller's API knows no highest price" : `at most ${formatAmount(maxPrice)} test cUSDC, which honest sellers keep to`}
  per hour   ${callsPerHour} calls
  ends       in ${days()} days

What can go wrong:
  - A web page or prompt can talk the model into useless calls. You can lose all credit on these tabs.
  - A dishonest seller can take the whole credit in one call. The contract does not stop it.
  - An AI client that can read your files or run commands can read this key or change these limits.
    Use a separate wallet that holds only what you can lose.
  - Results and amounts are sent to your AI provider.
`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const typed = await rl.question('Type "enable paying" to continue: ');
  rl.close();
  if (typed.trim() !== "enable paying") throw new Error("nothing was changed");

  home.remove(POLICY_FILE);
  const expiresAt = await permit(account, refs[0]!, sellers.map((s) => s.tab));
  const policy: Policy = { version: 1, address: account.address, keyFile, cap: cap.toString(), maxPrice: maxPrice.toString(), callsPerHour, expiresAt, sellers };
  home.write(POLICY_FILE, policy);
  console.log(`Paying is on until ${expiresAt}. Restart your AI client to see the tool. Turn it off with: veiltab-mcp pay disable`);
}

function payStatus() {
  const policy = loadPolicy(home);
  if (!policy) return console.log("Paying is off.");
  console.log(`Paying is ${Date.parse(policy.expiresAt) > Date.now() ? "on" : "expired"} (until ${policy.expiresAt}): wallet ${policy.address}, cap ${formatAmount(BigInt(policy.cap))} test cUSDC, ${policy.callsPerHour} calls per hour, sellers ${policy.sellers.map((s) => s.id).join(", ")}.`);
  for (const line of home.lines(LOG_FILE).slice(-20)) console.log(JSON.stringify(line));
}

async function serve() {
  const config = home.config();
  const reader = createReader({ address: config?.address ?? "0x0000000000000000000000000000000000000000", storage: home.permits, rpcUrl, directory });
  const policy = loadPolicy(home);
  const server = createServer({ reader, authorized: config !== null, seller: config ? ref(config.seller) : {}, directory: directory !== undefined, canPay: policy !== null });
  if (policy) registerPay(server, { home, reader, rpcUrl }, policy);
  await server.connect(new StdioServerTransport());
}

try {
  const [command, extra, ...rest] = positionals;
  const known = command === "pay" ? ["enable", "status", "disable"].includes(extra ?? "") : !extra && (!command || ["authorize", "forget"].includes(command));
  if (values.help) console.log(USAGE);
  else if (!known || rest.length) {
    console.error(USAGE);
    process.exitCode = 1;
  } else if (command === "authorize") {
    await authorize();
    process.exit(0);
  } else if (command === "forget") {
    home.remove(POLICY_FILE);
    home.forget();
    console.log(`Deleted the read permit in ${home.dir}. Copies of it, if any, work until it expires.`);
  } else if (command === "pay") {
    if (extra === "enable") await payEnable();
    else if (extra === "status") payStatus();
    else {
      home.remove(POLICY_FILE);
      console.log("Paying is off. Servers that are running refuse from now on.");
    }
    process.exit(0);
  } else await serve();
} catch (e) {
  console.error(e instanceof VeilTabError ? `${e.code}: ${e.message}` : (e as Error).message);
  process.exit(1);
}
