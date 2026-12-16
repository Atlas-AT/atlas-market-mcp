/**
 * Phase B (0.3.0) top of book and microprice: exact cases, degenerate books,
 * a 1000+ case property test against an exact BigInt reference, the same
 * invariants on the ROUNDED tool output, and a precision check of the
 * published deviation digits.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeTopOfBook } from "../src/orderbook/analytics.js";
import { installFetch, resetState } from "./helpers.js";
import { fixedBook, orderbook, pinClock, routeBook, VENUES } from "./obhelpers.js";
import { close, num, prng, randomBook, refTop, sig, toLevels, ulp, type RefBook } from "./analytics-ref.js";

type L = [number, number];

describe("computeTopOfBook: exact cases", () => {
  it("symmetric sizes -> microprice is exactly the midpoint, deviation exactly 0", () => {
    for (const [bp, ap, s] of [[100, 101, 5], [0.1, 0.3, 7], [45390, 45390.1, 1e-8], [1e-8, 2e-8, 1e9], [99999.9, 100000.1, 3]] as const) {
      const t = computeTopOfBook([[bp, s]], [[ap, s]]);
      expect(t.microprice).toBe(t.midprice);
      expect(t.micropriceDeviation).toBe(0);
      expect(t.micropriceDeviationBps).toBe(0);
      expect(t.quantityImbalance).toBe(0);
    }
  });

  it("hand-computed: bid 100 x 3, ask 101 x 1 -> microprice 100.75 (towards the ask)", () => {
    // (101*3 + 100*1)/4 = 403/4 = 100.75; mid 100.5; deviation 0.25; bps 0.25/100.5*1e4
    const t = computeTopOfBook([[100, 3]], [[101, 1]]);
    expect(t.microprice).toBe(100.75);
    expect(t.midprice).toBe(100.5);
    expect(t.micropriceDeviation).toBe(0.25);
    expect(close(t.micropriceDeviationBps!, (0.25 / 100.5) * 1e4, 1e-14)).toBe(true);
    expect(t.quantityImbalance).toBe(0.5);
    expect(t.bestBidQuantity).toBe(3);
    expect(t.bestAskQuantity).toBe(1);
  });

  it("ask-heavy: bid 100 x 1, ask 101 x 3 -> 100.25 (towards the bid)", () => {
    const t = computeTopOfBook([[100, 1]], [[101, 3]]);
    expect(t.microprice).toBe(100.25);
    expect(t.micropriceDeviation).toBe(-0.25);
    expect(t.quantityImbalance).toBe(-0.5);
  });

  it("extreme size ratios 1e-12 vs 1e12 stay inside the spread", () => {
    const a = computeTopOfBook([[100, 1e12]], [[100.01, 1e-12]]);
    expect(a.microprice!).toBeLessThanOrEqual(100.01);
    expect(a.microprice!).toBeGreaterThanOrEqual(100);
    expect(a.micropriceDeviation!).toBeGreaterThan(0);
    const b = computeTopOfBook([[100, 1e-12]], [[100.01, 1e12]]);
    expect(b.microprice!).toBeGreaterThanOrEqual(100);
    expect(b.microprice!).toBeLessThanOrEqual(100.01);
    expect(b.micropriceDeviation!).toBeLessThan(0);
    // huge sizes whose sum would be far beyond any real book: no NaN
    const c = computeTopOfBook([[1e-8, 1e300]], [[2e-8, 1e300]]);
    expect(c.microprice).toBe(c.midprice);
    const d = computeTopOfBook([[1e-8, 1.7e308]], [[2e-8, 1.7e308]]);
    expect(Number.isFinite(d.microprice!)).toBe(true);
  });

  it("locked book -> only midprice (and the observed top sizes)", () => {
    const t = computeTopOfBook([[100, 2]], [[100, 3]]);
    expect(t.midprice).toBe(100);
    expect(t.microprice).toBeNull();
    expect(t.micropriceDeviation).toBeNull();
    expect(t.micropriceDeviationBps).toBeNull();
    expect(t.quantityImbalance).toBeNull();
  });

  it("crossed, one-sided, empty and invalid -> microprice and midprice null", () => {
    const cases: Record<string, [L[], L[]]> = {
      crossed: [[[101, 1]], [[100, 1]]],
      bidsOnly: [[[100, 1]], []],
      asksOnly: [[], [[101, 1]]],
      empty: [[], []],
      nanPrice: [[[NaN, 1]], [[101, 1]]],
      negativePrice: [[[-1, 1]], [[101, 1]]],
      zeroBidSize: [[[100, 0]], [[101, 1]]],
      zeroBothSizes: [[[100, 0]], [[101, 0]]],
      infiniteSize: [[[100, Infinity]], [[101, 1]]],
    };
    for (const [name, [b, a]] of Object.entries(cases)) {
      const t = computeTopOfBook(b, a);
      expect(t.microprice, name).toBeNull();
      expect(t.midprice, name).toBeNull();
      expect(t.micropriceDeviationBps, name).toBeNull();
      expect(t.quantityImbalance, name).toBeNull();
    }
    // non-array inputs must not throw
    expect(computeTopOfBook(null as never, undefined as never).microprice).toBeNull();
  });

  it("zero-size top levels are dropped by validation before analytics (tool): the next level is the top", async () => {
    resetState();
    pinClock();
    try {
      installFetch(routeBook(fixedBook([["100", "0"], ["99", "2"]], [["101", "0"], ["102", "2"]])));
      const r = await orderbook("binance", { analytics: true });
      expect(r.isError).toBe(false);
      expect(r.data.bestBid).toBe(99);
      expect(r.data.bestAsk).toBe(102);
      expect(r.data.analytics.topOfBook.bestBidQuantity).toBe(2);
      expect(r.data.analytics.topOfBook.microprice).toBe(100.5);
      expect(r.data.integrity.warnings.map((w: any) => w.code)).toContain("zero_size_levels_removed");
      // a book whose only levels are zero-size becomes empty, not a 0/0 microprice
      installFetch(routeBook(fixedBook([["100", "0"]], [["101", "0"]])));
      const e = await orderbook("binance", { analytics: true });
      expect(e.data.integrity.status).toBe("empty");
      expect(e.data.analytics.topOfBook.microprice).toBeNull();
      expect(e.data.analytics.topOfBook.midprice).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});

describe("microprice property test (>= 1000 random valid books, exact reference)", () => {
  it("bestBid <= microprice <= bestAsk, |imbalance| <= 1, sign(deviation) == sign(imbalance), values match exact", () => {
    const rand = prng(424242);
    let n = 0;
    for (let i = 0; i < 1500; i++) {
      const book = randomBook(rand, { maxLevels: 3 });
      // a third of the cases get equal or nearly equal top sizes
      if (i % 3 === 0) book.asks[0]![1] = book.bids[0]![1];
      const t = computeTopOfBook(toLevels(book.bids), toLevels(book.asks));
      const r = refTop(book);
      const bp = Number(book.bids[0]![0]);
      const ap = Number(book.asks[0]![0]);
      const tag = `case ${i}: ${JSON.stringify([book.bids[0], book.asks[0]])}`;
      expect(t.microprice, tag).not.toBeNull();
      expect(t.microprice!, tag).toBeGreaterThanOrEqual(bp);
      expect(t.microprice!, tag).toBeLessThanOrEqual(ap);
      expect(Math.abs(t.quantityImbalance!), tag).toBeLessThanOrEqual(1);
      expect(close(t.quantityImbalance!, num(r.imb), 1e-12, 1e-16), tag).toBe(true);
      expect(close(t.midprice!, num(r.mid), 1e-15), tag).toBe(true);
      expect(close(t.microprice!, num(r.micro), 1e-14), tag).toBe(true);
      // deviation: the code subtracts two prices, so its absolute error is bounded by a few ulps of the price
      const tolDev = 4 * ulp(num(r.mid));
      expect(Math.abs(t.micropriceDeviation! - num(r.dev)), tag).toBeLessThanOrEqual(tolDev);
      expect(Math.abs(t.micropriceDeviationBps! - num(r.devBps)), tag).toBeLessThanOrEqual((tolDev / num(r.mid)) * 1e4 * 1.01);
      // sign of deviation equals sign of imbalance (0 only when sizes are equal)
      expect(Math.sign(t.micropriceDeviation!), tag).toBe(Math.sign(num(r.imb)));
      expect(Math.sign(t.quantityImbalance!), tag).toBe(Math.sign(num(r.imb)));
      n++;
    }
    expect(n).toBeGreaterThanOrEqual(1000);
  });

  it("published precision: micropriceDeviationBps at 6 significant digits must equal the exact value at 6 digits (tiny imbalance on a BTC-scale book)", () => {
    // bid 100000 x 10.000001, ask 100000.1 x 10: exact deviation = 0.1 x 0.000001 / (2 x 20.000001)
    // = 2.49999987500000625e-9, bps = 2.4999986e-10. The tool publishes 6 significant digits, so those
    // digits must be right. microprice - midprice cancels catastrophically at this price scale.
    const book: RefBook = { bids: [["100000", "10.000001"]], asks: [["100000.1", "10"]] };
    const t = computeTopOfBook(toLevels(book.bids), toLevels(book.asks));
    const r = refTop(book);
    expect(sig(t.micropriceDeviationBps!, 6)).toBe(sig(num(r.devBps), 6));
    expect(sig(t.micropriceDeviation!, 8)).toBe(sig(num(r.dev), 8));
  });
});

describe("microprice invariants on the ROUNDED tool output", () => {
  beforeEach(() => {
    resetState();
    pinClock();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("300 random books x 3 venues: bestBid <= microprice <= bestAsk, sign agreement, midprice matches top-level mid", async () => {
    const rand = prng(99);
    let book: RefBook = randomBook(rand, { maxLevels: 5 });
    installFetch(routeBook((c) => fixedBook(book.bids, book.asks)(c)));
    for (let i = 0; i < 300; i++) {
      book = randomBook(rand, { maxLevels: 5 });
      if (i % 4 === 0) book.asks[0]![1] = book.bids[0]![1];
      const venue = VENUES[i % 3]!;
      const r = await orderbook(venue, { analytics: true });
      const tag = `case ${i} ${venue} ${JSON.stringify([book.bids[0], book.asks[0]])}`;
      expect(r.isError, tag).toBe(false);
      const t = r.data.analytics.topOfBook;
      expect(r.data.analytics.reliable, tag).toBe(true);
      expect(t.microprice, tag).toBeGreaterThanOrEqual(r.data.bestBid);
      expect(t.microprice, tag).toBeLessThanOrEqual(r.data.bestAsk);
      expect(Math.abs(t.quantityImbalance), tag).toBeLessThanOrEqual(1);
      const ref = refTop(book);
      expect(Math.sign(t.micropriceDeviation), tag).toBe(Math.sign(num(ref.imb)));
      expect(Math.sign(t.micropriceDeviationBps), tag).toBe(Math.sign(num(ref.imb)));
      expect(Math.sign(t.quantityImbalance), tag).toBe(Math.sign(num(ref.imb)));
      expect(t.midprice, tag).toBe(sig(num(ref.mid), 15));
      expect(close(t.microprice, num(ref.micro), 1e-14), tag).toBe(true);
      expect(t.bestBidQuantity, tag).toBe(Number(book.bids[0]![1]));
      expect(t.bestAskQuantity, tag).toBe(Number(book.asks[0]![1]));
      expect(r.raw.content[0]!.text, tag).not.toMatch(/NaN|Infinity/);
    }
  });
});
