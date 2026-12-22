import { createHash, timingSafeEqual } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import express, { type Response, type Router } from "express";
import { waitUntil } from "@vercel/functions";
import { type Address, getAddress, type Hex, isAddress, isHex, verifyMessage } from "viem";
import { CUSDC, USDC } from "./chain.js";
import { exposureReport } from "./exposure.js";
import { RequestAlreadyChargedError, requestMessage, VeilTabAgent } from "./service.js";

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
export function veilTabRouter(): Router {
  const router = express.Router();
  let agent: VeilTabAgent | null = null;
  const getAgent = () => (agent ??= new VeilTabAgent());

  router.get("/", (_req, res) => {
    try {
      const a = getAgent();
      res.json({
        name: "VeilTab agent",
        service: "BSC wallet exposure report",
        chainId: 97,
        agent: a.account.address,
        tab: a.tab,
        token: CUSDC,
        underlying: USDC,
        pricing: "private: each client's price is encrypted on-chain",
        call: {
          method: "POST",
          path: "/veiltab/call",
          body: "{ client, target, requestId (bytes32), signature }",
          message: requestMessage(a.tab, ("0x" + "00".repeat(32)) as Hex, a.account.address),
        },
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
  router.get("/warm", async (_req, res) => {
    const started = Date.now();
    const cold = agent === null;
    try {
      const a = getAgent();
      refillAfter(res, a, started);
      await a.warm();
      res.set("cache-control", "no-store").json({ warm: true, cold, ms: Date.now() - started });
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
    const { client, target, requestId, signature } = (req.body ?? {}) as Record<string, string>;
    if (!isAddress(client ?? "") || !isAddress(target ?? "") || !isHex(requestId) || requestId.length !== 66 || !isHex(signature)) {
      res.status(400).json({ error: "expected { client, target, requestId (bytes32 hex), signature }" });
      return;
    }
    const a = getAgent();
    const valid = await verifyMessage({
      address: client as Address,
      message: requestMessage(a.tab, requestId as Hex, target as Address),
      signature: signature as Hex,
    });
    if (!valid) {
      res.status(401).json({ error: "signature does not match client" });
      return;
    }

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

    try {
      const charge = await a.charge(getAddress(client), requestId as Hex, (stage, detail) => emit({ stage, ...detail }));
      if (!charge.ok) {
        finish(402, {
          error: "tab cannot cover this call; nothing was deducted",
          chargeTx: charge.txHash,
          timings: charge.timings,
          fundWith: "deposit cUSDCMock into the tab (POST deposit via the client CLI)",
        });
        return;
      }
      emit({ stage: "serving" });
      const t = Date.now();
      const report = await exposureReport(a.publicClient, getAddress(target));
      const timings = { ...charge.timings, serve: Date.now() - t, total: Date.now() - started };
      finish(200, { paid: true, resumed: charge.resumed, chargeTx: charge.txHash, chargeMs: Date.now() - started, timings, result: report });
    } catch (e) {
      if (e instanceof RequestAlreadyChargedError) {
        finish(409, { error: "requestId already charged" });
        return;
      }
      console.error("[veiltab] call failed", e);
      finish(500, { error: "charge failed; retry the same request (it is idempotent per requestId)", requestId });
    }
  });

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
    if (!isAddress(auditor ?? "")) {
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

  router.get("/observer", async (_req, res) => {
    try {
      res.json(await getAgent().observerView());
    } catch (e) {
      fail(res, 500, "observer view unavailable", e);
    }
  });

  router.use("/app", express.static(process.env.VEILTAB_WEB_DIR ?? resolve(here, "../../../../web/dist")));

  return router;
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
function refillAfter(res: Response, agent: VeilTabAgent, startedAt: number) {
  waitUntil(
    new Promise<void>((r) => res.once("close", r))
      .then(() => agent.refill(startedAt))
      .catch((e) => console.warn("[veiltab] refill failed", e)),
  );
}
