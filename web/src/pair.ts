const box = document.querySelector<HTMLElement>("[data-pair]");
if (box) mount(box);

type Reader = "public" | "clientA" | "clientB" | "seller" | "auditor";

/**
 * Two real charges with their prices under seals. The till's keys read them as five parties, and each sees only what it
 * can decrypt on-chain: the seller both prices, a client its own spend, the public and the auditor nothing.
 */
function mount(box: HTMLElement) {
  const all = (selector: string) => [...box.querySelectorAll<HTMLElement>(selector)];
  const say = box.querySelector<HTMLElement>("[data-say]")!;
  const next = box.querySelector<HTMLAnchorElement>("[data-trial-link]")!;
  const paper = box.querySelector<HTMLElement>(".till__paper")!;
  const TEXT: Record<Reader, string> = {
    public: say.textContent!,
    clientA: "Client A decrypts its own tab and sees its spend rose by 0.012 cUSDC, so it knows its own price. It cannot open Client B's, so it cannot tell who paid less either.",
    clientB: "Client B decrypts its own tab and sees its spend rose by 0.020 cUSDC, so it knows its own price. It cannot open Client A's, so it cannot tell who paid less either.",
    seller: "Client A paid less. The seller knows both prices. Each client knows its own, and neither can see the other's.",
    auditor: "An auditor opens nothing here. It gets one revenue total per closed period, and only if at least three clients paid. Never a single price.",
  };

  function shake(seal: HTMLElement) {
    seal.classList.remove("nope");
    void seal.offsetWidth;
    seal.classList.add("nope");
  }

  function read(who: Reader, text = TEXT[who]) {
    const open = who === "seller";
    const changed = box.dataset.reader !== who;
    box.dataset.reader = who;
    for (const b of all("[data-who]")) b.setAttribute("aria-pressed", String(b.dataset.who === who));
    for (const el of all("[data-own]")) el.hidden = el.dataset.own !== who;
    for (const b of all("[data-pick]")) b.hidden = open;
    for (const el of all("[data-after]")) el.hidden = !open;
    next.hidden = !open;
    say.textContent = text;
    // A reader that holds a key tries every seal; the ones it cannot open stay shut.
    if (changed && who !== "public" && !open) all("[data-seal]").forEach(shake);
  }

  for (const b of all("[data-who]")) b.onclick = () => read(b.dataset.who as Reader);
  for (const b of all("[data-pick]"))
    b.onclick = () => {
      read("seller", b.dataset.pick === "a" ? "Right, but it was a coin flip. Nothing in the two transactions says so. Only the seller knows both prices." : "It was Client A. Nothing in the two transactions could have told you. Only the seller knows both prices.");
      next.focus({ preventScroll: true });
      if (paper.getBoundingClientRect().top < 0) paper.scrollIntoView({ block: "start" });
    };
  for (const s of all("[data-seal]"))
    s.onclick = () => {
      shake(s);
      say.textContent = "Still sealed. Only the seller, who set this price, can open it. Take a guess instead.";
    };
}
