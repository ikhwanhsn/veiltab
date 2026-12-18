import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import express, { type Router } from "express";
import { type Address, getAddress, type Hex, isAddress, isHex, verifyMessage } from "viem";
import { CUSDC, USDC } from "./chain.js";
import { exposureReport } from "./exposure.js";
import { RequestAlreadyChargedError, requestMessage, VeilTabAgent } from "./service.js";

const here = dirname(fileURLToPath(import.meta.url));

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
      res.status(503).json({ error: (e as Error).message });
    }
  });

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
    try {
      const started = Date.now();
      const charge = await a.charge(getAddress(client), requestId as Hex);
      if (!charge.ok) {
        res.status(402).json({
          error: "tab cannot cover this call; nothing was deducted",
          chargeTx: charge.txHash,
          fundWith: "deposit cUSDCMock into the tab (POST deposit via the client CLI)",
        });
        return;
      }
      const report = await exposureReport(a.publicClient, getAddress(target));
      res.json({ paid: true, resumed: charge.resumed, chargeTx: charge.txHash, chargeMs: Date.now() - started, result: report });
    } catch (e) {
      if (e instanceof RequestAlreadyChargedError) {
        res.status(409).json({ error: "requestId already charged" });
        return;
      }
      console.error("[veiltab] call failed", e);
      res.status(500).json({ error: "charge failed; retry the same request (it is idempotent per requestId)", requestId });
    }
  });

  router.get("/observer", async (_req, res) => {
    try {
      res.json(await getAgent().observerView());
    } catch (e) {
      res.status(500).json({ error: (e as Error).message });
    }
  });

  router.use("/app", express.static(process.env.VEILTAB_WEB_DIR ?? resolve(here, "../../../../web/dist")));

  return router;
}
