import assert from "node:assert/strict";
import { test } from "node:test";
import express from "express";
import { type Address, recoverMessageAddress } from "viem";
import { openQuote, quoteMessage, randomNonce, replyKeyPair, requestIdOf, type SealedQuote } from "../src/protocol.js";
import { signCall, signQuote, startSeller, TAB } from "./fake.js";

test("charges the client's price once, runs the job, and answers with the charge", async (t) => {
  const s = await startSeller();
  t.after(s.close);
  const alice = s.client();
  const body = await signCall(alice, { q: 1 });
  const out = await s.post("/call", body);
  assert.equal(out.status, 200);
  assert.deepEqual(out.body.result, { answer: { q: 1 }, run: 1 });
  assert.equal(out.body.requestId, requestIdOf({ tab: TAB, ...body }));
  assert.equal(out.body.resumed, false);
  assert.equal(s.tab.credit.get(alice.address), 950_000n);
});

test("a retry, a re-signed retry and overlapping copies are charged once and run once", async (t) => {
  const s = await startSeller();
  t.after(s.close);
  const alice = s.client();
  const nonce = randomNonce();
  const body = await signCall(alice, { q: 1 }, { nonce });
  const answers = await Promise.all([s.post("/call", body), s.post("/call", body), s.post("/call", body)]);
  answers.push(await s.post("/call", body), await s.post("/call", await signCall(alice, { q: 1 }, { nonce, expires: Math.floor(Date.now() / 1000) + 60 })));
  assert.deepEqual(answers.map((a) => a.status), [200, 200, 200, 200, 200]);
  assert.equal(answers.filter((a) => !a.body.resumed).length, 1);
  assert.equal(s.tab.charges.size, 1);
  assert.equal(s.runs.length, 1);
  assert.equal(s.tab.credit.get(alice.address), 950_000n);
});

test("a paid nonce cannot buy a second, different job", async (t) => {
  const s = await startSeller();
  t.after(s.close);
  const alice = s.client();
  const nonce = randomNonce();
  await s.post("/call", await signCall(alice, { q: 1 }, { nonce }));
  await s.post("/call", await signCall(alice, { q: 2 }, { nonce }));
  assert.equal(s.tab.charges.size, 2);
  assert.equal(s.tab.credit.get(alice.address), 900_000n);
});

test("two clients may pick the same nonce without touching each other", async (t) => {
  const s = await startSeller();
  t.after(s.close);
  const [alice, bob] = [s.client(), s.client()];
  const nonce = randomNonce();
  for (const who of [alice, bob]) assert.equal((await s.post("/call", await signCall(who, "same", { nonce }))).status, 200);
  assert.equal(s.tab.credit.get(alice.address), 950_000n);
  assert.equal(s.tab.credit.get(bob.address), 950_000n);
});

test("refuses a request changed after signing, signed by someone else, expired, or valid for too long", async (t) => {
  const s = await startSeller();
  t.after(s.close);
  const [alice, mallory] = [s.client(), s.client()];
  const body = await signCall(alice, { q: 1 }, { maxPrice: 60_000n });
  const changed = [{ job: { q: 2 } }, { nonce: randomNonce() }, { maxPrice: "70000" }, { maxPrice: undefined }, { expires: body.expires - 1 }, { client: mallory.address }];
  for (const change of changed) {
    const out = await s.post("/call", { ...body, ...change });
    assert.deepEqual([out.status, out.body.code], [401, "bad_signature"], JSON.stringify(change));
  }
  const now = Math.floor(Date.now() / 1000);
  assert.equal((await s.post("/call", await signCall(alice, 1, { expires: now - 1 }))).body.code, "expired");
  assert.equal((await s.post("/call", await signCall(alice, 1, { expires: now + 3600 }))).body.code, "bad_request");
  assert.equal(s.tab.charges.size, 0);
});

test("refuses malformed bodies and unwanted jobs before anything is charged", async (t) => {
  const s = await startSeller({
    parseJob: (job) => {
      if (typeof job !== "string") throw new Error("send a string");
      return job;
    },
  });
  t.after(s.close);
  const alice = s.client();
  for (const body of [null, 1, [], {}, { client: alice.address }, { ...(await signCall(alice, "x")), nonce: "0x12" }, { ...(await signCall(alice, "x")), maxPrice: "-1" }])
    assert.equal((await s.post("/call", body)).status, 400, JSON.stringify(body));
  const raw = await fetch(`${s.url}/call`, { method: "POST", body: "{" });
  assert.equal(raw.status, 400);
  const big = await s.post("/call", { pad: "x".repeat(70_000) });
  assert.equal(big.status, 413);
  const out = await s.post("/call", await signCall(alice, { not: "a string" }));
  assert.deepEqual([out.body.code, out.body.error], ["bad_job", "send a string"]);
  assert.equal(s.tab.charges.size, 0);
});

test("does no work and deducts nothing when the tab cannot cover the price", async (t) => {
  const s = await startSeller();
  t.after(s.close);
  const poor = s.client(10_000n);
  const nonce = randomNonce();
  const out = await s.post("/call", await signCall(poor, 1, { nonce }));
  assert.deepEqual([out.status, out.body.code, out.body.charged], [402, "not_covered", false]);
  assert.equal((await s.post("/call", await signCall(poor, 1, { nonce }))).status, 402);
  assert.equal(s.runs.length, 0);
  assert.equal(s.tab.credit.get(poor.address), 10_000n);
  assert.equal(s.tab.charges.size, 1);
});

test("spends no gas on an address without a tab, and stops after three refusals", async (t) => {
  const s = await startSeller();
  t.after(s.close);
  const none = await s.post("/call", await signCall(s.client(null), 1));
  assert.deepEqual([none.status, none.body.code], [402, "no_tab"]);
  assert.equal(s.tab.charges.size, 0);
  const poor = s.client(1n);
  const codes = [];
  for (let i = 0; i < 5; i++) codes.push((await s.post("/call", await signCall(poor, i))).body.code);
  assert.deepEqual(codes, ["not_covered", "not_covered", "not_covered", "too_many_refusals", "too_many_refusals"]);
  assert.equal(s.tab.charges.size, 3);
  assert.equal((await s.post("/call", await signCall(s.client(), 1))).status, 200);
});

test("a job that fails after payment can be run again without paying again", async (t) => {
  let down = true;
  const s = await startSeller({
    handler: () => {
      if (down) throw new Error("secret upstream detail");
      return "done";
    },
  });
  t.after(s.close);
  const alice = s.client();
  const body = await signCall(alice, 1);
  const failed = await s.post("/call", body);
  assert.deepEqual([failed.status, failed.body.code, failed.body.charged], [500, "job_failed", true]);
  assert.equal(JSON.stringify(failed.body).includes("secret"), false);
  down = false;
  const again = await s.post("/call", body);
  assert.deepEqual([again.status, again.body.result, again.body.resumed], [200, "done", true]);
  assert.equal(s.tab.credit.get(alice.address), 950_000n);
});

test("resumes a charge whose outcome could not be read, but not one from before the retry window", async (t) => {
  const s = await startSeller({ retryWindowSeconds: 60 });
  t.after(s.close);
  const alice = s.client();
  const body = await signCall(alice, 1);
  s.tab.decryptionDown = true;
  assert.equal((await s.post("/call", body)).body.code, "charge_failed");
  s.tab.decryptionDown = false;
  for (const charge of s.tab.charges.values()) charge.chargedAt -= 61;
  assert.equal((await s.post("/call", body)).body.code, "retry_window_over");
  for (const charge of s.tab.charges.values()) charge.chargedAt += 61;
  assert.equal((await s.post("/call", body)).status, 200);
  assert.equal(s.tab.charges.size, 1);
});

test("never charges more than the client's highest price, and does not say what the price was", async (t) => {
  let price = 50_000n;
  const s = await startSeller({ price: () => price });
  t.after(s.close);
  const alice = s.client();
  assert.equal((await s.post("/call", await signCall(alice, 1, { maxPrice: 50_000n }))).status, 200);
  price = 73_219n;
  const out = await s.post("/call", await signCall(alice, 2, { maxPrice: 50_000n }));
  assert.deepEqual([out.status, out.body.code], [409, "price_above_max"]);
  assert.equal(JSON.stringify(out.body).includes("73219"), false);
  assert.equal(s.tab.charges.size, 1);
  assert.equal(s.tab.credit.get(alice.address), 950_000n);
});

const book: Record<string, bigint> = {};
const priceBook = { price: ({ client }: { client: Address }) => book[client] ?? 50_000n };
const quoted = async (s: Awaited<ReturnType<typeof startSeller>>, who: ReturnType<typeof s.client>, job: string) => {
  const { keys, body } = await signQuote(who, job);
  const out = await s.post("/quote", body);
  assert.equal(out.status, 200);
  return openQuote(out.body as SealedQuote, keys);
};

test("quotes the price it charges, signed by the agent, and holds it until it expires", async (t) => {
  const s = await startSeller(priceBook);
  t.after(s.close);
  const alice = s.client();
  book[alice.address] = 30_000n;
  const quote = await quoted(s, alice, "job");
  assert.equal(quote.price, "30000");
  const message = quoteMessage({ tab: TAB, client: alice.address, job: "job", price: 30_000n, expires: quote.expires });
  assert.equal(await recoverMessageAddress({ message, signature: quote.signature }), s.tab.agent.address);
  assert.equal(s.tab.charges.size, 0);

  book[alice.address] = 90_000n;
  assert.equal((await s.post("/call", await signCall(alice, "job", { maxPrice: 30_000n, quote }))).status, 200);
  assert.equal(s.tab.credit.get(alice.address), 970_000n);
  assert.equal((await s.post("/call", await signCall(alice, "job", { maxPrice: 30_000n }))).body.code, "price_above_max");
});

test("a quote works for nobody else, for no other job, at no other price, and not after it expires", async (t) => {
  const s = await startSeller({ ...priceBook, quoteTtlSeconds: 1 });
  t.after(s.close);
  const [alice, bob] = [s.client(), s.client()];
  book[alice.address] = 1_000n;
  const quote = await quoted(s, alice, "job");
  for (const [who, job, q] of [
    [bob, "job", quote],
    [alice, "other job", quote],
    [alice, "job", { ...quote, price: "1" }],
    [alice, "job", { ...quote, expires: quote.expires + 600 }],
    [alice, "job", { ...quote, signature: await alice.signMessage({ message: "x" }) }],
  ] as const)
    assert.equal((await s.post("/call", await signCall(who, job, { quote: q }))).body.code, "bad_quote");
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal((await s.post("/call", await signCall(alice, "job", { quote }))).body.code, "bad_quote");
  assert.equal(s.tab.charges.size, 0);
});

test("a copied quote request is useless to whoever copied it", async (t) => {
  const s = await startSeller(priceBook);
  t.after(s.close);
  const [alice, mallory] = [s.client(), s.client()];
  book[alice.address] = 31_337n;
  const { keys, body } = await signQuote(alice, "job");
  const replayed = await s.post("/quote", body);
  assert.equal(JSON.stringify(replayed.body).includes("31337"), false);
  const theirs = await replyKeyPair();
  await assert.rejects(openQuote(replayed.body as SealedQuote, theirs));
  assert.equal((await openQuote(replayed.body as SealedQuote, keys)).price, "31337");
  for (const change of [{ replyKey: theirs.publicKey }, { client: mallory.address }, { job: "other" }])
    assert.equal((await s.post("/quote", { ...body, ...change })).body.code, "bad_signature");
  assert.equal((await s.post("/call", { ...body, nonce: randomNonce() })).body.code, "bad_signature");
});

test("answers about prices look the same for every client", async (t) => {
  const s = await startSeller({ ...priceBook, prices: () => [50_000n, 30_000n] });
  t.after(s.close);
  const [alice, bob] = [s.client(), s.client()];
  book[alice.address] = 7n;
  book[bob.address] = 18_000_000_000_000_000_000n;
  const lengths = await Promise.all([alice, bob].map(async (who) => JSON.stringify((await s.post("/quote", (await signQuote(who, "job")).body)).body).length));
  assert.equal(lengths[0], lengths[1]);
  assert.deepEqual(await (await fetch(`${s.url}/warm`)).json(), { warm: true });
  assert.deepEqual(Object.keys((await (await fetch(s.url)).json()) as object).sort(), ["agent", "chainId", "name", "protocol", "service", "tab", "token"]);
});

test("a price function that fails or returns nonsense charges nothing and reveals nothing", async (t) => {
  for (const price of [() => { throw new Error("book.json line 7: 0xabc 30000"); }, () => -1n, () => 2n ** 64n, () => 5 as unknown as bigint]) {
    const s = await startSeller({ price });
    t.after(s.close);
    const alice = s.client();
    for (const out of [await s.post("/call", await signCall(alice, 1)), await s.post("/quote", (await signQuote(alice, 1)).body)]) {
      assert.deepEqual([out.status, out.body.code], [503, "unavailable"]);
      assert.equal(/30000|book/.test(JSON.stringify(out.body)), false);
    }
    assert.equal(s.tab.charges.size, 0);
  }
});

test("streams the real stages without hints about prices, and ends with the plain answer", async (t) => {
  const s = await startSeller({ prices: () => [50_000n] });
  t.after(s.close);
  const alice = s.client();
  const stream = async (body: object) => {
    const res = await fetch(`${s.url}/call`, { method: "POST", headers: { accept: "application/x-ndjson" }, body: JSON.stringify(body) });
    return (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
  };
  const lines = await stream(await signCall(alice, 1));
  assert.deepEqual(lines.map((l) => l.stage), ["encrypting", "charging", "decrypting", "serving", "done"]);
  assert.deepEqual(Object.keys(lines[0]).sort(), ["ms", "stage"]);
  assert.equal(lines[4].status, 200);
  assert.equal(lines[4].body.paid, true);
  const refused = await stream(await signCall(alice, 2, { maxPrice: 1n }));
  assert.deepEqual([refused.at(-1).status, refused.at(-1).body.code], [409, "price_above_max"]);
});

test("mounts in Express, with or without its JSON parser, and leaves other routes alone", async (t) => {
  for (const parser of [true, false]) {
    const s = await startSeller({
      wrap: (handler) => {
        const app = express();
        if (parser) app.use(express.json());
        app.use("/veiltab", handler);
        app.use((_req, res) => void res.status(418).json({}));
        return app;
      },
    });
    t.after(s.close);
    assert.equal((await s.post("/veiltab/call", await signCall(s.client(), { q: 1 }))).status, 200);
    assert.equal((await fetch(`${s.url}/veiltab`)).status, 200);
    assert.equal((await fetch(`${s.url}/veiltab/other`)).status, 418);
  }
});

test("serves under a base path, answers browsers from any site, and tells a serverless platform to wait", async (t) => {
  const waiting: Promise<unknown>[] = [];
  const s = await startSeller({ basePath: "/veiltab", prices: () => [50_000n], serverless: { waitUntil: (p) => void waiting.push(p), maxDurationMs: 60_000 } });
  t.after(s.close);
  const preflight = await fetch(`${s.url}/veiltab/call`, { method: "OPTIONS" });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
  assert.equal((await fetch(`${s.url}/veiltab/warm`)).status, 200);
  assert.equal(waiting.length, 1);
  await waiting[0];
  assert.equal((await fetch(`${s.url}/veiltab/admin`)).status, 404);
});
