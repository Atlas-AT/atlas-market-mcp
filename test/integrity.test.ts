/**
 * Snapshot integrity (valid / locked / crossed / one_sided / empty), the
 * summary figures each status allows, imbalance bounds, NaN/Infinity guards,
 * and a seeded property test over random valid books. Mocked fetch only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MarketError } from "../src/errors.js";
import type { Level } from "../src/exchanges/types.js";
import { assessIntegrity, classifyBook, imbalance, summarizeBook, validateBook, type RawLevel } from "../src/orderbook/book.js";
import { installFetch, resetState } from "./helpers.js";
import { VENUES, decimalString, fixedBook, orderbook, pinClock, prng, routeBook, type Venue } from "./obhelpers.js";

beforeEach(() => {
  resetState();
  pinClock();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const raw = (levels: Array<[unknown, unknown]>): RawLevel[] => levels.map(([price, size]) => ({ price, size }));
const codes = (data: any): string[] => data.integrity.warnings.map((w: any) => w.code);

// ---------------------------------------------------------------------------
describe("classifyBook / assessIntegrity (pure)", () => {
  it.each<[string, Level[], Level[], string]>([
    ["valid", [[100, 1]], [[101, 1]], "valid"],
    ["locked", [[100, 1]], [[100, 1]], "locked"],
    ["crossed", [[101, 1]], [[100, 1]], "crossed"],
    ["bids only", [[100, 1]], [], "one_sided"],
    ["asks only", [], [[100, 1]], "one_sided"],
    ["empty", [], [], "empty"],
    ["unsorted bids", [[99, 1], [100, 1]], [[101, 1]], "invalid"],
    ["duplicate bids", [[100, 1], [100, 1]], [[101, 1]], "invalid"],
    ["zero size", [[100, 0]], [[101, 1]], "invalid"],
    ["NaN price", [[NaN, 1]], [[101, 1]], "invalid"],
    ["Infinity size", [[100, Infinity]], [[101, 1]], "invalid"],
    ["negative price", [[-1, 1]], [[101, 1]], "invalid"],
  ])("%s -> %s", (_label, bids, asks, status) => {
    expect(classifyBook(bids, asks)).toBe(status);
    const integrity = assessIntegrity(bids, asks);
    expect(integrity.status).toBe(status);
    expect(integrity.analyticsValid).toBe(status === "valid");
  });

  it("non-array input is invalid", () => {
    expect(classifyBook(null as any, [])).toBe("invalid");
    expect(classifyBook([], [[1, "1"]] as any)).toBe("invalid");
  });

  it("warning codes per status, plus diagnostics warnings", () => {
    expect(assessIntegrity([[100, 1]], [[101, 1]]).warnings).toEqual([]);
    expect(assessIntegrity([[101, 1]], [[100, 1]]).warnings.map((w) => w.code)).toEqual(["crossed_book"]);
    expect(assessIntegrity([[100, 1]], [[100, 1]]).warnings.map((w) => w.code)).toEqual(["locked_book"]);
    expect(assessIntegrity([[100, 1]], []).warnings.map((w) => w.code)).toEqual(["one_sided_book"]);
    expect(assessIntegrity([], []).warnings.map((w) => w.code)).toEqual(["empty_book"]);
    const d = validateBook(raw([["99", "1"], ["100", "0"], ["100.5", "1"]]), raw([["101", "1"]]), "binance");
    const w = assessIntegrity(d.bids, d.asks, d.diagnostics).warnings;
    expect(w.map((x) => x.code)).toEqual(["zero_size_levels_removed", "levels_reordered"]);
    expect(w[0]!.message).toMatch(/1 bid and 0 ask level/);
    expect(w[1]!.message).toMatch(/bids/);
  });

  it("a bid equal to an ask deeper in the book makes the book locked or crossed, never valid", () => {
    // bids 100, 99 ; asks 99.5, 100 -> best ask 99.5 < best bid 100
    const d = validateBook(raw([["100", "1"], ["99", "1"]]), raw([["99.5", "1"], ["100", "1"]]), "binance");
    expect(classifyBook(d.bids, d.asks)).toBe("crossed");
    // the duplicate ask price 100 is legal (different side), and the book is not silently uncrossed
    expect(d.asks.map((l) => l[0])).toEqual([99.5, 100]);
  });
});

describe("imbalance (pure)", () => {
  it("is (a - b) / (a + b), bounded, null on zero total", () => {
    expect(imbalance(3, 1)).toBe(0.5);
    expect(imbalance(1, 3)).toBe(-0.5);
    expect(imbalance(1, 0)).toBe(1);
    expect(imbalance(0, 1)).toBe(-1);
    expect(imbalance(0, 0)).toBeNull();
  });

  it.each([
    [-1, 1],
    [1, -1],
    [NaN, 1],
    [1, Infinity],
  ])("throws upstream_error for invalid inputs (%d, %d), never clamps", (a, b) => {
    expect(() => imbalance(a, b)).toThrowError(MarketError);
  });

  it("legacy regression: (10 - (-5)) / (10 + (-5)) = 3 can no longer be produced", () => {
    expect(() => imbalance(10, -5)).toThrowError(/finite and non-negative/);
  });

  it("does not lose a valid imbalance when a + b overflows the double range", () => {
    // Both sides are finite and positive; the true imbalance is 0. Returning null here
    // silently drops analytics for a book that is classified analyticsValid.
    expect(imbalance(1e308, 1e308)).toBe(0);
    expect(imbalance(1.5e308, 0.5e308)).toBeCloseTo(0.5, 12);
  });
});

describe("summarizeBook (pure)", () => {
  it("valid", () => {
    const s = summarizeBook([[100, 3]], [[102, 1]], "valid");
    expect(s).toEqual({
      bestBid: 100,
      bestAsk: 102,
      mid: 101,
      spread: 2,
      spreadBps: (2 / 101) * 10_000,
      bidSize: 3,
      askSize: 1,
      bidNotional: 300,
      askNotional: 102,
      depthImbalance: 0.5,
      notionalImbalance: (300 - 102) / 402,
    });
  });

  it("locked: mid = price, spread 0, bps 0, imbalance null", () => {
    const s = summarizeBook([[100, 3]], [[100, 1]], "locked");
    expect(s).toMatchObject({ mid: 100, spread: 0, spreadBps: 0, depthImbalance: null, notionalImbalance: null });
  });

  it("crossed: raw negative spread, mid/bps/imbalance null", () => {
    const s = summarizeBook([[101, 3]], [[100, 1]], "crossed");
    expect(s).toMatchObject({ bestBid: 101, bestAsk: 100, mid: null, spread: -1, spreadBps: null, depthImbalance: null });
  });

  it("one_sided and empty: missing side depths are null, not 0", () => {
    expect(summarizeBook([[100, 3]], [], "one_sided")).toMatchObject({
      mid: null,
      spread: null,
      spreadBps: null,
      bidSize: 3,
      askSize: null,
      bidNotional: 300,
      askNotional: null,
      depthImbalance: null,
    });
    expect(summarizeBook([], [[100, 3]], "one_sided")).toMatchObject({ bidSize: null, askSize: 3, depthImbalance: null });
    expect(summarizeBook([], [], "empty")).toMatchObject({ bidSize: null, askSize: null, bidNotional: null, askNotional: null });
  });

  it("refuses an invalid book and a depth sum that overflows", () => {
    expect(() => summarizeBook([[100, 1]], [[101, 1]], "invalid")).toThrowError(MarketError);
    expect(() => summarizeBook([[1, 1e308], [0.5, 1e308]], [[2, 1]], "valid")).toThrowError(/not a finite number/);
  });
});

// ---------------------------------------------------------------------------
describe("integrity through get_orderbook on every venue", () => {
  async function book(venue: Venue, bids: unknown, asks: unknown, depth = 10) {
    installFetch(routeBook(fixedBook(bids, asks)));
    const r = await orderbook(venue, { depth });
    expect(r.isError, JSON.stringify(r.data)).toBe(false);
    expect(r.raw.content[0]!.text).not.toMatch(/NaN|Infinity/);
    return r.data;
  }

  describe.each(VENUES)("%s", (venue) => {
    it("valid", async () => {
      const d = await book(venue, [["100", "3"], ["99", "1"]], [["101", "2"], ["102", "2"]]);
      expect(d.integrity).toEqual({ status: "valid", analyticsValid: true, warnings: [] });
      expect(d).toMatchObject({ bestBid: 100, bestAsk: 101, mid: 100.5, spread: 1, bidDepth: 4, askDepth: 4, depthImbalance: 0 });
      expect(d.spreadBps).toBeCloseTo((1 / 100.5) * 10_000, 4);
      expect(d.bidDepthUsd).toBe(399);
      expect(d.askDepthUsd).toBe(406);
      expect(d.bidDepthQuote).toBe(d.bidDepthUsd);
      expect(d.askDepthQuote).toBe(d.askDepthUsd);
    });

    it("locked", async () => {
      const d = await book(venue, [["100", "3"]], [["100", "1"]]);
      expect(d.integrity.status).toBe("locked");
      expect(d.integrity.analyticsValid).toBe(false);
      expect(codes(d)).toContain("locked_book");
      expect(d).toMatchObject({ mid: 100, spread: 0, spreadBps: 0, depthImbalance: null });
      expect(d.note ?? "").not.toContain("crossed");
    });

    it("crossed", async () => {
      const d = await book(venue, [["101", "3"]], [["100", "1"]]);
      expect(d.integrity.status).toBe("crossed");
      expect(codes(d)).toContain("crossed_book");
      expect(d).toMatchObject({ bestBid: 101, bestAsk: 100, spread: -1, mid: null, spreadBps: null, depthImbalance: null });
      expect(d.note).toContain("book is crossed (best bid above best ask); the snapshot may be inconsistent");
    });

    it("one-sided: bids only", async () => {
      const d = await book(venue, [["100", "3"]], []);
      expect(d.integrity.status).toBe("one_sided");
      expect(codes(d)).toContain("one_sided_book");
      expect(d).toMatchObject({
        bestBid: 100,
        bestAsk: null,
        mid: null,
        spread: null,
        spreadBps: null,
        depthImbalance: null,
        bidDepth: 3,
        askDepth: null,
        bidDepthUsd: 300,
        askDepthUsd: null,
        bidDepthQuote: 300,
        askDepthQuote: null,
      });
    });

    it("one-sided: asks only", async () => {
      const d = await book(venue, [], [["100", "3"]]);
      expect(d.integrity.status).toBe("one_sided");
      expect(d).toMatchObject({ bidDepth: null, bidDepthUsd: null, bidDepthQuote: null, askDepth: 3, depthImbalance: null });
    });

    it("one-sided because every level on one side had size 0", async () => {
      const d = await book(venue, [["100", "0"], ["99", "0"]], [["101", "1"]]);
      expect(d.integrity.status).toBe("one_sided");
      expect(codes(d)).toEqual(["one_sided_book", "zero_size_levels_removed"]);
      expect(d.levelsReturned).toEqual({ bids: 0, asks: 1 });
      expect(d.depthImbalance).toBeNull();
    });

    it("empty", async () => {
      const d = await book(venue, [], []);
      expect(d.integrity).toMatchObject({ status: "empty", analyticsValid: false });
      expect(d).toMatchObject({
        bestBid: null,
        bestAsk: null,
        mid: null,
        spread: null,
        spreadBps: null,
        bidDepth: null,
        askDepth: null,
        bidDepthUsd: null,
        askDepthUsd: null,
        bidDepthQuote: null,
        askDepthQuote: null,
        depthImbalance: null,
      });
    });

    it("zero-size levels are dropped before best bid/ask, depth and imbalance", async () => {
      const d = await book(venue, [["100.5", "0"], ["100", "3"]], [["100.7", "0"], ["101", "1"], ["102", "0"]]);
      expect(d.bestBid).toBe(100);
      expect(d.bestAsk).toBe(101);
      expect(d.bidDepth).toBe(3);
      expect(d.askDepth).toBe(1);
      expect(d.depthImbalance).toBe(0.5);
      expect(d.levelsReturned).toEqual({ bids: 1, asks: 1 });
      expect(d.bids).toEqual([{ price: 100, size: 3 }]);
      expect(codes(d)).toEqual(["zero_size_levels_removed"]);
      expect(d.integrity.status).toBe("valid");
    });

    it("unsorted levels are re-sorted and flagged; best prices come from the sorted book", async () => {
      const d = await book(venue, [["98", "1"], ["100", "1"], ["99", "1"]], [["103", "1"], ["101", "1"], ["102", "1"]], 2);
      expect(d.bids.map((b: any) => b.price)).toEqual([100, 99]);
      expect(d.asks.map((a: any) => a.price)).toEqual([101, 102]);
      expect(codes(d)).toEqual(["levels_reordered"]);
    });

    it("a crossed level hidden below an unsorted best ask is found (classification uses the sorted book)", async () => {
      const d = await book(venue, [["100", "1"]], [["105", "1"], ["99", "1"]]);
      expect(d.integrity.status).toBe("crossed");
      expect(d.bestAsk).toBe(99);
    });

    it("integrity is judged on the whole snapshot, figures on the returned top-N", async () => {
      // depth 1: the summary only sees one level each side but the book itself is valid
      const d = await book(venue, [["100", "1"], ["99", "9"]], [["101", "1"], ["102", "9"]], 1);
      expect(d.bidDepth).toBe(1);
      expect(d.askDepth).toBe(1);
      expect(d.depthImbalance).toBe(0);
    });

    it("extremely small prices and 1e15 quantities stay finite and exact to the rounding used", async () => {
      const d = await book(venue, [["0.00000001", "1000000000000000"]], [["0.00000002", "1000000000000000"]]);
      expect(d.bestBid).toBe(1e-8);
      expect(d.bestAsk).toBe(2e-8);
      expect(d.mid).toBe(1.5e-8);
      expect(d.spread).toBe(1e-8);
      expect(d.bidDepth).toBe(1e15);
      expect(d.bidDepthUsd).toBe(1e7);
      expect(d.askDepthUsd).toBe(2e7);
      expect(d.depthImbalance).toBe(0);
      // spreadBps is rounded to 6 significant digits
      expect(d.spreadBps).toBe(6666.67);
    });

    it("precision-sensitive sizes sum to the rounded decimal (0.1 + 0.2 -> 0.3), spread of a 0.1 tick is exact", async () => {
      const d = await book(venue, [["45390.1", "0.1"], ["45390", "0.2"]], [["45390.2", "0.3"]]);
      expect(d.bidDepth).toBe(0.3);
      expect(d.askDepth).toBe(0.3);
      expect(d.bidDepthUsd).toBe(round10(45390.1 * 0.1 + 45390 * 0.2));
      expect(d.spread).toBe(0.1);
    });

    it("equal reported depths give an imbalance of exactly 0 (no float noise like 9.25e-17)", async () => {
      // bids 0.1 + 0.2 (= 0.30000000000000004 in binary) vs ask 0.3: both depths are reported as 0.3,
      // so the reported imbalance must be 0, not a 6-significant-digit rendering of float noise.
      const d = await book(venue, [["45390.1", "0.1"], ["45390", "0.2"]], [["45390.2", "0.3"]]);
      expect(d.bidDepth).toBe(d.askDepth);
      expect(d.depthImbalance).toBe(0);
    });
  });

  it("1000 levels per side on Binance (limit=1000 path via a capped depth) are validated without error", async () => {
    const bids = Array.from({ length: 1000 }, (_, i) => [String(10000 - i), "1"]);
    const asks = Array.from({ length: 1000 }, (_, i) => [String(10001 + i), "1"]);
    installFetch(routeBook(fixedBook(bids, asks)));
    const r = await orderbook("binance", { depth: 50 });
    expect(r.isError).toBe(false);
    expect(r.data.levelsReturned).toEqual({ bids: 50, asks: 50 });
    expect(r.data.depthImbalance).toBe(0);
  });

  it("a 1000-level book with one malformed level deep in the book is rejected as a whole", async () => {
    const bids = Array.from({ length: 1000 }, (_, i) => [String(10000 - i), "1"]);
    bids[999] = ["9001", "-1"];
    installFetch(routeBook(fixedBook(bids, [["10001", "1"]])));
    const r = await orderbook("binance", { depth: 5 });
    expect(r.isError).toBe(true);
    expect(r.data.error.message).toMatch(/bids\[999\] has an invalid size/);
  });

  it("final guard: huge-but-finite depths whose sum overflows give upstream_error, not Infinity/null", async () => {
    installFetch(routeBook(fixedBook([[1e-10, 1e308], [0.5e-10, 1e308]], [[1, 1]])));
    const r = await orderbook("bybit");
    expect(r.isError).toBe(true);
    expect(r.data.error.type).toBe("upstream_error");
    expect(r.raw.content[0]!.text).not.toMatch(/Infinity|NaN/);
  });

  it("valid book whose total size overflows the double range still reports its imbalance", async () => {
    // bid 1e308, ask 1e308 (both finite, notionals finite): the book is valid and analyticsValid,
    // so depthImbalance must be a number in [-1, 1] (here 0), not null.
    installFetch(routeBook(fixedBook([[1e-300, 1e308]], [[2e-300, 1e308]])));
    const r = await orderbook("binance");
    expect(r.isError).toBe(false);
    expect(r.data.integrity.analyticsValid).toBe(true);
    expect(r.data.depthImbalance).toBe(0);
  });
});

function round10(v: number): number {
  return Number(v.toPrecision(10));
}

// ---------------------------------------------------------------------------
describe("property: random valid books (seeded)", () => {
  function randomBook(rand: () => number) {
    const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
    const priceDecimals = int(0, 12);
    const sizeDecimals = int(0, 8);
    // best bid in integer price units across many magnitudes: 1 .. ~1e9 units
    const bestBidUnits = BigInt(int(1, 9)) * 10n ** BigInt(int(0, 8)) + BigInt(int(0, 999));
    const spreadUnits = BigInt(int(1, 50));
    const nb = int(1, 30);
    const na = int(1, 30);
    const sizeStr = () => {
      // sizes from 10^-sizeDecimals up to ~1e15 units
      const mag = int(0, 15);
      const units = BigInt(int(1, 999)) * 10n ** BigInt(mag);
      return decimalString(units, sizeDecimals);
    };
    const asNumberSometimes = (s: string) => (rand() < 0.25 ? Number(s) : s);
    const bids: unknown[] = [];
    let p = bestBidUnits;
    for (let i = 0; i < nb && p > 0n; i++) {
      bids.push([asNumberSometimes(decimalString(p, priceDecimals)), asNumberSometimes(sizeStr())]);
      p -= BigInt(int(1, 20));
    }
    const asks: unknown[] = [];
    let q = bestBidUnits + spreadUnits;
    for (let i = 0; i < na; i++) {
      asks.push([asNumberSometimes(decimalString(q, priceDecimals)), asNumberSometimes(sizeStr())]);
      q += BigInt(int(1, 20));
    }
    // occasionally shuffle a side
    if (rand() < 0.2) bids.reverse();
    return { bids, asks };
  }

  it("pure pipeline: 2000 random valid books -> imbalance in [-1, 1], never NaN, valid status", () => {
    const rand = prng(0xa71a5);
    for (let n = 0; n < 2000; n++) {
      const { bids, asks } = randomBook(rand);
      const toRaw = (side: unknown[]) => side.map((l) => ({ price: (l as unknown[])[0], size: (l as unknown[])[1] }));
      let v;
      try {
        v = validateBook(toRaw(bids), toRaw(asks), "binance");
      } catch (e) {
        // Two decimal strings can collapse to the same double only if they differ below double precision;
        // that is a legitimate duplicate rejection, not a failure of the property.
        expect((e as Error).message).toMatch(/more than once|notional/);
        continue;
      }
      const integrity = assessIntegrity(v.bids, v.asks, v.diagnostics);
      expect(integrity.status, `case ${n}`).toBe("valid");
      const s = summarizeBook(v.bids, v.asks, integrity.status);
      for (const [k, val] of Object.entries(s)) {
        expect(typeof val, `case ${n} ${k}`).toBe("number");
        expect(Number.isFinite(val as number), `case ${n} ${k}`).toBe(true);
      }
      expect(s.depthImbalance!).toBeGreaterThanOrEqual(-1);
      expect(s.depthImbalance!).toBeLessThanOrEqual(1);
      expect(s.notionalImbalance!).toBeGreaterThanOrEqual(-1);
      expect(s.notionalImbalance!).toBeLessThanOrEqual(1);
      const bidSize = v.bids.reduce((a, l) => a + l[1], 0);
      const askSize = v.asks.reduce((a, l) => a + l[1], 0);
      // Round 2 (B2 spec): the imbalance is taken from the depths rounded to 12 significant digits as reported,
      // so it is reproducible from bidDepth/askDepth; against the unrounded float sums it may differ by ~1e-12.
      const rb = Number(bidSize.toPrecision(12));
      const ra = Number(askSize.toPrecision(12));
      expect(Math.abs(s.depthImbalance! - (rb - ra) / (rb + ra)), `case ${n}`).toBeLessThanOrEqual(4 * Number.EPSILON);
      expect(Math.abs(s.depthImbalance! - (bidSize - askSize) / (bidSize + askSize)), `case ${n}`).toBeLessThanOrEqual(1e-11);
      expect(s.spread!).toBeGreaterThan(0);
    }
  });

  it("tool pipeline: 600 random valid books across all venues -> serialized output is finite and complete", async () => {
    const rand = prng(20261215);
    const required = ["bestBid", "bestAsk", "mid", "spread", "spreadBps", "bidDepth", "askDepth", "bidDepthUsd", "askDepthUsd", "bidDepthQuote", "askDepthQuote", "depthImbalance"];
    let checked = 0;
    for (let n = 0; n < 600; n++) {
      const venue = VENUES[n % 3]!;
      const { bids, asks } = randomBook(rand);
      resetState();
      installFetch(routeBook(fixedBook(bids, asks)));
      const depth = 1 + Math.floor(rand() * 50);
      const r = await orderbook(venue, { depth });
      vi.unstubAllGlobals();
      const text = r.raw.content[0]!.text;
      expect(text).not.toMatch(/NaN|Infinity/);
      if (r.isError) {
        expect(r.data.error.message, `case ${n}`).toMatch(/more than once|notional/);
        continue;
      }
      checked++;
      expect(r.data.integrity.status, `case ${n}`).toBe("valid");
      for (const k of required) {
        expect(typeof r.data[k], `case ${n} ${venue} ${k}=${r.data[k]}`).toBe("number");
      }
      expect(r.data.depthImbalance).toBeGreaterThanOrEqual(-1);
      expect(r.data.depthImbalance).toBeLessThanOrEqual(1);
      expect(r.data.spread).toBeGreaterThan(0);
      expect(r.data.spreadBps).toBeGreaterThan(0);
      // bidDepthQuote equals sum(price * size) over the returned levels (to the 10 significant digits used)
      const q = r.data.bids.reduce((a: number, l: any) => a + l.price * l.size, 0);
      expect(r.data.bidDepthQuote).toBe(Number(q.toPrecision(10)));
    }
    expect(checked).toBeGreaterThan(500);
  });
});
