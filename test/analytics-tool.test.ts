/**
 * Phase B (0.3.0) get_orderbook integration: default response compatibility
 * (only notionalImbalance added), upstream request sizing, analytics block
 * shape, reliability flag, notional imbalance, MCP schema, in-memory MCP
 * client, built dist over stdio, payload size and CPU measurements.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";
import { ANALYTICS_LIMITATIONS, analyzeLiquidity } from "../src/orderbook/analytics.js";
import { bookSide, installFetch, makeMarket, resetState, routeMarket, run } from "./helpers.js";
import { NOW, fixedBook, isBookCall, orderbook, pinClock, routeBook, VENUES } from "./obhelpers.js";
import { num, prng, q, qs, randomBook, refImbalance, sig, toLevels, add, mul, type Q, type RefBook } from "./analytics-ref.js";

/** Key list of a default get_orderbook response in Phase A (0.2.1), in order. */
const PHASE_A_KEYS = [
  "asOf", "symbol", "exchange", "exchangeSymbol", "timestamp", "depthRequested", "levelsReturned",
  "bestBid", "bestAsk", "mid", "spread", "spreadBps", "bidDepth", "askDepth", "bidDepthUsd", "askDepthUsd",
  "depthImbalance", "quoteCurrency", "bidDepthQuote", "askDepthQuote", "integrity", "freshness",
  "instrument", "normalized", "coverage", "bids", "asks",
];
const PHASE_B_DEFAULT_KEYS = [...PHASE_A_KEYS.slice(0, 17), "notionalImbalance", ...PHASE_A_KEYS.slice(17)];

const measurements: string[] = [];
afterAll(() => {
  if (measurements.length > 0) console.log(`\n[Phase B measurements]\n${measurements.join("\n")}\n`);
});

describe("default response compatibility", () => {
  beforeEach(() => {
    resetState();
    pinClock();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("default call: exactly the Phase A keys plus notionalImbalance right after depthImbalance; no analytics key", async () => {
    installFetch(routeMarket(makeMarket()));
    for (const venue of VENUES) {
      const r = await orderbook(venue);
      expect(r.isError).toBe(false);
      expect(Object.keys(r.data), venue).toEqual(PHASE_B_DEFAULT_KEYS);
      expect(r.data).not.toHaveProperty("analytics");
    }
  });

  it("analytics: false explicitly is identical to the default (no analytics, depth-sized request)", async () => {
    const { calls } = installFetch(routeMarket(makeMarket()));
    const r = await orderbook("binance", { analytics: false, depth: 5 });
    expect(r.data).not.toHaveProperty("analytics");
    expect(calls.find((c) => isBookCall(c))!.params.get("limit")).toBe("5");
  });

  it("default upstream limit still follows depth (Binance rounds up to a valid limit, Bybit exact, HL fixed)", async () => {
    const { calls } = installFetch(routeMarket(makeMarket()));
    for (const [venue, depth, expected] of [
      ["binance", 10, "10"], ["binance", 7, "10"], ["binance", 50, "50"], ["bybit", 10, "10"], ["bybit", 37, "37"],
    ] as const) {
      calls.length = 0;
      const r = await orderbook(venue, { depth });
      expect(calls.filter((c) => isBookCall(c))).toHaveLength(1);
      expect(calls.find((c) => isBookCall(c))!.params.get("limit"), `${venue} ${depth}`).toBe(expected);
      expect(r.data.coverage.upstreamLevelsRequested).toBe(Number(expected));
    }
    calls.length = 0;
    await orderbook("hyperliquid", { depth: 10 });
    expect(calls.find((c) => isBookCall(c))!.body).toEqual({ type: "l2Book", coin: "BTC" });
  });

  it("legacy figures in an analytics call equal those of the default call for the same snapshot", async () => {
    installFetch(routeMarket(makeMarket()));
    for (const venue of VENUES) {
      const d = (await orderbook(venue, { depth: 10 })).data;
      const a = (await orderbook(venue, { depth: 10, analytics: true })).data;
      for (const k of PHASE_B_DEFAULT_KEYS) {
        if (k === "asOf" || k === "freshness" || k === "coverage") continue;
        expect(a[k], `${venue} ${k}`).toEqual(d[k]);
      }
      const { upstreamLevelsRequested: ua, ...covA } = a.coverage;
      const { upstreamLevelsRequested: ud, ...covD } = d.coverage;
      expect(covA).toEqual(covD);
      if (venue !== "hyperliquid") {
        expect(ud).toBe(10);
        expect(ua).toBe(1000);
      }
      expect(a.levelsReturned).toEqual({ bids: 10, asks: 10 });
    }
  });
});

describe("analytics request sizing", () => {
  beforeEach(() => {
    resetState();
    pinClock();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  for (const trigger of [{ analytics: true }, { bands_bps: [10] }, { estimates: [{ side: "buy", amount: 1, amount_unit: "base" }] }, { analytics: false, bands_bps: [10] }]) {
    it(`${JSON.stringify(trigger)}: ONE book request with limit=1000 on Binance and Bybit; HL unchanged; levelsReturned = depth`, async () => {
      const { calls } = installFetch(routeMarket(makeMarket()));
      for (const venue of VENUES) {
        calls.length = 0;
        const r = await orderbook(venue, { depth: 3, ...trigger });
        expect(r.isError).toBe(false);
        const books = calls.filter((c) => isBookCall(c));
        expect(books, venue).toHaveLength(1);
        if (venue === "hyperliquid") {
          expect(books[0]!.body).toEqual({ type: "l2Book", coin: "BTC" });
          expect(r.data.analytics.snapshotLevels).toEqual({ bids: 20, asks: 20 });
        } else {
          expect(books[0]!.params.get("limit")).toBe("1000");
          // Binance fixture has 1000 levels per side, Bybit fixture 500
          expect(r.data.analytics.snapshotLevels).toEqual(venue === "binance" ? { bids: 1000, asks: 1000 } : { bids: 500, asks: 500 });
        }
        expect(r.data.levelsReturned).toEqual({ bids: 3, asks: 3 });
        expect(r.data.bids).toHaveLength(3);
        expect(r.data.analytics).toHaveProperty("depthBands");
      }
    });
  }

  it("analytics block shape and fixed contents", async () => {
    installFetch(routeMarket(makeMarket()));
    const r = await orderbook("binance", { analytics: true });
    const a = r.data.analytics;
    expect(a.methodology).toBe("resting_l2_snapshot");
    expect(a.reliable).toBe(true);
    expect(a.quoteCurrency).toBe("USDT");
    expect(Object.keys(a.topOfBook)).toEqual([
      "bestBidQuantity", "bestAskQuantity", "midprice", "microprice", "micropriceDeviation", "micropriceDeviationBps", "quantityImbalance",
    ]);
    expect(Object.keys(a.depthBands[0])).toEqual(["bps", "lowerBound", "upperBound", "coverage", "observed", "quantityImbalance", "notionalImbalance"]);
    expect(a.limitations).toEqual([...ANALYTICS_LIMITATIONS]);
    expect(a.limitations.join(" ")).toMatch(/not execution guarantees/);
    const hl = await orderbook("hyperliquid", { analytics: true });
    expect(hl.data.analytics.quoteCurrency).toBe("USD");
    // microprice on the fixtures: equal top sizes (1 and 1) -> midprice exactly
    expect(a.topOfBook.microprice).toBe(a.topOfBook.midprice);
    expect(a.topOfBook.midprice).toBe(r.data.mid);
  });

  it("reliable is false when stale, and false when freshness is unknown", async () => {
    installFetch(routeMarket(makeMarket()));
    vi.setSystemTime(NOW + 10_000);
    const s = await orderbook("binance", { analytics: true });
    expect(s.data.freshness.status).toBe("stale");
    expect(s.data.analytics.reliable).toBe(false);
    vi.setSystemTime(NOW);
    installFetch(routeBook(fixedBook([["100", "1"]], [["101", "1"]], { E: undefined, T: undefined })));
    const u = await orderbook("binance", { analytics: true });
    expect(u.data.freshness.status).toBe("unknown");
    expect(u.data.analytics.reliable).toBe(false);
  });

  it("upstream failure with analytics on -> typed error, no partial analytics", async () => {
    installFetch(routeBook(() => new Response("oops", { status: 500 })));
    const r = await orderbook("binance", { analytics: true });
    expect(r.isError).toBe(true);
    expect(r.data).toHaveProperty("error");
    expect(r.data).not.toHaveProperty("analytics");
  });

  it("1000PEPE: estimate amounts are in exchange instrument units (1000 PEPE per unit), documented in the schema", async () => {
    installFetch(routeMarket(makeMarket()));
    const r = await run("get_orderbook", { symbol: "1000PEPE", exchange: "binance", estimates: [{ side: "buy", amount: 3, amount_unit: "base" }] });
    expect(r.isError).toBe(false);
    expect(r.data.exchangeSymbol).toBe("1000PEPEUSDT");
    const e = r.data.analytics.executionEstimates[0];
    // asks 0.012301 x 1, 0.012302 x 2 -> 3 instrument units, not 3 PEPE
    expect(e.filledQuantity).toBe(3);
    // QA round 3: exact decimal walk, 15 significant digits: 0.012301 + 2 x 0.012302 = 0.036905 exactly
    // (the float sum is 0.036905000000000004; the old assertion rounded it away at 10 digits)
    expect(e.filledQuoteNotional).toBe(0.036905);
    expect(r.data.instrument.contractMultiplier).toBe(1000);
  });
});

describe("notionalImbalance (default response)", () => {
  beforeEach(() => {
    resetState();
    pinClock();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("differs from the quantity imbalance on a price-skewed book (hand-computed)", async () => {
    // bids 10 @ 100, asks 5 @ 200: quantity (10-5)/15 = 1/3; notional (1000-1000)/2000 = 0
    installFetch(routeBook(fixedBook([["100", "10"]], [["200", "5"]])));
    const r = await orderbook("binance");
    expect(r.data.depthImbalance).toBe(0.333333);
    expect(r.data.notionalImbalance).toBe(0);
    // bids 2 @ 99, 3 @ 98; asks 1 @ 101, 1 @ 150: qty (5-2)/7; notional (198+294 - 251)/(492+251) = 241/743
    installFetch(routeBook(fixedBook([["99", "2"], ["98", "3"]], [["101", "1"], ["150", "1"]])));
    const r2 = await orderbook("bybit");
    expect(r2.data.depthImbalance).toBe(sig(3 / 7, 6));
    expect(r2.data.notionalImbalance).toBe(sig(241 / 743, 6));
  });

  it("only over the returned depth levels, also when analytics fetched a deeper snapshot", async () => {
    // level 2 on the ask side is huge; with depth 1 it must not count
    installFetch(routeBook(fixedBook([["100", "1"], ["99", "1"]], [["101", "1"], ["102", "1000"]])));
    const r = await orderbook("binance", { depth: 1, analytics: true });
    expect(r.data.notionalImbalance).toBe(sig((100 - 101) / (100 + 101), 6));
  });

  for (const [name, bids, asks] of [
    ["crossed", [["102", "1"]], [["101", "1"]]],
    ["locked", [["101", "1"]], [["101", "1"]]],
    ["one-sided", [["100", "1"]], []],
    ["empty", [], []],
  ] as const) {
    it(`null for a ${name} book (depthImbalance null too)`, async () => {
      installFetch(routeBook(fixedBook(bids, asks)));
      const r = await orderbook("binance");
      expect(r.data.notionalImbalance).toBeNull();
      expect(r.data.depthImbalance).toBeNull();
    });
  }

  it("property: 300 random valid books -> within [-1, 1], equals the exact ratio of the 10-digit reported sums", async () => {
    const rand = prng(8080);
    let book: RefBook = randomBook(rand);
    installFetch(routeBook((c) => fixedBook(book.bids, book.asks)(c)));
    for (let i = 0; i < 300; i++) {
      book = randomBook(rand, { maxLevels: 15 });
      const depth = 1 + Math.floor(rand() * 15);
      const r = await orderbook(VENUES[i % 3]!, { depth });
      const ni = r.data.notionalImbalance;
      expect(ni).toBeGreaterThanOrEqual(-1);
      expect(ni).toBeLessThanOrEqual(1);
      const n = Math.min(depth, 20);
      let bn: Q = q(0n);
      let an: Q = q(0n);
      for (const [p, s] of book.bids.slice(0, n)) bn = add(bn, mul(qs(p), qs(s)));
      for (const [p, s] of book.asks.slice(0, n)) an = add(an, mul(qs(p), qs(s)));
      // documented: from the sums as reported at 10 significant digits
      // reported sums agree with the exact sums to within one unit in the 10th digit (exact decimal ties
      // like ...405 may round either way after binary accumulation; that is Phase A behaviour)
      expect(Math.abs(r.data.bidDepthQuote - num(bn)), `case ${i}`).toBeLessThanOrEqual(num(bn) * 1e-9);
      expect(Math.abs(r.data.askDepthQuote - num(an)), `case ${i}`).toBeLessThanOrEqual(num(an) * 1e-9);
      // the ratio is taken from the sums AS REPORTED, so it must be reproducible from them
      const bR: number = r.data.bidDepthQuote;
      const aR: number = r.data.askDepthQuote;
      expect(ni, `case ${i}`).toBe(sig((bR - aR) / (bR + aR), 6));
      const exact = refImbalance(bn, an)!;
      expect(Math.abs(ni - num(exact)), `case ${i}`).toBeLessThanOrEqual(5e-7 + 2e-9);
    }
  });

  it("legacy depthImbalance on the fixtures is unchanged (independently recomputed from the raw strings)", async () => {
    const m = makeMarket();
    // make the fixtures asymmetric so the value is not trivially 0
    m.binance.depth.BTCUSDT!.asks = bookSide(45390.1, 0.1, 1000, (i) => 2 + i * 3);
    m.bybit.books.BTCUSDT!.b = bookSide(45373, -0.1, 500, (i) => 0.5 + i);
    installFetch(routeMarket(m));
    for (const [venue, bids, asks] of [
      ["binance", m.binance.depth.BTCUSDT!.bids, m.binance.depth.BTCUSDT!.asks],
      ["bybit", m.bybit.books.BTCUSDT!.b, m.bybit.books.BTCUSDT!.a],
    ] as const) {
      for (const analytics of [false, true]) {
        const r = await orderbook(venue, { depth: 10, analytics });
        let bq: Q = q(0n);
        let aq: Q = q(0n);
        for (const [, s] of bids.slice(0, 10)) bq = add(bq, qs(s));
        for (const [, s] of asks.slice(0, 10)) aq = add(aq, qs(s));
        expect(r.data.depthImbalance, `${venue} analytics=${analytics}`).toBe(sig(num(refImbalance(bq, aq)!), 6));
      }
    }
  });
});

describe("MCP layer", () => {
  let client: Client;
  let server: ReturnType<typeof createServer>;
  beforeEach(async () => {
    resetState();
    pinClock();
    server = createServer();
    client = new Client({ name: "atlas-qa-client", version: "0.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    await client.close();
    await server.close();
  });

  it("tools/list: 7 tools; get_orderbook advertises analytics / bands_bps / estimates with bounds; strict at both levels", async () => {
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(7);
    const ob = tools.find((t) => t.name === "get_orderbook")!;
    const s = ob.inputSchema as any;
    expect(s.additionalProperties).toBe(false);
    expect(s.required.sort()).toEqual(["exchange", "symbol"]);
    expect(s.properties.analytics).toMatchObject({ type: "boolean", default: false });
    expect(s.properties.bands_bps).toMatchObject({ type: "array", minItems: 1, maxItems: 8, items: { type: "number", minimum: 0.1, maximum: 1000 } });
    const e = s.properties.estimates;
    expect(e).toMatchObject({ type: "array", minItems: 1, maxItems: 10 });
    expect(e.items.additionalProperties).toBe(false);
    expect(e.items.required.sort()).toEqual(["amount", "amount_unit", "side"]);
    expect(e.items.properties.side.enum).toEqual(["buy", "sell"]);
    expect(e.items.properties.amount_unit.enum).toEqual(["base", "quote"]);
    expect(e.items.properties.amount).toMatchObject({ type: "number", exclusiveMinimum: 0, maximum: 1e15 });
    expect(e.items.properties.amount_unit.description).toMatch(/1000PEPE/);
    // the other six tools did not pick up any of the new inputs
    for (const t of tools.filter((x) => x.name !== "get_orderbook")) {
      for (const k of ["analytics", "bands_bps", "estimates"]) expect(Object.keys((t.inputSchema as any).properties ?? {})).not.toContain(k);
    }
    // wording: no directional-signal or guarantee claims
    expect(ob.description).toMatch(/not a price forecast/);
    expect(ob.description).toMatch(/not execution guarantees/);
    expect(ob.description).not.toMatch(/\b(bullish|bearish|buy signal|sell signal|guaranteed fill)\b/i);
  });

  it("unknown key inside an estimate object is rejected over MCP, with no upstream request", async () => {
    const { fn } = installFetch(routeMarket(makeMarket()));
    const res: any = await client.callTool({
      name: "get_orderbook",
      arguments: { symbol: "BTC", exchange: "binance", estimates: [{ side: "buy", amount: 1, amount_unit: "base", price: 1 }] },
    });
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.content[0].text).error.type).toBe("invalid_input");
    expect(fn).not.toHaveBeenCalled();
  });

  it("other tools reject analytics inputs", async () => {
    const { fn } = installFetch(routeMarket(makeMarket()));
    for (const name of ["get_ticker", "get_funding", "get_open_interest", "get_basis", "compare_funding"]) {
      const res: any = await client.callTool({ name, arguments: { symbols: ["BTC"], analytics: true } });
      expect(res.isError, name).toBe(true);
    }
    expect(fn).not.toHaveBeenCalled();
  });

  it("analytics call through the in-memory MCP client", async () => {
    installFetch(routeMarket(makeMarket()));
    const res: any = await client.callTool({
      name: "get_orderbook",
      arguments: { symbol: "BTC", exchange: "bybit", analytics: true, bands_bps: [5, 10], estimates: [{ side: "sell", amount: 100000, amount_unit: "quote" }] },
    });
    expect(res.isError).toBeFalsy();
    const d = JSON.parse(res.content[0].text);
    expect(d.analytics.reliable).toBe(true);
    expect(d.analytics.depthBands).toHaveLength(2);
    expect(d.analytics.executionEstimates[0]).toMatchObject({ side: "sell", status: "complete", quoteCurrency: "USDT" });
  });
});

describe("built dist/index.js over stdio with analytics (fetch stubbed by --import preload)", () => {
  const entry = join(__dirname, "..", "dist", "index.js");
  const stub = join(__dirname, "fixtures", "stdio-fetch-stub.mjs");

  it("analytics call works; stdout stays JSON-RPC only; one depth request with limit=1000", async () => {
    expect(existsSync(entry), "run `npm run build` first").toBe(true);
    const child = spawn(process.execPath, ["--import", stub, entry], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    const send = (msg: unknown) => child.stdin.write(JSON.stringify(msg) + "\n");
    const waitFor = async (pred: () => boolean, ms = 8000) => {
      const t0 = Date.now();
      while (!pred()) {
        if (Date.now() - t0 > ms) throw new Error(`timeout; stdout=${stdout.slice(0, 500)} stderr=${stderr.slice(0, 500)}`);
        await new Promise((r) => setTimeout(r, 20));
      }
    };
    try {
      send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "stdio-test", version: "0" } } });
      await waitFor(() => stdout.includes('"id":1'));
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      send({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "get_orderbook",
          arguments: { symbol: "BTC", exchange: "binance", analytics: true, estimates: [{ side: "buy", amount: 100000, amount_unit: "quote" }] },
        },
      });
      await waitFor(() => stdout.includes('"id":2'));
    } finally {
      child.kill("SIGTERM");
    }
    const msgs = stdout.split("\n").filter((l) => l.length > 0).map((l) => JSON.parse(l));
    for (const m of msgs) expect(m.jsonrpc).toBe("2.0");
    const init = msgs.find((x) => x.id === 1);
    expect(init.result.serverInfo.version).toBe("0.3.0");
    const res = msgs.find((x) => x.id === 2);
    expect(res.result.isError).toBeFalsy();
    const d = JSON.parse(res.result.content[0].text);
    expect(d.analytics.snapshotLevels).toEqual({ bids: 1000, asks: 1000 });
    expect(d.analytics.executionEstimates[0].status).toBe("complete");
    expect(d.analytics.reliable).toBe(true);
    expect(d.levelsReturned).toEqual({ bids: 10, asks: 10 });
    expect(stderr.match(/STUB depth limit=(\d+)/g)).toEqual(["STUB depth limit=1000"]);
    expect(stderr).not.toMatch(/STUB unmocked/);
  });
});

describe("resource measurements (reported, loosely bounded)", () => {
  beforeEach(() => {
    resetState();
    pinClock();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("payload sizes: default depth-10 vs analytics (default bands + 3 estimates), mocked Binance BTC", async () => {
    installFetch(routeMarket(makeMarket()));
    const d = await orderbook("binance", { depth: 10 });
    const a = await orderbook("binance", {
      depth: 10,
      analytics: true,
      estimates: [
        { side: "buy", amount: 100000, amount_unit: "quote" },
        { side: "sell", amount: 100000, amount_unit: "quote" },
        { side: "buy", amount: 1, amount_unit: "base" },
      ],
    });
    const bytes = (r: { raw: { content: { text: string }[] } }) => Buffer.byteLength(r.raw.content[0]!.text, "utf8");
    const dB = bytes(d);
    const aB = bytes(a);
    // Phase A (0.2.1) default = same payload without notionalImbalance
    const legacy = { ...d.data };
    delete legacy.notionalImbalance;
    const legacyB = Buffer.byteLength(JSON.stringify(legacy, null, 2), "utf8");
    const analyticsOnly = Buffer.byteLength(JSON.stringify(a.data.analytics, null, 2), "utf8");
    const limitations = Buffer.byteLength(JSON.stringify(a.data.analytics.limitations, null, 2), "utf8");
    measurements.push(
      `payload bytes: default depth 10 = ${dB}; Phase A equivalent (no notionalImbalance) = ${legacyB}; analytics+4 bands+3 estimates = ${aB} (analytics block ${analyticsOnly}, of which limitations ${limitations})`,
    );
    expect(aB).toBeGreaterThan(dB);
    expect(aB).toBeLessThan(dB * 3);
  });

  it("CPU: analyzeLiquidity on a 1000-level book with 8 bands and 10 estimates, and full tool calls", async () => {
    const bids = toLevels(bookSide(45390, -0.1, 1000));
    const asks = toLevels(bookSide(45390.1, 0.1, 1000));
    const estimates = Array.from({ length: 10 }, (_, i) => ({ side: (i % 2 ? "buy" : "sell") as "buy", amount: 1e15, amountUnit: (i % 3 ? "base" : "quote") as "base" }));
    const opts = { bandsBps: [0.1, 1, 5, 10, 25, 50, 100, 1000], estimates };
    for (let i = 0; i < 20; i++) analyzeLiquidity(bids, asks, opts);
    const N = 200;
    let t0 = performance.now();
    for (let i = 0; i < N; i++) analyzeLiquidity(bids, asks, opts);
    const pure = (performance.now() - t0) / N;

    installFetch(routeMarket(makeMarket()));
    const args = { analytics: true, bands_bps: opts.bandsBps, estimates: estimates.map((e) => ({ side: e.side, amount: e.amount, amount_unit: e.amountUnit })) };
    for (let i = 0; i < 5; i++) await orderbook("binance", args);
    t0 = performance.now();
    const M = 50;
    for (let i = 0; i < M; i++) await orderbook("binance", args);
    const tool = (performance.now() - t0) / M;
    t0 = performance.now();
    for (let i = 0; i < M; i++) await orderbook("binance", { depth: 10 });
    const def = (performance.now() - t0) / M;
    measurements.push(
      `CPU per call: analyzeLiquidity 1000 levels/8 bands/10 worst-case estimates = ${pure.toFixed(3)} ms; full tool call (mocked fetch, parse+validate 2x1000 levels + analytics + JSON) = ${tool.toFixed(2)} ms; default depth-10 tool call = ${def.toFixed(2)} ms`,
    );
    expect(pure).toBeLessThan(50);
    expect(tool).toBeLessThan(250);
    // QA round 2: the decimal-rounded walk made this loop ~28x slower (about 0.5 -> 13-17 ms per worst-case
    // analyzeLiquidity), so 220 + 105 iterations no longer fit vitest's default 5 s. Only the harness timeout is
    // raised; the per-call budgets above are unchanged.
  }, 60_000);
});

it("helper self-check: randomBook levels round-trip through toLevels", () => {
  const b = randomBook(prng(1));
  expect(toLevels(b.bids)[0]![0]).toBe(Number(b.bids[0]![0]));
});
