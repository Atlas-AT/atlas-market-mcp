import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installFetch, makeMarket, resetState, routeMarket, row, run, type Market } from "./helpers.js";
import { setWsFactory } from "../src/ws.js";
import { guardRealSockets } from "./wsfake.js";

let m: Market;
beforeEach(() => {
  resetState();
  m = makeMarket();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const ann = (rate: number, h: number) => rate * (24 / h) * 365 * 100;
const expectRel = (actual: number, expected: number, tol = 1e-9) =>
  expect(Math.abs(actual - expected) / Math.abs(expected)).toBeLessThan(tol);

// ---------------------------------------------------------------------------
describe("binance mapping", () => {
  it("get_funding: premiumIndex + fundingInfo, 8h default, annualized", async () => {
    const { calls } = installFetch(routeMarket(m));
    const { data, isError } = await run("get_funding", { symbols: ["BTC"], exchanges: ["binance"] });
    expect(isError).toBe(false);
    const urls = calls.map((c) => c.url).sort();
    expect(urls).toEqual([
      "https://fapi.binance.com/fapi/v1/fundingInfo",
      "https://fapi.binance.com/fapi/v1/premiumIndex?symbol=BTCUSDT",
    ]);
    expect(calls.every((c) => c.method === "GET")).toBe(true);
    const r = row(data, "binance", "BTC");
    expect(r).toMatchObject({
      ok: true,
      exchangeSymbol: "BTCUSDT",
      fundingRate: 0.00003192,
      fundingIntervalHours: 8,
      nextFundingTime: 1797350400000,
      nextFundingTimeIso: new Date(1797350400000).toISOString(),
      markPrice: 45391.04,
    });
    expect(r.fundingRatePct).toBeCloseTo(0.003192, 10);
    expect(r.annualizedPct).toBeCloseTo(ann(0.00003192, 8), 6);
    expect(r.annualizedPct).toBeCloseTo(3.49524, 6);
    expect(r).not.toHaveProperty("predictedFundingRate");
  });

  it("get_funding: interval taken from fundingInfo when listed (4h)", async () => {
    installFetch(routeMarket(m));
    const { data } = await run("get_funding", { symbols: ["1000PEPE"], exchanges: ["binance"] });
    const r = row(data, "binance");
    expect(r.fundingIntervalHours).toBe(4);
    expect(r.annualizedPct).toBeCloseTo(ann(-0.0002, 4), 6); // -43.8
    expect(r.annualizedPct).toBeCloseTo(-43.8, 6);
  });

  it("get_funding: fundingInfo failure falls back to 8h, does not fail the row", async () => {
    const base = routeMarket(m);
    installFetch((c, i) => (c.path === "/fapi/v1/fundingInfo" ? new Response("oops", { status: 500 }) : base(c, i)));
    const { data } = await run("get_funding", { symbols: ["1000PEPE"], exchanges: ["binance"] });
    expect(row(data, "binance").ok).toBe(true);
    expect(row(data, "binance").fundingIntervalHours).toBe(8);
  });

  it("get_funding: nextFundingTime 0 -> null", async () => {
    m.binance.premium.BTCUSDT.nextFundingTime = 0;
    installFetch(routeMarket(m));
    const { data } = await run("get_funding", { symbols: ["BTC"], exchanges: ["binance"] });
    expect(row(data, "binance").nextFundingTime).toBeNull();
    expect(row(data, "binance").nextFundingTimeIso).toBeNull();
  });

  it("get_open_interest: openInterest x markPrice", async () => {
    const { calls } = installFetch(routeMarket(m));
    const { data } = await run("get_open_interest", { symbols: ["BTC"], exchanges: ["binance"] });
    expect(calls.map((c) => c.url).sort()).toEqual([
      "https://fapi.binance.com/fapi/v1/openInterest?symbol=BTCUSDT",
      "https://fapi.binance.com/fapi/v1/premiumIndex?symbol=BTCUSDT",
    ]);
    const r = row(data, "binance");
    expect(r.openInterest).toBe(12345.6);
    expect(r.price).toBe(45391.04);
    expectRel(r.openInterestUsd, 12345.6 * 45391.04);
  });

  it("get_open_interest: premiumIndex failure leaves USD null but row ok", async () => {
    const base = routeMarket(m);
    installFetch((c, i) => (c.path === "/fapi/v1/premiumIndex" ? new Response("x", { status: 500 }) : base(c, i)));
    const { data } = await run("get_open_interest", { symbols: ["BTC"], exchanges: ["binance"] });
    const r = row(data, "binance");
    expect(r.ok).toBe(true);
    expect(r.openInterestUsd).toBeNull();
    expect(r.price).toBeNull();
  });

  it("get_ticker: string fields parsed", async () => {
    const { calls } = installFetch(routeMarket(m));
    const { data } = await run("get_ticker", { symbols: ["BTC"], exchanges: ["binance"] });
    expect(calls.map((c) => c.url)).toEqual(["https://fapi.binance.com/fapi/v1/ticker/24hr?symbol=BTCUSDT"]);
    const r = row(data, "binance");
    expect(r).toMatchObject({
      exchangeSymbol: "BTCUSDT",
      lastPrice: 45390.1,
      change24hPct: -3.288,
      volume24hBase: 100000.5,
      volume24hUsd: 4539000000.25,
    });
    expect(r).not.toHaveProperty("markPrice");
  });

  it.each([
    [1, 5],
    [5, 5],
    [6, 10],
    [10, 10],
    [11, 20],
    [20, 20],
    [21, 50],
    [50, 50],
  ])("get_orderbook depth %i requests limit=%i and returns exactly depth levels", async (depth, limit) => {
    const { calls } = installFetch(routeMarket(m));
    const { data, isError } = await run("get_orderbook", { symbol: "BTC", exchange: "binance", depth });
    expect(isError).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.path).toBe("/fapi/v1/depth");
    expect(calls[0]!.params.get("symbol")).toBe("BTCUSDT");
    expect(calls[0]!.params.get("limit")).toBe(String(limit));
    expect(data.levelsReturned).toEqual({ bids: depth, asks: depth });
    expect(data.bids).toHaveLength(depth);
    expect(data.depthRequested).toBe(depth);
  });

  it("get_orderbook: spread, bps, mid, depth, imbalance", async () => {
    m.binance.depth.BTCUSDT = {
      bids: [["100", "3"], ["99", "1"]],
      asks: [["101", "1"], ["102", "1"]],
    };
    installFetch(routeMarket(m));
    const { data } = await run("get_orderbook", { symbol: "BTCUSDT", exchange: "binance", depth: 5 });
    expect(data).toMatchObject({
      symbol: "BTC",
      exchange: "binance",
      exchangeSymbol: "BTCUSDT",
      timestamp: 1797340000000,
      bestBid: 100,
      bestAsk: 101,
      mid: 100.5,
      spread: 1,
      bidDepth: 4,
      askDepth: 2,
      bidDepthUsd: 399,
      askDepthUsd: 203,
      levelsReturned: { bids: 2, asks: 2 },
    });
    expect(data.spreadBps).toBeCloseTo((1 / 100.5) * 10000, 4);
    expect(data.depthImbalance).toBeCloseTo((4 - 2) / 6, 6);
    expect(data.bids[0]).toEqual({ price: 100, size: 3 });
    expect(data.asks[0]).toEqual({ price: 101, size: 1 });
    expect(data).not.toHaveProperty("note");
  });

  it("get_basis: mark - index, bps, pct", async () => {
    installFetch(routeMarket(m));
    const { data } = await run("get_basis", { symbols: ["BTC"], exchanges: ["binance"] });
    const r = row(data, "binance");
    const basis = 45391.04 - 45397.18;
    expect(r.markPrice).toBe(45391.04);
    expect(r.indexPrice).toBe(45397.18);
    expect(r.basis).toBeCloseTo(basis, 6);
    expect(r.basisBps).toBeCloseTo((basis / 45397.18) * 1e4, 4);
    expect(r.basisPct).toBeCloseTo((basis / 45397.18) * 100, 6);
    expect(r.basisBps).toBeLessThan(0);
  });
});

// ---------------------------------------------------------------------------
describe("bybit mapping", () => {
  it("get_funding: tickers endpoint, fundingIntervalHour, annualized", async () => {
    const { calls } = installFetch(routeMarket(m));
    const { data } = await run("get_funding", { symbols: ["BTC"], exchanges: ["bybit"] });
    expect(calls.map((c) => c.url)).toEqual(["https://api.bybit.com/v5/market/tickers?category=linear&symbol=BTCUSDT"]);
    const r = row(data, "bybit");
    expect(r).toMatchObject({
      exchangeSymbol: "BTCUSDT",
      fundingRate: 0.00000218,
      fundingIntervalHours: 8,
      nextFundingTime: 1797350400000,
      markPrice: 45368.84,
    });
    expect(r.annualizedPct).toBeCloseTo(ann(0.00000218, 8), 8);
    expect(r.annualizedPct).toBeCloseTo(0.23871, 8);
  });

  it("get_funding: 4h interval from ticker", async () => {
    installFetch(routeMarket(m));
    const { data } = await run("get_funding", { symbols: ["1000PEPE"], exchanges: ["bybit"] });
    expect(row(data, "bybit").fundingIntervalHours).toBe(4);
    expect(row(data, "bybit").annualizedPct).toBeCloseTo(ann(0.00005, 4), 6);
  });

  it("get_funding: missing fundingIntervalHour falls back to instruments-info (minutes)", async () => {
    delete m.bybit.tickers.BTCUSDT.fundingIntervalHour;
    m.bybit.instruments.BTCUSDT = { symbol: "BTCUSDT", fundingInterval: 240 };
    const { calls } = installFetch(routeMarket(m));
    const { data } = await run("get_funding", { symbols: ["BTC"], exchanges: ["bybit"] });
    expect(calls.map((c) => c.path)).toContain("/v5/market/instruments-info");
    expect(row(data, "bybit").fundingIntervalHours).toBe(4);
  });

  it("get_funding: no interval anywhere -> 8h default", async () => {
    delete m.bybit.tickers.BTCUSDT.fundingIntervalHour;
    installFetch(routeMarket(m));
    const { data } = await run("get_funding", { symbols: ["BTC"], exchanges: ["bybit"] });
    expect(row(data, "bybit").fundingIntervalHours).toBe(8);
  });

  it("get_open_interest: openInterest + openInterestValue", async () => {
    installFetch(routeMarket(m));
    const { data } = await run("get_open_interest", { symbols: ["BTC"], exchanges: ["bybit"] });
    expect(row(data, "bybit")).toMatchObject({
      exchangeSymbol: "BTCUSDT",
      openInterest: 72333.253,
      price: 45368.84,
    });
    // Rounded to 10 significant digits by tools.ts (drops the .04 of the upstream value).
    expectRel(row(data, "bybit").openInterestUsd, 3281675782.04);
  });

  it("get_open_interest: no openInterestValue -> oi x mark", async () => {
    delete m.bybit.tickers.BTCUSDT.openInterestValue;
    installFetch(routeMarket(m));
    const { data } = await run("get_open_interest", { symbols: ["BTC"], exchanges: ["bybit"] });
    expect(row(data, "bybit").openInterestUsd).toBeCloseTo(72333.253 * 45368.84, 1);
  });

  it("get_ticker: price24hPcnt x100", async () => {
    installFetch(routeMarket(m));
    const { data } = await run("get_ticker", { symbols: ["BTC"], exchanges: ["bybit"] });
    const r = row(data, "bybit");
    expect(r).toMatchObject({
      exchangeSymbol: "BTCUSDT",
      lastPrice: 45373.1,
      markPrice: 45368.84,
      volume24hBase: 145702.482,
      volume24hUsd: 6600331061.9259,
    });
    expect(r.change24hPct).toBe(-3.2884);
  });

  it.each([1, 7, 10, 50])("get_orderbook depth %i -> limit=%i", async (depth) => {
    const { calls } = installFetch(routeMarket(m));
    const { data } = await run("get_orderbook", { symbol: "BTC-USDT", exchange: "bybit", depth });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`https://api.bybit.com/v5/market/orderbook?category=linear&symbol=BTCUSDT&limit=${depth}`);
    expect(data.levelsReturned).toEqual({ bids: depth, asks: depth });
    expect(data.bestBid).toBe(45373);
    expect(data.bestAsk).toBe(45373.1);
    expect(data.timestamp).toBe(1797340000000);
  });

  it("get_basis: markPrice vs indexPrice", async () => {
    installFetch(routeMarket(m));
    const { data } = await run("get_basis", { symbols: ["BTC"], exchanges: ["bybit"] });
    const r = row(data, "bybit");
    const basis = 45368.84 - 45386.92;
    expect(r.basis).toBeCloseTo(basis, 6);
    expect(r.basisBps).toBeCloseTo((basis / 45386.92) * 1e4, 4);
  });
});

// ---------------------------------------------------------------------------
describe("hyperliquid mapping", () => {
  it("get_funding: metaAndAssetCtxs + predictedFundings POST, 1h interval, next top of hour", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-15T10:20:30Z"));
    const { calls } = installFetch(routeMarket(m));
    const { data } = await run("get_funding", { symbols: ["BTC"], exchanges: ["hyperliquid"] });
    expect(calls.every((c) => c.method === "POST" && c.url === "https://api.hyperliquid.xyz/info")).toBe(true);
    expect(calls.map((c) => c.body)).toEqual([{ type: "metaAndAssetCtxs" }, { type: "predictedFundings" }]);
    const r = row(data, "hyperliquid");
    expect(r).toMatchObject({
      exchangeSymbol: "BTC",
      fundingRate: 0.0000125,
      fundingIntervalHours: 1,
      predictedFundingRate: 0.0000111,
      markPrice: 45387,
      nextFundingTime: Date.parse("2026-12-15T11:00:00Z"),
    });
    expect(r.annualizedPct).toBeCloseTo(10.95, 8);
  });

  it("get_funding: predictedFundings failure -> predictedFundingRate null, row ok", async () => {
    const base = routeMarket(m);
    installFetch((c, i) => (c.body?.type === "predictedFundings" ? new Response("null", { status: 500 }) : base(c, i)));
    const { data } = await run("get_funding", { symbols: ["ETH"], exchanges: ["hyperliquid"] });
    expect(row(data, "hyperliquid").ok).toBe(true);
    expect(row(data, "hyperliquid").predictedFundingRate).toBeNull();
  });

  it("get_open_interest: oi x markPx", async () => {
    installFetch(routeMarket(m));
    const { data } = await run("get_open_interest", { symbols: ["BTC"], exchanges: ["hyperliquid"] });
    const r = row(data, "hyperliquid");
    expect(r.openInterest).toBe(30000.5);
    expect(r.price).toBe(45387);
    expectRel(r.openInterestUsd, 30000.5 * 45387);
  });

  it("get_ticker: lastPrice = midPx, change vs prevDayPx, note", async () => {
    installFetch(routeMarket(m));
    const { data } = await run("get_ticker", { symbols: ["BTC"], exchanges: ["hyperliquid"] });
    const r = row(data, "hyperliquid");
    expect(r.lastPrice).toBe(45387.5);
    expect(r.markPrice).toBe(45387);
    expect(r.change24hPct).toBeCloseTo((45387.5 / 46000 - 1) * 100, 4);
    expect(r.volume24hBase).toBe(44000);
    expect(r.volume24hUsd).toBe(2000000000);
    expect(r.note).toMatch(/mid/);
  });

  it("get_ticker: null midPx falls back to markPx", async () => {
    m.hl.ctxs[0].midPx = null;
    installFetch(routeMarket(m));
    const { data } = await run("get_ticker", { symbols: ["BTC"], exchanges: ["hyperliquid"] });
    expect(row(data, "hyperliquid").ok).toBe(true);
    expect(row(data, "hyperliquid").lastPrice).toBe(45387);
  });

  it("get_ticker: null midPx and markPx -> upstream_error row, not a crash", async () => {
    m.hl.ctxs[0].midPx = null;
    m.hl.ctxs[0].markPx = null;
    installFetch(routeMarket(m));
    const { data } = await run("get_ticker", { symbols: ["BTC"], exchanges: ["hyperliquid"] });
    expect(row(data, "hyperliquid").error.type).toBe("upstream_error");
  });

  it("get_orderbook: meta + l2Book, depth 5 slices", async () => {
    const { calls } = installFetch(routeMarket(m));
    const { data } = await run("get_orderbook", { symbol: "BTC", exchange: "hyperliquid", depth: 5 });
    expect(calls.map((c) => c.body)).toEqual([{ type: "meta" }, { type: "l2Book", coin: "BTC" }]);
    expect(data.levelsReturned).toEqual({ bids: 5, asks: 5 });
    expect(data.bestBid).toBe(45387);
    expect(data.bestAsk).toBe(45388);
    expect(data.spread).toBe(1);
    expect(data.spreadBps).toBeCloseTo((1 / 45387.5) * 1e4, 4);
    expect(data).not.toHaveProperty("note");
  });

  it("get_orderbook: depth 50 is capped at 20 with a note", async () => {
    installFetch(routeMarket(m));
    const { data } = await run("get_orderbook", { symbol: "BTC", exchange: "hyperliquid", depth: 50 });
    expect(data.levelsReturned).toEqual({ bids: 20, asks: 20 });
    expect(data.note).toMatch(/at most 20 levels/);
  });

  it("get_orderbook: kPEPE via 1000PEPEUSDT", async () => {
    const { calls } = installFetch(routeMarket(m));
    const { data } = await run("get_orderbook", { symbol: "1000PEPEUSDT", exchange: "hyperliquid", depth: 3 });
    expect(calls[1]!.body).toEqual({ type: "l2Book", coin: "kPEPE" });
    expect(data.exchangeSymbol).toBe("kPEPE");
    expect(data.note).toMatch(/per 1000 PEPE/);
  });

  it("get_basis: oracle as index", async () => {
    installFetch(routeMarket(m));
    const { data } = await run("get_basis", { symbols: ["BTC"], exchanges: ["hyperliquid"] });
    const r = row(data, "hyperliquid");
    expect(r.markPrice).toBe(45387);
    expect(r.indexPrice).toBe(45380);
    expect(r.basis).toBeCloseTo(7, 6);
    expect(r.basisBps).toBeCloseTo((7 / 45380) * 1e4, 4);
    expect(r.note).toMatch(/oracle/);
  });

  it("one metaAndAssetCtxs request serves many symbols (in-flight de-dup)", async () => {
    const { calls } = installFetch(routeMarket(m));
    const { data } = await run("get_ticker", { symbols: ["BTC", "ETH", "PEPE"], exchanges: ["hyperliquid"] });
    expect(data.summary).toEqual({ ok: 3, failed: 0 });
    expect(calls).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
describe("get_recent_liquidations", () => {
  // Round 3: Binance/Bybit are now live WebSocket feeds (covered in liq-*.test.ts with a fake
  // transport); only Hyperliquid stays not_supported. These tests must never open a real socket.
  afterEach(() => setWsFactory());

  it("hyperliquid returns not_supported, isError, no network, no data", async () => {
    const { attempts } = guardRealSockets();
    const { fn } = installFetch(routeMarket(m));
    const { data, isError } = await run("get_recent_liquidations", { symbol: "BTC", exchange: "hyperliquid" });
    expect(isError).toBe(true);
    expect(fn).not.toHaveBeenCalled();
    expect(attempts).toEqual([]);
    expect(data.symbol).toBe("BTC");
    expect(data.supportedExchanges).toEqual(["binance", "bybit"]);
    expect(data.summary.exchanges).toEqual({ ok: 0, failed: 0, notSupported: 1 });
    expect(data.results).toHaveLength(1);
    const r = data.results[0];
    expect(r.ok).toBe(false);
    expect(r.supported).toBe(false);
    expect(r.error.type).toBe("not_supported");
    expect(r.error.exchange).toBe("hyperliquid");
    expect(r.error.message).toContain("not supported on hyperliquid");
    // Nothing that looks like data.
    for (const k of ["liquidations", "price", "size", "side", "qty", "data", "events", "summary"]) expect(r).not.toHaveProperty(k);
  });

  it("no args covers all three exchanges; binance and bybit try a socket, hyperliquid does not", async () => {
    const { attempts } = guardRealSockets(); // factory throws -> typed network_error rows, no real I/O
    installFetch((c, i) =>
      c.host === "api.bybit.com" && c.path === "/v5/market/tickers" && !c.params.get("symbol")
        ? new Response("x", { status: 502 })
        : routeMarket(m)(c, i),
    );
    const all = await run("get_recent_liquidations", {});
    expect(all.isError).toBe(true);
    expect(all.data.symbol).toBeNull();
    expect(all.data.results.map((r: any) => [r.exchange, r.supported, r.error.type])).toEqual([
      ["binance", true, "network_error"],
      ["bybit", true, "network_error"],
      ["hyperliquid", false, "not_supported"],
    ]);
    expect(attempts.filter((u) => u.includes("binance"))).toHaveLength(2); // one retry each
    expect(attempts.filter((u) => u.includes("bybit"))).toHaveLength(2);
  });

  it("invalid symbol is still validated", async () => {
    const { data, isError } = await run("get_recent_liquidations", { symbol: "BTC-EUR" });
    expect(isError).toBe(true);
    expect(data.error.type).toBe("invalid_input");
  });
});
