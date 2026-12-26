export const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

export type Stage = "signing" | "encrypting" | "charging" | "decrypting" | "serving";
export const STAGES: Stage[] = ["signing", "encrypting", "charging", "decrypting", "serving"];

export type Outcome = "served" | "refused" | "failed" | "uncharged";

/** Focus for keyboard and screen reader users whose button was just disabled or replaced. Leaves it alone once they moved on. */
export function moveFocus(to: HTMLElement, from?: HTMLElement) {
  const now = document.activeElement;
  if (now && now !== document.body && now !== from) return;
  to.tabIndex = -1;
  to.focus({ preventScroll: true });
  if (to.matches(":focus-visible")) to.scrollIntoView({ block: "nearest" });
}

/** Drives the five-step tracker from the agent's streamed stage lines; each step shows its own duration. */
export function stageTracker(receipt: HTMLElement) {
  const list = receipt.querySelector<HTMLElement>(".stages")!;
  const total = receipt.querySelector<HTMLElement>(".receipt__total time")!;
  receipt.hidden = false;
  const items = new Map(STAGES.map((s) => [s, list.querySelector<HTMLElement>(`[data-stage="${s}"]`)!]));
  for (const li of items.values()) {
    li.classList.remove("is-active", "is-done", "is-failed", "is-skipped");
    li.removeAttribute("aria-current");
    li.querySelector("time")!.textContent = "";
  }
  let current: Stage | null = null;
  let finished = false;
  const started = performance.now();
  let since = started;
  const tick = window.setInterval(() => {
    const now = performance.now();
    total.textContent = secs(now - started);
    if (current) items.get(current)!.querySelector("time")!.textContent = secs(now - since);
  }, 100);
  const close = (cls: "is-done" | "is-failed") => {
    if (!current) return;
    const li = items.get(current)!;
    li.classList.remove("is-active");
    li.removeAttribute("aria-current");
    li.classList.add(cls);
    li.querySelector("time")!.textContent = secs(performance.now() - since);
  };
  return {
    enter(stage: Stage, note?: string) {
      if (stage === current || !items.has(stage)) return;
      close("is-done");
      current = stage;
      since = performance.now();
      const li = items.get(stage)!;
      li.classList.add("is-active");
      li.setAttribute("aria-current", "step");
      if (note) li.title = note;
    },
    /**
     * A refused charge is a completed decryption with the answer "no": the job is skipped, nothing failed. When the agent
     * did not take the call, every step after the current one is skipped.
     */
    finish(outcome: Outcome) {
      if (finished) return;
      finished = true;
      const skipped = outcome === "refused" ? ["serving" as const] : outcome === "uncharged" && current ? STAGES.slice(STAGES.indexOf(current) + 1) : [];
      close(outcome === "failed" ? "is-failed" : "is-done");
      for (const stage of skipped) {
        const li = items.get(stage)!;
        li.classList.add("is-skipped");
        li.querySelector("time")!.textContent = "not run";
      }
      current = null;
      clearInterval(tick);
      total.textContent = secs(performance.now() - started);
    },
  };
}

/** One value kept in this browser for a day, the time in which a charged call can still be finished. */
export function remembered<T extends object>(key: string) {
  return {
    get(): T | null {
      try {
        const { at, value } = JSON.parse(localStorage.getItem(key) ?? "{}") as { at?: number; value?: T };
        return value && Date.now() - at! < 86_400_000 ? value : null;
      } catch {
        return null;
      }
    },
    set(value: T | null) {
      try {
        if (value) localStorage.setItem(key, JSON.stringify({ at: Date.now(), value }));
        else localStorage.removeItem(key);
      } catch {
        // Without storage the call can be finished only while this page is open.
      }
    },
  };
}

/** POST a paid call asking for NDJSON stage lines; falls back to a plain JSON body (errors, older agents). */
export async function paidCall(path: "/veiltab/call" | "/veiltab/trial", payload: object, onStage: (stage: Stage, line: Record<string, unknown>) => void) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/x-ndjson" },
    body: JSON.stringify(payload),
  });
  if (!res.headers.get("content-type")?.includes("ndjson") || !res.body) {
    const body = (await res.json().catch(() => null)) as Record<string, any> | null;
    if (!body) throw new Error(`The agent gave no usable answer (HTTP ${res.status}).`);
    return { status: res.status, body };
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (value) buf += value;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = JSON.parse(buf.slice(0, nl)) as Record<string, any>;
      buf = buf.slice(nl + 1);
      if (line.stage === "done") return { status: line.status as number, body: line.body as Record<string, any> };
      onStage(line.stage as Stage, line);
    }
    if (done) throw new Error("The agent closed the connection before the call finished.");
  }
}
