/**
 * Phase B (0.3.0) liquidity bands: boundary inclusion, coverage, cumulative
 * sums against an exact BigInt reference, invalid midpoints, tool inputs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_BANDS_BPS,
  MAX_BANDS,
  MAX_BAND_BPS,
  MIN_BAND_BPS,
  computeDepthBands,
  isValidBandBps,
  normalizeBands,
} from "../src/orderbook/analytics.js";
import { NOTIONAL_DIGITS, SIZE_DIGITS, roundSig } from "../src/orderbook/book.js";
import { decimalImbalance } from "../src/orderbook/decimal.js";
import { bookSide, installFetch, makeMarket, resetState, routeMarket } from "./helpers.js";
import { fixedBook, isBookCall, orderbook, pinClock, routeBook } from "./obhelpers.js";
import {
  cmp,
  close,
  decimal,
  num,
  prng,
  qs,
  randomBook,
  refBand,
  refImbalance,
  refMid,
  toLevels,
  type RefBook,
} from "./analytics-ref.js";

type L = [number, number];

describe("band constants and normalisation", () => {
  it("constants match the contract", () => {
    expect([...DEFAULT_BANDS_BPS]).toEqual([5, 10, 25, 50]);
    expect(MIN_BAND_BPS).toBe(0.1);
    expect(MAX_BAND_BPS).toBe(1000);
    expect(MAX_BANDS).toBe(8);
  });

  it("isValidBandBps: inclusive bounds, rejects non-numbers and non-finite", () => {
    for (const ok of [0.1, 1, 5, 999.999, 1000]) expect(isValidBandBps(ok), String(ok)).toBe(true);
    for (const bad of [0, -1, 0.0999999, 0.05, 1000.01, NaN, Infinity, -Infinity, "10", null, undefined, [10]]) {
      expect(isValidBandBps(bad), String(bad)).toBe(false);
    }
  });

  it("normalizeBands de-duplicates and sorts ascending", () => {
    expect(normalizeBands([50, 5, 25, 5, 10, 50])).toEqual([5, 10, 25, 50]);
    expect(normalizeBands([1000, 0.1])).toEqual([0.1, 1000]);
    expect(normalizeBands()).toEqual([5, 10, 25, 50]);
  });

  it("normalizeBands throws RangeError for invalid widths, empty and too many bands", () => {
    expect(() => normalizeBands([0])).toThrow(RangeError);
    expect(() => normalizeBands([NaN])).toThrow(RangeError);
    expect(() => normalizeBands([])).toThrow(RangeError);
    expect(() => normalizeBands([1, 2, 3, 4, 5, 6, 7, 8, 9])).toThrow(RangeError);
    // 9 entries but only 8 unique widths are fine at the pure layer
    expect(normalizeBands([1, 2, 3, 4, 5, 6, 7, 8, 8])).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });
});

describe("band boundary inclusion", () => {
  it("mid 100, 10 bps: bid at 99.9 and ask at 100.1 are inside; one tick outside is excluded", () => {
    // 100 x (1 - 0.001) is not exactly representable; the level at 99.9 must still count.
    const bids: L[] = [[99.95, 1], [99.9, 2], [99.89, 4]];
    const asks: L[] = [[100.05, 1], [100.1, 3], [100.11, 5]];
    const [b] = computeDepthBands(bids, asks, 100, [10]);
    expect(b!.coverage).toEqual({ bids: "complete", asks: "complete", overall: "complete" });
    expect(b!.observed.bidLevels).toBe(2);
    expect(b!.observed.askLevels).toBe(2);
    expect(b!.observed.bidQuantity).toBe(3);
    expect(b!.observed.askQuantity).toBe(4);
    expect(close(b!.observed.bidNotional, 99.95 + 2 * 99.9, 1e-14)).toBe(true);
    expect(close(b!.observed.askNotional, 100.05 + 3 * 100.1, 1e-14)).toBe(true);
    expect(close(b!.lowerBound!, 99.9, 1e-15)).toBe(true);
    expect(close(b!.upperBound!, 100.1, 1e-15)).toBe(true);
  });

  it("boundary that is not representable at other scales: mid from (bid+ask)/2, 0.1/2.5/7 bps", () => {
    // midpoint 0.3 (from 0.2999 and 0.3001); 7 bps -> 0.29979 and 0.30021 exactly in decimal.
    const book: RefBook = {
      bids: [["0.2999", "1"], ["0.29979", "2"], ["0.29978", "3"]],
      asks: [["0.3001", "1"], ["0.30021", "2"], ["0.30022", "3"]],
    };
    const [b] = computeDepthBands(toLevels(book.bids), toLevels(book.asks), 0.3, [7]);
    const r = refBand(book, "7");
    expect(decimal(r.lower)).toBe("0.29979");
    expect(b!.observed.bidLevels).toBe(2);
    expect(b!.observed.askLevels).toBe(2);
    expect(b!.coverage.overall).toBe("complete");

    // BTC-like: mid 45390.05, 2.5 bps -> lower 45378.7024875 (decimal); bid at exactly that price counts.
    const book2: RefBook = {
      bids: [["45390", "1"], ["45378.7024875", "2"], ["45378.7024874", "3"]],
      asks: [["45390.1", "1"], ["45401.3975125", "2"], ["45401.3975126", "3"]],
    };
    const r2 = refBand(book2, "2.5");
    expect(decimal(r2.lower)).toBe("45378.7024875");
    expect(decimal(r2.upper)).toBe("45401.3975125");
    const [b2] = computeDepthBands(toLevels(book2.bids), toLevels(book2.asks), 45390.05, [2.5]);
    expect(b2!.observed.bidLevels).toBe(2);
    expect(b2!.observed.askLevels).toBe(2);
    expect(b2!.coverage.overall).toBe("complete");
  });

  it("0.1 bps band at the minimum width with a level exactly on each boundary", () => {
    // mid 10000, 0.1 bps -> 9999.9 and 10000.1
    const bids: L[] = [[9999.95, 1], [9999.9, 1], [9999.89, 1]];
    const asks: L[] = [[10000.05, 1], [10000.1, 1], [10000.11, 1]];
    const [b] = computeDepthBands(bids, asks, 10000, [0.1]);
    expect(b!.observed.bidLevels).toBe(2);
    expect(b!.observed.askLevels).toBe(2);
  });

  it("1000 bps band at the maximum width: 10% either side", () => {
    const bids: L[] = [[95, 1], [90, 1], [89.99, 1]];
    const asks: L[] = [[105, 1], [110, 1], [110.01, 1]];
    const [b] = computeDepthBands(bids, asks, 100, [1000]);
    expect(b!.observed.bidLevels).toBe(2);
    expect(b!.observed.askLevels).toBe(2);
    expect(b!.coverage.overall).toBe("complete");
  });
});

describe("coverage states", () => {
  const bids: L[] = [[99.99, 1], [99.98, 2], [99.97, 3]];
  const asks: L[] = [[100.01, 1], [100.02, 2], [100.03, 3]];

  it("nested bands: each band includes the narrower ones; wider bands become partial when the snapshot ends", () => {
    // mid 100: 1 bps -> [99.99, 100.01]; 2 bps -> [99.98, 100.02]; 3 bps -> [99.97,100.03]; 10 bps beyond everything
    const out = computeDepthBands(bids, asks, 100, [1, 2, 3, 10]);
    expect(out.map((b) => b.observed.bidLevels)).toEqual([1, 2, 3, 3]);
    expect(out.map((b) => b.observed.askLevels)).toEqual([1, 2, 3, 3]);
    expect(out.map((b) => b.observed.bidQuantity)).toEqual([1, 3, 6, 6]);
    expect(out.map((b) => b.coverage.overall)).toEqual(["complete", "complete", "partial", "partial"]);
    expect(out[0]!.quantityImbalance).toBe(0);
    expect(out[2]!.quantityImbalance).toBeNull();
    expect(out[3]!.notionalImbalance).toBeNull();
  });

  it("asymmetric: bids complete, asks partial -> overall partial, imbalances null, observed still reported", () => {
    const b2: L[] = [[99.99, 1], [99.98, 2], [99.9, 3]];
    const a2: L[] = [[100.01, 5], [100.02, 7]];
    const [b] = computeDepthBands(b2, a2, 100, [5]); // [99.95, 100.05]
    expect(b!.coverage).toEqual({ bids: "complete", asks: "partial", overall: "partial" });
    expect(b!.quantityImbalance).toBeNull();
    expect(b!.notionalImbalance).toBeNull();
    expect(b!.observed.bidQuantity).toBe(3);
    expect(b!.observed.askQuantity).toBe(12);
    expect(b!.observed.askLevels).toBe(2);
  });

  it("incomplete snapshot: a side that ends exactly ON the boundary is partial, never complete", () => {
    // the deepest bid sits at the lower bound; nothing beyond it is visible
    const [b] = computeDepthBands([[99.99, 1], [99.95, 1]], [[100.01, 1], [100.06, 1]], 100, [5]);
    expect(b!.coverage.bids).toBe("partial");
    expect(b!.coverage.asks).toBe("complete");
  });

  it("band narrower than the half-spread: observed zeros, complete both sides, imbalances null (0/0)", () => {
    const [b] = computeDepthBands([[99, 1]], [[101, 1]], 100, [5]);
    expect(b!.observed).toEqual({ bidQuantity: 0, askQuantity: 0, bidNotional: 0, askNotional: 0, bidLevels: 0, askLevels: 0 });
    expect(b!.coverage).toEqual({ bids: "complete", asks: "complete", overall: "complete" });
    expect(b!.quantityImbalance).toBeNull();
    expect(b!.notionalImbalance).toBeNull();
  });

  it("invalid midpoints and non-valid books -> every band invalid with zeros and null bounds", () => {
    const valid: [L[], L[]] = [[[99, 1]], [[101, 1]]];
    for (const mid of [null, NaN, 0, -100, Infinity]) {
      const [b] = computeDepthBands(valid[0], valid[1], mid as number | null, [10]);
      expect(b!.coverage, String(mid)).toEqual({ bids: "invalid", asks: "invalid", overall: "invalid" });
      expect(b!.lowerBound).toBeNull();
      expect(b!.upperBound).toBeNull();
      expect(b!.observed.bidQuantity).toBe(0);
      expect(b!.quantityImbalance).toBeNull();
    }
    const books: Record<string, [L[], L[]]> = {
      crossed: [[[101, 1]], [[99, 1]]],
      locked: [[[100, 1]], [[100, 1]]],
      oneSidedBids: [[[99, 1]], []],
      oneSidedAsks: [[], [[101, 1]]],
      empty: [[], []],
      zeroSizeTop: [[[99, 0]], [[101, 1]]],
      unsorted: [[[98, 1], [99, 1]], [[101, 1]]],
      duplicatePrice: [[[99, 1], [99, 2]], [[101, 1]]],
    };
    for (const [name, [b, a]] of Object.entries(books)) {
      const [band] = computeDepthBands(b, a, 100, [10]);
      expect(band!.coverage.overall, name).toBe("invalid");
      expect(band!.observed.bidLevels, name).toBe(0);
    }
  });

  it("invalid band width inside an otherwise valid list: that band alone is invalid", () => {
    const out = computeDepthBands([[99.99, 1], [99, 1]], [[100.01, 1], [101, 1]], 100, [5, 0, 1001]);
    expect(out.map((b) => b.coverage.overall)).toEqual(["complete", "invalid", "invalid"]);
  });

  it("one side only below the boundary: the side with zero levels is 'unknown' only for empty sides (unreachable on valid books)", () => {
    // A valid book always has both sides, so 'unknown' can only come from an empty side, which makes the
    // book one-sided and therefore 'invalid'. Pin that the pure function never reports 'unknown' on a valid book.
    const rand = prng(7);
    for (let i = 0; i < 200; i++) {
      const book = randomBook(rand);
      const out = computeDepthBands(toLevels(book.bids), toLevels(book.asks), num(refMid(book)), [5, 50, 1000]);
      for (const b of out) {
        expect(b.coverage.bids).not.toBe("unknown");
        expect(b.coverage.asks).not.toBe("unknown");
      }
    }
  });
});

describe("cumulative quantity and notional vs an exact BigInt reference", () => {
  it("hand-built book: sums and imbalances", () => {
    const book: RefBook = {
      bids: [["45390", "0.5"], ["45389.9", "1.25"], ["45385", "3"], ["45300", "10"]],
      asks: [["45390.1", "0.1"], ["45391", "0.2"], ["45400", "0.3"], ["45500", "7"]],
    };
    const mid = num(refMid(book)); // 45390.05
    const out = computeDepthBands(toLevels(book.bids), toLevels(book.asks), mid, [1, 5, 10]);
    for (const [i, bps] of ["1", "5", "10"].entries()) {
      const r = refBand(book, bps);
      const b = out[i]!;
      expect(b.observed.bidLevels, bps).toBe(r.bidLevels);
      expect(b.observed.askLevels, bps).toBe(r.askLevels);
      expect(close(b.observed.bidQuantity, num(r.bidQty), 1e-14), bps).toBe(true);
      expect(close(b.observed.askQuantity, num(r.askQty), 1e-14), bps).toBe(true);
      expect(close(b.observed.bidNotional, num(r.bidNotional), 1e-14), bps).toBe(true);
      expect(close(b.observed.askNotional, num(r.askNotional), 1e-14), bps).toBe(true);
      expect(b.coverage.bids).toBe(r.bidCoverage);
      expect(b.coverage.asks).toBe(r.askCoverage);
      const qi = refImbalance(r.bidQty, r.askQty);
      const ni = refImbalance(r.bidNotional, r.askNotional);
      if (b.coverage.overall === "complete") {
        expect(close(b.quantityImbalance!, num(qi!), 1e-12)).toBe(true);
        expect(close(b.notionalImbalance!, num(ni!), 1e-12)).toBe(true);
      }
    }
    // 5 bps: lower 45367.355 -> bids 45390, 45389.9, 45385 (4.75); upper 45412.745 -> asks 0.1+0.2+0.3
    expect(out[1]!.observed.bidQuantity).toBe(4.75);
    expect(close(out[1]!.observed.askQuantity, 0.6, 1e-15)).toBe(true);
  });

  it("property: >= 300 random books x random bands match the exact reference and are monotonic in width", () => {
    const rand = prng(20261215);
    const widths = ["0.1", "0.5", "1", "2.5", "5", "10", "25", "50", "100", "250", "1000"];
    let cases = 0;
    for (let i = 0; i < 400; i++) {
      const book = randomBook(rand, { minLevels: 1, maxLevels: 60 });
      const chosen = widths.filter(() => rand() < 0.5);
      if (chosen.length === 0) chosen.push("10");
      const bands = chosen.map(Number);
      const mid = num(refMid(book));
      const out = computeDepthBands(toLevels(book.bids), toLevels(book.asks), mid, bands);
      let prev: (typeof out)[number] | null = null;
      for (const [j, bps] of chosen.entries()) {
        const r = refBand(book, bps);
        const b = out[j]!;
        const tag = `case ${i} bps ${bps}`;
        expect(b.observed.bidLevels, tag).toBe(r.bidLevels);
        expect(b.observed.askLevels, tag).toBe(r.askLevels);
        // Contract since f745910 (audit M1): sums are exact decimals converted once, so they equal the
        // correctly rounded exact reference (previously: float accumulation within 1e-12 relative).
        expect(b.observed.bidQuantity, tag).toBe(num(r.bidQty));
        expect(b.observed.askQuantity, tag).toBe(num(r.askQty));
        expect(b.observed.bidNotional, tag).toBe(num(r.bidNotional));
        expect(b.observed.askNotional, tag).toBe(num(r.askNotional));
        expect(b.coverage.bids, tag).toBe(r.bidCoverage);
        expect(b.coverage.asks, tag).toBe(r.askCoverage);
        const overall = r.bidCoverage === "complete" && r.askCoverage === "complete" ? "complete" : "partial";
        expect(b.coverage.overall, tag).toBe(overall);
        if (overall === "complete") {
          const qi = refImbalance(r.bidQty, r.askQty);
          const ni = refImbalance(r.bidNotional, r.askNotional);
          // Contract since f745910 (audit M1): band imbalances are computed from the sums as reported
          // (12 significant digits for quantities, 10 for notionals), like the top-level depthImbalance.
          // They equal that exactly, and stay within an absolute 1e-9 of the exact-sum imbalance
          // (previously compared to the exact-sum imbalance at 1e-9 relative, which no longer holds).
          expect(b.quantityImbalance, tag).toBe(
            decimalImbalance(roundSig(b.observed.bidQuantity, SIZE_DIGITS), roundSig(b.observed.askQuantity, SIZE_DIGITS)),
          );
          expect(b.notionalImbalance, tag).toBe(
            decimalImbalance(roundSig(b.observed.bidNotional, NOTIONAL_DIGITS), roundSig(b.observed.askNotional, NOTIONAL_DIGITS)),
          );
          if (qi === null) expect(b.quantityImbalance, tag).toBeNull();
          else expect(close(b.quantityImbalance!, num(qi), 0, 1e-9), tag).toBe(true);
          if (ni === null) expect(b.notionalImbalance, tag).toBeNull();
          else expect(close(b.notionalImbalance!, num(ni), 0, 1e-9), tag).toBe(true);
          if (b.quantityImbalance !== null) expect(Math.abs(b.quantityImbalance)).toBeLessThanOrEqual(1);
          if (b.notionalImbalance !== null) expect(Math.abs(b.notionalImbalance)).toBeLessThanOrEqual(1);
        } else {
          expect(b.quantityImbalance, tag).toBeNull();
          expect(b.notionalImbalance, tag).toBeNull();
        }
        if (prev) {
          // chosen widths are ascending, so cumulative figures are non-decreasing
          expect(b.observed.bidQuantity, tag).toBeGreaterThanOrEqual(prev.observed.bidQuantity);
          expect(b.observed.askQuantity, tag).toBeGreaterThanOrEqual(prev.observed.askQuantity);
          expect(b.observed.bidNotional, tag).toBeGreaterThanOrEqual(prev.observed.bidNotional);
          expect(b.observed.askNotional, tag).toBeGreaterThanOrEqual(prev.observed.askNotional);
          expect(b.observed.bidLevels).toBeGreaterThanOrEqual(prev.observed.bidLevels);
          // once a side is partial, every wider band on that side is partial too
          if (prev.coverage.bids === "partial") expect(b.coverage.bids, tag).toBe("partial");
          if (prev.coverage.asks === "partial") expect(b.coverage.asks, tag).toBe("partial");
          expect(b.lowerBound!).toBeLessThan(prev.lowerBound!);
          expect(b.upperBound!).toBeGreaterThan(prev.upperBound!);
        }
        prev = b;
        cases++;
      }
    }
    expect(cases).toBeGreaterThanOrEqual(1000);
  });
});

// ---------------------------------------------------------------------------
// Through the tool
// ---------------------------------------------------------------------------

describe("bands through get_orderbook", () => {
  beforeEach(() => {
    resetState();
    pinClock();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("Binance BTC fixture: default bands match an exact recomputation from the raw fixture strings", async () => {
    const m = makeMarket();
    installFetch(routeMarket(m));
    const r = await orderbook("binance", { analytics: true });
    expect(r.isError).toBe(false);
    const a = r.data.analytics;
    expect(a.depthBands.map((b: any) => b.bps)).toEqual([5, 10, 25, 50]);
    const book: RefBook = { bids: m.binance.depth.BTCUSDT!.bids, asks: m.binance.depth.BTCUSDT!.asks };
    for (const b of a.depthBands) {
      const ref = refBand(book, String(b.bps));
      expect(b.coverage.bids).toBe(ref.bidCoverage);
      expect(b.coverage.asks).toBe(ref.askCoverage);
      expect(b.observed.bidLevels).toBe(ref.bidLevels);
      expect(b.observed.askLevels).toBe(ref.askLevels);
      expect(b.observed.bidQuantity).toBe(Number(num(ref.bidQty).toPrecision(12)));
      expect(b.observed.askNotional).toBe(Number(num(ref.askNotional).toPrecision(10)));
      expect(b.lowerBound).toBe(Number(num(ref.lower).toPrecision(15)));
      expect(b.upperBound).toBe(Number(num(ref.upper).toPrecision(15)));
      if (ref.bidCoverage === "complete" && ref.askCoverage === "complete") {
        expect(b.coverage.overall).toBe("complete");
        const qi = refImbalance(ref.bidQty, ref.askQty)!;
        expect(b.quantityImbalance).toBe(Number(num(qi).toPrecision(6)));
      } else {
        expect(b.coverage.overall).toBe("partial");
        expect(b.quantityImbalance).toBeNull();
      }
    }
    // 1000 levels x 0.1 tick span ~100 USDT = ~22 bps: 5 and 10 bps complete, 25 and 50 bps partial.
    expect(a.depthBands.map((b: any) => b.coverage.overall)).toEqual(["complete", "complete", "partial", "partial"]);
    // 5 bps: lower 45367.355 -> bids 45390.0 .. 45367.4 = 227 levels (sizes 1..227)
    expect(a.depthBands[0].observed.bidLevels).toBe(227);
    expect(a.depthBands[0].observed.bidQuantity).toBe((227 * 228) / 2);
  });

  it("Hyperliquid fixture (20 levels): default bands are partial, a 1 bps band is complete; snapshotLevels <= 20", async () => {
    const m = makeMarket();
    const { calls } = installFetch(routeMarket(m));
    const r = await orderbook("hyperliquid", { bands_bps: [1, 5, 50] });
    expect(r.isError).toBe(false);
    const a = r.data.analytics;
    expect(a.snapshotLevels).toEqual({ bids: 20, asks: 20 });
    // mid 45387.5: 1 bps -> [45382.96125, 45392.03875]: bids 45387..45383 (5), 45382 beyond
    expect(a.depthBands[0].coverage.overall).toBe("complete");
    expect(a.depthBands[0].observed.bidLevels).toBe(5);
    expect(a.depthBands[0].observed.askLevels).toBe(5); // 45388..45392 <= 45392.03875; 45393 beyond
    expect(a.depthBands[1].coverage).toEqual({ bids: "partial", asks: "partial", overall: "partial" });
    expect(a.depthBands[2].coverage.overall).toBe("partial");
    expect(a.depthBands[2].quantityImbalance).toBeNull();
    expect(a.depthBands[2].observed.bidLevels).toBe(20);
    expect(calls.filter((c) => isBookCall(c)).length).toBe(1);
  });

  it("thin Binance book with fewer than the 1000 requested levels that ends inside the band -> partial, never complete", async () => {
    // only 3 levels per side, all within 50 bps of mid 100
    installFetch(routeBook(fixedBook([["99.99", "1"], ["99.9", "1"], ["99.8", "1"]], [["100.01", "1"], ["100.1", "1"], ["100.2", "1"]])));
    const r = await orderbook("binance", { bands_bps: [5, 50] });
    const [b5, b50] = r.data.analytics.depthBands;
    expect(b5.coverage.overall).toBe("complete");
    expect(b50.coverage).toEqual({ bids: "partial", asks: "partial", overall: "partial" });
    expect(b50.quantityImbalance).toBeNull();
  });

  it("zero-size levels cannot fake coverage: a zero-size level beyond the boundary is dropped, so the side is partial", async () => {
    installFetch(routeBook(fixedBook([["99.99", "1"], ["99", "0"]], [["100.01", "1"], ["101", "0"]])));
    const r = await orderbook("binance", { bands_bps: [5] });
    expect(r.isError).toBe(false);
    expect(r.data.analytics.snapshotLevels).toEqual({ bids: 1, asks: 1 });
    expect(r.data.analytics.depthBands[0].coverage.overall).toBe("partial");
  });

  it("duplicate bands are de-duplicated and output sorted ascending", async () => {
    installFetch(routeMarket(makeMarket()));
    const r = await orderbook("binance", { bands_bps: [50, 5, 50, 10, 5] });
    expect(r.isError).toBe(false);
    expect(r.data.analytics.depthBands.map((b: any) => b.bps)).toEqual([5, 10, 50]);
  });

  it("8 bands at both limits are accepted", async () => {
    installFetch(routeMarket(makeMarket()));
    const r = await orderbook("bybit", { bands_bps: [0.1, 1, 2, 3, 4, 5, 6, 1000] });
    expect(r.isError).toBe(false);
    expect(r.data.analytics.depthBands).toHaveLength(8);
  });

  const badBands: [string, unknown][] = [
    ["zero", [0]],
    ["negative", [-5]],
    ["below minimum 0.05", [0.05]],
    ["above maximum 1000.01", [1000.01]],
    ["NaN", [NaN]],
    ["Infinity", [Infinity]],
    ["string '10'", ["10"]],
    ["null entry", [null]],
    ["9 bands", [1, 2, 3, 4, 5, 6, 7, 8, 9]],
    ["9 bands with duplicates", [5, 5, 5, 5, 5, 5, 5, 5, 5]],
    ["empty array", []],
    ["non-array number", 10],
    ["non-array string", "5,10"],
    ["object", { 0: 5 }],
  ];
  for (const [name, value] of badBands) {
    it(`bands_bps ${name} -> invalid_input with no upstream request`, async () => {
      const { fn } = installFetch(routeMarket(makeMarket()));
      const r = await orderbook("binance", { bands_bps: value });
      expect(r.isError).toBe(true);
      expect(r.data.error.type).toBe("invalid_input");
      expect(r.data.error.message).toMatch(/bands_bps/);
      expect(fn).not.toHaveBeenCalled();
    });
  }

  it("crossed snapshot through the tool: every band invalid, reliable false", async () => {
    installFetch(routeBook(fixedBook([["101", "1"]], [["100", "1"]])));
    const r = await orderbook("bybit", { analytics: true });
    expect(r.isError).toBe(false);
    expect(r.data.integrity.status).toBe("crossed");
    expect(r.data.analytics.reliable).toBe(false);
    for (const b of r.data.analytics.depthBands) {
      expect(b.coverage).toEqual({ bids: "invalid", asks: "invalid", overall: "invalid" });
      expect(b.lowerBound).toBeNull();
    }
  });

  it("reference self-check: the exact reference puts 99.9 inside the 10 bps band of mid 100", () => {
    const r = refBand({ bids: [["99.9", "1"], ["99.89", "1"]], asks: [["100.1", "1"], ["100.11", "1"]] }, "10");
    expect(cmp(qs("99.9"), r.lower)).toBe(0);
    expect(r.bidLevels).toBe(1);
  });
});

// keep bookSide import used for fixture sanity
it("fixture sanity: bookSide produces exact decimal strings", () => {
  expect(bookSide(45390, -0.1, 3)).toEqual([["45390", "1"], ["45389.9", "2"], ["45389.8", "3"]]);
});
