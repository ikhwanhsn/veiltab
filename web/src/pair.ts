const box = document.querySelector<HTMLElement>("[data-pair]");
if (box) mount(box);

/** Two real charges with their prices barred. A guess, or the switch, reads them as the seller. Nothing opens by itself. */
function mount(box: HTMLElement) {
  const all = (selector: string) => [...box.querySelectorAll<HTMLElement>(selector)];
  const say = box.querySelector<HTMLElement>("[data-say]")!;
  const next = box.querySelector<HTMLAnchorElement>("[data-trial-link]")!;
  const cards = box.querySelector<HTMLElement>(".pair__cards")!;
  const question = say.textContent!;

  function read(who: string, text: string) {
    const open = who === "seller";
    box.dataset.reader = who;
    for (const b of all("[data-who]")) b.setAttribute("aria-pressed", String(b.dataset.who === who));
    all(".fig").forEach((f, i) => {
      f.classList.toggle("is-sealed", !open);
      f.classList.toggle("is-clear", open);
      f.classList.toggle("lift", open);
      f.style.setProperty("--lift-delay", `${i * 160}ms`);
      f.textContent = open ? f.dataset.clear! : f.dataset.handle!;
    });
    for (const b of all("[data-pick]")) b.hidden = open;
    for (const el of all("[data-after], [data-less]")) el.hidden = !open;
    next.hidden = !open;
    say.textContent = text;
  }

  for (const b of all("[data-who]"))
    b.onclick = () => {
      if (box.dataset.reader !== b.dataset.who) read(b.dataset.who!, b.dataset.who === "seller" ? "Client A paid less. The seller knows both prices. Each client knows its own, and neither can see the other's." : question);
    };
  for (const b of all("[data-pick]"))
    b.onclick = () => {
      read("seller", b.dataset.pick === "a" ? "Right, but it was a coin flip. Nothing in the two transactions says so. Only the seller knows both prices." : "It was Client A. Nothing in the two transactions could have told you. Only the seller knows both prices.");
      next.focus({ preventScroll: true });
      if (cards.getBoundingClientRect().top < 0) cards.scrollIntoView({ block: "start" });
    };
}
