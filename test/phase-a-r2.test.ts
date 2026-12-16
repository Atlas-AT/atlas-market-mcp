/**
 * QA round 2 for Phase A (0.2.1): pins the fixes for B1-B4, the exact spread
 * difference, the overflow-free mid, and the retrieval-time future-timestamp
 * check (including cache hits). Mocked fetch and pinned clock only; no network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setHttpConfig } from "../src/http.js";
import { parseBinanceMessage, type BinanceOrderTracker } from "../src/liquidations/binance.js";
import {
  NOTIONAL_DIGITS,
  SIZE_DIGITS,
  assessIntegrity,
  exactDifference,
  imbalance,
  roundSig,
  summarizeBook,
  validateBook,
} from "../src/orderbook/book.js";
import { assessFreshness, parseExchangeTimestamp } from "../src/orderbook/freshness.js";
import { installFetch, resetState } from "./helpers.js";
import {
  NOW,
  VENUES,
  decimalString,
  fixedBook,
  isBookCall,
  orderbook,
  pinClock,
  prng,
  routeBook,
  type Venue,
} from "./obhelpers.js";

beforeEach(() => {
  resetState();
  pinClock();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const round6sig = (x: number) => (x === 0 ? 0 : Number(x.toPrecision(6)));

// ---------------------------------------------------------------------------
describe("B1: imbalance scales by max(a, b) and never overflows", () => {
  it("extreme finite inputs give a finite result in [-1, 1], never null", () => {
    const M = Number.MAX_VALUE;
    expect(imbalance(M, M)).toBe(0);
    expect(imbalance(M, 0)).toBe(1);
    expect(imbalance(0, M)).toBe(-1);
    expect(imbalance(M, M / 2)).toBeCloseTo(1 / 3, 14);
    expect(imbalance(M / 2, M)).toBeCloseTo(-1 / 3, 14);
    expect(imbalance(1e308, 1e300)).toBeCloseTo((1 - 1e-8) / (1 + 1e-8), 14);
  });

  it("subnormal inputs stay finite and correctly signed", () => {
    expect(imbalance(5e-324, 5e-324)).toBe(0);
    expect(imbalance(5e-324, 0)).toBe(1);
    expect(imbalance(0, 5e-324)).toBe(-1);
    const v = imbalance(1e-320, 3e-320)!;
    expect(v).toBeLessThan(0);
    expect(v).toBeCloseTo(-0.5, 3);
  });

  it("is exactly antisymmetric and within 4 ulps of (a-b)/(a+b) for 5000 random pairs", () => {
    const rand = prng(0xb1);
    for (let n = 0; n < 5000; n++) {
      const a = rand() * 10 ** Math.floor(rand() * 40 - 20);
      const b = rand() * 10 ** Math.floor(rand() * 40 - 20);
      if (a + b === 0) continue;
      const v = imbalance(a, b)!;
      expect(imbalance(b, a)).toBe(-v);
      expect(v).toBeGreaterThanOrEqual(-1);
      expect(v).toBeLessThanOrEqual(1);
      expect(Math.abs(v - (a - b) / (a + b))).toBeLessThanOrEqual(4 * Number.EPSILON);
    }
  });

  it("through summarizeBook: a valid book whose depth sum overflows a + b still has an imbalance", () => {
    const s = summarizeBook([[1, 1e308]], [[1.5, 1e308]], "valid");
    expect(s.depthImbalance).toBe(0);
    expect(s.notionalImbalance).toBeCloseTo(-0.2, 12);
  });
});

// ---------------------------------------------------------------------------
describe("B2: imbalance from the depths as reported", () => {
  it("pure: depthImbalance === imbalance(roundSig(bidSize, 12), roundSig(askSize, 12)); notional with 10 digits", () => {
    expect(SIZE_DIGITS).toBe(12);
    expect(NOTIONAL_DIGITS).toBe(10);
    const s = summarizeBook([[100.1, 0.1], [100, 0.2]], [[100.2, 0.3]], "valid");
    expect(s.bidSize).not.toBe(0.3); // float accumulation: 0.30000000000000004
    expect(s.depthImbalance).toBe(0);
    expect(s.depthImbalance).toBe(imbalance(roundSig(s.bidSize!, 12), roundSig(s.askSize!, 12)));
    expect(s.notionalImbalance).toBe(imbalance(roundSig(s.bidNotional!, 10), roundSig(s.askNotional!, 10)));
  });

  it("roundSig passes 0 and non-finite values through", () => {
    expect(roundSig(0, 12)).toBe(0);
    expect(Number.isNaN(roundSig(NaN, 12))).toBe(true);
    expect(roundSig(Infinity, 12)).toBe(Infinity);
    expect(roundSig(0.30000000000000004, 12)).toBe(0.3);
  });

  function randomBook(rand: () => number) {
    const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
    const priceDecimals = int(0, 10);
    const sizeDecimals = int(0, 8);
    const bestBidUnits = BigInt(int(1, 9)) * 10n ** BigInt(int(0, 8)) + BigInt(int(0, 999));
    const nb = int(1, 50);
    const na = int(1, 50);
    const sizeStr = () => decimalString(BigInt(int(1, 999)) * 10n ** BigInt(int(0, 15)), sizeDecimals);
    const bids: unknown[] = [];
    let p = bestBidUnits;
    for (let i = 0; i < nb && p > 0n; i++) {
      bids.push([decimalString(p, priceDecimals), sizeStr()]);
      p -= BigInt(int(1, 20));
    }
    const asks: unknown[] = [];
    let q = bestBidUnits + BigInt(int(1, 50));
    for (let i = 0; i < na; i++) {
      asks.push([decimalString(q, priceDecimals), sizeStr()]);
      q += BigInt(int(1, 20));
    }
    return { bids, asks };
  }

  it("property (tool, 900 books, all venues): depthImbalance == round6sig((bidDepth-askDepth)/(bidDepth+askDepth)) from the response's own depths, within [-1, 1]", async () => {
    const rand = prng(0xb2b2);
    let checked = 0;
    for (let n = 0; n < 900; n++) {
      const venue = VENUES[n % 3]!;
      const { bids, asks } = randomBook(rand);
      resetState();
      installFetch(routeBook(fixedBook(bids, asks)));
      const r = await orderbook(venue, { depth: 1 + Math.floor(rand() * 50) });
      vi.unstubAllGlobals();
      if (r.isError) {
        expect(r.data.error?.type ?? r.data.type, `case ${n}`).toBe("upstream_error");
        continue;
      }
      const d = r.data;
      expect(d.integrity.status, `case ${n}`).toBe("valid");
      const expected = round6sig((d.bidDepth - d.askDepth) / (d.bidDepth + d.askDepth));
      expect(Math.abs(d.depthImbalance - expected), `case ${n}: ${d.depthImbalance} vs ${expected}`).toBeLessThanOrEqual(1e-9);
      expect(d.depthImbalance).toBeGreaterThanOrEqual(-1);
      expect(d.depthImbalance).toBeLessThanOrEqual(1);
      checked++;
    }
    expect(checked).toBeGreaterThan(800);
    // 900 full tool calls: the 5s default timed out at ~5.2s under full-suite load (QA round 4).
  }, 30_000);

  it("property (tool, 300 books): whenever the reported depths are equal, depthImbalance is exactly 0", async () => {
    const rand = prng(0xe9a1);
    let equalCases = 0;
    for (let n = 0; n < 300; n++) {
      const venue = VENUES[n % 3]!;
      // One total in integer units of 10^-8, split into two different random partitions.
      const nb = 2 + Math.floor(rand() * 18);
      const na = 1 + Math.floor(rand() * 19);
      const parts = (k: number, total: bigint) => {
        const cuts = Array.from({ length: k - 1 }, () => BigInt(Math.floor(rand() * Number(total - 1n))) + 1n);
        const uniq = [...new Set(cuts)].sort((a, b) => (a < b ? -1 : 1));
        const out: bigint[] = [];
        let prev = 0n;
        for (const c of [...uniq, total]) {
          if (c > prev) out.push(c - prev);
          prev = c;
        }
        return out;
      };
      const total = BigInt(1 + Math.floor(rand() * 1e9)) * 10n ** BigInt(Math.floor(rand() * 4));
      const bidSizes = parts(nb, total);
      const askSizes = parts(na, total);
      const bids = bidSizes.map((s, i) => [String(50_000 - i), decimalString(s, 8)]);
      const asks = askSizes.map((s, i) => [String(50_001 + i), decimalString(s, 8)]);
      resetState();
      installFetch(routeBook(fixedBook(bids, asks)));
      const r = await orderbook(venue, { depth: 20 });
      vi.unstubAllGlobals();
      expect(r.isError, JSON.stringify(r.data)).toBe(false);
      if (r.data.bidDepth === r.data.askDepth) {
        equalCases++;
        expect(r.data.depthImbalance, `case ${n}`).toBe(0);
      }
    }
    expect(equalCases).toBeGreaterThan(250);
  });
});

// ---------------------------------------------------------------------------
describe("spread: exactDifference and overflow-free mid", () => {
  it.each<[number, number, number]>([
    [100.00000002, 100.00000001, 1e-8],
    [0.3, 0.1, 0.2],
    [45390.2, 45390.1, 0.1],
    [2e-7, 1e-7, 1e-7],
    [1.5e-7, 1e-7, 5e-8],
    [1e-7, 5e-8, 5e-8],
    [0.00012345, 0.00012344, 1e-8],
    [123456789.123, 123456789.122, 0.001],
    [100, 100.1, -0.1],
    [100, 100, 0],
  ])("exactDifference(%d, %d) === %d", (a, b, want) => {
    expect(exactDifference(a, b)).toBe(want);
  });

  it("large values: 1e21-range and 1e300-range differences are finite and correct", () => {
    expect(exactDifference(1e21, 9e20)).toBe(1e21 - 9e20);
    expect(exactDifference(1e300, 9e299)).toBeCloseTo(1e300 - 9e299, -285);
    expect(Number.isFinite(exactDifference(Number.MAX_VALUE, 1))).toBe(true);
    expect(exactDifference(Number.MAX_VALUE, Number.MAX_VALUE / 2)).toBe(Number.MAX_VALUE / 2);
  });

  it("never returns NaN for 20000 random finite positive pairs across magnitudes; error vs a-b stays within one unit of the kept place", () => {
    const rand = prng(0x5bd);
    for (let n = 0; n < 20000; n++) {
      const mag = 10 ** Math.floor(rand() * 60 - 30);
      const a = Number((rand() * mag).toPrecision(1 + Math.floor(rand() * 15)));
      const b = Number((rand() * mag).toPrecision(1 + Math.floor(rand() * 15)));
      const d = exactDifference(a, b);
      expect(Number.isNaN(d), `${a} - ${b}`).toBe(false);
      expect(Number.isFinite(d), `${a} - ${b}`).toBe(true);
      expect(Math.sign(d) === Math.sign(a - b) || d === 0, `${a} - ${b} -> ${d}`).toBe(true);
      expect(Math.abs(d - (a - b)), `${a} - ${b} -> ${d}`).toBeLessThanOrEqual(Math.abs(a - b) * 1e-6 + 1e-300);
    }
  });

  it("a valid (bid < ask) book never reports spread 0, even when prices carry more than 100 decimals", () => {
    // Prices are legal (finite, > 0, plain decimals are accepted as JSON numbers). Integrity is "valid",
    // so a spread of 0 (which the README reserves for locked books) would be self-contradictory.
    const s = summarizeBook([[1e-101, 1]], [[2e-101, 1]], "valid");
    expect(s.spread).toBeGreaterThan(0);
    expect(s.spreadBps).toBeGreaterThan(0);
  });

  it("mid = bid/2 + ask/2 does not overflow near Number.MAX_VALUE", () => {
    const bid = 1.6e308;
    const ask = 1.7e308;
    const s = summarizeBook([[bid, 1]], [[ask, 1]], "valid");
    expect(s.mid).toBe(bid / 2 + ask / 2);
    expect(Number.isFinite(s.mid!)).toBe(true);
    expect(Number.isFinite(s.spreadBps!)).toBe(true);
    expect(s.spreadBps!).toBeGreaterThan(0);
  });

  it("through get_orderbook (every venue): spread of a 1e-8 tick on an 8-decimal book is exactly 1e-8", async () => {
    for (const venue of VENUES) {
      resetState();
      installFetch(routeBook(fixedBook([["100.00000001", "1"]], [["100.00000002", "1"]])));
      const r = await orderbook(venue);
      vi.unstubAllGlobals();
      expect(r.isError, JSON.stringify(r.data)).toBe(false);
      expect(r.data.spread, venue).toBe(1e-8);
      expect(r.raw.content[0]!.text).toMatch(/"spread": ?1e-8,/);
    }
  });
});

// ---------------------------------------------------------------------------
describe("B3: returned levels never exceed the effective depth", () => {
  const side = (start: number, step: number, n: number) =>
    Array.from({ length: n }, (_, i) => [String(start + step * i), "1"]);

  it.each<[Venue, number, number]>([
    ["binance", 50, 50],
    ["binance", 7, 7],
    ["binance", 3, 3],
    ["bybit", 50, 50],
    ["bybit", 7, 7],
    ["hyperliquid", 50, 20],
    ["hyperliquid", 21, 20],
    ["hyperliquid", 7, 7],
  ])("%s depth %i with an upstream that over-delivers 60 levels -> %i per side", async (venue, depth, want) => {
    installFetch(routeBook(fixedBook(side(1000, -1, 60), side(1001, 1, 60))));
    const { data, isError } = await orderbook(venue, { depth });
    expect(isError).toBe(false);
    expect(data.coverage.returnedLevels).toEqual({ bids: want, asks: want });
    expect(data.levelsReturned).toEqual({ bids: want, asks: want });
    expect(data.bids).toHaveLength(want);
    expect(data.asks).toHaveLength(want);
    expect(data.coverage.returnedLevels.bids).toBeLessThanOrEqual(data.coverage.exchangeMaxLevels);
    expect(data.coverage.effectiveRequestedLevels).toBe(want);
    // depth sums cover the returned levels only
    expect(data.bidDepth).toBe(want);
  });
});

// ---------------------------------------------------------------------------
describe("freshness: future timestamp judged against the retrieval time", () => {
  const base = { cacheHit: false, requestCoalesced: false, staleAfterMs: 5000 };

  it("pure: exactly 1000 ms ahead of fetchedAt is accepted; 1001 ms is unknown, whatever servedAt is", () => {
    const T = 1_797_340_000_000;
    const ok = assessFreshness({ ...base, exchangeTime: parseExchangeTimestamp(T + 1000), fetchedAtMs: T, servedAtMs: T });
    expect(ok).toMatchObject({ status: "fresh", snapshotAgeMs: -1000 });
    const bad = assessFreshness({ ...base, exchangeTime: parseExchangeTimestamp(T + 1001), fetchedAtMs: T, servedAtMs: T + 3000 });
    expect(bad).toMatchObject({ status: "unknown", statusReason: "future_exchange_timestamp", snapshotAgeMs: null, exchangeTimestamp: T + 1001 });
  });

  it("pure: a snapshot 3 s ahead of fetch, served 4 s later, is still unknown (old check against servedAt would call it fresh)", () => {
    const T = 1_797_340_000_000;
    const f = assessFreshness({ ...base, cacheHit: true, exchangeTime: parseExchangeTimestamp(T + 3000), fetchedAtMs: T, servedAtMs: T + 4000 });
    expect(f).toMatchObject({ status: "unknown", statusReason: "future_exchange_timestamp", snapshotAgeMs: null, retrievalAgeMs: 4000 });
  });

  it("pure: same snapshot served 6 s later -> stale / retrieval_age_exceeds_threshold (known staleness wins)", () => {
    const T = 1_797_340_000_000;
    const f = assessFreshness({ ...base, cacheHit: true, exchangeTime: parseExchangeTimestamp(T + 3000), fetchedAtMs: T, servedAtMs: T + 6000 });
    expect(f).toMatchObject({ status: "stale", statusReason: "retrieval_age_exceeds_threshold", snapshotAgeMs: null, retrievalAgeMs: 6000 });
  });

  const stamps = (venue: Venue, ts: number): Record<string, unknown> =>
    venue === "binance" ? { E: ts, T: ts } : venue === "bybit" ? { ts, cts: ts } : { time: ts };
  const bookFetches = (calls: any[]) => calls.filter((c) => isBookCall(c) !== null).length;

  describe.each(VENUES)("%s, order-book cache enabled (TTL 60 s)", (venue) => {
    it("stamped 3 s ahead of fetch: unknown on the fetch, and still unknown on a cache hit 4 s later", async () => {
      setHttpConfig({ orderbookCacheTtlMs: 60_000 });
      const { calls } = installFetch(routeBook(fixedBook([["100", "1"]], [["101", "1"]], stamps(venue, NOW + 3000))));
      const a = await orderbook(venue);
      expect(a.data.freshness).toMatchObject({ cacheHit: false, status: "unknown", statusReason: "future_exchange_timestamp", snapshotAgeMs: null });
      vi.setSystemTime(NOW + 4000);
      const b = await orderbook(venue);
      expect(bookFetches(calls)).toBe(1);
      expect(b.data.freshness).toMatchObject({
        cacheHit: true,
        retrievalAgeMs: 4000,
        status: "unknown",
        statusReason: "future_exchange_timestamp",
        snapshotAgeMs: null,
        exchangeTimestamp: NOW + 3000,
        fetchedAt: new Date(NOW).toISOString(),
        servedAt: new Date(NOW + 4000).toISOString(),
      });
      // integrity is a separate dimension
      expect(b.data.integrity.status).toBe("valid");
    });

    it("stamped 3 s ahead of fetch, cache hit 6 s later: stale / retrieval_age_exceeds_threshold", async () => {
      setHttpConfig({ orderbookCacheTtlMs: 60_000 });
      const { calls } = installFetch(routeBook(fixedBook([["100", "1"]], [["101", "1"]], stamps(venue, NOW + 3000))));
      await orderbook(venue);
      vi.setSystemTime(NOW + 6000);
      const b = await orderbook(venue);
      expect(bookFetches(calls)).toBe(1);
      expect(b.data.freshness).toMatchObject({
        cacheHit: true,
        retrievalAgeMs: 6000,
        status: "stale",
        statusReason: "retrieval_age_exceeds_threshold",
        snapshotAgeMs: null,
      });
    });
  });
});

// ---------------------------------------------------------------------------
describe("B4: Binance repeated-update merge rules", () => {
  const T0 = new Date("2026-12-15T12:00:00.000Z").getTime();
  function order(o: Record<string, unknown>): Record<string, unknown> {
    return {
      e: "forceOrder",
      E: (o.T as number) + 5,
      // Live shape: st / ps inside o.
      o: { s: "BTCUSDT", S: "SELL", o: "LIMIT", f: "IOC", q: "10", p: "45000", ap: "45000", X: "PARTIALLY_FILLED", l: "1", z: "1", T: T0, ps: "BTCUSDT", st: 1, ...o },
    };
  }
  const parse = (ev: unknown, tracker?: BinanceOrderTracker) => parseBinanceMessage(JSON.stringify(ev), null, tracker);

  it("later state (z >= and T >=) replaces the earlier event; merged++", () => {
    const tr: BinanceOrderTracker = new Map();
    const first = parse(order({ z: "3", T: T0 }), tr).events![0]!;
    const r = parse(order({ z: "5", l: "2", T: T0 + 10, ap: "44999" }), tr);
    expect(r.events ?? []).toHaveLength(0);
    expect(r.merged).toBe(1);
    expect(first).toMatchObject({ qty: 5, time_ms: T0 + 10, price: 44999, last_filled_qty: 2 });
  });

  it("equal z, later T and equal z, equal T (an exact duplicate frame) both merge", () => {
    const tr: BinanceOrderTracker = new Map();
    const first = parse(order({ z: "3", T: T0 }), tr).events![0]!;
    expect(parse(order({ z: "3", T: T0 + 1 }), tr).merged).toBe(1);
    expect(parse(order({ z: "3", T: T0 + 1 }), tr).merged).toBe(1);
    expect(first).toMatchObject({ qty: 3, time_ms: T0 + 1 });
  });

  it("larger z, same T merges", () => {
    const tr: BinanceOrderTracker = new Map();
    const first = parse(order({ z: "3", T: T0 }), tr).events![0]!;
    expect(parse(order({ z: "4", T: T0 }), tr).merged).toBe(1);
    expect(first.qty).toBe(4);
  });

  it("older state arriving late (z <= and T <=) is dropped; merged++; the record keeps the newer figure", () => {
    const tr: BinanceOrderTracker = new Map();
    const first = parse(order({ z: "7", l: "3", T: T0 + 20 }), tr).events![0]!;
    for (const [z, dt] of [["4", 10], ["7", 10], ["4", 20]] as const) {
      const r = parse(order({ z, l: "9", T: T0 + dt }), tr);
      expect(r.events ?? [], `${z}@${dt}`).toHaveLength(0);
      expect(r.merged, `${z}@${dt}`).toBe(1);
    }
    expect(first).toMatchObject({ qty: 7, time_ms: T0 + 20, last_filled_qty: 3 });
  });

  it("smaller z with a later T is a different order: added, not merged", () => {
    const tr: BinanceOrderTracker = new Map();
    parse(order({ z: "7", T: T0 }), tr);
    const r = parse(order({ z: "2", T: T0 + 100 }), tr);
    expect(r.events).toHaveLength(1);
    expect(r.merged ?? 0).toBe(0);
    expect(r.events![0]!.qty).toBe(2);
  });

  it("larger z with an earlier T is a different order: added, not merged", () => {
    const tr: BinanceOrderTracker = new Map();
    parse(order({ z: "2", T: T0 + 100 }), tr);
    const r = parse(order({ z: "7", T: T0 }), tr);
    expect(r.events).toHaveLength(1);
    expect(r.merged ?? 0).toBe(0);
  });

  it("after a merge, last_filled_qty is removed when the newer update has no l", () => {
    const tr: BinanceOrderTracker = new Map();
    const first = parse(order({ z: "3", l: "3", T: T0 }), tr).events![0]!;
    const newer = order({ z: "5", T: T0 + 1 });
    delete (newer.o as any).l;
    expect(parse(newer, tr).merged).toBe(1);
    expect(first.qty).toBe(5);
    expect("last_filled_qty" in first).toBe(false);
    expect(first.order_qty).toBe(10);
  });

  it("after a merge, last_filled_qty is removed when the newer l is not a plain decimal", () => {
    const tr: BinanceOrderTracker = new Map();
    const first = parse(order({ z: "3", l: "3", T: T0 }), tr).events![0]!;
    expect(parse(order({ z: "5", l: "1e0", T: T0 + 1 }), tr).merged).toBe(1);
    expect("last_filled_qty" in first).toBe(false);
  });

  it.each([" 5 ", "1e3", "0x10", "+5", "5.", ".5", "-0", "5 ", "Infinity"])("z %j is malformed (plain decimals only)", (z) => {
    const r = parse(order({ z }));
    expect(r.malformed, JSON.stringify(r)).toBe(1);
    expect(r.events ?? []).toHaveLength(0);
  });

  it.each([" 5 ", "1e3", "0x10", "+5", "5.", ".5", ""])("l %j is dropped (no last_filled_qty) but the event is kept", (l) => {
    const r = parse(order({ l, z: "4" }));
    expect(r.malformed ?? 0).toBe(0);
    expect(r.events).toHaveLength(1);
    expect("last_filled_qty" in r.events![0]!).toBe(false);
    expect(r.events![0]!.qty).toBe(4);
  });

  it("LIVE-captured frames (2026-12-15, wss://fstream.binance.com/market/ws/!forceOrder@arr): st/ps are nested in o; the COIN-M event must be ignored, the UM event kept", () => {
    // Verbatim from the live stream: 251/251 events carried st and ps inside o, none at event level;
    // 3 of them were COIN-M (st: 2, symbol *USD_PERP, size in contracts).
    const um = '{"e":"forceOrder","E":1797379720813,"o":{"s":"SNDKUSDT","S":"SELL","o":"LIMIT","f":"IOC","q":"157.85","p":"79.93375","ap":"80.46589","X":"FILLED","l":"6.95","z":"157.85","T":1797379719808,"ps":"SNDKUSDT","st":1}}';
    const cm = '{"e":"forceOrder","E":1797379723709,"o":{"s":"AAVEUSD_PERP","S":"SELL","o":"LIMIT","f":"IOC","q":"43","p":"83.130","ap":"85.116","X":"FILLED","l":"15","z":"43","T":1797379722703,"ps":"AAVEUSD","st":2}}';
    const r = parseBinanceMessage(`[${um},${cm}]`);
    expect(r.events!.map((e) => e.exchangeSymbol)).toEqual(["SNDKUSDT"]);
    expect(r.ignored).toBe(1);
  });

  it("z as a plain-decimal string and as a JSON number are both accepted", () => {
    expect(parse(order({ z: "0.014" })).events![0]!.qty).toBe(0.014);
    expect(parse(order({ z: 0.014 })).events![0]!.qty).toBe(0.014);
  });
});
