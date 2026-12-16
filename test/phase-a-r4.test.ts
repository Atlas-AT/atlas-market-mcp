/**
 * QA round 4 (final Phase A gate). Pins the round-4 liquidation fixes:
 *   R3-1  eventNotional: notional must be finite, > 0 and <= MAX_EVENT_NOTIONAL (1e12), else malformed.
 *   R3-2  eventTime: plausible epoch ms (safe integer, 1e12..4102444800000, digit strings allowed);
 *         an implausible candidate falls through to the next; none usable -> malformed; never throws.
 * Mocked fetch, fake WebSocket, pinned clock. No network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseBinanceMessage, type BinanceOrderTracker } from "../src/liquidations/binance.js";
import { parseBybitMessage } from "../src/liquidations/bybit.js";
import { setStreamConfig, summarize } from "../src/liquidations/index.js";
import { MAX_EVENT_NOTIONAL, eventNotional, eventTime, type LiquidationEvent } from "../src/liquidations/stream.js";
import { installFetch, makeMarket, resetState, routeMarket, run, type Parsed } from "./helpers.js";
import { DEFAULT_STREAM, binanceEvent, bybitEntry, guardRealSockets, installFakeWs, resetLiquidationState, until } from "./wsfake.js";

const T0 = new Date("2026-12-15T12:00:00.000Z").getTime();
const TINY = "0." + "0".repeat(199) + "1"; // 1e-200 as a plain decimal

function ev(o: Record<string, unknown> = {}, top: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    e: "forceOrder",
    E: T0 + 5,
    o: { s: "BTCUSDT", S: "SELL", o: "LIMIT", f: "IOC", q: "2", p: "45000", ap: "45010", X: "FILLED", l: "2", z: "2", T: T0, ps: "BTCUSDT", st: 1, ...o },
    ...top,
  };
}
const bin = (x: unknown, tracker?: BinanceOrderTracker) => parseBinanceMessage(JSON.stringify(x), null, tracker);
const byb = (entries: unknown[], ts: unknown = T0 + 9) =>
  parseBybitMessage(JSON.stringify({ topic: "allLiquidation.BTCUSDT", type: "snapshot", ts, data: entries }));
/** Binance event with price and quantity set (ap = p, q = l = z = qty). */
const binPQ = (p: string, qty: string, o: Record<string, unknown> = {}) => ev({ p, ap: p, q: qty, l: qty, z: qty, ...o });

// ---------------------------------------------------------------------------
describe("R4 notional bounds (eventNotional)", () => {
  it("unit: exactly 1e12 accepted, the next double above rejected, 0 / NaN / Infinity / negative rejected", () => {
    expect(MAX_EVENT_NOTIONAL).toBe(1e12);
    expect(eventNotional(1e6, 1e6)).toBe(1e12);
    expect(eventNotional(1e12, 1)).toBe(1e12);
    const above = 1e12 + 2 ** -13; // next representable double above 1e12 (ulp at 1e12 is 2^-13)
    expect(above).toBeGreaterThan(1e12);
    expect(eventNotional(above, 1)).toBeNull();
    expect(eventNotional(1e-200, 1e-200)).toBeNull(); // underflows to 0
    expect(eventNotional(Number.MAX_VALUE, 2)).toBeNull();
    expect(eventNotional(Number.NaN, 1)).toBeNull();
    expect(eventNotional(-1, 1)).toBeNull();
  });

  it("Binance: notional exactly 1e12 (p 1000000 x qty 1000000) is accepted with notional_usd 1e12", () => {
    const r = bin(binPQ("1000000", "1000000"));
    expect(r.malformed).toBe(0);
    expect(r.events![0]!.notional_usd).toBe(1e12);
  });

  it("Binance: just above 1e12 (p 1000000.000001 x 1000000) is malformed", () => {
    const r = bin(binPQ("1000000.000001", "1000000"));
    expect(r.events ?? []).toHaveLength(0);
    expect(r.malformed).toBe(1);
  });

  it("Binance: notional underflowing to 0 (1e-200 x 1e-200, both plain decimals > 0) is malformed", () => {
    const r = bin(binPQ(TINY, TINY));
    expect(r.events ?? []).toHaveLength(0);
    expect(r.malformed).toBe(1);
  });

  it("Bybit: exactly 1e12 accepted; just above malformed; underflow to 0 malformed; siblings survive", () => {
    const r = byb([
      bybitEntry("BTCUSDT", "Buy", "1000000", "1000000", T0),
      bybitEntry("BTCUSDT", "Buy", "1000000.000001", "1000000", T0),
      bybitEntry("BTCUSDT", "Sell", TINY, TINY, T0),
      bybitEntry("BTCUSDT", "Sell", "45000", "1", T0),
    ]);
    expect(r.events!.map((e) => e.notional_usd)).toEqual([1e12, 45000]);
    expect(r.malformed).toBe(2);
  });
});

// ---------------------------------------------------------------------------
describe("R4 event time (eventTime)", () => {
  const BAD_T: Array<[string, unknown]> = [
    ["float", T0 + 0.5],
    ["seconds", Math.floor(T0 / 1000)],
    ["1e20", 1e20],
    ["negative", -T0],
    ["after 2100", 4102444800001],
    ["digit string with decimals", String(T0) + ".5"],
    ["exponent string", "1.79735e12"],
  ];

  it("unit: first plausible candidate wins; digit strings accepted; bounds inclusive", () => {
    expect(eventTime(1e20, T0)).toBe(T0);
    expect(eventTime(String(T0))).toBe(T0);
    expect(eventTime(1e12)).toBe(1e12);
    expect(eventTime(4102444800000)).toBe(4102444800000);
    expect(eventTime(1e12 - 1, 4102444800001, undefined, null, "")).toBeNull();
    expect(eventTime()).toBeNull();
  });

  it.each(BAD_T)("Binance: T %s with a valid E -> uses E", (_label, T) => {
    const r = bin(ev({ T }));
    expect(r.malformed).toBe(0);
    expect(r.events![0]!.time_ms).toBe(T0 + 5);
    expect(r.events![0]!.time).toBe(new Date(T0 + 5).toISOString());
  });

  it.each(BAD_T)("Binance: T %s with no valid E (absent, or equally bad) -> malformed, no throw", (_label, T) => {
    const absent = ev({ T });
    delete absent.E;
    for (const x of [absent, ev({ T }, { E: T }), ev({ T }, { E: 1e20 })]) {
      let r: ReturnType<typeof bin> | undefined;
      expect(() => (r = bin(x))).not.toThrow();
      expect(r!.events ?? []).toHaveLength(0);
      expect(r!.malformed).toBe(1);
    }
  });

  it.each(BAD_T)("Bybit: T %s with a valid frame ts -> uses ts", (_label, T) => {
    const r = byb([{ ...bybitEntry("BTCUSDT", "Buy", "45000", "1", T0), T }], T0 + 9);
    expect(r.malformed).toBe(0);
    expect(r.events![0]!.time_ms).toBe(T0 + 9);
  });

  it.each(BAD_T)("Bybit: T %s with no valid ts -> malformed, no throw", (_label, T) => {
    for (const ts of [undefined, T, 1e20]) {
      // Built explicitly: byb()'s default parameter would replace an undefined ts with a valid one.
      const frame: Record<string, unknown> = { topic: "allLiquidation.BTCUSDT", type: "snapshot", data: [{ ...bybitEntry("BTCUSDT", "Buy", "45000", "1", T0), T }] };
      if (ts !== undefined) frame.ts = ts;
      let r: ReturnType<typeof byb> | undefined;
      expect(() => (r = parseBybitMessage(JSON.stringify(frame)))).not.toThrow();
      expect(r!.events ?? []).toHaveLength(0);
      expect(r!.malformed).toBe(1);
    }
  });

  it("Binance frame [good, bad-time, good] -> 2 events, 1 malformed", () => {
    const r = parseBinanceMessage(JSON.stringify([ev({ s: "ETHUSDT" }), ev({ s: "XRPUSDT", T: 1e20 }, { E: 1e20 }), ev({ s: "SOLUSDT" })]));
    expect(r.events!.map((e) => e.exchangeSymbol)).toEqual(["ETHUSDT", "SOLUSDT"]);
    expect(r.malformed).toBe(1);
  });

  it("Bybit frame [good, bad-time, good] (frame ts also bad) -> 2 events, 1 malformed", () => {
    const r = byb(
      [
        bybitEntry("BTCUSDT", "Buy", "45000", "1", T0),
        bybitEntry("BTCUSDT", "Buy", "45000", "2", 1e20),
        bybitEntry("BTCUSDT", "Sell", "45000", "3", T0 + 1),
      ],
      1e20,
    );
    expect(r.events!.map((e) => e.qty)).toEqual([1, 3]);
    expect(r.malformed).toBe(1);
  });
});

// ---------------------------------------------------------------------------
describe("R4 tracker is not polluted by malformed events", () => {
  const partial = (z: string, o: Record<string, unknown> = {}) => ev({ q: "10", l: z, z, X: "PARTIALLY_FILLED", ...o });

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ["bad time", { T: 1e20 }, { E: 1e20 }],
    ["notional over the cap", { p: "1" + "0".repeat(20), ap: "1" + "0".repeat(20) }, {}],
    ["malformed ap", { ap: "1e3" }, {}],
  ])("a malformed first update (%s) is not recorded: the next good update of the same order is a new event", (_label, o, top) => {
    const tracker: BinanceOrderTracker = new Map();
    const bad = bin({ ...partial("4", o), ...top }, tracker);
    expect(bad.malformed).toBe(1);
    expect(tracker.size).toBe(0);
    const good = bin(partial("4"), tracker);
    expect(good.events).toHaveLength(1);
    expect(good.merged).toBe(0);
    expect(tracker.size).toBe(1);
  });

  it("a malformed later update does not change the event on record; the next good update still merges", () => {
    const tracker: BinanceOrderTracker = new Map();
    const first = bin(partial("2"), tracker);
    const recorded = first.events![0]!;
    const snapshot = { ...recorded };
    const bad = bin(ev({ q: "10", l: "3", z: "5", X: "PARTIALLY_FILLED", T: 1e20 }, { E: 1e20 }), tracker);
    expect(bad.malformed).toBe(1);
    expect(bad.merged).toBe(0);
    expect(recorded).toEqual(snapshot);
    const later = bin(partial("6", { T: T0 + 10 }), tracker);
    expect(later.merged).toBe(1);
    expect(recorded.qty).toBe(6);
    expect(recorded.time_ms).toBe(T0 + 10);
  });
});

// ---------------------------------------------------------------------------
function capEvent(i: number, notional: number, oneSide = false): LiquidationEvent {
  return {
    exchange: "binance",
    symbol: "BTC",
    exchangeSymbol: "BTCUSDT",
    side: oneSide || i % 2 === 0 ? "long_liquidated" : "short_liquidated",
    price: notional,
    qty: 1,
    notional_usd: notional,
    time: new Date(T0 + i).toISOString(),
    time_ms: T0 + i,
    qty_basis: "executed",
  };
}

describe("R4 summary totals at the 1e12 cap", () => {
  it("summarize: 50 events at exactly 1e12 -> totals finite and exact (5e13; 2.5e13 per side)", () => {
    const s = summarize(Array.from({ length: 50 }, (_, i) => capEvent(i, 1e12)));
    expect(s).toEqual({
      count: 50,
      notional_usd: 5e13,
      long_liquidated: { count: 25, notional_usd: 2.5e13 },
      short_liquidated: { count: 25, notional_usd: 2.5e13 },
    });
  });

  it("summarize: 50 events at 999999999999.99 (just under the cap, odd cents) -> exact to the cent", () => {
    const s = summarize(Array.from({ length: 50 }, (_, i) => capEvent(i, 999999999999.99)));
    expect(Number.isFinite(s.notional_usd)).toBe(true);
    // 50 x 99999999999999 cents = 4999999999999950 cents (< 2^53), i.e. 49999999999999.50
    expect(s.notional_usd).toBe(49999999999999.5);
    expect(s.long_liquidated.notional_usd).toBe(24999999999999.75);
    expect(s.short_liquidated.notional_usd).toBe(24999999999999.75);
  });

  describe("tool: get_recent_liquidations with 50 Binance events at the cap", () => {
    beforeEach(() => {
      guardRealSockets();
      setStreamConfig({ ...DEFAULT_STREAM });
      vi.useFakeTimers();
      vi.setSystemTime(T0);
      resetState();
      installFetch(routeMarket(makeMarket()));
    });
    afterEach(() => {
      resetLiquidationState();
      vi.unstubAllGlobals();
    });

    it("50 x 1e12 plus one over-cap event: 50 listed, totals exactly 5e13, payload has no null notional", async () => {
      const ws = installFakeWs();
      const p = run("get_recent_liquidations", { exchange: "binance", window_seconds: 1 });
      let res: Parsed | undefined;
      p.then((r) => (res = r));
      await until(() => ws.sockets.length === 1);
      ws.last.open();
      const frame = Array.from({ length: 50 }, (_, i) =>
        binanceEvent(`C${i}USDT`, i % 2 === 0 ? "SELL" : "BUY", "1000000", "1000000", T0 + 1 + i),
      );
      frame.push(binanceEvent("BTCUSDT", "SELL", "1000000.000001", "1000000", T0 + 1));
      ws.last.receive(frame);
      await vi.advanceTimersByTimeAsync(1000);
      await vi.advanceTimersByTimeAsync(0);
      expect(res).toBeDefined();
      const text = JSON.stringify(res!.data);
      expect(text).not.toMatch(/null,"notional_usd"|"notional_usd":null|NaN|Infinity/);
      const result = res!.data.results[0];
      expect(result.events).toHaveLength(50);
      expect(result.summary).toEqual({
        count: 50,
        notional_usd: 5e13,
        long_liquidated: { count: 25, notional_usd: 2.5e13 },
        short_liquidated: { count: 25, notional_usd: 2.5e13 },
      });
      expect(res!.data.summary.overall.notional_usd).toBe(5e13);
    });
  });
});

// ---------------------------------------------------------------------------
// Known limitation probe (reported, not a gate item): integer-cent totals stay exact only while the
// cent sum is <= 2^53, i.e. about 90 events at the cap in one window. Kept as documentation of the
// current behaviour so a future change is visible.
describe("R4 probe: totals beyond 2^53 cents", () => {
  it("100 one-sided events at 999999999999.99 -> total is finite but NOT exact (current behaviour)", () => {
    const s = summarize(Array.from({ length: 100 }, (_, i) => capEvent(i, 999999999999.99, true)));
    expect(Number.isFinite(s.notional_usd)).toBe(true);
    // exact: 100 x 99999999999999 cents = 9999999999999900 cents = 99999999999999.00
    expect(s.notional_usd).not.toBe(99999999999999);
    expect(s.notional_usd).toBe(99999999999999.08);
  });

  it("90 one-sided events at the cap stay exact (largest safe count)", () => {
    const s = summarize(Array.from({ length: 90 }, (_, i) => capEvent(i, 999999999999.99, true)));
    expect(s.notional_usd).toBe(89999999999999.1);
  });
});
