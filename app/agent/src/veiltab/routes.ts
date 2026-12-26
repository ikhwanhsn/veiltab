import { createHash, timingSafeEqual } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import express, { type NextFunction, type Request, type Response, type Router } from "express";
import { waitUntil } from "@vercel/functions";
import { type Address, getAddress, type Hex, isAddress, isHex, toHex, verifyMessage } from "viem";
import { CUSDC, USDC } from "./chain.js";
import { admit, Guard, type Refusal } from "./limits.js";
import { chargeId, OutcomePendingError, RequestAlreadyChargedError, requestMessage, VeilTabAgent } from "./service.js";
import { planSetup, Setup, trialDone } from "./setup.js";
import { recordWarmUp, statusReport } from "./status.js";
import { Trial, TRIAL_VIEWER, type TrialClient } from "./trial.js";
import { doWork, isService, type Service, SERVICES } from "./work.js";

const here = dirname(fileURLToPath(import.meta.url));

/**
 * Admin bearer check against VEILTAB_ADMIN_SECRET (32+ chars). Constant-time on digests; the
 * secret and the presented token are never logged or echoed. Unset secret disables admin routes.
 */
function adminState(authorization: string | undefined): "disabled" | "denied" | "ok" {
  const secret = process.env.VEILTAB_ADMIN_SECRET;
  if (!secret || secret.length < 32) return "disabled";
  const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
  const digest = (v: string) => createHash("sha256").update(v).digest();
  return token && timingSafeEqual(digest(token), digest(secret)) ? "ok" : "denied";
}

/**
 * VeilTab HTTP face. A client signs a request, the agent charges the client's confidential tab
 * on-chain with an encrypted price, decrypts only the yes/no outcome, and serves the work.
 */
export function veilTabRouter({ createAgent = () => new VeilTabAgent(), work = doWork } = {}): Router {
  const router = express.Router();
  let agent: VeilTabAgent | null = null;
  let guard: Guard | null = null;
  let trial: Trial | null = null;
  let setup: Setup | null = null;
  const getAgent = () => (agent ??= createAgent());
  const getGuard = () => (guard ??= new Guard(getAgent()));
  const getTrial = () => (trial ??= new Trial(getAgent()));
  const getSetup = () => (setup ??= new Setup(getAgent(), getTrial()));

  // Requests carry a signature and never a cookie, so any site may call. The admin routes stay closed to browsers.
  router.use((req, res, next) => {
    if (req.path.startsWith("/admin")) return next();
    res.set("access-control-allow-origin", "*");
    if (req.method !== "OPTIONS") return next();
    res.set({ "access-control-allow-methods": "GET, POST", "access-control-allow-headers": "content-type, accept", "access-control-max-age": "86400" }).status(204).end();
  });

  router.get("/", (_req, res) => {
    try {
      const a = getAgent();
      res.json({
        name: "VeilTab agent",
        service: SERVICES.preflight,
        services: SERVICES,
        chainId: 97,
        agent: a.account.address,
        tab: a.tab,
        token: CUSDC,
        underlying: USDC,
        pricing: "private: each client's price is encrypted on-chain",
        call: {
          method: "POST",
          path: "/veiltab/call",
          body: "{ client, target, requestId (bytes32), signature, service? }",
          message: requestMessage(a.tab, ("0x" + "00".repeat(32)) as Hex, a.account.address),
          serviceLine: "to name a service, send it in the body and end the signed message with \\nservice: <name>",
        },
        trial: { path: "/veiltab/trial", viewer: TRIAL_VIEWER.address },
        status: "/veiltab/status",
      });
    } catch (e) {
      fail(res, 503, "agent unavailable", e);
    }
  });

  /**
   * Cold-start primer, safe to call often: loads the agent wallet, the FHE public key and the
   * agent's decryption permit, and pre-encrypts prices. The dApp pings it on page load. Public, so
   * it reports readiness only: nothing about prices, how many there are, or how many are ready.
   */
  router.get("/warm", async (req, res) => {
    const started = Date.now();
    const own = req.query.for === "wallet";
    const cold = !agent?.ready || (own && !agent.stocked);
    try {
      const a = getAgent();
      setUpAfter(res, refillAfter(res, a, started), started);
      waitUntil(a.decryption.recheck());
      await a.warm(own);
      const ms = Date.now() - started;
      waitUntil(recordWarmUp({ at: started, cold, ms }));
      res.set("cache-control", "no-store").json({ warm: true, cold, ms });
    } catch (e) {
      fail(res, 503, "agent warm-up failed", e, { warm: false });
    }
  });

  /**
   * Paid call. With `Accept: application/x-ndjson` the response streams one JSON line per real
   * stage (encrypting, charging, decrypting, serving) and ends with a `done` line carrying the
   * same body and status as the plain JSON response.
   */
  router.post("/call", express.json(), async (req, res) => {
    const { client, target, requestId, signature, service } = (req.body ?? {}) as Record<string, string>;
    if (!isAddressText(client) || !isAddressText(target) || !isHex(requestId) || requestId.length !== 66 || !isHex(signature)) {
      res.status(400).json({ error: "expected { client, target, requestId (bytes32 hex), signature }" });
      return;
    }
    if (service !== undefined && !isService(service)) {
      res.status(400).json({ error: `unknown service; use one of: ${Object.keys(SERVICES).join(", ")}` });
      return;
    }
    const a = getAgent();
    const valid = await verifyMessage({
      address: client as Address,
      message: requestMessage(a.tab, requestId as Hex, target as Address, service),
      signature: signature as Hex,
    }).catch(() => false);
    if (!valid) {
      res.status(401).json({ error: "signature does not match client" });
      return;
    }
    const job: Job = { client: getAddress(client), target: getAddress(target), requestId: requestId.toLowerCase() as Hex, service };
    try {
      if (await refuseEarly(res, job)) return;
    } catch (e) {
      fail(res, 503, "the agent could not check this call; nothing was charged, try again", e);
      return;
    }
    await serve(req, res, job);
  });

  /** The live trial: what a visitor can do right now, and the last real demo call to show when a new one is not possible. */
  router.get("/trial", async (_req, res) => {
    try {
      const t = getTrial();
      const addresses = await t.addresses();
      const [use, ready, last, delayed] = await Promise.all([getGuard().usage(null, addresses), trialReady(), t.last(), getAgent().decryption.delayedSince()]);
      const refusal = !ready ? NOT_SET_UP : delayed !== null ? DELAYED : admit("trial", use);
      res.set("cache-control", "no-store").json({
        available: refusal === null,
        reason: refusal?.code ?? null,
        tab: getAgent().tab,
        agent: getAgent().account.address,
        viewer: TRIAL_VIEWER.address,
        setup: ready ? "done" : (await getSetup().progress()).state,
        last,
      });
    } catch (e) {
      fail(res, 503, "trial unavailable", e);
    }
  });

  /**
   * One real paid call by a demo client, for a visitor without a wallet. It runs the same code as /call. The body names the
   * address to check, and `refuse: true` uses the demo client whose tab is empty. A `requestId` from an earlier
   * `decryption_pending` answer finishes that call; it never starts a new one.
   */
  router.post("/trial", express.json(), async (req, res) => {
    const { target, refuse, requestId: earlier } = (req.body ?? {}) as { target?: string; refuse?: boolean; requestId?: string };
    if (!isAddressText(target) || (earlier !== undefined && (!isHex(earlier) || earlier.length !== 66))) {
      res.status(400).json({ error: "expected { target: address, requestId?: bytes32 of an unfinished call }" });
      return;
    }
    try {
      const a = getAgent();
      const t = getTrial();
      const g = getGuard();
      if (earlier) {
        const jobs = (await t.all()).map((demo): Job => ({ client: demo.account.address, target: getAddress(target!), requestId: earlier.toLowerCase() as Hex, service: "preflight", demo }));
        const charged = await Promise.all(jobs.map((job) => a.read<Address>("chargedRequest", [chargeId(job)])));
        const job = jobs.find((_, i) => BigInt(charged[i]!) !== 0n);
        const tooOften = job && g.repeat(chargeId(job));
        if (tooOften) turnAway(res, tooOften);
        else if (job) await serve(req, res, job);
        else res.status(404).json({ error: "there is no demo call with this requestId and target; nothing was charged" });
        return;
      }
      const addresses = await t.addresses();
      const refusal = !(await trialReady()) ? NOT_SET_UP : (await delayed()) ?? (admit("trial", await g.usage(null, addresses)) ?? (await g.visitor(req)));
      if (refusal) {
        turnAway(res, refusal);
        return;
      }
      await t.use(refuse !== true, async (demo) => {
        const requestId = toHex(crypto.getRandomValues(new Uint8Array(32)));
        const job: Job = { client: demo.account.address, target: getAddress(target!), requestId, service: "preflight", demo };
        const full = await g.reserve("trial", job.client, chargeId(job), addresses);
        if (full) {
          turnAway(res, full);
          return;
        }
        const signature = await demo.account.signMessage({ message: requestMessage(a.tab, requestId, job.target, job.service) });
        await serve(req, res, { ...job, signature });
      });
    } catch (e) {
      if (res.headersSent) throw e;
      fail(res, 503, "the demo call could not start; nothing was charged", e);
    }
  });

  router.get("/status", async (_req, res) => {
    try {
      const a = getAgent();
      const t = getTrial();
      const report = await statusReport(a, getGuard(), t, await trialReady(), await getSetup().progress(), await a.decryption.delayedSince(), { read: a.read.bind(a), address: a.tab, agent: a.account.address });
      res.set("cache-control", "public, max-age=0, s-maxage=10").json(report);
    } catch (e) {
      fail(res, 503, "status unavailable", e);
    }
  });

  /** New calls stop while their outcome could not be decrypted. Asking also checks whether that is over. */
  async function delayed(): Promise<Refusal | null> {
    const { decryption } = getAgent();
    if ((await decryption.delayedSince()) === null) return null;
    waitUntil(decryption.recheck());
    return DELAYED;
  }

  let trialOpen = false;
  /** Whether every demo client can be used. Once true it stays true: a demo tab cannot be closed from outside. */
  async function trialReady(): Promise<boolean> {
    trialOpen ||= trialDone(await getSetup().read(5_000));
    return trialOpen;
  }

  let setupDone = false;
  /**
   * Continues the one-time setup in the time a warm-up leaves over, after its response. Anyone may cause this, as often as
   * they like: nothing from the request reaches it, and signing.ts is not even loaded once the chain shows it is done.
   */
  function setUpAfter(res: Response, poolFull: Promise<void>, startedAt: number) {
    if (setupDone) return;
    const endBy = startedAt + SETUP_END_MS;
    waitUntil(
      new Promise<void>((r) => res.once("close", r))
        .then(async () => {
          const { done, next } = planSetup(await getSetup().read(5_000));
          setupDone = done && !next;
          if (!next || !(await getSetup().mayTry())) return;
          const { continueSetup } = await import("../signing.js");
          await continueSetup(getSetup(), { startBy: startedAt + SETUP_START_MS, endBy, poolFull });
        })
        .catch((e) => console.warn("[veiltab] setup did not run", (e as Error).message)),
    );
  }

  /**
   * Answers a call that must not cost gas: a tab that was never funded or has not
   * changed since it was refused, or a client over its limits. A retry of a request that was already charged always passes.
   */
  async function refuseEarly(res: Response, job: Job): Promise<boolean> {
    const a = getAgent();
    const g = getGuard();
    const [chargedFor, credit] = await Promise.all([a.read<Address>("chargedRequest", [chargeId(job)]), a.read<Hex>("creditOf", [job.client])]);
    if (BigInt(chargedFor) !== 0n) {
      const tooOften = g.repeat(chargeId(job));
      if (tooOften) turnAway(res, tooOften);
      return tooOften !== null;
    }
    if (BigInt(credit) === 0n) {
      res.status(402).json({ error: "this client has no tab yet; nothing was charged", code: "no_tab", fundWith: FUND_WITH });
      return true;
    }
    const known = await g.knownRefusal(job.client, credit);
    if (known) {
      res.status(402).json({ error: "tab cannot cover this call; nothing was deducted", code: "unchanged_since_refusal", chargeTx: known.chargeTx, fundWith: FUND_WITH });
      return true;
    }
    const refusal = (await delayed()) ?? (await g.reserve("direct", job.client, chargeId(job), await getTrial().addresses()));
    if (refusal) {
      turnAway(res, refusal);
      return true;
    }
    return false;
  }

  /** Charge, decrypt the yes or no, and hand over the work only if it was covered. */
  async function serve(req: Request, res: Response, job: Job & { signature?: Hex }) {
    const a = getAgent();
    const g = getGuard();
    const { demo } = job;
    const stream = String(req.headers.accept ?? "").includes("application/x-ndjson");
    const started = Date.now();
    refillAfter(res, a, started);
    const emit = (line: Record<string, unknown>) => {
      if (stream) res.write(JSON.stringify({ ...line, ms: Date.now() - started }) + "\n");
    };
    const finish = (status: number, body: Record<string, unknown>) => {
      if (!stream) {
        res.status(status).json(body);
        return;
      }
      emit({ stage: "done", status, body });
      res.end();
    };
    if (stream) {
      res.status(200).set({ "content-type": "application/x-ndjson", "cache-control": "no-store", "x-accel-buffering": "no" });
      res.flushHeaders();
    }
    if (demo) emit({ stage: "signed", client: job.client, name: demo.name, requestId: chargeId(job), signature: job.signature });

    // The work starts now and is held back until the charge is known to be covered, so it adds no waiting time.
    const result = work(a.publicClient, job.service, job.target);
    result.catch(() => {});
    let paid: Hex | undefined;
    try {
      const charge = await a.charge(job.client, chargeId(job), (stage, detail) => emit({ stage, ...detail }), demo?.price);
      if (charge.resumed && (await a.publicClient.getBlockNumber()) - charge.block > RESUME_BLOCKS) {
        finish(409, { error: "requestId already charged" });
        return;
      }
      const receipt = demo
        ? await getTrial()
            .receipt(demo, { ...charge, covered: charge.ok, at: started, target: job.target, requestId: chargeId(job) })
            .catch((e) => {
              console.warn("[veiltab] trial receipt failed", e);
              return undefined;
            })
        : undefined;
      const save = (timings: Record<string, number>) => receipt && waitUntil(getTrial().save(receipt, timings));
      if (!charge.ok) {
        if (!demo) waitUntil(g.rememberRefusal(job.client, charge.txHash, charge.block).catch((e) => console.warn("[veiltab] refusal not remembered", e)));
        save({ ...charge.timings, total: Date.now() - started });
        finish(402, {
          error: "tab cannot cover this call; nothing was deducted",
          chargeTx: charge.txHash,
          timings: charge.timings,
          fundWith: FUND_WITH,
          receipt,
        });
        return;
      }
      paid = charge.txHash;
      emit({ stage: "serving" });
      const t = Date.now();
      const report = await inTime(result, started + SERVE_BY_MS - t);
      const timings = { ...charge.timings, serve: Date.now() - t, total: Date.now() - started };
      save(timings);
      finish(200, { paid: true, resumed: charge.resumed, chargeTx: charge.txHash, chargeMs: Date.now() - started, timings, result: report, receipt });
    } catch (e) {
      if (e instanceof RequestAlreadyChargedError) {
        finish(409, { error: "requestId already charged" });
        return;
      }
      if (e instanceof OutcomePendingError) {
        finish(503, {
          error: "The charge was sent, but Zama's decryption is delayed, so the agent does not know yet whether your tab covered it. Send the same request again within a day to get the result; it is not charged twice.",
          code: "decryption_pending",
          chargeTx: e.txHash,
          requestId: job.requestId,
          retryAfterSeconds: 60,
        });
        return;
      }
      console.error("[veiltab] call failed", e);
      if (paid) {
        finish(500, {
          error: "Your tab was charged, but the agent could not finish the work. Send the same request again within a day to get the result; it is not charged twice.",
          code: "work_failed",
          chargeTx: paid,
          requestId: job.requestId,
        });
        return;
      }
      finish(500, { error: "The call did not finish, and its charge may or may not have gone through. Send the same request again; it is never charged twice.", requestId: job.requestId });
    }
  }

  /**
   * Admin: appoint the revenue auditor. Bearer-protected, fixed code path into signing.ts, not an
   * LLM or MCP tool. signing.ts is imported lazily so paid calls do not pay for it at cold start.
   */
  router.post("/admin/auditor", express.json(), async (req, res) => {
    res.set("cache-control", "no-store");
    const state = adminState(req.headers.authorization);
    if (state !== "ok") {
      res.status(state === "disabled" ? 404 : 401).json({ error: state === "disabled" ? "not found" : "unauthorized" });
      return;
    }
    const { auditor } = (req.body ?? {}) as { auditor?: string };
    if (!isAddressText(auditor)) {
      res.status(400).json({ error: "expected { auditor: address }" });
      return;
    }
    try {
      const { setVeilTabAuditor } = await import("../signing.js");
      res.json(await setVeilTabAuditor(getAddress(auditor!)));
    } catch (e) {
      console.error("[veiltab] setAuditor failed:", (e as Error).message);
      res.status(500).json({ error: "setAuditor failed" });
    }
  });

  /**
   * Admin: close the reporting period, which gives its revenue total to the auditor. Same bearer and
   * same fixed code path as /admin/auditor. Answers 409 with the reason when it cannot be closed yet.
   */
  router.post("/admin/close-period", async (req, res) => {
    res.set("cache-control", "no-store");
    const state = adminState(req.headers.authorization);
    if (state !== "ok") {
      res.status(state === "disabled" ? 404 : 401).json({ error: state === "disabled" ? "not found" : "unauthorized" });
      return;
    }
    const { closeVeilTabPeriod, PeriodNotClosableError } = await import("../signing.js");
    try {
      res.json(await closeVeilTabPeriod(getAgent()));
    } catch (e) {
      if (e instanceof PeriodNotClosableError) {
        res.status(409).json({ error: e.message });
        return;
      }
      console.error("[veiltab] closePeriod failed:", (e as Error).message);
      res.status(500).json({ error: "closePeriod failed" });
    }
  });

  /** Admin: list this agent's tab in the seller directory, or renew the listing. Same bearer; the request body is ignored. */
  router.post("/admin/list", async (req, res) => {
    res.set("cache-control", "no-store");
    const state = adminState(req.headers.authorization);
    if (state !== "ok") {
      res.status(state === "disabled" ? 404 : 401).json({ error: state === "disabled" ? "not found" : "unauthorized" });
      return;
    }
    try {
      const { listVeilTab } = await import("../signing.js");
      res.json(await listVeilTab());
    } catch (e) {
      console.error("[veiltab] listing failed:", (e as Error).message);
      res.status(500).json({ error: "listing failed" });
    }
  });

  /** Admin: open or refill one demo tab of the live trial. Same bearer and same fixed code path as above. */
  router.post("/admin/trial", express.json(), async (req, res) => {
    res.set("cache-control", "no-store");
    const state = adminState(req.headers.authorization);
    if (state !== "ok") {
      res.status(state === "disabled" ? 404 : 401).json({ error: state === "disabled" ? "not found" : "unauthorized" });
      return;
    }
    const { index } = (req.body ?? {}) as { index?: number };
    if (!Number.isInteger(index) || index! < 0) {
      res.status(400).json({ error: "expected { index: number }" });
      return;
    }
    try {
      const { setUpTrialClient } = await import("../signing.js");
      res.json(await setUpTrialClient(getAgent(), getTrial(), index!));
    } catch (e) {
      console.error("[veiltab] trial setup failed:", (e as Error).message);
      res.status(500).json({ error: "trial setup failed; run it again, finished steps are not repeated" });
    }
  });

  let observed: { at: number; view: ReturnType<VeilTabAgent["observerView"]> } | null = null;
  router.get("/observer", async (_req, res) => {
    try {
      if (!observed || Date.now() - observed.at > 5_000) observed = { at: Date.now(), view: getAgent().observerView() };
      const { view } = observed;
      view.catch(() => observed?.view === view && (observed = null));
      res.set("cache-control", "public, max-age=0, s-maxage=5").json(await view);
    } catch (e) {
      fail(res, 500, "observer view unavailable", e);
    }
  });

  router.use("/app", express.static(process.env.VEILTAB_WEB_DIR ?? resolve(here, "../../../../web/dist")));

  // Express would answer with an HTML page, and outside production with a stack trace.
  router.use((e: { status?: number }, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(e);
    if (e.status && e.status >= 400 && e.status < 500) res.status(e.status).json({ error: e.status === 413 ? "the request body is too large" : "the request could not be read; send a JSON object" });
    else fail(res, 503, "agent unavailable", e);
  });

  return router;
}

/** JSON can hold anything, and viem's isAddress accepts a list with one address in it and then throws. */
const isAddressText = (v: unknown): v is Address => typeof v === "string" && isAddress(v);

interface Job {
  client: Address;
  target: Address;
  requestId: Hex;
  service: Service | undefined;
  demo?: TrialClient;
}

const FUND_WITH = "deposit cUSDCMock into the tab (POST deposit via the client CLI)";
const NOT_SET_UP: Refusal = { status: 503, code: "not_set_up", error: "The live trial is not ready on this contract yet.", retryAfter: 3600 };
const DELAYED: Refusal = {
  status: 503,
  code: "decryption_delayed",
  error: "Zama's decryption is delayed on BSC testnet, so the agent is not taking new paid calls. Nothing was charged.",
  retryAfter: 300,
};
/** How long after a charge the same request can still be fetched: a day of BSC testnet blocks, so that it outlives an outage at Zama. */
const RESUME_BLOCKS = 192_000n;
/** The platform ends a request at 60 s without an answer, so work that is still missing by then is given up before. */
const SERVE_BY_MS = 56_000;
/** Setup starts no step after the first and waits for nothing after the second; the invocation ends at 60 s. */
const SETUP_START_MS = 45_000;
const SETUP_END_MS = 54_000;

function inTime<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("the work took too long")), Math.max(0, ms))));
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

function turnAway(res: Response, r: Refusal) {
  res.status(r.status).set("retry-after", String(r.retryAfter)).json({ error: r.error, code: r.code, retryAfterSeconds: r.retryAfter });
}

/**
 * Errors can quote the price book, the keystore or an RPC URL, so public bodies stay generic and
 * the detail goes to the server log.
 */
function fail(res: Response, status: number, error: string, e: unknown, extra: Record<string, unknown> = {}) {
  console.error(`[veiltab] ${error}`, e);
  res.status(status).json({ ...extra, error });
}

/** Keep a serverless instance running after the response until the price pool is topped up. */
function refillAfter(res: Response, agent: VeilTabAgent, startedAt: number): Promise<void> {
  const filled = new Promise<void>((r) => res.once("close", r)).then(() => agent.refill(startedAt)).catch((e) => console.warn("[veiltab] refill failed", e));
  waitUntil(filled);
  return filled;
}
