import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BINANCE_ALL_MARKET_STREAM,
  BINANCE_SNAPSHOT_LIMITATION,
  binanceFeed,
  binanceStreamName,
  parseBinanceMessage,
} from "../src/liquidations/binance.js";
import {
  BYBIT_FALLBACK_SYMBOLS,
  BYBIT_MAX_MARKET_SYMBOLS,
  bybitFeed,
  bybitTopSymbols,
  parseBybitMessage,
} from "../src/liquidations/bybit.js";
import { summarize } from "../src/liquidations/index.js";
import { installFetch, json, resetState } from "./helpers.js";
import {
  BINANCE_SAMPLE,
  BINANCE_SAMPLE_EVENT_LEVEL,
  BYBIT_ACK,
  BYBIT_PONG,
  BYBIT_REJECT,
  BYBIT_SAMPLE,
  binanceEvent,
  bybitEntry,
  bybitFrame,
} from "./wsfake.js";

/** A plausible epoch-ms time: round 4 rejects implausible times such as 1 (QA round 4 fixture fix). */
const TS = 1797350000000;

// ---------------------------------------------------------------------------
describe("Binance forceOrder parsing", () => {
  it("parses the real sample: SELL -> long_liquidated, ap used as price, T as time", () => {
    const r = parseBinanceMessage(JSON.stringify(BINANCE_SAMPLE));
    expect(r.malformed).toBe(0);
    expect(r.ignored).toBe(0);
    expect(r.events).toHaveLength(1);
    const e = r.events![0]!;
    expect(e).toEqual({
      exchange: "binance",
      symbol: "SAPIEN",
      exchangeSymbol: "SAPIENUSDT",
      side: "long_liquidated",
      price: 0.04092,
      qty: 239,
      notional_usd: 0.04092 * 239,
      time: new Date(1797350001138).toISOString(),
      time_ms: 1797350001138,
      qty_basis: "cumulative_filled",
      order_qty: 239,
      last_filled_qty: 239,
    });
    expect(e.notional_usd).toBeCloseTo(9.77988, 8);
  });

  it("BUY -> short_liquidated", () => {
    const r = parseBinanceMessage(JSON.stringify(binanceEvent("BTCUSDT", "BUY", 45000, 0.5, 1797350000000)));
    expect(r.events![0]!.side).toBe("short_liquidated");
    expect(r.events![0]!.notional_usd).toBe(22500);
  });

  it("ap = 0 (or missing) falls back to p", () => {
    const zero = binanceEvent("BTCUSDT", "SELL", 45000, 2, 1797350000000);
    (zero.o as any).ap = "0";
    (zero.o as any).p = "44000.5";
    expect(parseBinanceMessage(JSON.stringify(zero)).events![0]!.price).toBe(44000.5);
    const missing = binanceEvent("BTCUSDT", "SELL", 45000, 2, 1797350000000);
    delete (missing.o as any).ap;
    (missing.o as any).p = "44001";
    const e = parseBinanceMessage(JSON.stringify(missing)).events![0]!;
    expect(e.price).toBe(44001);
    expect(e.notional_usd).toBe(88002);
  });

  it("time falls back to E when o.T is missing", () => {
    const ev = binanceEvent("ETHUSDT", "BUY", 2500, 1, 1797350000000);
    delete (ev.o as any).T;
    ev.E = 1797350009999;
    const e = parseBinanceMessage(JSON.stringify(ev)).events![0]!;
    expect(e.time_ms).toBe(1797350009999);
    expect(e.time).toBe(new Date(1797350009999).toISOString());
  });

  it("kilo symbols keep the canonical base (1000PEPEUSDT -> 1000PEPE)", () => {
    const e = parseBinanceMessage(JSON.stringify(binanceEvent("1000PEPEUSDT", "SELL", 0.0123, 100000, TS))).events![0]!;
    expect(e.exchangeSymbol).toBe("1000PEPEUSDT");
    expect(e.symbol).toBe("1000PEPE");
  });

  it.each(["order", "event"] as const)("COIN-M (st: 2, placed %s-level) is ignored and counted, not malformed", (placement) => {
    const coinM =
      placement === "order"
        ? binanceEvent("BTCUSD_PERP", "SELL", 45000, 3, TS,{ st: 2, ps: "BTCUSD" })
        : binanceEvent("BTCUSD_PERP", "SELL", 45000, 3, TS,{}, { st: 2, ps: "BTCUSD" }, "event");
    const r = parseBinanceMessage(JSON.stringify([coinM, binanceEvent("BTCUSDT", "SELL", 45000, 1, TS)]));
    expect(r.events!.map((e) => e.exchangeSymbol)).toEqual(["BTCUSDT"]);
    expect(r.ignored).toBe(1);
    expect(r.malformed).toBe(0);
  });

  it("st missing in BOTH places (per-symbol stream shape) is accepted as USDS-M", () => {
    const ev = binanceEvent("BTCUSDT", "SELL", 45000, 1, TS, {}, {}, "none");
    expect("st" in ev).toBe(false);
    expect("st" in (ev.o as object)).toBe(false);
    expect(parseBinanceMessage(JSON.stringify(ev)).events).toHaveLength(1);
  });

  it("the documented (event-level) sample parses to the same event as the live (nested) sample", () => {
    const live = parseBinanceMessage(JSON.stringify(BINANCE_SAMPLE));
    const documented = parseBinanceMessage(JSON.stringify(BINANCE_SAMPLE_EVENT_LEVEL));
    expect((BINANCE_SAMPLE.o as any).st).toBe(1);
    expect((BINANCE_SAMPLE_EVENT_LEVEL as any).st).toBe(1);
    expect("st" in BINANCE_SAMPLE_EVENT_LEVEL.o).toBe(false);
    expect(documented).toEqual(live);
  });

  it("single-symbol mode ignores other symbols", () => {
    const r = parseBinanceMessage(
      JSON.stringify([binanceEvent("BTCUSDT", "SELL", 1, 1, TS), binanceEvent("ETHUSDT", "SELL", 1, 1, TS)]),
      "BTCUSDT",
    );
    expect(r.events!.map((e) => e.exchangeSymbol)).toEqual(["BTCUSDT"]);
    expect(r.ignored).toBe(1);
  });

  it("combined-stream wrapper {stream, data} and arrays", () => {
    const wrapped = { stream: "!forceOrder@arr", data: [BINANCE_SAMPLE, binanceEvent("BTCUSDT", "BUY", 2, 3, TS + 4)] };
    const r = parseBinanceMessage(JSON.stringify(wrapped));
    expect(r.events).toHaveLength(2);
    const single = parseBinanceMessage(JSON.stringify({ stream: "btcusdt@forceOrder", data: BINANCE_SAMPLE }));
    expect(single.events).toHaveLength(1);
  });

  it("{result, id} control replies yield nothing and are not malformed", () => {
    expect(parseBinanceMessage(JSON.stringify({ result: null, id: 1 }))).toEqual({});
  });

  it("malformed: bad JSON, wrong shape, bad side, non-numeric price, zero qty - good entries in the same frame survive", () => {
    expect(parseBinanceMessage("{not json")).toEqual({ malformed: 1 });
    expect(parseBinanceMessage(JSON.stringify({ hello: "world" })).malformed).toBe(1);
    expect(parseBinanceMessage(JSON.stringify("string")).malformed).toBe(1);
    expect(parseBinanceMessage("null").malformed).toBe(1);

    const badSide = binanceEvent("BTCUSDT", "SELL", 1, 1, TS);
    (badSide.o as any).S = "SIDEWAYS";
    const badPrice = binanceEvent("BTCUSDT", "SELL", "abc", 1, TS);
    (badPrice.o as any).ap = "abc";
    const zeroQty = binanceEvent("BTCUSDT", "SELL", 1, "0", TS);
    const negQty = binanceEvent("BTCUSDT", "SELL", 1, "-1", TS);
    const noSymbol = binanceEvent("", "SELL", 1, 1, TS);
    const noTime = binanceEvent("BTCUSDT", "SELL", 1, 1, TS);
    delete (noTime.o as any).T;
    delete (noTime as any).E;
    const wrongEvent = { ...binanceEvent("BTCUSDT", "SELL", 1, 1, TS), e: "aggTrade" };
    const noO = { e: "forceOrder", E: 1 };
    const frame = [BINANCE_SAMPLE, badSide, badPrice, zeroQty, negQty, noSymbol, noTime, wrongEvent, noO, 42];
    const r = parseBinanceMessage(JSON.stringify(frame));
    expect(r.events).toHaveLength(1);
    expect(r.events![0]!.exchangeSymbol).toBe("SAPIENUSDT");
    // zeroQty carries z = "0" (nothing executed): a well-formed order with no liquidated quantity -> ignored, not malformed.
    expect(r.malformed).toBe(8);
    expect(r.ignored).toBe(1);
  });

  it("stream naming and feed spec: lowercase single symbol, all-market, /market route, no subscribe frames", () => {
    expect(binanceStreamName("1000PEPEUSDT")).toBe("1000pepeusdt@forceOrder");
    expect(binanceStreamName(null)).toBe(BINANCE_ALL_MARKET_STREAM);
    expect(BINANCE_ALL_MARKET_STREAM).toBe("!forceOrder@arr");
    const one = binanceFeed("BTCUSDT");
    expect(one.url).toBe("wss://fstream.binance.com/market/ws/btcusdt@forceOrder");
    expect(one.subscribe).toEqual([]);
    expect(one.heartbeat).toBeUndefined();
    expect(binanceFeed(null).url).toBe("wss://fstream.binance.com/market/ws/!forceOrder@arr");
    // feed.parse in single mode filters by symbol
    expect(one.parse(JSON.stringify(binanceEvent("ETHUSDT", "SELL", 1, 1, TS))).ignored).toBe(1);
    expect(binanceFeed(null).parse(JSON.stringify(binanceEvent("ETHUSDT", "SELL", 1, 1, TS))).events).toHaveLength(1);
  });

  it("snapshot limitation text mentions 1000ms", () => {
    expect(BINANCE_SNAPSHOT_LIMITATION).toMatch(/1000ms/);
  });
});

// ---------------------------------------------------------------------------
describe("Bybit allLiquidation parsing", () => {
  it("parses the real sample: Buy -> long_liquidated, p/v/T mapping", () => {
    const r = parseBybitMessage(JSON.stringify(BYBIT_SAMPLE));
    expect(r.malformed).toBe(0);
    expect(r.events).toEqual([
      {
        exchange: "bybit",
        symbol: "STRK",
        exchangeSymbol: "STRKUSDT",
        side: "long_liquidated",
        price: 0.04295,
        qty: 15000,
        notional_usd: 0.04295 * 15000,
        time: new Date(1797350185962).toISOString(),
        time_ms: 1797350185962,
        qty_basis: "executed",
      },
      {
        exchange: "bybit",
        symbol: "STRK",
        exchangeSymbol: "STRKUSDT",
        side: "long_liquidated",
        price: 0.04292,
        qty: 704.5,
        notional_usd: 0.04292 * 704.5,
        time: new Date(1797350186228).toISOString(),
        time_ms: 1797350186228,
        qty_basis: "executed",
      },
    ]);
  });

  it("Sell -> short_liquidated", () => {
    const r = parseBybitMessage(JSON.stringify(bybitFrame([bybitEntry("BTCUSDT", "Sell", 45000, 0.1, 5)])));
    expect(r.events![0]!.side).toBe("short_liquidated");
    expect(r.events![0]!.notional_usd).toBeCloseTo(4500, 9);
  });

  it("time falls back to the frame ts when T is missing", () => {
    const entry = bybitEntry("BTCUSDT", "Buy", 1, 1, 0);
    delete entry.T;
    const r = parseBybitMessage(JSON.stringify(bybitFrame([entry], 1797350186300)));
    expect(r.events![0]!.time_ms).toBe(1797350186300);
  });

  it("control frames (ack, pong, rejection) yield nothing from the plain parser", () => {
    for (const f of [BYBIT_ACK, BYBIT_PONG, BYBIT_REJECT]) expect(parseBybitMessage(JSON.stringify(f))).toEqual({});
  });

  it("malformed: bad JSON, wrong topic, non-array data, bad side, non-numeric price, zero qty; good entries survive", () => {
    expect(parseBybitMessage("}{")).toEqual({ malformed: 1 });
    expect(parseBybitMessage("[1,2]")).toEqual({ malformed: 1 });
    expect(parseBybitMessage(JSON.stringify({ topic: "publicTrade.BTCUSDT", data: [] }))).toEqual({ malformed: 1 });
    expect(parseBybitMessage(JSON.stringify({ topic: "allLiquidation.BTCUSDT", data: {} }))).toEqual({ malformed: 1 });
    const frame = bybitFrame([
      bybitEntry("BTCUSDT", "Buy", 45000, 0.01, 1),
      { ...bybitEntry("BTCUSDT", "Buy", 45000, 1, 1), S: "Long" },
      bybitEntry("BTCUSDT", "Sell", "NaN", 1, 1),
      bybitEntry("BTCUSDT", "Sell", "abc", 1, 1),
      bybitEntry("BTCUSDT", "Sell", 45000, "0", 1),
      bybitEntry("BTCUSDT", "Sell", 45000, "", 1),
      { ...bybitEntry("BTCUSDT", "Sell", 45000, 1, 1), s: 5 },
      null,
      "x",
      bybitEntry("BTCUSDT", "Sell", 45001, 2, 2),
    ]);
    const r = parseBybitMessage(JSON.stringify(frame));
    expect(r.events!.map((e) => [e.side, e.price, e.qty])).toEqual([
      ["long_liquidated", 45000, 0.01],
      ["short_liquidated", 45001, 2],
    ]);
    expect(r.malformed).toBe(8);
  });

  it("feed spec: URL, topic, subscribe frame, JSON ping every 20s", () => {
    const f = bybitFeed(["BTCUSDT"]);
    expect(f.url).toBe("wss://stream.bybit.com/v5/public/linear");
    expect(f.subscribe.map((s) => JSON.parse(s))).toEqual([{ req_id: "liq-0", op: "subscribe", args: ["allLiquidation.BTCUSDT"] }]);
    expect(f.heartbeat).toEqual({ intervalMs: 20_000, frame: JSON.stringify({ req_id: "hb", op: "ping" }) });
  });

  it("subscribe frames are batched 50 topics per request (120 symbols -> 50/50/20)", () => {
    const syms = Array.from({ length: 120 }, (_, i) => `C${i}USDT`);
    const frames = bybitFeed(syms).subscribe.map((s) => JSON.parse(s));
    expect(frames.map((f) => f.req_id)).toEqual(["liq-0", "liq-1", "liq-2"]);
    expect(frames.map((f) => f.args.length)).toEqual([50, 50, 20]);
    expect(frames.flatMap((f) => f.args)).toEqual(syms.map((s) => `allLiquidation.${s}`));
    // 500 symbols -> 10 batches; topic args within Bybit's 21,000-char per-connection limit
    const big = Array.from({ length: 500 }, (_, i) => `ABCDEFGHIJ${i}USDT`);
    const bigFrames = bybitFeed(big).subscribe.map((s) => JSON.parse(s));
    expect(bigFrames).toHaveLength(10);
    expect(bigFrames.flatMap((f) => f.args).join("").length).toBeLessThan(21_000);
  });

  it("feed parse: ack and pong are silent; data parsed", () => {
    const f = bybitFeed(["STRKUSDT"]);
    expect(f.parse(JSON.stringify(BYBIT_ACK))).toEqual({});
    expect(f.parse(JSON.stringify(BYBIT_PONG))).toEqual({});
    expect(f.parse(JSON.stringify(BYBIT_SAMPLE)).events).toHaveLength(2);
    expect(f.parse("garbage")).toEqual({ malformed: 1 });
  });

  it("feed parse: single-symbol rejection with 'handler not found' -> fatal unknown_symbol", () => {
    const f = bybitFeed(["NOTREALXYZUSDT"]);
    const r = f.parse(JSON.stringify(BYBIT_REJECT));
    expect(r.fatal?.type).toBe("unknown_symbol");
    expect(r.fatal?.exchange).toBe("bybit");
    expect(r.fatal?.message).toContain("NOTREALXYZUSDT");
  });

  it("feed parse: single-symbol rejection for another reason -> fatal upstream_error", () => {
    const f = bybitFeed(["BTCUSDT"]);
    const r = f.parse(JSON.stringify({ ...BYBIT_REJECT, ret_msg: "too many requests" }));
    expect(r.fatal?.type).toBe("upstream_error");
  });

  it("feed parse: one of several batches rejected -> warning; all rejected -> fatal upstream_error", () => {
    const syms = Array.from({ length: 120 }, (_, i) => `C${i}USDT`);
    const f = bybitFeed(syms);
    const w = f.parse(JSON.stringify({ ...BYBIT_REJECT, req_id: "liq-1" }));
    expect(w.fatal).toBeUndefined();
    expect(w.warning).toMatch(/batch of 50 symbols \(C50USDT\.\.\.C99USDT\)/);
    expect(f.parse(JSON.stringify({ ...BYBIT_REJECT, req_id: "liq-0" })).fatal).toBeUndefined();
    const last = f.parse(JSON.stringify({ ...BYBIT_REJECT, req_id: "liq-2" }));
    expect(last.fatal?.type).toBe("upstream_error");
    expect(last.fatal?.message).toMatch(/every liquidation subscription/);
  });

  it("feed parse: rejection with an unknown req_id is only a warning", () => {
    const f = bybitFeed(["BTCUSDT"]);
    const r = f.parse(JSON.stringify({ ...BYBIT_REJECT, req_id: "other" }));
    expect(r.fatal).toBeUndefined();
    expect(r.warning).toMatch(/rejected a subscription request/);
  });
});

// ---------------------------------------------------------------------------
describe("bybitTopSymbols (mocked REST tickers)", () => {
  beforeEach(() => resetState());
  afterEach(() => vi.unstubAllGlobals());

  function tickers(list: unknown[]) {
    return json({ retCode: 0, retMsg: "OK", result: { category: "linear", list }, time: 1 });
  }

  it("keeps USDT perps only, sorts by turnover24h desc (ties by symbol), caps the list", async () => {
    const list: any[] = [
      { symbol: "BTCUSDT", turnover24h: "6600331061.9" },
      { symbol: "ETHUSDT", turnover24h: "3000000000" },
      { symbol: "BTCPERP", turnover24h: "9e12" }, // USDC perp
      { symbol: "BTCUSDT-26DEC26", turnover24h: "9e12" }, // dated future
      { symbol: "ETH-26DEC26", turnover24h: "9e12" },
      { symbol: "btcusdt", turnover24h: "9e12" }, // lowercase never valid
      { symbol: "1000PEPEUSDT", turnover24h: "50000" },
      { symbol: "ZZZUSDT", turnover24h: "" }, // missing turnover -> 0
      { symbol: "AAAUSDT", turnover24h: "0" },
      { symbol: 42 },
      null,
    ];
    const { calls } = installFetch(() => tickers(list));
    expect(await bybitTopSymbols(500)).toEqual(["BTCUSDT", "ETHUSDT", "1000PEPEUSDT", "AAAUSDT", "ZZZUSDT"]);
    expect(calls[0]!.url).toBe("https://api.bybit.com/v5/market/tickers?category=linear");
    expect(await bybitTopSymbols(2)).toEqual(["BTCUSDT", "ETHUSDT"]); // cached: same response
    expect(calls).toHaveLength(1);
  });

  it("caps at 500 by default", async () => {
    const list = Array.from({ length: 700 }, (_, i) => ({ symbol: `C${i}USDT`, turnover24h: String(i) }));
    installFetch(() => tickers(list));
    const out = await bybitTopSymbols();
    expect(BYBIT_MAX_MARKET_SYMBOLS).toBe(500);
    expect(out).toHaveLength(500);
    expect(out[0]).toBe("C699USDT");
    expect(out[499]).toBe("C200USDT");
  });

  it("typed errors on bad payloads and HTTP errors", async () => {
    installFetch(() => json({ retCode: 10001, retMsg: "bad", result: {} }));
    await expect(bybitTopSymbols()).rejects.toMatchObject({ type: "upstream_error", exchange: "bybit" });
    resetState();
    installFetch(() => tickers([{ symbol: "BTCPERP", turnover24h: "1" }]));
    await expect(bybitTopSymbols()).rejects.toMatchObject({ type: "upstream_error" });
    resetState();
    installFetch(() => json({ retCode: 0 }, 403));
    await expect(bybitTopSymbols()).rejects.toMatchObject({ type: "geo_blocked", status: 403 });
  });

  it("fallback set is BTC/ETH/SOL", () => {
    expect([...BYBIT_FALLBACK_SYMBOLS]).toEqual(["BTCUSDT", "ETHUSDT", "SOLUSDT"]);
  });
});

// ---------------------------------------------------------------------------
describe("summarize", () => {
  const ev = (side: "long_liquidated" | "short_liquidated", n: number) =>
    ({ exchange: "binance", symbol: "X", exchangeSymbol: "XUSDT", side, price: 1, qty: n, notional_usd: n, time: "", time_ms: 0 }) as const;

  it("counts and notional by side: each event rounded to cents, then summed", () => {
    // 100.004 -> 100.00, 0.002 -> 0.00 (old raw-sum rounding gave 100.01), 50.556 -> 50.56
    const s = summarize([ev("long_liquidated", 100.004), ev("long_liquidated", 0.002), ev("short_liquidated", 50.556)]);
    expect(s).toEqual({
      count: 3,
      notional_usd: 150.56,
      long_liquidated: { count: 2, notional_usd: 100 },
      short_liquidated: { count: 1, notional_usd: 50.56 },
    });
  });

  it("empty", () => {
    expect(summarize([])).toEqual({
      count: 0,
      notional_usd: 0,
      long_liquidated: { count: 0, notional_usd: 0 },
      short_liquidated: { count: 0, notional_usd: 0 },
    });
  });
});
