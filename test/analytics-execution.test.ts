/**
 * Phase B (0.3.0) hypothetical execution estimates: hand-computed walks,
 * units, slippage, invalid input, precision, snapshot suppression, batches,
 * and seeded property tests against an exact BigInt book walk.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_ESTIMATES,
  MAX_ESTIMATE_AMOUNT,
  analyzeLiquidity,
  estimateExecution,
  slippageBps,
  type ExecutionRequest,
} from "../src/orderbook/analytics.js";
import { installFetch, makeMarket, resetState, routeMarket } from "./helpers.js";
import { NOW, fixedBook, isBookCall, orderbook, pinClock, routeBook, VENUES } from "./obhelpers.js";
import {
  close,
  decimal,
  mul,
  num,
  prng,
  q,
  qs,
  randomBook,
  refExec,
  refMid,
  refSlippage,
  sig,
  toLevels,
  add,
  type Q,
  type RefBook,
} from "./analytics-ref.js";

/** The shortest round-trip decimal of a double as a plain (non-exponent) string, computed with BigInt only. */
function plainDecimal(x: number): string {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/.exec(String(x));
  if (!m) throw new Error(`not a number string: ${x}`);
  const frac = m[3] ?? "";
  const exp = Number(m[4] ?? "0") - frac.length;
  const n = BigInt(m[2]! + frac);
  return (m[1] === "-" ? "-" : "") + decimal(exp >= 0 ? q(n * 10n ** BigInt(exp)) : q(n, 10n ** BigInt(-exp)), 400);
}

type L = [number, number];
const BIDS: L[] = [[100, 1], [99, 2], [98, 3]];
const ASKS: L[] = [[101, 1], [102, 2], [103, 3]];
const MID = 100.5;
const est = (req: ExecutionRequest, bids: L[] = BIDS, asks: L[] = ASKS, midprice: number | null = MID) =>
  estimateExecution(bids, asks, req, { midprice });

describe("hand-computed walks", () => {
  it("buy base, single level, partial consumption: 0.4 @ 101", () => {
    const e = est({ side: "buy", amount: 0.4, amountUnit: "base" });
    expect(e).toMatchObject({ status: "complete", reason: null, filledQuantity: 0.4, unfilledAmount: 0, fillPct: 100 });
    expect(e.vwap).toBe(101);
    expect(e.bestPrice).toBe(101);
    expect(e.worstPrice).toBe(101);
    expect(e.levelsConsumed).toBe(1);
    expect(close(e.filledQuoteNotional, 40.4, 1e-15)).toBe(true);
    expect(e.slippageVsBestBps).toBe(0);
    // (101 - 100.5)/100.5 x 1e4
    expect(close(e.slippageVsMidBps!, (0.5 / 100.5) * 1e4, 1e-14)).toBe(true);
  });

  it("buy base, multi-level with partial final level: 2.5 -> 1@101 + 1.5@102", () => {
    const e = est({ side: "buy", amount: 2.5, amountUnit: "base" });
    // notional 101 + 153 = 254; vwap 101.6
    expect(e.status).toBe("complete");
    expect(e.filledQuantity).toBe(2.5);
    expect(e.filledQuoteNotional).toBe(254);
    expect(e.vwap).toBe(101.6);
    expect(e.levelsConsumed).toBe(2);
    expect(e.worstPrice).toBe(102);
    expect(close(e.slippageVsBestBps!, (0.6 / 101) * 1e4, 1e-13)).toBe(true);
    expect(close(e.slippageVsMidBps!, (1.1 / 100.5) * 1e4, 1e-13)).toBe(true);
  });

  it("sell base, multi-level: 2.5 -> 1@100 + 1.5@99, slippage positive (adverse)", () => {
    const e = est({ side: "sell", amount: 2.5, amountUnit: "base" });
    // notional 100 + 148.5 = 248.5; vwap 99.4
    expect(e.status).toBe("complete");
    expect(e.filledQuoteNotional).toBe(248.5);
    expect(e.vwap).toBe(99.4);
    expect(e.bestPrice).toBe(100);
    expect(e.worstPrice).toBe(99);
    // sell: (ref - vwap)/ref
    expect(close(e.slippageVsBestBps!, (0.6 / 100) * 1e4, 1e-13)).toBe(true);
    expect(close(e.slippageVsMidBps!, (1.1 / 100.5) * 1e4, 1e-13)).toBe(true);
    expect(e.slippageVsBestBps!).toBeGreaterThan(0);
  });

  it("buy quote: spend 305 -> 101 on level 1 + 204 on level 2 (2 units) -> qty 3, vwap 101.666...", () => {
    const e = est({ side: "buy", amount: 305, amountUnit: "quote" });
    expect(e.status).toBe("complete");
    expect(e.filledQuoteNotional).toBe(305);
    expect(e.filledQuantity).toBe(3);
    expect(e.levelsConsumed).toBe(2);
    expect(close(e.vwap!, 305 / 3, 1e-15)).toBe(true);
  });

  it("sell quote: raise 150 proceeds -> 100 from level 1, 50 from level 2 (50/99 units)", () => {
    const e = est({ side: "sell", amount: 150, amountUnit: "quote" });
    expect(e.status).toBe("complete");
    expect(e.filledQuoteNotional).toBe(150);
    expect(close(e.filledQuantity, 1 + 50 / 99, 1e-15)).toBe(true);
    expect(close(e.vwap!, 150 / (1 + 50 / 99), 1e-14)).toBe(true);
    expect(e.unfilledAmount).toBe(0);
  });

  it("insufficient visible depth: partial, unfilled > 0, fillPct < 100, vwap over the filled part only", () => {
    const e = est({ side: "buy", amount: 10, amountUnit: "base" });
    // all 6 units: notional 101 + 204 + 309 = 614
    expect(e.status).toBe("partial");
    expect(e.reason).toBe("insufficient_visible_depth");
    expect(e.filledQuantity).toBe(6);
    expect(e.filledQuoteNotional).toBe(614);
    expect(e.unfilledAmount).toBe(4);
    expect(e.fillPct).toBe(60);
    expect(close(e.vwap!, 614 / 6, 1e-15)).toBe(true);
    expect(e.levelsConsumed).toBe(3);
    expect(e.worstPrice).toBe(103);
    const s = est({ side: "sell", amount: 1000, amountUnit: "quote" });
    // bids notional 100 + 198 + 294 = 592
    expect(s.status).toBe("partial");
    expect(s.filledQuoteNotional).toBe(592);
    expect(s.unfilledAmount).toBe(408);
    expect(close(s.fillPct, 59.2, 1e-14)).toBe(true);
  });

  it("very large order (1e15 base and quote) against a small book -> partial, finite figures", () => {
    for (const unit of ["base", "quote"] as const) {
      for (const side of ["buy", "sell"] as const) {
        const e = est({ side, amount: MAX_ESTIMATE_AMOUNT, amountUnit: unit });
        expect(e.status).toBe("partial");
        expect(e.unfilledAmount).toBeGreaterThan(0);
        expect(e.fillPct).toBeGreaterThan(0);
        expect(e.fillPct).toBeLessThan(100);
        for (const v of Object.values(e)) if (typeof v === "number") expect(Number.isFinite(v)).toBe(true);
      }
    }
  });

  it("slippageBps: direction-adjusted and null for unusable references", () => {
    expect(slippageBps("buy", 101, 100)).toBeCloseTo(100, 10);
    expect(slippageBps("sell", 99, 100)).toBeCloseTo(100, 10);
    expect(slippageBps("buy", 99, 100)).toBeCloseTo(-100, 10); // favourable vs reference
    expect(slippageBps("sell", 101, 100)).toBeCloseTo(-100, 10);
    for (const ref of [0, -1, NaN, Infinity]) expect(slippageBps("buy", 1, ref)).toBeNull();
    expect(slippageBps("buy", NaN, 1)).toBeNull();
  });

  it("midprice null -> slippageVsMidBps null, slippageVsBestBps still computed", () => {
    const e = est({ side: "buy", amount: 2, amountUnit: "base" }, BIDS, ASKS, null);
    expect(e.slippageVsMidBps).toBeNull();
    expect(e.slippageVsBestBps).not.toBeNull();
  });
});

describe("invalid amounts, sides and units (pure)", () => {
  const bad: [string, unknown, unknown, unknown][] = [
    ["zero", "buy", 0, "base"],
    ["negative", "sell", -1, "quote"],
    ["-0", "buy", -0, "base"],
    ["NaN", "buy", NaN, "base"],
    ["Infinity", "buy", Infinity, "quote"],
    ["-Infinity", "sell", -Infinity, "base"],
    ["> 1e15", "buy", 1e15 * (1 + Number.EPSILON), "base"],
    ["string amount", "buy", "5", "base"],
    ["bad side", "hold", 1, "base"],
    ["bad unit", "buy", 1, "usd"],
  ];
  for (const [name, side, amount, unit] of bad) {
    it(`${name} -> invalid / invalid_amount, nothing filled`, () => {
      const e = estimateExecution(BIDS, ASKS, { side, amount, amountUnit: unit } as never, { midprice: MID });
      expect(e.status).toBe("invalid");
      expect(e.reason).toBe("invalid_amount");
      expect(e.filledQuantity).toBe(0);
      expect(e.fillPct).toBe(0);
      expect(e.vwap).toBeNull();
      expect(Number.isFinite(e.requestedAmount)).toBe(true);
    });
  }
  it("exactly 1e15 is accepted", () => {
    expect(est({ side: "buy", amount: 1e15, amountUnit: "base" }).status).toBe("partial");
  });
});

describe("precision-sensitive books", () => {
  it("0.1 + 0.2 vs a base order of 0.3 -> complete, filledQuantity exactly 0.3, unfilled 0", () => {
    const e = est({ side: "buy", amount: 0.3, amountUnit: "base" }, BIDS, [[101, 0.1], [102, 0.2], [103, 5]]);
    expect(e.status).toBe("complete");
    expect(e.filledQuantity).toBe(0.3);
    expect(e.unfilledAmount).toBe(0);
    expect(e.fillPct).toBe(100);
    expect(e.levelsConsumed).toBe(2);
    expect(e.worstPrice).toBe(102);
  });

  it("1e-8 scale prices and 1e9 sizes: exact against the reference", () => {
    const book: RefBook = {
      bids: [["0.00000012", "1000000000"], ["0.00000011", "2500000000"]],
      asks: [["0.00000013", "1500000000"], ["0.00000014", "3000000000"]],
    };
    for (const [side, amount, unit] of [["buy", "2000000000", "base"], ["sell", "400", "quote"], ["buy", "500", "quote"]] as const) {
      const e = estimateExecution(toLevels(book.bids), toLevels(book.asks), { side, amount: Number(amount), amountUnit: unit }, { midprice: num(refMid(book)) });
      const r = refExec(book, side, amount, unit);
      expect(e.status).toBe(r.complete ? "complete" : "partial");
      expect(close(e.filledQuantity, num(r.filledQty), 1e-12)).toBe(true);
      expect(close(e.filledQuoteNotional, num(r.filledNotional), 1e-12)).toBe(true);
      expect(close(e.vwap!, num(r.vwap!), 1e-12)).toBe(true);
      expect(e.levelsConsumed).toBe(r.levelsConsumed);
    }
  });

  // --- the following pin exact-decimal semantics: an order equal to the visible depth is fully fillable ---

  it("base order of 0.8 against levels 0.7 and 0.1 (exactly the visible depth) must be complete, not partial", () => {
    // 0.7 + 0.1 === 0.7999999999999999 in binary floating point
    const e = est({ side: "buy", amount: 0.8, amountUnit: "base" }, BIDS, [[101, 0.7], [102, 0.1]]);
    expect(e.status).toBe("complete");
    expect(e.reason).toBeNull();
    expect(e.unfilledAmount).toBe(0);
    expect(e.fillPct).toBe(100);
  });

  it("quote order spending exactly the visible notional (100.1 x 3 = 300.3) must be complete", () => {
    // 100.1 * 3 === 300.29999999999995
    const e = est({ side: "buy", amount: 300.3, amountUnit: "quote" }, BIDS, [[100.1, 3]], 100.05);
    expect(e.status).toBe("complete");
    expect(e.unfilledAmount).toBe(0);
  });

  it("order that exactly exhausts levels 1-2 must not touch level 3 (levelsConsumed 2, worstPrice of level 2)", () => {
    const e = est({ side: "buy", amount: 0.8, amountUnit: "base" }, BIDS, [[101, 0.7], [102, 0.1], [110, 5]]);
    expect(e.status).toBe("complete");
    expect(e.levelsConsumed).toBe(2);
    expect(e.worstPrice).toBe(102);
    const qe = est({ side: "buy", amount: 300.3, amountUnit: "quote" }, BIDS, [[100.1, 3], [100.2, 5]], 100.05);
    expect(qe.levelsConsumed).toBe(1);
    expect(qe.worstPrice).toBe(100.1);
    expect(qe.filledQuantity).toBeLessThanOrEqual(3);
  });
});

describe("snapshot suppression (pure)", () => {
  const books: Record<string, [L[], L[]]> = {
    crossed: [[[102, 1]], [[101, 1]]],
    locked: [[[101, 1]], [[101, 1]]],
    oneSidedBids: [[[100, 1]], []],
    oneSidedAsks: [[], [[101, 1]]],
    empty: [[], []],
  };
  for (const [name, [b, a]] of Object.entries(books)) {
    it(`${name} -> unavailable / snapshot_not_valid, zero fill, both sides`, () => {
      for (const side of ["buy", "sell"] as const) {
        const e = estimateExecution(b, a, { side, amount: 1, amountUnit: "base" }, { midprice: 100 });
        expect(e.status).toBe("unavailable");
        expect(e.reason).toBe("snapshot_not_valid");
        expect(e.filledQuantity).toBe(0);
        expect(e.filledQuoteNotional).toBe(0);
        expect(e.unfilledAmount).toBe(1);
        expect(e.vwap).toBeNull();
        expect(e.levelsConsumed).toBe(0);
      }
    });
  }
  it("blocked: snapshot_stale and snapshot_not_valid pass through on a valid book", () => {
    for (const blocked of ["snapshot_stale", "snapshot_not_valid"] as const) {
      const e = estimateExecution(BIDS, ASKS, { side: "buy", amount: 1, amountUnit: "base" }, { midprice: MID, blocked });
      expect(e.status).toBe("unavailable");
      expect(e.reason).toBe(blocked);
      expect(e.filledQuantity).toBe(0);
    }
  });
  it("analyzeLiquidity: integrityStatus not valid blocks estimates; stale blocks with snapshot_stale; >10 estimates truncated", () => {
    const reqs: ExecutionRequest[] = Array.from({ length: 12 }, () => ({ side: "buy", amount: 1, amountUnit: "base" }));
    const a = analyzeLiquidity(BIDS, ASKS, { estimates: reqs, stale: true });
    expect(a.executionEstimates).toHaveLength(MAX_ESTIMATES);
    expect(a.executionEstimates.every((e) => e.reason === "snapshot_stale")).toBe(true);
    const c = analyzeLiquidity([[102, 1]], [[101, 1]], { estimates: reqs.slice(0, 1) });
    expect(c.executionEstimates[0]!.reason).toBe("snapshot_not_valid");
    expect(c.depthBands.every((b) => b.coverage.overall === "invalid")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Property tests
// ---------------------------------------------------------------------------

function randomAmount(rand: () => number, book: RefBook, side: "buy" | "sell", unit: "base" | "quote"): string {
  const levels = side === "buy" ? book.asks : book.bids;
  let total: Q = q(0n);
  for (const [p, s] of levels) total = add(total, unit === "base" ? qs(s) : mul(qs(p), qs(s)));
  const r = rand();
  // fraction of the visible total: tiny, inside, around, far beyond
  const frac = r < 0.15 ? rand() * 0.01 : r < 0.75 ? rand() : r < 0.9 ? 0.9 + rand() * 0.2 : 1 + rand() * 1000;
  const x = Math.min(num(total) * frac, 1e15);
  const v = x > 0 ? Number(x.toPrecision(9)) : 1;
  // plain decimal string of the double
  return decimal(qs(v.toFixed(Math.max(0, Math.min(20, 9 - Math.floor(Math.log10(v)))))));
}

describe("execution property invariants (seeded, >= 1000 cases)", () => {
  it("random books x random requests across magnitudes, both units and sides", () => {
    const rand = prng(31337);
    let n = 0;
    for (let i = 0; i < 1200; i++) {
      const book = randomBook(rand, { maxLevels: 30 });
      const bids = toLevels(book.bids);
      const asks = toLevels(book.asks);
      const mid = num(refMid(book));
      const side = rand() < 0.5 ? "buy" : "sell";
      const unit = rand() < 0.5 ? "base" : "quote";
      const amountStr = randomAmount(rand, book, side, unit);
      const amount = Number(amountStr);
      if (!(amount > 0)) continue;
      const e = estimateExecution(bids, asks, { side, amount, amountUnit: unit }, { midprice: mid });
      const r = refExec(book, side, amountStr, unit);
      const tag = `case ${i} ${side} ${amountStr} ${unit}`;
      const levels = side === "buy" ? asks : bids;
      const sideQty = levels.reduce((s, l) => s + l[1], 0);
      const sideNotional = levels.reduce((s, l) => s + l[0] * l[1], 0);
      const bestPx = levels[0]![0];

      expect(["complete", "partial"], tag).toContain(e.status);
      // filled never exceeds requested
      const filledInUnit = unit === "base" ? e.filledQuantity : e.filledQuoteNotional;
      expect(filledInUnit, tag).toBeLessThanOrEqual(amount * (1 + 1e-9));
      expect(e.fillPct, tag).toBeGreaterThanOrEqual(0);
      expect(e.fillPct, tag).toBeLessThanOrEqual(100);
      if (e.status === "complete") {
        expect(e.unfilledAmount, tag).toBe(0);
        expect(e.fillPct, tag).toBe(100);
        expect(e.reason, tag).toBeNull();
      } else {
        expect(e.unfilledAmount, tag).toBeGreaterThan(0);
        expect(e.fillPct, tag).toBeLessThan(100);
        expect(e.reason, tag).toBe("insufficient_visible_depth");
      }
      // vwap bounds
      if (side === "buy") {
        expect(e.vwap!, tag).toBeGreaterThanOrEqual(bestPx);
        expect(e.vwap!, tag).toBeLessThanOrEqual(e.worstPrice!);
      } else {
        expect(e.vwap!, tag).toBeLessThanOrEqual(bestPx);
        expect(e.vwap!, tag).toBeGreaterThanOrEqual(e.worstPrice!);
      }
      expect(e.bestPrice, tag).toBe(bestPx);
      expect(e.filledQuantity, tag).toBeLessThanOrEqual(sideQty * (1 + 1e-9));
      expect(e.filledQuoteNotional, tag).toBeLessThanOrEqual(sideNotional * (1 + 1e-9));
      expect(e.slippageVsBestBps!, tag).toBeGreaterThanOrEqual(0);
      // independent recomputation (exact walk); status compared loosely here, exactly in the next test
      expect(close(e.filledQuantity, num(r.filledQty), 1e-9), tag).toBe(true);
      expect(close(e.filledQuoteNotional, num(r.filledNotional), 1e-9), tag).toBe(true);
      expect(close(e.vwap!, num(r.vwap!), 1e-9), tag).toBe(true);
      // quote-mode: filled notional == sum over consumed levels of price x quantity taken, recomputed from the walk
      if (unit === "quote" && e.status === "complete") expect(close(e.filledQuoteNotional, amount, 1e-12), tag).toBe(true);
      // slippage against exact references
      const sMid = num(refSlippage(side, r.vwap!, refMid(book)));
      const sBest = num(refSlippage(side, r.vwap!, qs(levels === asks ? book.asks[0]![0] : book.bids[0]![0])));
      expect(Math.abs(e.slippageVsMidBps! - sMid), tag).toBeLessThanOrEqual(1e-6 * Math.max(1, Math.abs(sMid)));
      expect(Math.abs(e.slippageVsBestBps! - sBest), tag).toBeLessThanOrEqual(1e-6 * Math.max(1, Math.abs(sBest)));
      for (const v of Object.values(e)) if (typeof v === "number") expect(Number.isFinite(v), tag).toBe(true);
      n++;
    }
    expect(n).toBeGreaterThanOrEqual(1000);
  });

  it("monotonic: on the same book/side/unit a larger order never has a lower slippageVsBestBps", () => {
    const rand = prng(777);
    let n = 0;
    for (let i = 0; i < 1000; i++) {
      const book = randomBook(rand, { maxLevels: 25 });
      const side = rand() < 0.5 ? "buy" : "sell";
      const unit = rand() < 0.5 ? "base" : "quote";
      const a1 = Number(randomAmount(rand, book, side, unit));
      const a2 = Number(randomAmount(rand, book, side, unit));
      const [small, large] = a1 <= a2 ? [a1, a2] : [a2, a1];
      const ctx = { midprice: num(refMid(book)) };
      const e1 = estimateExecution(toLevels(book.bids), toLevels(book.asks), { side, amount: small, amountUnit: unit }, ctx);
      const e2 = estimateExecution(toLevels(book.bids), toLevels(book.asks), { side, amount: large, amountUnit: unit }, ctx);
      expect(e2.slippageVsBestBps!, `case ${i}`).toBeGreaterThanOrEqual(e1.slippageVsBestBps! - 1e-9);
      expect(e2.slippageVsMidBps!, `case ${i}`).toBeGreaterThanOrEqual(e1.slippageVsMidBps! - 1e-9);
      expect(e2.filledQuantity).toBeGreaterThanOrEqual(e1.filledQuantity * (1 - 1e-12));
      n++;
    }
    expect(n).toBe(1000);
  });

  it("exact-decimal status: an order equal to the cumulative visible depth of the first k levels is complete and consumes exactly k levels", () => {
    // Real agents ask for "the visible depth" or round numbers that coincide with it. Decimal sums
    // are exact; binary sums are not. Counts failures across 1000 cases so the report has a rate.
    const rand = prng(2026);
    const failures: string[] = [];
    let n = 0;
    for (let i = 0; i < 1000; i++) {
      const book = randomBook(rand, { maxLevels: 12 });
      const side = rand() < 0.5 ? "buy" : "sell";
      const unit = rand() < 0.5 ? "base" : "quote";
      const levels = side === "buy" ? book.asks : book.bids;
      const k = 1 + Math.floor(rand() * levels.length);
      let total: Q = q(0n);
      for (const [p, s] of levels.slice(0, k)) total = add(total, unit === "base" ? qs(s) : mul(qs(p), qs(s)));
      const amountStr = decimal(total);
      const amount = Number(amountStr);
      if (!(amount <= 1e15)) continue;
      const e = estimateExecution(toLevels(book.bids), toLevels(book.asks), { side, amount, amountUnit: unit }, { midprice: num(refMid(book)) });
      n++;
      const passedStr = plainDecimal(amount);
      if (passedStr !== amountStr) {
        // QA round 3: the exact depth has no double (e.g. 13422350155.614673 parses to 13422350155.614674), so the
        // order the tool receives is a different decimal. Under the exact contract it is checked against an exact
        // reference walk of the decimal actually passed, not against "complete at k".
        const r = refExec(book, side, passedStr, unit);
        if (e.status !== (r.complete ? "complete" : "partial") || e.levelsConsumed !== r.levelsConsumed || e.worstPrice !== Number(r.worstPrice)) {
          failures.push(`(non-representable) ${side} ${amountStr} -> ${amount} ${unit}: status=${e.status} levels=${e.levelsConsumed} ref=${r.complete}/${r.levelsConsumed}`);
        }
        continue;
      }
      if (e.status !== "complete" || e.levelsConsumed !== k || e.worstPrice !== Number(levels[k - 1]![0])) {
        failures.push(`${side} ${amountStr} ${unit} k=${k}/${levels.length}: status=${e.status} levels=${e.levelsConsumed} worst=${e.worstPrice} expectedWorst=${levels[k - 1]![0]} unfilled=${e.unfilledAmount}`);
      }
    }
    expect(n).toBeGreaterThanOrEqual(900);
    expect(failures.length, `${failures.length}/${n} cases wrong, e.g.\n${failures.slice(0, 5).join("\n")}`).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Through the tool
// ---------------------------------------------------------------------------

describe("execution estimates through get_orderbook", () => {
  beforeEach(() => {
    resetState();
    pinClock();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const ESTS = [
    { side: "buy", amount: 100000, amount_unit: "quote" },
    { side: "sell", amount: 100000, amount_unit: "quote" },
    { side: "buy", amount: 1, amount_unit: "base" },
  ];

  it("Binance BTC fixture: three estimates match an exact walk over the raw fixture strings (rounded as documented)", async () => {
    const m = makeMarket();
    installFetch(routeMarket(m));
    const r = await orderbook("binance", { estimates: ESTS });
    expect(r.isError).toBe(false);
    const book: RefBook = { bids: m.binance.depth.BTCUSDT!.bids, asks: m.binance.depth.BTCUSDT!.asks };
    const ests = r.data.analytics.executionEstimates;
    expect(ests).toHaveLength(3);
    for (const [i, req] of ESTS.entries()) {
      const e = ests[i];
      const ref = refExec(book, req.side as "buy", String(req.amount), req.amount_unit as "base");
      expect(e.side).toBe(req.side);
      expect(e.amountUnit).toBe(req.amount_unit);
      expect(e.requestedAmount).toBe(req.amount);
      expect(e.quoteCurrency).toBe("USDT");
      expect(e.status).toBe("complete");
      expect(e.levelsConsumed).toBe(ref.levelsConsumed);
      expect(e.worstPrice).toBe(Number(ref.worstPrice));
      // QA round 3: tool rounds filledQuantity / filledQuoteNotional to 15 significant digits (were 12 / 10)
      expect(e.filledQuantity).toBe(sig(num(ref.filledQty), 15));
      expect(e.filledQuoteNotional).toBe(sig(num(ref.filledNotional), 15));
      expect(close(e.vwap, num(ref.vwap!), 1e-14)).toBe(true);
      const bestStr = req.side === "buy" ? book.asks[0]![0] : book.bids[0]![0];
      expect(e.bestPrice).toBe(Number(bestStr));
      expect(e.slippageVsMidBps).toBe(sig(num(refSlippage(req.side as "buy", ref.vwap!, refMid(book))), 6));
      expect(e.slippageVsBestBps).toBe(sig(num(refSlippage(req.side as "buy", ref.vwap!, qs(bestStr))), 6));
      expect(e.fillPct).toBe(100);
      expect(e.unfilledAmount).toBe(0);
    }
    // hand check of the first: 45390.1 x 1 then 54609.9 / 45390.2 on level 2
    expect(ests[0].levelsConsumed).toBe(2);
    expect(close(ests[0].filledQuantity, 1 + 54609.9 / 45390.2, 1e-12)).toBe(true);
    expect(ests[2].vwap).toBe(45390.1);
    expect(ests[2].slippageVsBestBps).toBe(0);
  });

  it("stale snapshot -> estimates unavailable / snapshot_stale, reliable false, bands still computed", async () => {
    installFetch(routeMarket(makeMarket()));
    vi.setSystemTime(NOW + 60_000);
    for (const venue of VENUES) {
      const r = await orderbook(venue, { estimates: ESTS });
      expect(r.data.freshness.status, venue).toBe("stale");
      expect(r.data.analytics.reliable).toBe(false);
      for (const e of r.data.analytics.executionEstimates) {
        expect(e.status).toBe("unavailable");
        expect(e.reason).toBe("snapshot_stale");
        expect(e.filledQuantity).toBe(0);
        expect(e.vwap).toBeNull();
      }
      expect(r.data.analytics.depthBands[0].coverage.overall).not.toBe("invalid");
    }
  });

  it("unknown freshness (no exchange timestamp) -> reliable false; estimates still computed (only 'stale' withholds)", async () => {
    installFetch(routeBook(fixedBook([["100", "1"]], [["101", "1"]], { E: undefined, T: undefined, ts: undefined, cts: undefined, time: undefined })));
    for (const venue of VENUES) {
      const r = await orderbook(venue, { estimates: [ESTS[2]] });
      expect(r.data.freshness.status, venue).toBe("unknown");
      expect(r.data.analytics.reliable, venue).toBe(false);
      expect(r.data.analytics.executionEstimates[0].status, venue).toBe("complete");
    }
  });

  for (const [name, bids, asks] of [
    ["crossed", [["102", "1"]], [["101", "1"]]],
    ["locked", [["101", "1"]], [["101", "1"]]],
    ["one-sided", [["100", "1"]], []],
    ["empty", [], []],
  ] as const) {
    it(`${name} snapshot through the tool -> every estimate unavailable / snapshot_not_valid`, async () => {
      installFetch(routeBook(fixedBook(bids, asks)));
      const r = await orderbook("binance", { estimates: ESTS });
      expect(r.isError).toBe(false);
      expect(r.data.analytics.reliable).toBe(false);
      for (const e of r.data.analytics.executionEstimates) {
        expect(e).toMatchObject({ status: "unavailable", reason: "snapshot_not_valid", filledQuantity: 0, fillPct: 0, vwap: null });
      }
    });
  }

  const badEstimates: [string, unknown][] = [
    ["zero amount", [{ side: "buy", amount: 0, amount_unit: "base" }]],
    ["negative amount", [{ side: "buy", amount: -1, amount_unit: "base" }]],
    ["NaN amount", [{ side: "buy", amount: NaN, amount_unit: "base" }]],
    ["Infinity amount", [{ side: "buy", amount: Infinity, amount_unit: "quote" }]],
    ["> 1e15 amount", [{ side: "sell", amount: 1e15 + 2, amount_unit: "quote" }]],
    ["string amount", [{ side: "buy", amount: "100", amount_unit: "quote" }]],
    ["bad side", [{ side: "long", amount: 1, amount_unit: "base" }]],
    ["bad unit", [{ side: "buy", amount: 1, amount_unit: "usd" }]],
    ["missing unit", [{ side: "buy", amount: 1 }]],
    ["unknown key in estimate", [{ side: "buy", amount: 1, amount_unit: "base", leverage: 10 }]],
    ["camelCase amountUnit", [{ side: "buy", amount: 1, amountUnit: "base" }]],
    ["11 estimates", Array.from({ length: 11 }, () => ({ side: "buy", amount: 1, amount_unit: "base" }))],
    ["empty array", []],
    ["non-array", { side: "buy", amount: 1, amount_unit: "base" }],
  ];
  for (const [name, value] of badEstimates) {
    it(`estimates ${name} -> invalid_input, no upstream request`, async () => {
      const { fn } = installFetch(routeMarket(makeMarket()));
      const r = await orderbook("binance", { estimates: value });
      expect(r.isError).toBe(true);
      expect(r.data.error.type).toBe("invalid_input");
      expect(r.data.error.message).toMatch(/estimates/);
      expect(fn).not.toHaveBeenCalled();
    });
  }

  it("10 estimates accepted; mixed sides and units; order preserved; one upstream book request", async () => {
    const m = makeMarket();
    const { calls } = installFetch(routeMarket(m));
    const reqs = [
      { side: "sell", amount: 3, amount_unit: "base" },
      { side: "buy", amount: 50, amount_unit: "quote" },
      { side: "buy", amount: 0.5, amount_unit: "base" },
      { side: "sell", amount: 1e15, amount_unit: "quote" },
      { side: "buy", amount: 7, amount_unit: "base" },
      { side: "sell", amount: 12345.678, amount_unit: "quote" },
      { side: "buy", amount: 1e15, amount_unit: "base" },
      { side: "sell", amount: 0.001, amount_unit: "base" },
      { side: "buy", amount: 999999, amount_unit: "quote" },
      { side: "sell", amount: 2, amount_unit: "base" },
    ];
    const r = await orderbook("bybit", { estimates: reqs });
    expect(r.isError).toBe(false);
    const ests = r.data.analytics.executionEstimates;
    expect(ests.map((e: any) => [e.side, e.requestedAmount, e.amountUnit])).toEqual(reqs.map((x) => [x.side, x.amount, x.amount_unit]));
    expect(ests[3].status).toBe("partial");
    expect(ests[6].status).toBe("partial");
    expect(ests[6].fillPct).toBeLessThan(100);
    expect(calls.filter((c) => isBookCall(c))).toHaveLength(1);
    expect(calls.find((c) => isBookCall(c))!.params.get("limit")).toBe("1000");
  });

  it("partial through the tool: fillPct < 100 and unfilledAmount > 0 even when rounding would show 100", async () => {
    // QA round 3: exact contract (no tolerance). 1.0000000000001 against 1 visible unit is partial by exactly 1e-13.
    installFetch(routeBook(fixedBook([["100", "1"]], [["101", "1"]])));
    const r = await orderbook("binance", { estimates: [{ side: "buy", amount: 1.0000000000001, amount_unit: "base" }] });
    const e = r.data.analytics.executionEstimates[0];
    expect(e.status).toBe("partial");
    expect(e.fillPct).toBeLessThan(100);
    expect(e.unfilledAmount).toBeGreaterThan(0);
    expect(e.unfilledAmount).toBe(1e-13);
    expect(e.filledQuantity).toBe(1);
    expect(e.levelsConsumed).toBe(1);
    // 1.00000000001: shortfall 1e-11, still partial and not printed as 100
    const r1 = await orderbook("binance", { estimates: [{ side: "buy", amount: 1.00000000001, amount_unit: "base" }] });
    const e1 = r1.data.analytics.executionEstimates[0];
    expect(e1.status).toBe("partial");
    expect(e1.fillPct).toBeLessThan(100);
    expect(e1.unfilledAmount).toBe(1e-11);
    // exactly the visible depth: complete, no spill
    const r2 = await orderbook("binance", { estimates: [{ side: "buy", amount: 1, amount_unit: "base" }] });
    const e2 = r2.data.analytics.executionEstimates[0];
    expect(e2.status).toBe("complete");
    expect(e2.fillPct).toBe(100);
    expect(e2.unfilledAmount).toBe(0);
    expect(e2.filledQuantity).toBe(1);
    expect(e2.levelsConsumed).toBe(1);
  });

  it("estimates omitted -> no executionEstimates key; analytics:true alone gives bands and topOfBook", async () => {
    installFetch(routeMarket(makeMarket()));
    const r = await orderbook("binance", { analytics: true });
    expect(r.data.analytics).not.toHaveProperty("executionEstimates");
    expect(Object.keys(r.data.analytics)).toEqual([
      "methodology", "reliable", "quoteCurrency", "snapshotLevels", "topOfBook", "depthBands", "limitations",
    ]);
  });

  it("tool property: 300 random books x random requests -> invariants hold on the ROUNDED output, no NaN/Infinity", async () => {
    const rand = prng(555);
    let book: RefBook = randomBook(rand);
    installFetch(routeBook((c) => fixedBook(book.bids, book.asks)(c)));
    for (let i = 0; i < 300; i++) {
      book = randomBook(rand, { maxLevels: 20 });
      const reqs = Array.from({ length: 1 + Math.floor(rand() * 10) }, () => {
        const side = rand() < 0.5 ? "buy" : "sell";
        const unit = rand() < 0.5 ? "base" : "quote";
        return { side, amount: Number(randomAmount(rand, book, side, unit)), amount_unit: unit };
      });
      const venue = VENUES[i % 3]!;
      const r = await orderbook(venue, { estimates: reqs });
      const tag = `case ${i} ${venue}`;
      expect(r.isError, `${tag} ${r.raw.content[0]!.text.slice(0, 300)}`).toBe(false);
      expect(r.raw.content[0]!.text).not.toMatch(/NaN|Infinity/);
      for (const [j, e] of r.data.analytics.executionEstimates.entries()) {
        const req = reqs[j]!;
        expect(e.side).toBe(req.side);
        expect(["complete", "partial"]).toContain(e.status);
        expect(e.fillPct).toBeGreaterThanOrEqual(0);
        expect(e.fillPct).toBeLessThanOrEqual(100);
        if (e.status === "complete") {
          expect(e.fillPct).toBe(100);
          expect(e.unfilledAmount).toBe(0);
        } else {
          expect(e.fillPct, tag).toBeLessThan(100);
          expect(e.unfilledAmount, tag).toBeGreaterThan(0);
        }
        if (e.side === "buy") {
          expect(e.vwap, tag).toBeGreaterThanOrEqual(r.data.analytics.topOfBook.midprice);
          expect(e.vwap, tag).toBeGreaterThanOrEqual(e.bestPrice);
          expect(e.vwap, tag).toBeLessThanOrEqual(e.worstPrice);
        } else {
          expect(e.vwap, tag).toBeLessThanOrEqual(e.bestPrice);
          expect(e.vwap, tag).toBeGreaterThanOrEqual(e.worstPrice);
        }
        expect(e.slippageVsBestBps, tag).toBeGreaterThanOrEqual(0);
        expect(e.slippageVsMidBps, tag).toBeGreaterThanOrEqual(0);
        for (const k of ["filledQuantity", "filledQuoteNotional", "unfilledAmount", "fillPct", "vwap", "slippageVsMidBps", "slippageVsBestBps"]) {
          expect(typeof e[k], `${tag} ${k}`).toBe("number");
        }
      }
    }
  });
});
