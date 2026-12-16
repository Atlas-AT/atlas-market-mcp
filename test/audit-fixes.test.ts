/**
 * Regression tests for the external audit findings fixed in f745910 (H1, M1, M2, M3, L2, L3, L4),
 * plus two gap tests the audit asked for (order-book env parsing, hyperliquid coalescing across
 * a default and an analytics call). Mocked fetch only; no network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  analyzeLiquidity,
  computeDepthBands,
  estimateExecution,
  type ExecutionRequest,
} from "../src/orderbook/analytics.js";
import { NOTIONAL_DIGITS, SIZE_DIGITS, roundSig } from "../src/orderbook/book.js";
import { decimalImbalance } from "../src/orderbook/decimal.js";
import { toUnderlying } from "../src/orderbook/instrument.js";
import { parseBinanceMessage, type BinanceOrderTracker } from "../src/liquidations/binance.js";
import type { Level } from "../src/exchanges/types.js";
import { installFetch, makeMarket, resetState, routeMarket } from "./helpers.js";
import { decimalString, fixedBook, isBookCall, orderbook, pinClock, routeBook } from "./obhelpers.js";
import { num, prng, randomBook, refBand, refMid, sig, toLevels } from "./analytics-ref.js";

const L = (levels: number[][]): Level[] => levels.map(([p, s]) => [p, s] as Level);
const noBadNumbers = (text: string) => {
  expect(text).not.toMatch(/Infinity/);
  expect(text).not.toMatch(/NaN/);
};

// ---------------------------------------------------------------------------
// H1. A band whose quantity or notional sum does not fit a double -> emptyBand shape.
// ---------------------------------------------------------------------------
describe("H1: band overflow is flagged invalid, never Infinity, never a throw", () => {
  const BIDS3 = [[1e-300, 1e308], [0.9999e-300, 1e308], [0.5e-300, 1]];
  const BIDS2 = [[1e-300, 1e308], [0.9999e-300, 1e308]];
  const ASKS = [[1.0001e-300, 1], [2e-300, 1]];
  const EMPTY = {
    bps: 50,
    lowerBound: null,
    upperBound: null,
    observed: { bidQuantity: 0, askQuantity: 0, bidNotional: 0, askNotional: 0, bidLevels: 0, askLevels: 0 },
    coverage: { bids: "invalid", asks: "invalid", overall: "invalid" },
    quantityImbalance: null,
    notionalImbalance: null,
  };

  it.each([
    ["with the third (outside) bid", BIDS3],
    ["without the third bid", BIDS2],
  ])("computeDepthBands %s: emptyBand shape", (_label, bids) => {
    const b = L(bids);
    const a = L(ASKS);
    const mid = (b[0]![0] + a[0]![0]) / 2;
    let out: ReturnType<typeof computeDepthBands> = [];
    expect(() => (out = computeDepthBands(b, a, mid, [50]))).not.toThrow();
    expect(out).toEqual([EMPTY]);
    noBadNumbers(JSON.stringify(out));
  });

  it.each([
    ["with the third (outside) bid", BIDS3],
    ["without the third bid", BIDS2],
  ])("analyzeLiquidity %s: emptyBand shape, nothing non-finite", (_label, bids) => {
    let r: ReturnType<typeof analyzeLiquidity> | undefined;
    expect(() => (r = analyzeLiquidity(L(bids), L(ASKS), { bandsBps: [50] }))).not.toThrow();
    expect(r!.depthBands).toEqual([EMPTY]);
    noBadNumbers(JSON.stringify(r));
  });

  const asStrings = (levels: number[][]) =>
    levels.map(([p, s]) => {
      const fmt = (x: number) => {
        // exact plain-decimal strings for these specific magnitudes
        if (x === 1e308) return "1" + "0".repeat(308);
        if (x >= 1) return String(x);
        const m = /^(\d(?:\.\d+)?)e-(\d+)$/.exec(x.toExponential())!;
        const digits = m[1]!.replace(".", "");
        const places = Number(m[2]) + digits.length - 1;
        return decimalString(BigInt(digits), places);
      };
      return [fmt(p!), fmt(s!)];
    });

  it.each([
    ["JSON numbers, 3 bids", BIDS3, false],
    ["JSON numbers, 2 bids", BIDS2, false],
    ["decimal strings, 3 bids", BIDS3, true],
    ["decimal strings, 2 bids", BIDS2, true],
  ])("tool (binance, depth 1, analytics, bands [50]) with %s: succeeds, band invalid, no Infinity/NaN", async (_l, bids, strings) => {
    resetState();
    pinClock();
    try {
      const b = strings ? asStrings(bids) : bids;
      const a = strings ? asStrings(ASKS) : ASKS;
      if (strings) expect(Number(b[0]![1])).toBe(1e308);
      installFetch(routeBook(fixedBook(b, a)));
      const r = await orderbook("binance", { depth: 1, analytics: true, bands_bps: [50] });
      expect(r.isError).toBe(false);
      noBadNumbers(r.raw.content[0].text);
      expect(r.data.analytics.depthBands).toHaveLength(1);
      expect(r.data.analytics.depthBands[0]).toMatchObject({
        bps: 50,
        coverage: { bids: "invalid", asks: "invalid", overall: "invalid" },
        quantityImbalance: null,
        notionalImbalance: null,
      });
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// M1. Band sums are exact decimals; imbalances come from the reported sums.
// ---------------------------------------------------------------------------
describe("M1: exact band sums and imbalances from the reported sums", () => {
  it("bids 99.99x0.1 + 99.98x0.2 vs asks 100.01x0.3, band 10: bidQuantity exactly 0.3, quantityImbalance exactly 0", () => {
    const [band] = computeDepthBands(L([[99.99, 0.1], [99.98, 0.2], [90, 1]]), L([[100.01, 0.3], [110, 1]]), 100, [10]);
    expect(band!.coverage.overall).toBe("complete");
    expect(band!.observed.bidQuantity).toBe(0.3);
    expect(band!.observed.askQuantity).toBe(0.3);
    expect(band!.quantityImbalance).toBe(0);
    expect(Object.is(band!.quantityImbalance, -0)).toBe(false);
  });

  it("decimal-equal notionals (732.95 each side, float sums differ): notionalImbalance exactly 0", () => {
    // float: 99.1*3.5 + 99*3.9 = 732.9499999999999, 100.1*3.6 + 100.7*3.7 = 732.95
    expect(99.1 * 3.5 + 99 * 3.9).not.toBe(100.1 * 3.6 + 100.7 * 3.7);
    const bids = L([[99.1, 3.5], [99, 3.9], [90, 1]]);
    const asks = L([[100.1, 3.6], [100.7, 3.7], [110, 1]]);
    const [band] = computeDepthBands(bids, asks, (99.1 + 100.1) / 2, [150]);
    expect(band!.coverage.overall).toBe("complete");
    expect(band!.observed.bidNotional).toBe(732.95);
    expect(band!.observed.askNotional).toBe(732.95);
    expect(band!.notionalImbalance).toBe(0);
  });

  it("property: 2,000 random decimal books with complete bands: imbalances = decimalImbalance of the reported sums, within [-1, 1]", () => {
    const rand = prng(20261216);
    const widths = ["1", "2.5", "5", "10", "25", "50"];
    let complete = 0;
    for (let i = 0; complete < 2000 && i < 5000; i++) {
      const book = randomBook(rand, { minLevels: 2, maxLevels: 40 });
      const bps = widths[Math.floor(rand() * widths.length)]!;
      const r = refBand(book, bps);
      if (r.bidCoverage !== "complete" || r.askCoverage !== "complete") continue;
      const [b] = computeDepthBands(toLevels(book.bids), toLevels(book.asks), num(refMid(book)), [Number(bps)]);
      const tag = `case ${i} bps ${bps}`;
      expect(b!.coverage.overall, tag).toBe("complete");
      // exact sums
      expect(b!.observed.bidQuantity, tag).toBe(num(r.bidQty));
      expect(b!.observed.askNotional, tag).toBe(num(r.askNotional));
      const qi = decimalImbalance(roundSig(b!.observed.bidQuantity, 12), roundSig(b!.observed.askQuantity, 12));
      const ni = decimalImbalance(roundSig(b!.observed.bidNotional, 10), roundSig(b!.observed.askNotional, 10));
      expect(b!.quantityImbalance, tag).toBe(qi);
      expect(b!.notionalImbalance, tag).toBe(ni);
      for (const v of [b!.quantityImbalance, b!.notionalImbalance]) {
        if (v !== null) {
          expect(v, tag).toBeGreaterThanOrEqual(-1);
          expect(v, tag).toBeLessThanOrEqual(1);
        }
      }
      complete++;
    }
    expect(complete).toBe(2000);
    expect(SIZE_DIGITS).toBe(12);
    expect(NOTIONAL_DIGITS).toBe(10);
  });

  describe("through the tool", () => {
    beforeEach(() => {
      resetState();
      pinClock();
    });
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    });

    it("published band imbalances are reproducible from the published observed figures (6 significant digits)", async () => {
      installFetch(routeMarket(makeMarket()));
      let checked = 0;
      for (const venue of ["binance", "bybit", "hyperliquid"] as const) {
        const r = await orderbook(venue, { analytics: true, bands_bps: [0.5, 1, 5, 10, 25, 50] });
        expect(r.isError).toBe(false);
        for (const band of r.data.analytics.depthBands) {
          if (band.coverage.overall !== "complete") continue;
          const o = band.observed;
          const qi = decimalImbalance(o.bidQuantity, o.askQuantity);
          const ni = decimalImbalance(o.bidNotional, o.askNotional);
          expect(band.quantityImbalance, `${venue} ${band.bps}`).toBe(qi === null ? null : sig(qi, 6));
          expect(band.notionalImbalance, `${venue} ${band.bps}`).toBe(ni === null ? null : sig(ni, 6));
          checked++;
        }
      }
      expect(checked).toBeGreaterThan(5);
    });

    it("the 0.1 + 0.2 book through binance: published bidQuantity 0.3, quantityImbalance 0", async () => {
      installFetch(routeBook(fixedBook([["99.99", "0.1"], ["99.98", "0.2"], ["90", "1"]], [["100.01", "0.3"], ["110", "1"]])));
      const r = await orderbook("binance", { analytics: true, bands_bps: [10] });
      expect(r.isError).toBe(false);
      const band = r.data.analytics.depthBands[0];
      expect(band.coverage.overall).toBe("complete");
      expect(band.observed.bidQuantity).toBe(0.3);
      expect(band.quantityImbalance).toBe(0);
    });
  });
});

// ---------------------------------------------------------------------------
// M2. No state between calls: mutating the caller's arrays is always seen.
// ---------------------------------------------------------------------------
describe("M2: no state carried between calls", () => {
  const BUY1: ExecutionRequest = { side: "buy", amount: 1, amountUnit: "base" };
  const expect200 = (e: { bestPrice: number | null; worstPrice: number | null; vwap: number | null; filledQuoteNotional: number }) => {
    expect(e.bestPrice).toBe(200);
    expect(e.worstPrice).toBe(200);
    expect(e.vwap).toBe(200);
    expect(e.filledQuoteNotional).toBe(200);
  };

  it.each([
    ["asks[0] = [200, 1]", (asks: Level[]) => { asks[0] = [200, 1] as Level; }],
    ["asks[0][0] = 200", (asks: Level[]) => { (asks[0] as unknown as number[])[0] = 200; }],
  ])("estimateExecution after %s", (_l, mutate) => {
    const bids = L([[100, 1]]);
    const asks = L([[101, 1]]);
    const first = estimateExecution(bids, asks, BUY1, { midprice: 100.5 });
    expect(first.vwap).toBe(101);
    mutate(asks);
    expect200(estimateExecution(bids, asks, BUY1, { midprice: 150 }));
  });

  it.each([
    ["asks[0] = [200, 1]", (asks: Level[]) => { asks[0] = [200, 1] as Level; }],
    ["asks[0][0] = 200", (asks: Level[]) => { (asks[0] as unknown as number[])[0] = 200; }],
  ])("analyzeLiquidity after %s (estimate and bands)", (_l, mutate) => {
    const bids = L([[100, 1]]);
    const asks = L([[101, 1]]);
    const first = analyzeLiquidity(bids, asks, { bandsBps: [1000], estimates: [BUY1] });
    expect(first.executionEstimates[0]!.vwap).toBe(101);
    expect(first.depthBands[0]!.observed.askNotional).toBe(101);
    mutate(asks);
    const second = analyzeLiquidity(bids, asks, { bandsBps: [1000], estimates: [BUY1] });
    expect200(second.executionEstimates[0]!);
    // mid 150, band 1000 bps -> [135, 165]: the bid at 100 and the ask at 200 are both outside
    expect(second.depthBands[0]!.observed.askQuantity).toBe(0);
    expect(second.depthBands[0]!.observed.bidQuantity).toBe(0);
  });

  it("computeDepthBands twice on a mutated array uses the new levels", () => {
    const bids = L([[99.9, 1], [99, 1]]);
    const asks = L([[100.1, 1], [101, 1]]);
    const a = computeDepthBands(bids, asks, 100, [50])[0]!;
    expect(a.observed.askNotional).toBe(100.1);
    (asks[0] as unknown as number[])[1] = 3;
    const b = computeDepthBands(bids, asks, 100, [50])[0]!;
    expect(b.observed.askQuantity).toBe(3);
    expect(b.observed.askNotional).toBe(300.3);
  });
});

// ---------------------------------------------------------------------------
// M3. Binance merge rule.
// ---------------------------------------------------------------------------
const T0 = new Date("2026-12-15T12:00:00.000Z").getTime();
function frame(o: Record<string, unknown>, top: Record<string, unknown> = {}): Record<string, unknown> {
  const base: Record<string, unknown> = { s: "BTCUSDT", S: "SELL", o: "LIMIT", f: "IOC", q: "10", p: "45000", ap: "45000", X: "FILLED", l: "1", z: "10", T: T0, st: 1 };
  const merged = { ...base, ...o };
  for (const k of Object.keys(merged)) if (merged[k] === undefined) delete merged[k];
  return { e: "forceOrder", E: ((merged.T as number | undefined) ?? T0) + 5, o: merged, ...top };
}
function feed(...frames: Record<string, unknown>[]) {
  const tracker: BinanceOrderTracker = new Map();
  const events: any[] = [];
  let merged = 0;
  let malformed = 0;
  let ignored = 0;
  for (const f of frames) {
    const r = parseBinanceMessage(JSON.stringify(f), null, tracker);
    events.push(...(r.events ?? []));
    merged += r.merged ?? 0;
    malformed += r.malformed ?? 0;
    ignored += r.ignored ?? 0;
  }
  const total = events.reduce((s, e) => s + e.qty, 0);
  return { events, merged, malformed, ignored, total };
}

describe("M3: Binance merge rule", () => {
  it.each([["EXPIRED"], ["CANCELED"], ["EXPIRED_IN_MATCH"], [undefined], ["SOMETHING_NEW"]])(
    "(a) first update X=%s z 0.4, then FILLED z 1 five seconds later: two events, qty 1.4, merged 0",
    (status) => {
      const r = feed(frame({ X: status, z: "0.4", T: T0 }), frame({ X: "FILLED", z: "1", T: T0 + 5000 }));
      expect(r.events).toHaveLength(2);
      expect(r.total).toBeCloseTo(1.4, 12);
      expect(r.merged).toBe(0);
    },
  );

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ["missing q on both", { q: undefined }, { q: undefined }],
    ["missing p on both", { p: undefined }, { p: undefined }],
    ["missing q and p on both", { q: undefined, p: undefined }, { q: undefined, p: undefined }],
    ["missing o.o", { o: undefined }, { o: undefined }],
    ["missing o.f", { f: undefined }, { f: undefined }],
    ["non-string o.o", { o: 1 }, { o: 1 }],
    ["non-string o.f", { f: null }, { f: null }],
    ["empty o.o", { o: "" }, { o: "" }],
  ])("(b) two PARTIALLY_FILLED updates with %s: two events, never merged", (_l, a, b) => {
    const r = feed(
      frame({ X: "PARTIALLY_FILLED", z: "2", ap: "45000", T: T0, ...a }),
      frame({ X: "PARTIALLY_FILLED", z: "5", ap: "45010", T: T0 + 100, ...b }),
    );
    expect(r.malformed).toBe(0);
    expect(r.events).toHaveLength(2);
    expect(r.merged).toBe(0);
    expect(r.total).toBe(7);
  });

  it("(c) q 10 vs 10.0 and p 45000 vs 45000.00 are the same order: PARTIALLY_FILLED z 4 then FILLED z 10 -> one event qty 10", () => {
    const r = feed(
      frame({ X: "PARTIALLY_FILLED", z: "4", q: "10", p: "45000", T: T0 }),
      frame({ X: "FILLED", z: "10", q: "10.0", p: "45000.00", T: T0 + 20 }),
    );
    expect(r.events).toHaveLength(1);
    expect(r.events[0].qty).toBe(10);
    expect(r.merged).toBe(1);
  });

  it("(d) FILLED (z 10, T0+20) before a late PARTIALLY_FILLED (z 4, T0): one event qty 10, merged 1", () => {
    const r = feed(frame({ X: "FILLED", z: "10", T: T0 + 20 }), frame({ X: "PARTIALLY_FILLED", z: "4", T: T0 }));
    expect(r.events).toHaveLength(1);
    expect(r.events[0].qty).toBe(10);
    expect(r.total).toBe(10);
    expect(r.merged).toBe(1);
  });

  it("(e) after a FILLED, a later PARTIALLY_FILLED with a later T is a new order: two events", () => {
    const r = feed(frame({ X: "FILLED", z: "10", T: T0 }), frame({ X: "PARTIALLY_FILLED", z: "3", T: T0 + 1000 }));
    expect(r.events).toHaveLength(2);
    expect(r.total).toBe(13);
    expect(r.merged).toBe(0);
  });

  it("(f) PARTIALLY_FILLED -> later PARTIALLY_FILLED -> FILLED merges into one event", () => {
    const r = feed(
      frame({ X: "PARTIALLY_FILLED", z: "2", T: T0 }),
      frame({ X: "PARTIALLY_FILLED", z: "6", T: T0 + 10 }),
      frame({ X: "FILLED", z: "10", T: T0 + 20 }),
    );
    expect(r.events).toHaveLength(1);
    expect(r.events[0].qty).toBe(10);
    expect(r.merged).toBe(2);
  });

  it("(f) two identical FILLED events both count", () => {
    const r = feed(frame({ X: "FILLED", z: "10", T: T0 }), frame({ X: "FILLED", z: "10", T: T0 }));
    expect(r.events).toHaveLength(2);
    expect(r.total).toBe(20);
    expect(r.merged).toBe(0);
  });

  it("(f) NEW counts as open: NEW z 1 then FILLED z 10 merges", () => {
    const r = feed(frame({ X: "NEW", z: "1", T: T0 }), frame({ X: "FILLED", z: "10", T: T0 + 10 }));
    expect(r.events).toHaveLength(1);
    expect(r.events[0].qty).toBe(10);
    expect(r.merged).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// L2. Pure estimateExecution: exact sums, overflow is not_computable.
// ---------------------------------------------------------------------------
describe("L2: estimateExecution exact totals and non-computable results", () => {
  it("asks [[0.1, 1], [0.2, 5]], buy 2 base: filledQuoteNotional exactly 0.3, vwap exactly 0.15", () => {
    const e = estimateExecution(L([[0.05, 1]]), L([[0.1, 1], [0.2, 5]]), { side: "buy", amount: 2, amountUnit: "base" }, { midprice: 0.075 });
    expect(e.status).toBe("complete");
    expect(e.filledQuoteNotional).toBe(0.3);
    expect(e.vwap).toBe(0.15);
  });

  it("asks [[1e295, 1e13], [1.1e295, 1e13]], buy 2e13 base: unavailable / not_computable, no Infinity", () => {
    const e = estimateExecution(L([[9e294, 1]]), L([[1e295, 1e13], [1.1e295, 1e13]]), { side: "buy", amount: 2e13, amountUnit: "base" }, { midprice: 9.5e294 });
    expect(e.status).toBe("unavailable");
    expect(e.reason).toBe("not_computable");
    noBadNumbers(JSON.stringify(e));
  });

  it("asks [[100000, 10]], buy 1e-320 quote: pinned to unavailable / not_computable (quantity underflows to 0), never NaN", () => {
    const e = estimateExecution(L([[99999, 1]]), L([[100000, 10]]), { side: "buy", amount: 1e-320, amountUnit: "quote" }, { midprice: 99999.5 });
    noBadNumbers(JSON.stringify(e));
    expect(e).toMatchObject({ status: "unavailable", reason: "not_computable", filledQuantity: 0, filledQuoteNotional: 0, vwap: null, bestPrice: 100000 });
  });
});

// ---------------------------------------------------------------------------
// L3. Normalized values outside the double range are null.
// ---------------------------------------------------------------------------
describe("L3: normalized figures out of double range are null", () => {
  beforeEach(() => {
    resetState();
    pinClock();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("toUnderlying(1e-300, 1e306, 1000) is null", () => {
    expect(toUnderlying(1e-300, 1e306, 1000)).toBeNull();
  });

  it("get_orderbook 1000PEPE on binance with bids [[1e-300, 1e306]], asks [[2e-300, 1]]: succeeds, normalized.bidDepth null", async () => {
    installFetch(routeBook(fixedBook([[1e-300, 1e306]], [[2e-300, 1]])));
    const r = await orderbook("binance", { symbol: "1000PEPE" });
    expect(r.isError).toBe(false);
    noBadNumbers(r.raw.content[0].text);
    const d = r.data;
    expect(d.exchangeSymbol).toBe("1000PEPEUSDT");
    expect(d.normalized.bidDepth).toBeNull();
    for (const [k, v] of Object.entries(d.normalized)) {
      if (typeof v === "number") expect(Number.isFinite(v), k).toBe(true);
      else expect(v === null || typeof v === "string", k).toBe(true);
    }
    expect(d.bestBid).toBe(1e-300);
    expect(d.bestAsk).toBe(2e-300);
    expect(d.bidDepth).toBe(1e306);
    expect(d.askDepth).toBe(1);
    expect(d.bids).toEqual([{ price: 1e-300, size: 1e306 }]);
    expect(d.asks).toEqual([{ price: 2e-300, size: 1 }]);
  });
});

// ---------------------------------------------------------------------------
// L4. decimalImbalance input checks; zero-fill frame classification.
// ---------------------------------------------------------------------------
describe("L4: decimalImbalance rejects bad input; zero-fill frame with bad price/time is malformed", () => {
  it.each([[10, -5], [-1, 1], [NaN, 1], [Infinity, 1]])("decimalImbalance(%s, %s) throws RangeError", (a, b) => {
    expect(() => decimalImbalance(a, b)).toThrow(RangeError);
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ["ap 0 and p abc", { ap: "0", p: "abc" }, {}],
    ["T and E garbage", { T: "garbage" }, { E: "garbage" }],
  ])("z 0 with %s: malformed 1, ignored 0", (_l, o, top) => {
    const r = parseBinanceMessage(JSON.stringify(frame({ z: "0", X: "NEW", ...o }, top)));
    expect(r.malformed).toBe(1);
    expect(r.ignored).toBe(0);
    expect(r.events ?? []).toHaveLength(0);
  });

  it("z 0 with valid price and time: ignored 1, malformed 0", () => {
    const r = parseBinanceMessage(JSON.stringify(frame({ z: "0", X: "NEW" })));
    expect(r.ignored).toBe(1);
    expect(r.malformed).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Gap tests requested by the audit.
// ---------------------------------------------------------------------------
describe("gap: order-book env parsing and clamping (read at module load)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  async function load(cache?: string, stale?: string) {
    vi.resetModules();
    vi.unstubAllEnvs();
    if (cache !== undefined) vi.stubEnv("ATLAS_MARKET_ORDERBOOK_CACHE_TTL_MS", cache);
    else delete process.env.ATLAS_MARKET_ORDERBOOK_CACHE_TTL_MS;
    if (stale !== undefined) vi.stubEnv("ATLAS_MARKET_ORDERBOOK_STALE_MS", stale);
    else delete process.env.ATLAS_MARKET_ORDERBOOK_STALE_MS;
    const m = await import("../src/http.js");
    return m.getHttpConfig();
  }

  it.each<[string | undefined, number]>([
    [undefined, 0],
    ["", 0],
    ["1500", 1500],
    ["1500.9", 1500],
    ["-5", 0],
    ["0", 0],
    ["60000", 60000],
    ["999999", 60000],
    ["abc", 0],
    ["Infinity", 0],
  ])("ATLAS_MARKET_ORDERBOOK_CACHE_TTL_MS=%s -> %s", async (raw, expected) => {
    expect((await load(raw, undefined)).orderbookCacheTtlMs).toBe(expected);
  });

  it.each<[string | undefined, number]>([
    [undefined, 5000],
    ["", 5000],
    ["2500", 2500],
    ["50", 100],
    ["100", 100],
    ["0", 100],
    ["-1", 100],
    ["600000", 600000],
    ["700000", 600000],
    ["garbage", 5000],
  ])("ATLAS_MARKET_ORDERBOOK_STALE_MS=%s -> %s", async (raw, expected) => {
    expect((await load(undefined, raw)).orderbookStaleMs).toBe(expected);
  });
});

describe("gap: hyperliquid default + analytics calls in flight share one l2Book request", () => {
  beforeEach(() => {
    resetState();
    pinClock();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("depth 5 default and depth 5 analytics concurrently: one upstream l2Book, exactly one coalesced, both succeed", async () => {
    const base = routeMarket(makeMarket());
    const { calls } = installFetch(async (c, init) => {
      if (isBookCall(c) === "hyperliquid") await new Promise((r) => setTimeout(r, 30));
      return base(c, init);
    });
    const [a, b] = await Promise.all([
      orderbook("hyperliquid", { depth: 5 }),
      orderbook("hyperliquid", { depth: 5, analytics: true }),
    ]);
    expect(a.isError).toBe(false);
    expect(b.isError).toBe(false);
    expect(calls.filter((c) => isBookCall(c) === "hyperliquid")).toHaveLength(1);
    const flags = [a.data.freshness.requestCoalesced, b.data.freshness.requestCoalesced];
    expect(flags.filter(Boolean)).toHaveLength(1);
    expect(a.data).not.toHaveProperty("analytics");
    expect(b.data.analytics.depthBands.length).toBeGreaterThan(0);
    expect(a.data.bestBid).toBe(b.data.bestBid);
  });
});
