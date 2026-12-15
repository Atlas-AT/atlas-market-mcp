import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MarketError } from "../src/errors.js";
import { makeSymbolResolver } from "../src/exchanges/alias.js";
import { clearAliasCaches } from "../src/exchanges/index.js";
import { setHttpConfig } from "../src/http.js";
import { normalizeSymbol } from "../src/symbols.js";
import { installFetch, json, makeMarket, resetState, routeMarket, row, run, type Market } from "./helpers.js";

const unknown = (s: string) => new MarketError("unknown_symbol", `unknown symbol: ${s}`, { exchange: "x" });

describe("makeSymbolResolver (unit)", () => {
  const cands = (base: string) => [`${base}USDT`, `1000${base}USDT`, `${base}1000USDT`];

  it("first candidate wins: no note, nothing learned", async () => {
    const r = makeSymbolResolver(cands);
    const fn = vi.fn(async (s: string) => ({ exchangeSymbol: s }) as { exchangeSymbol: string; note?: string });
    const out = await r.withSymbol("BTC", fn);
    expect(out).toEqual({ exchangeSymbol: "BTCUSDT" });
    await r.withSymbol("BTC", fn);
    expect(fn.mock.calls.map((c) => c[0])).toEqual(["BTCUSDT", "BTCUSDT"]);
  });

  it("3-step fallback, learned alias skips failed lookups next time, note on both", async () => {
    const r = makeSymbolResolver(cands);
    const fn = vi.fn(async (s: string) => {
      if (s !== "SHIB1000USDT") throw unknown(s);
      return { exchangeSymbol: s } as { exchangeSymbol: string; note?: string };
    });
    const a = await r.withSymbol("SHIB", fn);
    expect(a.exchangeSymbol).toBe("SHIB1000USDT");
    expect(a.note).toMatch(/"SHIB" is listed as SHIB1000USDT.*per 1000 SHIB/);
    expect(fn.mock.calls.map((c) => c[0])).toEqual(["SHIBUSDT", "1000SHIBUSDT", "SHIB1000USDT"]);
    fn.mockClear();
    const b = await r.withSymbol("SHIB", fn);
    expect(fn.mock.calls.map((c) => c[0])).toEqual(["SHIB1000USDT"]);
    expect(b.note).toMatch(/per 1000 SHIB/);
  });

  it("clear() forgets learned aliases", async () => {
    const r = makeSymbolResolver(cands);
    const fn = vi.fn(async (s: string) => {
      if (s !== "1000PEPEUSDT") throw unknown(s);
      return { exchangeSymbol: s } as { exchangeSymbol: string; note?: string };
    });
    await r.withSymbol("PEPE", fn);
    r.clear();
    fn.mockClear();
    await r.withSymbol("PEPE", fn);
    expect(fn.mock.calls.map((c) => c[0])).toEqual(["PEPEUSDT", "1000PEPEUSDT"]);
  });

  it("non-unknown error mid-chain propagates immediately, later candidates not tried, nothing learned", async () => {
    const r = makeSymbolResolver(cands);
    const geo = new MarketError("geo_blocked", "blocked", { exchange: "x", status: 403 });
    const fn = vi.fn(async (s: string): Promise<{ exchangeSymbol: string }> => {
      if (s === "SHIBUSDT") throw unknown(s);
      if (s === "1000SHIBUSDT") throw geo;
      return { exchangeSymbol: s };
    });
    await expect(r.withSymbol("SHIB", fn)).rejects.toBe(geo);
    expect(fn.mock.calls.map((c) => c[0])).toEqual(["SHIBUSDT", "1000SHIBUSDT"]);
    fn.mockClear();
    await expect(r.withSymbol("SHIB", fn)).rejects.toBe(geo);
    expect(fn.mock.calls[0]![0]).toBe("SHIBUSDT"); // nothing learned
  });

  it("non-MarketError on the first candidate propagates without fallback", async () => {
    const r = makeSymbolResolver(cands);
    const boom = new TypeError("boom");
    const fn = vi.fn(async (): Promise<{ exchangeSymbol: string }> => {
      throw boom;
    });
    await expect(r.withSymbol("X", fn)).rejects.toBe(boom);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("all unknown -> the FIRST error is thrown", async () => {
    const r = makeSymbolResolver(cands);
    const errs: MarketError[] = [];
    const fn = vi.fn(async (s: string): Promise<{ exchangeSymbol: string }> => {
      const e = unknown(s);
      errs.push(e);
      throw e;
    });
    await expect(r.withSymbol("NOPE", fn)).rejects.toBe(errs[0]);
    expect(errs).toHaveLength(3);
  });

  it("no note when the caller's base already starts with 1000", async () => {
    const r = makeSymbolResolver((b) => [`${b}USDT`, `${b.slice(4)}1000USDT`]);
    const fn = vi.fn(async (s: string) => {
      if (s === "1000SHIBUSDT") throw unknown(s);
      return { exchangeSymbol: s } as { exchangeSymbol: string; note?: string };
    });
    const out = await r.withSymbol("1000SHIB", fn);
    expect(out.exchangeSymbol).toBe("SHIB1000USDT");
    expect(out.note).toBeUndefined();
    const again = await r.withSymbol("1000SHIB", fn);
    expect(again.note).toBeUndefined();
  });

  it("empty candidate list throws undefined (documented edge)", async () => {
    const r = makeSymbolResolver(() => []);
    await expect(r.withSymbol("X", async (s) => ({ exchangeSymbol: s }))).rejects.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
describe("exchange candidate lists via the real adapters", () => {
  let m: Market;
  beforeEach(() => {
    resetState();
    m = makeMarket();
    // SHIB: binance lists 1000SHIBUSDT, bybit lists SHIB1000USDT, hyperliquid lists kSHIB
    m.binance.ticker["1000SHIBUSDT"] = { symbol: "1000SHIBUSDT", lastPrice: "0.0315", priceChangePercent: "1", volume: "1", quoteVolume: "1" };
    m.bybit.tickers["SHIB1000USDT"] = { ...m.bybit.tickers.ETHUSDT, symbol: "SHIB1000USDT", lastPrice: "0.0316", markPrice: "0.0316", indexPrice: "0.0316" };
    m.bybit.books["SHIB1000USDT"] = { b: [["0.0315", "100"]], a: [["0.0316", "100"]] };
    m.hl.universe.push({ name: "kSHIB", szDecimals: 0 });
    m.hl.ctxs.push({ funding: "0.00001", openInterest: "1", prevDayPx: "0.031", dayNtlVlm: "1", dayBaseVlm: "1", premium: "0", oraclePx: "0.0315", markPx: "0.0315", midPx: "0.0315" });
  });
  afterEach(() => vi.unstubAllGlobals());

  const syms = (calls: any[], host: string) => calls.filter((c) => c.host === host).map((c) => c.params.get("symbol"));

  it("SHIB: binance 2 candidates, bybit 3-step to SHIB1000USDT, hyperliquid kSHIB; all noted", async () => {
    const { calls } = installFetch(routeMarket(m));
    const { data, isError } = await run("get_ticker", { symbols: ["SHIB"] });
    expect(isError).toBe(false);
    expect(syms(calls, "fapi.binance.com")).toEqual(["SHIBUSDT", "1000SHIBUSDT"]);
    expect(syms(calls, "api.bybit.com")).toEqual(["SHIBUSDT", "1000SHIBUSDT", "SHIB1000USDT"]);
    expect(row(data, "binance").exchangeSymbol).toBe("1000SHIBUSDT");
    expect(row(data, "bybit").exchangeSymbol).toBe("SHIB1000USDT");
    expect(row(data, "hyperliquid").exchangeSymbol).toBe("kSHIB");
    for (const ex of ["binance", "bybit", "hyperliquid"]) expect(row(data, ex).note).toMatch(/per 1000 SHIB/);
  });

  it("bybit learned alias is shared across tools and skips failed lookups", async () => {
    setHttpConfig({ cacheTtlMs: 0 });
    const { calls } = installFetch(routeMarket(m));
    await run("get_ticker", { symbols: ["SHIB"], exchanges: ["bybit"] });
    calls.length = 0;
    const { data } = await run("get_basis", { symbols: ["SHIB"], exchanges: ["bybit"] });
    expect(syms(calls, "api.bybit.com")).toEqual(["SHIB1000USDT"]);
    expect(row(data, "bybit").note).toMatch(/per 1000 SHIB/);
    calls.length = 0;
    const ob = await run("get_orderbook", { symbol: "SHIB", exchange: "bybit", depth: 5 });
    expect(calls.map((c) => c.params.get("symbol"))).toEqual(["SHIB1000USDT"]);
    expect(ob.data.exchangeSymbol).toBe("SHIB1000USDT");
    expect(ob.data.note).toMatch(/per 1000 SHIB/);
    clearAliasCaches();
    calls.length = 0;
    await run("get_basis", { symbols: ["SHIB"], exchanges: ["bybit"] });
    expect(syms(calls, "api.bybit.com")).toEqual(["SHIBUSDT", "1000SHIBUSDT", "SHIB1000USDT"]);
  });

  it.each(["kSHIB", "1000SHIB", "1000SHIBUSDT"])("%s: base 1000SHIB, bybit tries 1000SHIBUSDT then SHIB1000USDT, no bybit/binance note", async (sym) => {
    expect(normalizeSymbol(sym)).toBe("1000SHIB");
    const { calls } = installFetch(routeMarket(m));
    const { data, isError } = await run("get_ticker", { symbols: [sym] });
    expect(isError).toBe(false);
    expect(syms(calls, "fapi.binance.com")).toEqual(["1000SHIBUSDT"]);
    expect(syms(calls, "api.bybit.com")).toEqual(["1000SHIBUSDT", "SHIB1000USDT"]);
    expect(row(data, "bybit").exchangeSymbol).toBe("SHIB1000USDT");
    expect(row(data, "bybit").note).toBeUndefined();
    expect(row(data, "binance").note).toBeUndefined();
    expect(row(data, "hyperliquid").exchangeSymbol).toBe("kSHIB");
  });

  it("binance never tries the X1000USDT form", async () => {
    const { calls } = installFetch(routeMarket(m));
    await run("get_ticker", { symbols: ["NOPE"], exchanges: ["binance", "bybit"] });
    expect(syms(calls, "fapi.binance.com")).toEqual(["NOPEUSDT", "1000NOPEUSDT"]);
    expect(syms(calls, "api.bybit.com")).toEqual(["NOPEUSDT", "1000NOPEUSDT", "NOPE1000USDT"]);
  });

  it("all bybit candidates unknown -> unknown_symbol naming the FIRST symbol", async () => {
    installFetch(routeMarket(m));
    const { data } = await run("get_ticker", { symbols: ["NOPE"], exchanges: ["bybit"] });
    expect(row(data, "bybit").error).toMatchObject({ type: "unknown_symbol", exchange: "bybit" });
    expect(row(data, "bybit").error.message).toContain("NOPEUSDT");
    expect(row(data, "bybit").error.message).not.toContain("1000");
  });

  it("bybit rate limit on the 2nd candidate stops the chain and is reported as rate_limited", async () => {
    const base = routeMarket(m);
    const { calls } = installFetch((c, i) =>
      c.host === "api.bybit.com" && c.params.get("symbol") === "1000SHIBUSDT" ? json({}, 429) : base(c, i),
    );
    const { data } = await run("get_ticker", { symbols: ["SHIB"], exchanges: ["bybit"] });
    expect(row(data, "bybit").error).toMatchObject({ type: "rate_limited", status: 429 });
    expect(syms(calls, "api.bybit.com")).toEqual(["SHIBUSDT", "1000SHIBUSDT"]);
  });

  it("a 16-char base still gets the X1000USDT candidate on bybit (no length guard)", async () => {
    const { calls } = installFetch(routeMarket(m));
    await run("get_ticker", { symbols: ["ABCDEFGHIJKLMNOP"], exchanges: ["bybit"] });
    expect(syms(calls, "api.bybit.com")).toEqual(["ABCDEFGHIJKLMNOPUSDT", "ABCDEFGHIJKLMNOP1000USDT"]);
  });
});

// ---------------------------------------------------------------------------
describe("other fixes", () => {
  beforeEach(() => resetState());
  afterEach(() => vi.unstubAllGlobals());

  it("F: bybit openInterestUsd keeps the cents of openInterestValue", async () => {
    installFetch(routeMarket(makeMarket()));
    const { data } = await run("get_open_interest", { symbols: ["BTC"], exchanges: ["bybit"] });
    expect(row(data, "bybit").openInterestUsd).toBe(3281675782.04);
  });

  it("I: bad-suffix message lists SWAP", () => {
    expect(() => normalizeSymbol("BTC-EUR")).toThrow(/USDT, USDC, USD, PERP, SWAP/);
    expect(normalizeSymbol("BTC-SWAP")).toBe("BTC");
  });

  it("I: out-of-range nextFundingTime -> nextFundingTimeIso null, row stays ok", async () => {
    const m = makeMarket();
    m.bybit.tickers.BTCUSDT.nextFundingTime = "99999999999999999999";
    m.binance.premium.BTCUSDT.nextFundingTime = 8.64e15 + 1;
    installFetch(routeMarket(m));
    const { data, isError } = await run("get_funding", { symbols: ["BTC"], exchanges: ["bybit", "binance"] });
    expect(isError).toBe(false);
    for (const ex of ["bybit", "binance"]) {
      const r = row(data, ex);
      expect(r.ok, ex).toBe(true);
      expect(r.nextFundingTimeIso, ex).toBeNull();
    }
  });
});
