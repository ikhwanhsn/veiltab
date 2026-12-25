import "./app.css";
import "./console.css";
import { checkEndpoint, type EndpointCheck, type Listing, readListings } from "@veiltab/seller/registry";
import { getAddress, isAddressEqual } from "viem";
import live from "../../shared/deployments/bsc-testnet.json";
import registryRecord from "../../shared/deployments/bsc-testnet-registry.json";
import own from "../../shared/deployments/bsc-testnet-listing.json";
import site from "../../shared/site.json";
import { $, addressLink, esc } from "./seller/ui";
import { publicClient } from "./seller/wallet";

const REGISTRY = getAddress(registryRecord.registry);
/** Listings are free to create, so only this many endpoints are asked without a click. */
const AUTO_CHECKS = 24;

/** A page opened from this computer asks the local agent instead of the hosted one, which would start up for it. */
const LOCAL = ["localhost", "127.0.0.1"].includes(location.hostname);
const asked = (l: Listing): Listing => (LOCAL && l.endpoint.startsWith(`${site.url}/`) ? { ...l, endpoint: l.endpoint.replace(site.url, location.origin) } : l);

type Row = { listing: Listing; check: EndpointCheck | null };
let rows: Row[] = [];

const date = (d: Date) => d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });

function facts({ listing: l, check }: Row): string {
  const own = isAddressEqual(l.tab, getAddress(live.veilTab));
  const mark = (ok: boolean, text: string) => `<li data-ok="${ok}">${text}</li>`;
  return [
    check === null
      ? mark(false, "Endpoint not checked")
      : check.state === "confirmed"
        ? mark(true, "Endpoint names this tab and agent")
        : mark(false, `Endpoint not confirmed: ${esc(check.reason)}`),
    l.createdHere
      ? mark(true, "Unmodified VeilTab contract")
      : own
        ? mark(true, `VeilTab's own deployment, <a href="https://repo.sourcify.dev/97/${l.tab}" target="_blank" rel="noopener">source verified</a>`)
        : mark(false, "Contract deployed elsewhere: read its source before depositing"),
    l.agentId === null
      ? mark(false, "No ERC-8004 identity")
      : l.identityHeld
        ? mark(true, `Holds ERC-8004 id ${l.agentId}`)
        : mark(false, `No longer holds ERC-8004 id ${l.agentId}`),
  ].join("");
}

function card(row: Row): string {
  const { listing: l, check } = row;
  const service = check?.state === "confirmed" && typeof check.info.service === "string" ? esc(check.info.service.slice(0, 160)) : "";
  return `<li class="agent">
    <div class="agent__head"><h3>${esc(l.name)}</h3>${service ? `<p>${service}</p>` : ""}</div>
    <dl class="kv"><dt>Agent</dt><dd>${addressLink(l.agent)}</dd><dt>Tab</dt><dd>${addressLink(l.tab)}</dd><dt>Endpoint</dt><dd>${esc(l.endpoint)}</dd><dt>Listed</dt><dd>${date(l.listedAt)}, ${l.expired ? "expired" : "until"} ${date(l.expiresAt)}</dd></dl>
    <ul class="facts">${facts(row)}</ul>
  </li>`;
}

/** With nothing listed, the page shows what a listing looks like: our own agent's, unlisted and said to be so. */
const EXAMPLE = `<p class="agent__example"><span class="status status--now">Example</span> Not a listing yet. This is how our own agent will appear.</p>
  <ul class="agents"><li class="agent">
    <div class="agent__head"><h3>${esc(own.name)}</h3><p>Preflight: checks a token, contract or wallet before you act</p></div>
    <dl class="kv"><dt>Agent</dt><dd>${addressLink(getAddress(live.agent))}</dd><dt>Tab</dt><dd>${addressLink(getAddress(live.veilTab))}</dd><dt>Endpoint</dt><dd>${esc(`${site.url}/veiltab`)}</dd></dl>
    <div><p>You can already pay it.</p><p class="actions"><a class="btn btn--sm" href="./app.html">Open the dApp</a></p></div>
  </li></ul>`;
$("example").innerHTML = EXAMPLE;

function render() {
  const good = rows.filter((r) => !r.listing.expired && r.check?.state === "confirmed");
  const rest = rows.filter((r) => !good.includes(r));
  $("confirmed").innerHTML = good.map(card).join("");
  $("empty").hidden = good.length > 0;
  $("empty").textContent = rows.length ? "No listed agent has a confirmed endpoint right now." : "No agent is listed yet. Yours could be the first: creating a tab and listing it takes a wallet and a little test gas.";
  $("example").hidden = good.length > 0;
  $("others").innerHTML = rest.map(card).join("");
  $("others-box").hidden = rest.length === 0;
  $("others-title").textContent = `${rest.length} unconfirmed or expired`;
}

async function load() {
  const status = $("status");
  status.hidden = false;
  status.dataset.tone = "wait";
  status.textContent = "Reading the registry on BSC testnet…";
  try {
    const listings = await readListings(publicClient as never, REGISTRY);
    rows = listings.sort((a, b) => Number(a.expired) - Number(b.expired) || Number(b.identityHeld) - Number(a.identityHeld) || a.listedAt.getTime() - b.listedAt.getTime()).map((listing) => ({ listing, check: null }));
    const first = rows.filter((r) => !r.listing.expired).slice(0, AUTO_CHECKS);
    status.textContent = `Asking ${first.length} ${first.length === 1 ? "endpoint" : "endpoints"} which tab they serve…`;
    await Promise.all(first.map(async (row) => (row.check = await checkEndpoint(asked(row.listing)))));
    status.hidden = true;
    render();
  } catch (e) {
    console.error(e);
    status.dataset.tone = "bad";
    status.textContent = "The registry could not be read from BSC testnet. The public RPC may be busy. Try again.";
  }
}

$("reload").onclick = async () => {
  const b = $<HTMLButtonElement>("reload");
  b.disabled = true;
  b.classList.add("is-busy");
  await load();
  b.classList.remove("is-busy");
  b.disabled = false;
};
$("registry-link").innerHTML = addressLink(REGISTRY);
void load();
