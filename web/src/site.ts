import "@fontsource-variable/besley/wght.css";
import "@fontsource-variable/archivo/wght.css";
import "@fontsource/ibm-plex-mono/latin-400.css";
import "@fontsource/ibm-plex-mono/latin-500.css";
import "@fontsource/ibm-plex-mono/latin-600.css";
import "./styles/base.css";
import "./styles/site.css";
import "./styles/art.css";

function nav() {
  const navEl = document.querySelector<HTMLElement>("[data-nav]");
  const toggle = navEl?.querySelector<HTMLButtonElement>("[data-nav-toggle]");
  if (!navEl || !toggle) return;
  const set = (open: boolean) => {
    navEl.classList.toggle("is-open", open);
    toggle.setAttribute("aria-expanded", String(open));
    toggle.textContent = open ? "Close" : "Menu";
  };
  toggle.addEventListener("click", () => set(!navEl.classList.contains("is-open")));
  navEl.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && navEl.classList.contains("is-open")) {
      set(false);
      toggle.focus();
    }
  });
  navEl.querySelectorAll(".nav__links a").forEach((a) => a.addEventListener("click", () => set(false)));
}

function copyButtons() {
  document.querySelectorAll<HTMLButtonElement>("[data-copy]").forEach((b) => {
    const label = b.textContent ?? "Copy";
    b.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(b.dataset.copy!);
        b.textContent = "Copied";
      } catch {
        b.textContent = "Copy failed";
      }
      setTimeout(() => (b.textContent = label), 1400);
    });
  });
}

/** The same tab statement read by four parties: a figure is marked when the reader may decrypt it, sealed when not. */
function statement() {
  const box = document.querySelector<HTMLElement>("[data-statement]");
  if (!box) return;
  const tabs = [...box.querySelectorAll<HTMLButtonElement>("[role=tab]")];
  const figs = box.querySelectorAll<HTMLElement>(".fig[data-can]");
  const note = box.querySelector<HTMLElement>("[data-statement-note]")!;
  const panel = box.querySelector<HTMLElement>("[role=tabpanel]")!;
  const notes: Record<string, string> = {
    public: note.textContent ?? "",
    client: "The client decrypts its own credit and spend with an EIP-712 permit and learns whether each charge was covered. It cannot decrypt the price handle or the agent's revenue.",
    agent: "The agent knows the prices it set and decrypts one yes or no per charge. It can read what this client has spent in total, but not how much credit the client has left.",
    auditor: "An auditor opens nothing here, not even the running revenue: its change after one charge would be that client's price. It gets one total per closed period, and only if at least three clients paid.",
  };
  const set = (who: string) => {
    box.dataset.reader = who;
    for (const t of tabs) {
      const on = t.dataset.who === who;
      t.setAttribute("aria-selected", String(on));
      t.tabIndex = on ? 0 : -1;
      if (on) panel.setAttribute("aria-labelledby", t.id);
    }
    for (const f of figs) {
      const can = (f.dataset.can ?? "").split(" ").includes(who);
      const was = f.classList.contains("is-clear");
      f.classList.toggle("is-clear", can);
      f.classList.toggle("is-sealed", !can);
      f.textContent = can ? f.dataset.clear! : f.dataset.handle!;
      if (was !== can) {
        f.classList.toggle("lift", can);
      }
    }
    note.textContent = notes[who] ?? "";
  };
  tabs.forEach((t, i) => {
    t.addEventListener("click", () => set(t.dataset.who!));
    t.addEventListener("keydown", (e) => {
      const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
      if (!step) return;
      e.preventDefault();
      const next = tabs[(i + step + tabs.length) % tabs.length]!;
      next.focus();
      set(next.dataset.who!);
    });
  });
}

/** Home: the record of one paid call on a clipboard. Its seals come off for whoever may decrypt that line. */
function board() {
  const sheet = document.querySelector<HTMLElement>("[data-board]");
  const keys = [...document.querySelectorAll<HTMLButtonElement>("[data-who-keys] button")];
  if (!sheet || !keys.length) return;
  const line = document.querySelector<HTMLElement>("[data-who-say]")!;
  const count = document.querySelector<HTMLElement>("[data-who-n]")!;
  const text: Record<string, string> = {
    public: line.textContent ?? "",
    client: "A client reads its own credit and spend, and whether each charge was covered. That tells it its own price. It never sees another client's.",
    agent: "The agent knows the prices it set and what each client has spent. It cannot see how much credit a client has left.",
    auditor: "An auditor gets one number per closed period: the total. Never a single price, spend or balance.",
  };
  const set = (who: string) => {
    sheet.dataset.as = who;
    let open = 0;
    for (const li of sheet.querySelectorAll<HTMLElement>("li[data-can]")) {
      const can = li.dataset.can!.split(" ").includes(who);
      if (can) li.style.setProperty("--i", String(open++));
      li.classList.toggle("is-open", can);
      li.querySelector(".board__seal")!.setAttribute("aria-hidden", String(can));
      li.querySelector(".board__clear")!.setAttribute("aria-hidden", String(!can));
    }
    count.textContent = String(open);
    line.textContent = text[who] ?? "";
    for (const b of keys) b.setAttribute("aria-pressed", String(b.dataset.as === who));
  };
  for (const b of keys) b.addEventListener("click", () => set(b.dataset.as!));
  set("public");
}

/** Drawn scenes loop only while they are on screen; base.css pauses them otherwise. */
function scenes() {
  const live = [...document.querySelectorAll<HTMLElement>("[data-live]")];
  if (!("IntersectionObserver" in window)) return live.forEach((el) => el.classList.add("is-live"));
  const io = new IntersectionObserver((entries) => entries.forEach((e) => e.target.classList.toggle("is-live", e.isIntersecting)), { threshold: 0.15 });
  live.forEach((el) => io.observe(el));
}

/**
 * Visual reactions only: this watches what a page already renders and adds a class for a moment. A table row that was
 * not there before is marked, and the tab's bill takes a knock when a verdict lands. It never calls the payment code.
 */
function reactions() {
  for (const body of document.querySelectorAll<HTMLElement>("#events tbody, #clients, #reports, #calls")) {
    const whole = body.id !== "clients" && body.id !== "reports";
    let seen: Set<string> | null = null;
    new MutationObserver(() => {
      const rows = [...body.querySelectorAll("tr")].filter((tr) => !tr.querySelector("td[colspan]"));
      const keys = rows.map((tr) => (whole ? tr.textContent : [...tr.cells].slice(0, 2).map((c) => c.textContent).join("|")) ?? "");
      if (seen) rows.forEach((tr, i) => tr.classList.toggle("is-new", !seen!.has(keys[i]!)));
      if (rows.length) seen = new Set(keys);
    }).observe(body, { childList: true });
  }
  const bill = document.querySelector<HTMLElement>(".tabsheet");
  const result = document.querySelector("#result");
  if (!bill || !result) return;
  bill.addEventListener("animationend", (e) => e.target === bill && bill.classList.remove("is-hit"));
  // A call that still waits for its outcome has not landed yet.
  new MutationObserver(() => result.querySelector(".result__verdict:not(:has([data-finish-call]))") && bill.classList.add("is-hit")).observe(result, { childList: true });
}

/**
 * The status page's drawing follows its headline: anything other than open calls and the meter rests. This reads the
 * headline that the page wrote; it fetches nothing and changes no data.
 */
function mood() {
  const head = document.querySelector<HTMLElement>("#headline");
  const box = head?.closest<HTMLElement>(".page-head");
  if (!head || !box) return;
  const read = () => {
    const text = head.textContent ?? "";
    box.dataset.mood = text.startsWith("Checking") ? "checking" : text === "The agent is taking calls" ? "open" : "held";
  };
  new MutationObserver(read).observe(head, { childList: true, characterData: true, subtree: true });
  read();
}

function toc() {
  const links = [...document.querySelectorAll<HTMLAnchorElement>(".toc a")];
  if (!links.length || !("IntersectionObserver" in window)) return;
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

/** A box that scrolls sideways must be reachable by keyboard, and one that doesn't should not be a tab stop. */
function scrollBoxes() {
  const boxes = [...document.querySelectorAll<HTMLElement>(".scroll-x, pre")];
  const io = new ResizeObserver((entries) => {
    for (const { target } of entries) {
      const box = target as HTMLElement;
      if (box.scrollWidth > box.clientWidth + 1 || box.scrollHeight > box.clientHeight + 1) box.tabIndex = 0;
      else box.removeAttribute("tabindex");
    }
  });
  boxes.forEach((b) => io.observe(b));
}

nav();
scrollBoxes();
copyButtons();
statement();
board();
scenes();
reactions();
mood();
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
