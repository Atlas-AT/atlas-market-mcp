/**
 * Instrument identity, units, multipliers and normalized (per-underlying)
 * figures for get_orderbook, plus the pure describeInstrument / requestedQuote
 * / toUnderlying helpers. Mocked fetch only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeInstrument, requestedQuote, toUnderlying } from "../src/orderbook/instrument.js";
import { bookSide, installFetch, makeMarket, resetState, routeMarket, run, type Market } from "./helpers.js";
import { pinClock } from "./obhelpers.js";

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

const COMMON = { marketType: "linear_perpetual", quantityUnit: "exchange_instrument", priceUnit: "quote_per_exchange_instrument" };

async function ob(symbol: string, exchange: string, depth = 5) {
  installFetch(routeMarket(m));
  const r = await run("get_orderbook", { symbol, exchange, depth });
  expect(r.isError, JSON.stringify(r.data)).toBe(false);
  return r.data;
}

function relClose(a: number, b: number, tol = 1e-9) {
  expect(Math.abs(a - b) / Math.max(Math.abs(a), Math.abs(b), Number.MIN_VALUE)).toBeLessThanOrEqual(tol);
}

// ---------------------------------------------------------------------------
describe("describeInstrument (pure)", () => {
  it.each([
    ["binance", "BTCUSDT", "BTC", "BTC", 1, "none"],
    ["bybit", "BTCUSDT", "BTC", "BTC", 1, "none"],
    ["hyperliquid", "BTC", "BTC", "BTC", 1, "none"],
    ["binance", "1000PEPEUSDT", "1000PEPE", "PEPE", 1000, "symbol_convention"],
    ["bybit", "1000PEPEUSDT", "1000PEPE", "PEPE", 1000, "symbol_convention"],
    ["bybit", "SHIB1000USDT", "SHIB1000", "SHIB", 1000, "symbol_convention"],
    ["hyperliquid", "kPEPE", "kPEPE", "PEPE", 1000, "symbol_convention"],
    ["binance", "1INCHUSDT", "1INCH", "1INCH", 1, "none"],
    ["binance", "0GUSDT", "0G", "0G", 1, "none"],
    ["binance", "2ZUSDT", "2Z", "2Z", 1, "none"],
    ["bybit", "4USDT", "4", "4", 1, "none"],
    ["binance", "10000SATSUSDT", "10000SATS", null, null, "unknown"],
    ["bybit", "10000SATSUSDT", "10000SATS", null, null, "unknown"],
    ["binance", "1000000MOGUSDT", "1000000MOG", null, null, "unknown"],
    ["binance", "1MBABYDOGEUSDT", "1MBABYDOGE", null, null, "unknown"],
    // the suffix form is Bybit only
    ["binance", "SHIB1000USDT", "SHIB1000", "SHIB1000", 1, "none"],
    // kilo prefix is not Hyperliquid notation and vice versa
    ["hyperliquid", "KAS", "KAS", "KAS", 1, "none"],
  ] as const)("%s %s -> exchangeBase %s, base %s, multiplier %s (%s)", (ex, sym, exBase, base, mult, basis) => {
    const i = describeInstrument(ex, sym, sym);
    expect(i).toMatchObject({ ...COMMON, exchangeSymbol: sym, exchangeBaseAsset: exBase, baseAsset: base, contractMultiplier: mult, multiplierBasis: basis });
    if (basis === "unknown") {
      expect(i.warnings?.some((w) => /multiplier is not verified/.test(w))).toBe(true);
    } else {
      expect(i.warnings).toBeUndefined();
    }
  });

  it("quote and settle assets per venue", () => {
    expect(describeInstrument("binance", "BTCUSDT", "BTC")).toMatchObject({ quoteAsset: "USDT", settleAsset: "USDT" });
    expect(describeInstrument("bybit", "BTCUSDT", "BTC")).toMatchObject({ quoteAsset: "USDT", settleAsset: "USDT" });
    expect(describeInstrument("hyperliquid", "BTC", "BTC")).toMatchObject({ quoteAsset: "USD", settleAsset: "USDC" });
  });

  it.each([
    ["binance", "BTC-USDC", true],
    ["binance", "BTCUSDC", true],
    ["binance", "BTC/USD", true],
    ["binance", "BTC-USDT", false],
    ["binance", "BTC", false],
    ["bybit", "ETH_USDC", true],
    ["hyperliquid", "BTCUSDT", true],
    ["hyperliquid", "BTC-USDT", true],
    ["hyperliquid", "BTC-USDC", true],
    ["hyperliquid", "BTC-USD", false],
    ["hyperliquid", "BTC", false],
    ["hyperliquid", "BTC-PERP", false],
  ] as const)("%s request %s -> quote mismatch warning: %s", (ex, requested, warn) => {
    const i = describeInstrument(ex, ex === "hyperliquid" ? "BTC" : "BTCUSDT", requested);
    expect(i.requestedSymbol).toBe(requested);
    expect(i.warnings?.some((w) => /not treated as equivalent/.test(w)) ?? false).toBe(warn);
  });

  it("requestedQuote", () => {
    expect(requestedQuote("BTC")).toBeNull();
    expect(requestedQuote("btc-usdt")).toBe("USDT");
    expect(requestedQuote("BTC/USDT:USDT")).toBe("USDT");
    expect(requestedQuote("BTCUSDC")).toBe("USDC");
    expect(requestedQuote("USDC")).toBeNull();
    expect(requestedQuote("BTC-PERP")).toBeNull();
  });

  it("toUnderlying keeps quote notional invariant and refuses unknown multipliers", () => {
    const u = toUnderlying(0.0123, 5000, 1000)!;
    expect(u.price).toBeCloseTo(0.0000123, 15);
    expect(u.size).toBe(5_000_000);
    relClose(u.price * u.size, 0.0123 * 5000);
    expect(toUnderlying(1, 1, null)).toBeNull();
    expect(toUnderlying(1, 1, 0)).toBeNull();
    expect(toUnderlying(1, 1, Infinity)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
describe("instrument through get_orderbook", () => {
  it.each([
    ["binance", "BTC", "BTCUSDT", "USDT", "USDT"],
    ["bybit", "BTC", "BTCUSDT", "USDT", "USDT"],
    ["hyperliquid", "BTC", "BTC", "USD", "USDC"],
  ])("standard linear perp on %s", async (exchange, symbol, exSym, quote, settle) => {
    const d = await ob(symbol, exchange);
    expect(d.instrument).toEqual({
      ...COMMON,
      requestedSymbol: symbol,
      exchangeSymbol: exSym,
      exchangeBaseAsset: "BTC",
      baseAsset: "BTC",
      quoteAsset: quote,
      settleAsset: settle,
      contractMultiplier: 1,
      multiplierBasis: "none",
    });
    expect(d.quoteCurrency).toBe(quote);
    // multiplier 1: normalized equals native
    expect(d.normalized).toMatchObject({ unit: "underlying_asset", baseAsset: "BTC", bestBid: d.bestBid, bestAsk: d.bestAsk, mid: d.mid, bidDepth: d.bidDepth, askDepth: d.askDepth });
  });

  it.each([
    ["binance", "PEPE", "1000PEPEUSDT", "1000PEPE"],
    ["binance", "1000PEPE", "1000PEPEUSDT", "1000PEPE"],
    ["binance", "kPEPE", "1000PEPEUSDT", "1000PEPE"],
    ["binance", "pepe-usdt", "1000PEPEUSDT", "1000PEPE"],
    ["bybit", "PEPE", "1000PEPEUSDT", "1000PEPE"],
    ["bybit", "1000PEPEUSDT", "1000PEPEUSDT", "1000PEPE"],
    ["hyperliquid", "PEPE", "kPEPE", "kPEPE"],
    ["hyperliquid", "kPEPE", "kPEPE", "kPEPE"],
    ["hyperliquid", "1000PEPE", "kPEPE", "kPEPE"],
  ])("kilo alias on %s: %s -> %s, per 1000 PEPE", async (exchange, symbol, exSym, exBase) => {
    const d = await ob(symbol, exchange);
    expect(d.instrument).toMatchObject({
      requestedSymbol: symbol,
      exchangeSymbol: exSym,
      exchangeBaseAsset: exBase,
      baseAsset: "PEPE",
      contractMultiplier: 1000,
      multiplierBasis: "symbol_convention",
    });
    expect(d.instrument.warnings).toBeUndefined();
    // equivalent representations: normalized = native / 1000 for prices, x 1000 for sizes
    expect(d.normalized.baseAsset).toBe("PEPE");
    relClose(d.normalized.bestBid, d.bestBid / 1000);
    relClose(d.normalized.bestAsk, d.bestAsk / 1000);
    relClose(d.normalized.mid, d.mid / 1000);
    relClose(d.normalized.bidDepth, d.bidDepth * 1000);
    relClose(d.normalized.askDepth, d.askDepth * 1000);
    // quote-notional invariance
    relClose(d.normalized.bestBid * d.normalized.bidDepth, d.bestBid * d.bidDepth);
    relClose(d.normalized.bestAsk * d.normalized.askDepth, d.bestAsk * d.askDepth);
    // native prices are NOT pre-divided: bestBid is per 1000 PEPE
    expect(d.bestBid).toBeGreaterThan(0.001);
  });

  it("requestedSymbol is the raw trimmed input", async () => {
    const d = await ob("  pepe-usdt ", "binance");
    expect(d.instrument.requestedSymbol).toBe("pepe-usdt");
    expect(d.symbol).toBe("PEPE");
  });

  it("Bybit SHIB1000USDT suffix form -> SHIB x1000", async () => {
    m.bybit.books.SHIB1000USDT = { b: bookSide(0.012, -0.00001, 50), a: bookSide(0.01201, 0.00001, 50) };
    const d = await ob("SHIB1000", "bybit");
    expect(d.instrument).toMatchObject({ exchangeSymbol: "SHIB1000USDT", exchangeBaseAsset: "SHIB1000", baseAsset: "SHIB", contractMultiplier: 1000 });
    relClose(d.normalized.bestBid, 0.012 / 1000);
  });

  it.each([
    ["binance", "10000SATS", "10000SATSUSDT"],
    ["binance", "1000000MOG", "1000000MOGUSDT"],
    ["binance", "1MBABYDOGE", "1MBABYDOGEUSDT"],
    ["bybit", "10000SATS", "10000SATSUSDT"],
  ])("unknown multiplier on %s %s: multiplier null, baseAsset null, normalized null, warning", async (exchange, symbol, exSym) => {
    // bookSide formats with toFixed(6), so the tick must be >= 1e-6 to keep prices unique
    if (exchange === "binance") m.binance.depth[exSym] = { bids: bookSide(0.0001, -0.000001, 50), asks: bookSide(0.000101, 0.000001, 50) };
    else m.bybit.books[exSym] = { b: bookSide(0.0001, -0.000001, 50), a: bookSide(0.000101, 0.000001, 50) };
    const d = await ob(symbol, exchange);
    expect(d.instrument).toMatchObject({ exchangeSymbol: exSym, baseAsset: null, contractMultiplier: null, multiplierBasis: "unknown" });
    expect(d.instrument.warnings.length).toBeGreaterThan(0);
    expect(d.normalized).toBeNull();
    // native figures are still served
    expect(d.bestBid).toBe(0.0001);
  });

  it.each([
    ["binance", "1INCH", "1INCHUSDT", "1INCH"],
    ["binance", "0G", "0GUSDT", "0G"],
    ["binance", "2Z", "2ZUSDT", "2Z"],
    ["bybit", "4", "4USDT", "4"],
  ])("digit-leading names are not multipliers on %s: %s", async (exchange, symbol, exSym, base) => {
    if (exchange === "binance") m.binance.depth[exSym] = { bids: bookSide(1, -0.001, 20), asks: bookSide(1.001, 0.001, 20) };
    else m.bybit.books[exSym] = { b: bookSide(1, -0.001, 20), a: bookSide(1.001, 0.001, 20) };
    const d = await ob(symbol, exchange);
    expect(d.instrument).toMatchObject({ exchangeSymbol: exSym, baseAsset: base, contractMultiplier: 1, multiplierBasis: "none" });
  });

  it.each([
    ["binance", "BTC-USDC", true],
    ["binance", "BTCUSDC", true],
    ["bybit", "BTC/USDC", true],
    ["hyperliquid", "BTCUSDT", true],
    ["hyperliquid", "BTC-USD", false],
    ["binance", "BTC-USDT", false],
  ])("quote distinction on %s for %s: warning=%s, no conversion", async (exchange, symbol, warn) => {
    const d = await ob(symbol, exchange);
    expect(d.instrument.warnings?.some((w: string) => /no conversion is applied/.test(w)) ?? false).toBe(warn);
    expect(d.quoteCurrency).toBe(exchange === "hyperliquid" ? "USD" : "USDT");
    // prices are untouched (no FX conversion)
    expect(d.bestBid).toBe(exchange === "binance" ? 45390 : exchange === "bybit" ? 45373 : 45387);
  });

  it.each(["binance", "bybit", "hyperliquid"])("%s: bidDepthQuote / askDepthQuote equal sum(price x size) of the returned levels", async (exchange) => {
    const d = await ob(exchange === "hyperliquid" ? "kPEPE" : "1000PEPE", exchange, 7);
    const q = (side: any[]) => side.reduce((a, l) => a + l.price * l.size, 0);
    relClose(d.bidDepthQuote, q(d.bids));
    relClose(d.askDepthQuote, q(d.asks));
    expect(d.bidDepthQuote).toBe(d.bidDepthUsd);
    expect(d.askDepthQuote).toBe(d.askDepthUsd);
    // per-underlying view does not change notionals: sum over levels of (p/m) * (s*m)
    const nq = d.bids.reduce((a: number, l: any) => a + (l.price / 1000) * (l.size * 1000), 0);
    relClose(nq, d.bidDepthQuote);
  });

  it("normalized figures are null where the native figure is null (one-sided kilo book)", async () => {
    m.binance.depth["1000PEPEUSDT"] = { bids: [["0.0123", "5"]], asks: [] };
    const d = await ob("1000PEPE", "binance");
    expect(d.normalized).toMatchObject({ bestBid: 0.0000123, bestAsk: null, mid: null, bidDepth: 5000, askDepth: null });
  });
});
