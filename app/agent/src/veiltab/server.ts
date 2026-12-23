import express from "express";
import { veilTabRouter } from "./routes.js";

/**
 * Standalone VeilTab HTTP app for serverless hosting: the /veiltab API plus a discovery card
 * for the agent's ERC-8004 endpoint. The A2A and ERC-8183 faces stay in unifiedMain (bag dev / deploy).
 */
const app = express();
app.disable("x-powered-by");

app.get("/.well-known/agent-card.json", (req, res) => {
  const origin = `${req.headers["x-forwarded-proto"] ?? "https"}://${req.headers["x-forwarded-host"] ?? req.headers.host}`;
  res.json({
    name: "VeilTab agent",
    description:
      "Confidential prepaid tabs for AI agents on BNB Chain. Clients deposit encrypted cUSDC (ERC-7984); each paid call is charged with an encrypted per-client price via Zama FHE.",
    url: `${origin}/veiltab`,
    version: "0.1.0",
    protocolVersion: "0.3.0",
    provider: { organization: "VeilTab", url: origin },
    documentationUrl: `${origin}/how-it-works.html`,
    capabilities: { streaming: false, pushNotifications: false },
    defaultInputModes: ["application/json"],
    defaultOutputModes: ["application/json"],
    skills: [
      {
        id: "veiltab_call",
        name: "Preflight: check a token, contract or wallet before you act",
        description:
          "Checks an address on BNB Chain mainnet and answers proceed, review or stop with evidence: simulated buy and sell, taxes, liquidity, and who controls the code. POST /veiltab/call with { client, target, requestId (bytes32), signature } after funding a VeilTab tab. The agent charges the tab an encrypted price and serves the report only if the charge is covered.",
        tags: ["bnb-chain", "token-safety", "fhe", "zama", "erc-7984", "payments"],
        inputModes: ["application/json"],
        outputModes: ["application/json"],
      },
    ],
  });
});

app.use("/veiltab", veilTabRouter());

export default app;
