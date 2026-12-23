import "@fontsource-variable/archivo/wdth.css";
import "@fontsource/ibm-plex-mono/latin-400.css";
import "@fontsource/ibm-plex-mono/latin-500.css";
import "@fontsource/ibm-plex-mono/latin-600.css";
import "./styles/base.css";
import "./styles/site.css";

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

/** The same tab statement read by four parties: a figure is marked when the reader may decrypt it, barred when not. */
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
        f.classList.remove("is-changing");
        void f.offsetWidth;
        f.classList.add("is-changing");
      }
    }
    note.textContent = notes[who] ?? "";
  };
  // Shown once, and only if the visitor has not touched the statement: one figure set unsealing explains the control.
  let touched = false;
  if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    window.setTimeout(() => {
      const r = box.getBoundingClientRect();
      if (!touched && !box.contains(document.activeElement) && r.top < window.innerHeight * 0.7 && r.bottom > 0) set("client");
    }, 2600);
  }
  box.addEventListener("pointerdown", () => (touched = true));
  box.addEventListener("focusin", () => (touched = true));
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
