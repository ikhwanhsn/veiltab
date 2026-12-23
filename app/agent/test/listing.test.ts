import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import express from "express";
import { decodeFunctionData, encodeFunctionData } from "viem";
import { deployment, directoryListing, registryAbi } from "../src/veiltab/chain.js";
import { veilTabRouter } from "../src/veiltab/routes.js";

test("the listing is the checked-in tab, name, endpoint and identity", () => {
  const { address, functionName, args } = directoryListing();
  assert.equal(address, "0x066F013Ef6f227167e443f0A122a1Ef783F51447");
  const sent = decodeFunctionData({ abi: registryAbi, data: encodeFunctionData({ abi: registryAbi, functionName, args }) });
  assert.deepEqual(sent, { functionName: "list", args: [deployment().veilTab, "VeilTab", "https://veiltab.vercel.app/veiltab", 3319n] });
});

test("the listing action takes no input", async () => {
  const { listVeilTab } = await import("../src/signing.js");
  assert.equal(listVeilTab.length, 0);
  assert.equal(directoryListing.length, 0);
});

test("listing needs the admin secret and is off without one", async () => {
  const before = process.env.VEILTAB_ADMIN_SECRET;
  const server = createServer(express().use("/veiltab", veilTabRouter({ createAgent: () => assert.fail("no agent should start") })));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/veiltab/admin/list`;
  const status = async (authorization?: string) => (await fetch(url, { method: "POST", headers: authorization ? { authorization } : {} })).status;
  try {
    delete process.env.VEILTAB_ADMIN_SECRET;
    assert.equal(await status("Bearer anything"), 404);
    process.env.VEILTAB_ADMIN_SECRET = "s".repeat(40);
    assert.equal(await status(), 401);
    assert.equal(await status(`Bearer ${"x".repeat(40)}`), 401);
  } finally {
    if (before === undefined) delete process.env.VEILTAB_ADMIN_SECRET;
    else process.env.VEILTAB_ADMIN_SECRET = before;
    server.close();
  }
});
