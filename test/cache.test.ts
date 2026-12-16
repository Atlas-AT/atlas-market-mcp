import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearCache, getHttpConfig, requestJson, setHttpConfig } from "../src/http.js";
import { installFetch, json, makeMarket, resetState, routeMarket, run } from "./helpers.js";

beforeEach(() => resetState());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("response cache", () => {
  it("defaults match the README (8s / 3s / 4)", () => {
    resetState();
    expect(getHttpConfig()).toEqual({
      timeoutMs: 8000,
      cacheTtlMs: 3000,
      concurrency: 4,
      orderbookCacheTtlMs: 0,
      orderbookStaleMs: 5000,
    });
  });

  it("identical call within TTL hits fetch once", async () => {
    const { fn } = installFetch(routeMarket(makeMarket()));
    const a = await run("get_ticker", { symbols: ["BTC"], exchanges: ["binance"] });
    const b = await run("get_ticker", { symbols: ["BTC"], exchanges: ["binance"] });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(b.data.results).toEqual(a.data.results);
  });

  it("refetches after TTL expiry (fake clock)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    const { fn } = installFetch(routeMarket(makeMarket()));
    await run("get_ticker", { symbols: ["BTC"], exchanges: ["bybit"] });
    vi.setSystemTime(1_000_000 + 2999);
    await run("get_ticker", { symbols: ["BTC"], exchanges: ["bybit"] });
    expect(fn).toHaveBeenCalledTimes(1);
    vi.setSystemTime(1_000_000 + 3001);
    await run("get_ticker", { symbols: ["BTC"], exchanges: ["bybit"] });
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("refetches after TTL expiry (tiny real TTL)", async () => {
    setHttpConfig({ cacheTtlMs: 20 });
    const { fn } = installFetch(routeMarket(makeMarket()));
    await run("get_ticker", { symbols: ["BTC"], exchanges: ["hyperliquid"] });
    await sleep(40);
    await run("get_ticker", { symbols: ["BTC"], exchanges: ["hyperliquid"] });
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("errors are not cached", async () => {
    const base = routeMarket(makeMarket());
    let n = 0;
    const { fn } = installFetch((c, i) => (n++ === 0 ? new Response("x", { status: 502 }) : base(c, i)));
    const a = await run("get_ticker", { symbols: ["BTC"], exchanges: ["binance"] });
    expect(a.isError).toBe(true);
    const b = await run("get_ticker", { symbols: ["BTC"], exchanges: ["binance"] });
    expect(b.isError).toBe(false);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("concurrent identical requests are de-duplicated", async () => {
    const base = routeMarket(makeMarket());
    const { fn } = installFetch(async (c, i) => {
      await sleep(30);
      return base(c, i);
    });
    const results = await Promise.all(
      Array.from({ length: 5 }, () => run("get_ticker", { symbols: ["ETH"], exchanges: ["bybit"] })),
    );
    expect(fn).toHaveBeenCalledTimes(1);
    for (const r of results) expect(r.data.summary).toEqual({ ok: 1, failed: 0 });
  });

  it("concurrent identical requests share a failure too (and it is not cached)", async () => {
    let n = 0;
    const { fn } = installFetch(async () => {
      n++;
      await sleep(20);
      return json({}, 429);
    });
    const rs = await Promise.all([1, 2, 3].map(() => run("get_ticker", { symbols: ["ETH"], exchanges: ["binance"] })));
    expect(n).toBe(1);
    for (const r of rs) expect(r.data.results[0].error.type).toBe("rate_limited");
    await run("get_ticker", { symbols: ["ETH"], exchanges: ["binance"] });
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("cacheTtlMs: 0 disables the response cache", async () => {
    setHttpConfig({ cacheTtlMs: 0 });
    const { fn } = installFetch(routeMarket(makeMarket()));
    await run("get_ticker", { symbols: ["BTC"], exchanges: ["binance"] });
    await run("get_ticker", { symbols: ["BTC"], exchanges: ["binance"] });
    await run("get_ticker", { symbols: ["BTC"], exchanges: ["binance"] });
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("cacheTtlMs: 0 still keeps explicit-TTL metadata (binance fundingInfo) cached", async () => {
    setHttpConfig({ cacheTtlMs: 0 });
    const { calls } = installFetch(routeMarket(makeMarket()));
    await run("get_funding", { symbols: ["BTC"], exchanges: ["binance"] });
    await run("get_funding", { symbols: ["BTC"], exchanges: ["binance"] });
    expect(calls.filter((c) => c.path === "/fapi/v1/fundingInfo")).toHaveLength(1);
    expect(calls.filter((c) => c.path === "/fapi/v1/premiumIndex")).toHaveLength(2);
  });

  it("POST cache key includes the body (different HL request types are distinct)", async () => {
    const { calls } = installFetch(routeMarket(makeMarket()));
    await requestJson({ exchange: "hyperliquid", url: "https://api.hyperliquid.xyz/info", method: "POST", body: { type: "meta" } });
    await requestJson({ exchange: "hyperliquid", url: "https://api.hyperliquid.xyz/info", method: "POST", body: { type: "l2Book", coin: "BTC" } });
    await requestJson({ exchange: "hyperliquid", url: "https://api.hyperliquid.xyz/info", method: "POST", body: { type: "l2Book", coin: "ETH" } });
    await requestJson({ exchange: "hyperliquid", url: "https://api.hyperliquid.xyz/info", method: "POST", body: { type: "l2Book", coin: "BTC" } });
    expect(calls.map((c) => c.body)).toEqual([{ type: "meta" }, { type: "l2Book", coin: "BTC" }, { type: "l2Book", coin: "ETH" }]);
  });

  it("clearCache forgets everything", async () => {
    const { fn } = installFetch(routeMarket(makeMarket()));
    await run("get_ticker", { symbols: ["BTC"], exchanges: ["binance"] });
    clearCache();
    await run("get_ticker", { symbols: ["BTC"], exchanges: ["binance"] });
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("cached payloads are not mutated between calls (notes not duplicated, book unchanged)", async () => {
    installFetch(routeMarket(makeMarket()));
    const a = await run("get_ticker", { symbols: ["PEPE"] });
    const b = await run("get_ticker", { symbols: ["PEPE"] });
    expect(b.data.results).toEqual(a.data.results);
    const hl = b.data.results.find((r: any) => r.exchange === "hyperliquid");
    expect(hl.note.split("per 1000 PEPE").length - 1).toBe(1);

    const o1 = await run("get_orderbook", { symbol: "ETH", exchange: "hyperliquid", depth: 3 });
    const o2 = await run("get_orderbook", { symbol: "ETH", exchange: "hyperliquid", depth: 20 });
    const o3 = await run("get_orderbook", { symbol: "ETH", exchange: "hyperliquid", depth: 3 });
    expect(o2.data.levelsReturned).toEqual({ bids: 20, asks: 20 });
    expect(o3.data.bids).toEqual(o1.data.bids);
  });

  it("raw cached object identity: requestJson returns the same object for a cache hit", async () => {
    installFetch(routeMarket(makeMarket()));
    const opts = { exchange: "binance", url: "https://fapi.binance.com/fapi/v1/ticker/24hr?symbol=BTCUSDT" };
    const x = await requestJson(opts);
    const y = await requestJson(opts);
    // Shared reference: any caller mutating it would poison the cache. Recorded for the report.
    expect(y).toBe(x);
  });
});

describe("per-exchange concurrency limit", () => {
  it.each([1, 2, 4])("never more than %i in flight per exchange", async (limit) => {
    setHttpConfig({ concurrency: limit, cacheTtlMs: 0 });
    const active: Record<string, number> = {};
    const peak: Record<string, number> = {};
    const { fn } = installFetch(async (c) => {
      active[c.host] = (active[c.host] ?? 0) + 1;
      peak[c.host] = Math.max(peak[c.host] ?? 0, active[c.host]!);
      await sleep(15);
      active[c.host]!--;
      const sym = c.params.get("symbol") ?? "X";
      return json({ symbol: sym, lastPrice: "1", priceChangePercent: "0", volume: "1", quoteVolume: "1" });
    });
    const symbols = Array.from({ length: 10 }, (_, i) => `COIN${i}`);
    const { data } = await run("get_ticker", { symbols, exchanges: ["binance"] });
    expect(data.summary).toEqual({ ok: 10, failed: 0 });
    expect(fn).toHaveBeenCalledTimes(10);
    expect(peak["fapi.binance.com"]).toBe(limit);
  });

  it("limits are per exchange, not global", async () => {
    setHttpConfig({ concurrency: 1, cacheTtlMs: 0 });
    let active = 0;
    let peak = 0;
    const base = routeMarket(makeMarket());
    installFetch(async (c, i) => {
      active++;
      peak = Math.max(peak, active);
      await sleep(20);
      active--;
      return base(c, i);
    });
    await run("get_ticker", { symbols: ["BTC"] });
    expect(peak).toBe(3);
  });

  it("queued requests do not count against the timeout", async () => {
    setHttpConfig({ concurrency: 1, cacheTtlMs: 0, timeoutMs: 60 });
    installFetch(async (c) => {
      await sleep(40);
      return json({ symbol: c.params.get("symbol"), lastPrice: "1" });
    });
    const { data } = await run("get_ticker", { symbols: ["A1", "A2", "A3", "A4"], exchanges: ["binance"] });
    expect(data.summary).toEqual({ ok: 4, failed: 0 });
  });
});
