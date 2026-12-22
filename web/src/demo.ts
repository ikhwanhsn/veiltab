import "./demo.css";

interface Line {
  ms: number;
  kind: string;
  text: string;
  tx?: string;
  latencyMs?: number;
}

const body = document.querySelector<HTMLOListElement>("[data-term-body]")!;
const title = document.querySelector<HTMLElement>("[data-term-title]")!;
const scan = (tx: string) => `https://testnet.bscscan.com/tx/${tx}`;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

let speed = 4;
let run = 0;

function render(line: Line): HTMLLIElement {
  const li = document.createElement("li");
  li.className = `k-${line.kind}`;
  let html = esc(line.text);
  if (line.tx) {
    const shortTx = /0x[0-9a-f]{8}…[0-9a-f]{4}/i;
    html = shortTx.test(html)
      ? html.replace(shortTx, (m) => `<a href="${scan(line.tx!)}" target="_blank" rel="noopener">${m}</a>`)
      : `${html} <a href="${scan(line.tx)}" target="_blank" rel="noopener">tx</a>`;
  }
  li.innerHTML = `<time>${(line.ms / 1000).toFixed(1)}s</time><span>${html}</span>`;
  return li;
}

async function replay(lines: Line[]) {
  const id = ++run;
  body.innerHTML = "";
  let prev = 0;
  for (const line of lines) {
    // Real timing, compressed by the chosen speed and capped so long waits stay watchable.
    const wait = reduced ? 0 : Math.min((line.ms - prev) / speed, 2200);
    prev = line.ms;
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    if (id !== run) return;
    body.querySelector(".cursor")?.classList.remove("cursor");
    const li = render(line);
    li.classList.add("cursor");
    body.append(li);
    body.scrollTop = body.scrollHeight;
  }
}

function trail(lines: Line[]) {
  const list = document.querySelector<HTMLElement>("[data-txs]")!;
  const seen = new Set<string>();
  const rows = lines.filter((l) => l.tx && !seen.has(l.tx) && seen.add(l.tx));
  list.innerHTML = rows
    .map((l) => {
      const label = l.text.replace(/\s*0x[0-9a-f]{8}…[0-9a-f]{4}.*$/i, "").replace(/^·\s*/, "");
      return `<tr><td>${esc(label)}</td><td class="num"><a class="mono" href="${scan(l.tx!)}" target="_blank" rel="noopener">${l.tx!.slice(0, 10)}…${l.tx!.slice(-4)}</a></td></tr>`;
    })
    .join("");
}

async function main() {
  const res = await fetch("./demo/buyer-run.jsonl", { cache: "no-store" });
  if (!res.ok) throw new Error(`recorded run returned ${res.status}`);
  const lines = (await res.text())
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Line);
  const meta = lines.find((l) => l.kind === "meta") as (Line & { recordedAt?: string; seller?: string }) | undefined;
  const shown = lines.filter((l) => l.kind !== "meta");
  if (meta?.recordedAt) title.textContent = `pnpm demo · recorded ${meta.recordedAt.slice(0, 16).replace("T", " ")} UTC against ${new URL(meta.seller ?? location.href).host}`;
  trail(shown);

  const speeds = document.querySelectorAll<HTMLButtonElement>("[data-speed]");
  speeds.forEach((b) =>
    b.addEventListener("click", () => {
      speed = Number(b.dataset.speed);
      speeds.forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
      void replay(shown);
    }),
  );
  document.querySelector("[data-replay]")!.addEventListener("click", () => void replay(shown));

  const io = new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting)) {
      io.disconnect();
      void replay(shown);
    }
  });
  io.observe(body);
}

main().catch((e) => {
  console.error(e);
  body.innerHTML = `<li class="k-fail"><time></time><span>The recorded run could not be loaded. Reload the page to try again.</span></li>`;
  document.querySelector("[data-txs]")!.innerHTML = `<tr><td colspan="2" class="muted">The recorded run could not be loaded.</td></tr>`;
});
