import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "@fontsource/instrument-serif/latin-400.css";
import "@fontsource/instrument-serif/latin-400-italic.css";
import "./styles/base.css";
import "./styles/site.css";

const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const HEX = "0123456789abcdef";

export function randomHex(len: number): string {
  let s = "";
  for (let i = 0; i < len; i++) s += HEX[(Math.random() * 16) | 0];
  return s;
}

/** Morph an element's text into `target` through random hex, like a value being encrypted or decrypted. */
export function scramble(el: HTMLElement, target: string, duration = 650): void {
  if (reduced) {
    el.textContent = target;
    return;
  }
  const start = performance.now();
  const from = el.textContent ?? "";
  const len = Math.max(from.length, target.length);
  const token = Symbol();
  (el as HTMLElement & { _s?: symbol })._s = token;
  const tick = (now: number) => {
    if ((el as HTMLElement & { _s?: symbol })._s !== token) return;
    const p = Math.min(1, (now - start) / duration);
    const settled = Math.floor(p * len);
    let out = "";
    for (let i = 0; i < len; i++) {
      if (i < settled) out += target[i] ?? "";
      else if (i < target.length || i < from.length) out += target[i] === " " ? " " : HEX[(Math.random() * 16) | 0];
    }
    el.textContent = out;
    if (p < 1) requestAnimationFrame(tick);
    else el.textContent = target;
  };
  requestAnimationFrame(tick);
}

function nav() {
  const navEl = document.querySelector<HTMLElement>("[data-nav]");
  if (!navEl) return;
  const onScroll = () => navEl.classList.toggle("is-scrolled", window.scrollY > 8);
  onScroll();
  window.addEventListener("scroll", onScroll, { passive: true });
  const toggle = navEl.querySelector<HTMLButtonElement>("[data-nav-toggle]");
  toggle?.addEventListener("click", () => {
    const open = navEl.classList.toggle("is-open");
    toggle.setAttribute("aria-expanded", String(open));
    toggle.setAttribute("aria-label", open ? "Close menu" : "Open menu");
  });
  navEl.querySelectorAll(".nav__links a").forEach((a) =>
    a.addEventListener("click", () => {
      navEl.classList.remove("is-open");
      toggle?.setAttribute("aria-expanded", "false");
    }),
  );
}

function reveals() {
  const els = document.querySelectorAll<HTMLElement>(".reveal, [data-observe]");
  if (reduced || !("IntersectionObserver" in window)) {
    els.forEach((el) => el.classList.add("is-in"));
    return;
  }
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (e.isIntersecting) {
          e.target.classList.add("is-in");
          io.unobserve(e.target);
        }
      }
    },
    { rootMargin: "0px 0px -10% 0px", threshold: 0.12 },
  );
  els.forEach((el) => io.observe(el));
}

function spotlight() {
  document.querySelectorAll<HTMLElement>(".spot").forEach((el) => {
    el.addEventListener("pointermove", (ev) => {
      const r = el.getBoundingClientRect();
      el.style.setProperty("--mx", `${ev.clientX - r.left}px`);
      el.style.setProperty("--my", `${ev.clientY - r.top}px`);
    });
  });
}

function cipherField() {
  document.querySelectorAll<HTMLElement>("[data-cipherfield]").forEach((el) => {
    const lines: string[] = [];
    for (let i = 0; i < 70; i++) lines.push(Array.from({ length: 6 }, () => "0x" + randomHex(22)).join("   "));
    el.textContent = lines.join("\n");
  });
}

function copyButtons() {
  document.querySelectorAll<HTMLButtonElement>("[data-copy]").forEach((b) =>
    b.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(b.dataset.copy!);
        b.textContent = "copied";
        b.classList.add("is-done");
        setTimeout(() => {
          b.textContent = "copy";
          b.classList.remove("is-done");
        }, 1400);
      } catch {
        b.textContent = "select";
      }
    }),
  );
}

/** Hero: a payment packet travels client → VeilTab → agent and turns into ciphertext on the way. */
function heroFlow() {
  const stage = document.querySelector<HTMLElement>("[data-flow]");
  if (!stage) return;
  const packet = stage.querySelector<HTMLElement>(".packet")!;
  const nodes = [...stage.querySelectorAll<HTMLElement>(".node")];
  const log = document.querySelector<HTMLElement>("[data-flow-log]")!;
  const pathA = stage.querySelector<SVGPathElement>("#flow-a")!;
  const pathB = stage.querySelector<SVGPathElement>("#flow-b")!;
  const svg = stage.querySelector<SVGSVGElement>("svg.paths")!;

  const addLog = (k: string, v: string, cls = "") => {
    const row = document.createElement("div");
    row.innerHTML = `<span class="k">${k}</span><span class="v ${cls}">${v}</span>`;
    log.prepend(row);
    while (log.children.length > 6) log.lastElementChild!.remove();
  };
  const toStage = (p: DOMPoint) => {
    const vb = svg.viewBox.baseVal;
    const r = svg.getBoundingClientRect();
    const sr = stage.getBoundingClientRect();
    return { x: ((p.x - vb.x) / vb.width) * r.width + (r.left - sr.left), y: ((p.y - vb.y) / vb.height) * r.height + (r.top - sr.top) };
  };
  const travel = (path: SVGPathElement, ms: number) =>
    new Promise<void>((resolve) => {
      const len = path.getTotalLength();
      const t0 = performance.now();
      const step = (now: number) => {
        const p = Math.min(1, (now - t0) / ms);
        const e = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
        const pt = toStage(path.getPointAtLength(e * len));
        packet.style.transform = `translate(${pt.x}px, ${pt.y}px) translate(-50%, -50%)`;
        if (p < 1) requestAnimationFrame(step);
        else resolve();
      };
      requestAnimationFrame(step);
    });
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const active = (i: number) => nodes.forEach((n, j) => n.classList.toggle("is-active", i === j));
  const prices = ["0.05", "0.03", "0.12", "0.08"];

  if (reduced) {
    const pt = toStage(pathA.getPointAtLength(pathA.getTotalLength()));
    packet.style.transform = `translate(${pt.x}px, ${pt.y}px) translate(-50%, -50%)`;
    packet.textContent = "0x" + randomHex(12);
    packet.classList.add("is-cipher");
    addLog("charge()", "price=0x" + randomHex(20) + "…", "c");
    addLog("deposit()", "amount=0x" + randomHex(20) + "…", "c");
    return;
  }

  let round = 0;
  let running = true;
  document.addEventListener("visibilitychange", () => {
    running = !document.hidden;
    if (running) loop();
  });
  let looping = false;
  async function loop() {
    if (looping) return;
    looping = true;
    while (running) {
      const price = prices[round++ % prices.length]!;
      packet.classList.remove("is-cipher");
      packet.textContent = `${price} cUSDC`;
      active(0);
      addLog("client", `signs request #${randomHex(6)}`, "");
      await wait(500);
      await travel(pathA, 1500);
      active(1);
      scramble(packet, "0x" + randomHex(12), 700);
      packet.classList.add("is-cipher");
      addLog("charge()", `price=0x${randomHex(24)}…`, "c");
      await wait(900);
      addLog("FHE.le", `ok=0x${randomHex(24)}…`, "c");
      await wait(500);
      await travel(pathB, 1500);
      active(2);
      scramble(packet, "covered ✓", 600);
      addLog("agent", "decrypts ok → serves job", "g");
      await wait(1700);
      active(-1);
    }
    looping = false;
  }
  const io = new IntersectionObserver(([e]) => {
    if (e?.isIntersecting) {
      running = !document.hidden;
      loop();
    } else running = false;
  });
  io.observe(stage);
}

/** Problem section: toggle the same explorer rows between today's public rails and VeilTab. */
function explorer() {
  const box = document.querySelector<HTMLElement>("[data-explorer]");
  if (!box) return;
  const buttons = box.querySelectorAll<HTMLButtonElement>("[data-mode]");
  const foot = box.querySelector<HTMLElement>("[data-explorer-foot]")!;
  const set = (mode: string) => {
    box.dataset.mode = mode;
    buttons.forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.mode === mode)));
    box.querySelectorAll<HTMLElement>(".amt").forEach((el) => {
      scramble(el, mode === "public" ? el.dataset.clear! : "0x" + randomHex(10) + "…", 500);
    });
    foot.textContent =
      mode === "public"
        ? "Anyone can rebuild this agent's price list, revenue and each client's remaining balance."
        : "Same activity on VeilTab: addresses and timing stay visible, every amount is an FHE ciphertext.";
  };
  buttons.forEach((b) => b.addEventListener("click", () => set(b.dataset.mode!)));
  set("public");
  if (!reduced) {
    let auto = window.setInterval(() => set(box.dataset.mode === "public" ? "veiltab" : "public"), 4200);
    box.addEventListener("pointerenter", () => clearInterval(auto));
    box.addEventListener("focusin", () => clearInterval(auto));
  }
}

/** Who-can-decrypt matrix: switch perspective, values decrypt or stay ciphertext. */
function matrix() {
  const box = document.querySelector<HTMLElement>("[data-matrix]");
  if (!box) return;
  const tabs = box.querySelectorAll<HTMLButtonElement>("[role=tab]");
  const rows = box.querySelectorAll<HTMLElement>(".mrow");
  const note = box.querySelector<HTMLElement>("[data-matrix-note]")!;
  const notes: Record<string, string> = {
    public: "An indexer, a competitor or a block explorer: they see that activity happened, never how much.",
    client: "The client decrypts its own tab with an EIP-712 permit. It never sees the agent's other customers.",
    agent: "The agent learns only what it needs to serve and account: outcomes, spend per client, its revenue.",
    auditor: "An accountant the agent appoints sees revenue for tax and audit, and nothing about individual clients.",
  };
  const set = (who: string) => {
    tabs.forEach((t) => t.setAttribute("aria-selected", String(t.dataset.who === who)));
    rows.forEach((r) => {
      const can = (r.dataset.can ?? "").split(" ").includes(who);
      const val = r.querySelector<HTMLElement>(".mrow__val")!;
      const lock = r.querySelector<HTMLElement>(".lock")!;
      val.classList.toggle("is-clear", can);
      val.classList.toggle("is-cipher", !can);
      lock.classList.toggle("is-open", can);
      lock.textContent = can ? "decrypts" : "sealed";
      scramble(val, can ? r.dataset.clear! : r.dataset.cipher!, 550);
    });
    note.textContent = notes[who] ?? "";
  };
  rows.forEach((r) => (r.dataset.cipher = "0x" + randomHex(28) + "…"));
  tabs.forEach((t) => {
    t.addEventListener("click", () => set(t.dataset.who!));
    t.addEventListener("keydown", (e) => {
      const list = [...tabs];
      const i = list.indexOf(t);
      const next = e.key === "ArrowRight" ? list[(i + 1) % list.length] : e.key === "ArrowLeft" ? list[(i - 1 + list.length) % list.length] : null;
      if (next) {
        next.focus();
        next.click();
      }
    });
  });
  set("public");
}

function timeline() {
  const tl = document.querySelector<HTMLElement>("[data-timeline]");
  if (!tl) return;
  const fill = tl.querySelector<HTMLElement>(".timeline__fill")!;
  const update = () => {
    const r = tl.getBoundingClientRect();
    const progress = Math.min(1, Math.max(0, (window.innerHeight * 0.6 - r.top) / r.height));
    fill.style.setProperty("--fill", `${progress * (r.height - 16)}px`);
  };
  if (reduced) {
    fill.style.setProperty("--fill", `${tl.getBoundingClientRect().height - 16}px`);
    return;
  }
  update();
  window.addEventListener("scroll", () => requestAnimationFrame(update), { passive: true });
  window.addEventListener("resize", update);
}

function toc() {
  const links = [...document.querySelectorAll<HTMLAnchorElement>(".toc a")];
  if (!links.length) return;
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (e.isIntersecting) links.forEach((l) => l.classList.toggle("is-active", l.hash === `#${e.target.id}`));
      }
    },
    { rootMargin: "-30% 0px -60% 0px" },
  );
  links.forEach((l) => {
    const t = document.querySelector(l.hash);
    if (t) io.observe(t);
  });
}

document.documentElement.classList.remove("no-js");
nav();
cipherField();
reveals();
spotlight();
copyButtons();
heroFlow();
explorer();
matrix();
timeline();
toc();

/**
 * The agent API is a serverless function; a page view is the earliest hint that someone may pay
 * for a call, so wake it in the background (the dApp shows the warm-up status itself).
 */
function prewarmAgent() {
  if (document.body.classList.contains("app")) return;
  const go = () => void fetch("/veiltab/warm", { cache: "no-store", keepalive: true }).catch(() => {});
  if ("requestIdleCallback" in window) window.requestIdleCallback(go, { timeout: 3000 });
  else setTimeout(go, 1500);
}
prewarmAgent();
