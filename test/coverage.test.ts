/**
 * Depth coverage metadata for get_orderbook: requested vs effective vs
 * exchange maximum, upstream request size, returned levels, capping, and
 * fullBookKnown. Mocked fetch only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adapters } from "../src/exchanges/index.js";
import { installFetch, makeMarket, resetState, routeMarket, run, type Market } from "./helpers.js";
import { fixedBook, isBookCall, orderbook, pinClock, routeBook } from "./obhelpers.js";

let m: Market;
beforeEach(() => {
  resetState();
  pinClock();
  m = makeMarket();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("coverage", () => {
  it("exchange maxima: binance 1000, bybit 1000, hyperliquid 20", () => {
    expect(adapters.binance.maxDepth).toBe(1000);
    expect(adapters.bybit.maxDepth).toBe(1000);
    expect(adapters.hyperliquid.maxDepth).toBe(20);
  });

  it.each([
    [1, 5],
    [5, 5],
    [6, 10],
    [10, 10],
    [11, 20],
    [20, 20],
    [21, 50],
    [30, 50],
    [50, 50],
  ])("binance depth %i -> upstreamLevelsRequested %i (bucket), returned = depth", async (depth, bucket) => {
    const { calls } = installFetch(routeMarket(m));
    const { data } = await run("get_orderbook", { symbol: "BTC", exchange: "binance", depth });
    const book = calls.find((c) => isBookCall(c))!;
    expect(book.params.get("limit")).toBe(String(bucket));
    expect(data.coverage).toEqual({
      requestedLevels: depth,
      effectiveRequestedLevels: depth,
      exchangeMaxLevels: 1000,
      upstreamLevelsRequested: bucket,
      returnedLevels: { bids: depth, asks: depth },
      exchangeCapped: false,
      fullBookKnown: false,
    });
    expect(data.levelsReturned).toEqual({ bids: depth, asks: depth });
    expect(data.bids).toHaveLength(depth);
  });

  it.each([1, 7, 30, 50])("bybit depth %i -> upstreamLevelsRequested = depth", async (depth) => {
    const { calls } = installFetch(routeMarket(m));
    const { data } = await run("get_orderbook", { symbol: "BTC", exchange: "bybit", depth });
    expect(calls.find((c) => isBookCall(c))!.params.get("limit")).toBe(String(depth));
    expect(data.coverage).toMatchObject({ requestedLevels: depth, effectiveRequestedLevels: depth, exchangeMaxLevels: 1000, upstreamLevelsRequested: depth, exchangeCapped: false, fullBookKnown: false });
  });

  it("hyperliquid depth 50 -> capped at 20, exchangeCapped, note", async () => {
    installFetch(routeMarket(m));
    const { data } = await run("get_orderbook", { symbol: "BTC", exchange: "hyperliquid", depth: 50 });
    expect(data.coverage).toEqual({
      requestedLevels: 50,
      effectiveRequestedLevels: 20,
      exchangeMaxLevels: 20,
      upstreamLevelsRequested: 20,
      returnedLevels: { bids: 20, asks: 20 },
      exchangeCapped: true,
      fullBookKnown: false,
    });
    expect(data.note).toContain("at most 20 levels");
    expect(data.depthRequested).toBe(50);
  });

  it("hyperliquid depth 20 is not capped; depth 21 is", async () => {
    installFetch(routeMarket(m));
    const a = await run("get_orderbook", { symbol: "BTC", exchange: "hyperliquid", depth: 20 });
    expect(a.data.coverage).toMatchObject({ requestedLevels: 20, effectiveRequestedLevels: 20, exchangeCapped: false });
    const b = await run("get_orderbook", { symbol: "BTC", exchange: "hyperliquid", depth: 21 });
    expect(b.data.coverage).toMatchObject({ requestedLevels: 21, effectiveRequestedLevels: 20, exchangeCapped: true });
  });

  it("fewer levels returned than requested: returnedLevels reflects it and fullBookKnown stays false", async () => {
    installFetch(routeBook(fixedBook([["100", "1"], ["99", "1"]], [["101", "1"]])));
    for (const exchange of ["binance", "bybit", "hyperliquid"] as const) {
      resetState();
      const { data } = await orderbook(exchange, { depth: 10 });
      expect(data.coverage.returnedLevels).toEqual({ bids: 2, asks: 1 });
      expect(data.coverage.fullBookKnown).toBe(false);
      expect(data.levelsReturned).toEqual({ bids: 2, asks: 1 });
    }
  });

  it("returnedLevels counts levels after zero-size removal", async () => {
    installFetch(routeBook(fixedBook([["100", "1"], ["99", "0"], ["98", "1"]], [["101", "0"], ["102", "1"]])));
    const { data } = await orderbook("binance", { depth: 5 });
    expect(data.coverage.returnedLevels).toEqual({ bids: 2, asks: 1 });
  });

  it("returnedLevels never exceeds the effective (exchange-capped) depth", async () => {
    // An upstream that sends more than its documented cap must not make the response claim more coverage
    // than the venue allows: Hyperliquid's effective depth is 20.
    const bids = Array.from({ length: 30 }, (_, i) => [String(1000 - i), "1"]);
    const asks = Array.from({ length: 30 }, (_, i) => [String(1001 + i), "1"]);
    installFetch(routeBook(fixedBook(bids, asks)));
    const { data } = await orderbook("hyperliquid", { depth: 50 });
    expect(data.coverage.returnedLevels.bids).toBeLessThanOrEqual(data.coverage.effectiveRequestedLevels);
    expect(data.coverage.returnedLevels.asks).toBeLessThanOrEqual(data.coverage.effectiveRequestedLevels);
  });
});
