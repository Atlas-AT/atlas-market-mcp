/**
 * Phase B QA round 2 (updated round 3a for v0.3.0): attack on the book-walk
 * arithmetic and on the cancellation-free microprice deviation.
 *
 * Round 3a: the walk is exact decimal arithmetic with NO tolerance
 * (FILL_TOLERANCE, exactSum and exactProduct were removed from src). Tests now
 * assert the exact contract: an order equal to the visible depth is complete
 * with no spill; one size step above it is partial by exactly that step. Only
 * amounts whose double IS the intended decimal are used for exact-depth cases
 * (a 19-digit decimal sum cannot be passed as a number).
 *
 * Every expected value comes from exact BigInt rationals built from decimal
 * strings (test/analytics-ref.ts); nothing here re-uses the code under test
 * to compute an expectation.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as analyticsModule from "../src/orderbook/analytics.js";
import {
  computeTopOfBook,
  estimateExecution,
  type AmountUnit,
  type ExecutionSide,
} from "../src/orderbook/analytics.js";
import { exactDifference } from "../src/orderbook/book.js";
import * as bookModule from "../src/orderbook/book.js";
import { dec as toDec, decAdd, decMul, decSub, decToNumber } from "../src/orderbook/decimal.js";
import { installFetch, resetState } from "./helpers.js";
import { fixedBook, orderbook, pinClock, routeBook, VENUES } from "./obhelpers.js";
import {
  add,
  cmp,
  decimal,
  div,
  mul,
  num,
  prng,
  q,
  qs,
  refExec,
  refTop,
  sub,
  toLevels,
  ulp,
  type Q,
  type RefBook,
  type StrLevel,
} from "./analytics-ref.js";

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** Exact rational from any JS number string form, including exponent notation ("1e-8", "1.5e+21"). */
function qe(s: string): Q {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/.exec(s);
  if (!m) throw new Error(`not a number string: ${s}`);
  const frac = m[3] ?? "";
  const exp = Number(m[4] ?? "0") - frac.length;
  let n = BigInt(m[2]! + frac) * (m[1] === "-" ? -1n : 1n);
  let d = 1n;
  if (exp >= 0) n *= 10n ** BigInt(exp);
  else d = 10n ** BigInt(-exp);
  return q(n, d);
}
/** The decimal a double stands for: its shortest round-trip representation. */
const qd = (x: number): Q => qe(String(x));
const absQ = (a: Q): Q => (a.n < 0n ? q(-a.n, a.d) : a);
const sgn = (a: Q): number => (a.n > 0n ? 1 : a.n < 0n ? -1 : 0);
/** |x - exact| as a double (exactly computed, then rounded once). */
const errOf = (x: number, exact: Q): number => num(absQ(sub(qd(x), exact)));
const safeUlp = (x: number): number => Math.max(ulp(x), Number.MIN_VALUE);

function int(rand: () => number, lo: number, hi: number): number {
  return lo + Math.floor(rand() * (hi - lo + 1));
}
/** Random positive integer with exactly `digits` decimal digits (BigInt, no 32-bit PRNG granularity). */
function digitsInt(rand: () => number, digits: number): bigint {
  let s = String(int(rand, 1, 9));
  for (let i = 1; i < digits; i++) s += String(int(rand, 0, 9));
  return BigInt(s);
}
const dec = (units: bigint, places: number): string => decimal(q(units, 10n ** BigInt(places)));
/** Significant digits of a plain decimal string. */
const sigDigits = (s: string): number => s.replace("-", "").replace(".", "").replace(/^0+/, "").length;

interface GenBook {
  book: RefBook;
  pd: number;
  sd: number;
}

/**
 * Random valid book from decimal strings: price decimals 0-10, size decimals 0-10, prices with 1-11
 * significant digits (1e-10 .. 1e10 scale), sizes with 1-11 significant digits.
 */
function genBook(rand: () => number, maxLevels = 12): GenBook {
  const pd = int(rand, 0, 10);
  const sd = int(rand, 0, 10);
  const pDigits = int(rand, Math.max(1, pd - 9), Math.min(11, pd + 10));
  const top = digitsInt(rand, pDigits) + 30n;
  const spread = BigInt(int(rand, 1, 20));
  const nb = int(rand, 1, maxLevels);
  const na = int(rand, 1, maxLevels);
  const size = () => {
    const r = rand();
    const digits = r < 0.15 ? 1 : r < 0.85 ? int(rand, 1, 7) : int(rand, 8, 11);
    return dec(digitsInt(rand, digits), sd);
  };
  const bids: StrLevel[] = [];
  let p = top;
  for (let i = 0; i < nb && p > 0n; i++) {
    bids.push([dec(p, pd), size()]);
    p -= BigInt(int(rand, 1, 5));
  }
  const asks: StrLevel[] = [];
  p = top + spread;
  for (let i = 0; i < na; i++) {
    asks.push([dec(p, pd), size()]);
    p += BigInt(int(rand, 1, 5));
  }
  return { book: { bids, asks }, pd, sd };
}

const capacity = (l: StrLevel, unit: AmountUnit): Q => (unit === "base" ? qs(l[1]) : mul(qs(l[0]), qs(l[1])));
function depthQ(levels: StrLevel[], k: number, unit: AmountUnit): Q {
  let t = q(0n);
  for (const l of levels.slice(0, k)) t = add(t, capacity(l, unit));
  return t;
}
/** decimal.ts product of two numbers (exact), for the retargeted helper checks. */
const decMulRef = (a: number, b: number) => decMul(toDec(a), toDec(b));
/** True when the double `amount` stands for exactly the decimal `exact` (no rounding on the way in). */
const representable = (amount: number, exact: Q): boolean => Number.isFinite(amount) && cmp(qd(amount), exact) === 0;
function walk(book: RefBook, side: ExecutionSide, amount: number, unit: AmountUnit) {
  const mid = (Number(book.bids[0]![0]) + Number(book.asks[0]![0])) / 2;
  return estimateExecution(toLevels(book.bids), toLevels(book.asks), { side, amount, amountUnit: unit }, { midprice: mid });
}

// ---------------------------------------------------------------------------
// 1. exact-depth, one tick above, one tick below
// ---------------------------------------------------------------------------

describe("book walk at the exact visible depth (>= 3000 random decimal books, 0-10 decimals)", () => {
  it("an order equal to the depth of levels 1..k is complete, consumes exactly k levels, unfilled 0, no spill", () => {
    const rand = prng(20261215);
    const failures: string[] = [];
    let n = 0;
    const byUnit = { base: 0, quote: 0 };
    for (let i = 0; n < 4000 && i < 20000; i++) {
      const { book } = genBook(rand);
      const side: ExecutionSide = rand() < 0.5 ? "buy" : "sell";
      const unit: AmountUnit = rand() < 0.5 ? "base" : "quote";
      const levels = side === "buy" ? book.asks : book.bids;
      const k = int(rand, 1, levels.length);
      const depth = depthQ(levels, k, unit);
      const amountStr = decimal(depth);
      const amount = Number(amountStr);
      if (!(amount > 0) || amount > 1e15) continue;
      // round 3a: a decimal with more than ~17 significant digits cannot be passed as a number; skip it
      if (!representable(amount, depth)) continue;
      n++;
      byUnit[unit]++;
      const e = walk(book, side, amount, unit);
      const ref = refExec(book, side, amountStr, unit);
      const bad: string[] = [];
      if (e.status !== "complete") bad.push(`status=${e.status}`);
      if (e.reason !== null) bad.push(`reason=${e.reason}`);
      if (e.levelsConsumed !== k) bad.push(`levels=${e.levelsConsumed}`);
      if (e.worstPrice !== Number(levels[k - 1]![0])) bad.push(`worst=${e.worstPrice}`);
      if (e.unfilledAmount !== 0) bad.push(`unfilled=${e.unfilledAmount}`);
      if (e.fillPct !== 100) bad.push(`fillPct=${e.fillPct}`);
      if ((unit === "base" ? e.filledQuantity : e.filledQuoteNotional) !== amount) bad.push("filled-in-unit not pinned");
      const vref = num(ref.vwap!);
      if (Math.abs(e.vwap! - vref) > 1e-12 * vref) bad.push(`vwap=${e.vwap} ref=${vref}`);
      if (side === "buy" ? e.vwap! < e.bestPrice! : e.vwap! > e.bestPrice!) bad.push("vwap beyond best");
      if (bad.length) failures.push(`${side} ${unit} ${amountStr} k=${k}/${levels.length}: ${bad.join(", ")} book=${JSON.stringify(levels.slice(0, k + 1))}`);
    }
    expect(n).toBeGreaterThanOrEqual(3000);
    expect(byUnit.base).toBeGreaterThan(1000);
    expect(byUnit.quote).toBeGreaterThan(1000);
    expect(failures.length, `${failures.length}/${n}\n${failures.slice(0, 5).join("\n")}`).toBe(0);
  });

  it("one size step / one cent ABOVE the whole visible side is partial with unfilled EXACTLY equal to that tick (no tolerance)", () => {
    // round 3a: rewritten from the 1e-12 tolerance contract to the exact contract
    const rand = prng(777);
    const failures: string[] = [];
    let n = 0;
    for (let i = 0; n < 4000 && i < 20000; i++) {
      const { book, sd } = genBook(rand);
      const side: ExecutionSide = rand() < 0.5 ? "buy" : "sell";
      const unit: AmountUnit = rand() < 0.5 ? "base" : "quote";
      const levels = side === "buy" ? book.asks : book.bids;
      const tickStr = unit === "base" ? dec(1n, sd) : "0.01";
      const amountQ = add(depthQ(levels, levels.length, unit), qs(tickStr));
      const amountStr = decimal(amountQ);
      const amount = Number(amountStr);
      if (amount > 1e15 || !representable(amount, amountQ)) continue;
      n++;
      const tick = Number(tickStr);
      const e = walk(book, side, amount, unit);
      const bad: string[] = [];
      if (e.status !== "partial") bad.push(`status=${e.status}`);
      if (e.reason !== "insufficient_visible_depth") bad.push(`reason=${e.reason}`);
      if (e.levelsConsumed !== levels.length) bad.push(`levels=${e.levelsConsumed}`);
      if (!(e.fillPct < 100)) bad.push(`fillPct=${e.fillPct}`);
      if (e.unfilledAmount !== tick) bad.push(`unfilled=${e.unfilledAmount} tick=${tick}`);
      if (bad.length) failures.push(`${side} ${unit} ${amountStr}: ${bad.join(", ")}`);
    }
    expect(n).toBeGreaterThanOrEqual(3000);
    expect(failures.length, `${failures.length}/${n}\n${failures.slice(0, 5).join("\n")}`).toBe(0);
  });

  it("one size step / one cent BELOW the depth of levels 1..k is complete and consumes exactly k levels, the last one in part", () => {
    const rand = prng(4242);
    const failures: string[] = [];
    let n = 0;
    for (let i = 0; n < 4000 && i < 20000; i++) {
      const { book, sd } = genBook(rand);
      const side: ExecutionSide = rand() < 0.5 ? "buy" : "sell";
      const unit: AmountUnit = rand() < 0.5 ? "base" : "quote";
      const levels = side === "buy" ? book.asks : book.bids;
      const k = int(rand, 1, levels.length);
      const tickQ = qs(unit === "base" ? dec(1n, sd) : "0.01");
      // the last level must hold more than one tick, otherwise "one tick below" is the depth of k-1 levels
      if (cmp(capacity(levels[k - 1]!, unit), tickQ) <= 0) continue;
      const amountQ = sub(depthQ(levels, k, unit), tickQ);
      const amountStr = decimal(amountQ);
      const amount = Number(amountStr);
      if (!(amount > 0) || amount > 1e15) continue;
      if (!representable(amount, amountQ)) continue; // round 3a: only amounts a number can carry exactly
      n++;
      const e = walk(book, side, amount, unit);
      const ref = refExec(book, side, amountStr, unit);
      const bad: string[] = [];
      if (e.status !== "complete") bad.push(`status=${e.status}`);
      if (e.levelsConsumed !== k || ref.levelsConsumed !== k) bad.push(`levels=${e.levelsConsumed} ref=${ref.levelsConsumed}`);
      if (e.worstPrice !== Number(levels[k - 1]![0])) bad.push(`worst=${e.worstPrice}`);
      if (e.unfilledAmount !== 0) bad.push(`unfilled=${e.unfilledAmount}`);
      const vref = num(ref.vwap!);
      if (Math.abs(e.vwap! - vref) > 1e-12 * vref) bad.push(`vwap=${e.vwap} ref=${vref}`);
      // the k-th level is consumed in part: filled quantity is below the depth of 1..k (beyond the tolerance)
      const depthBase = num(depthQ(levels, k, "base"));
      if (!(e.filledQuantity <= depthBase * (1 + 1e-12))) bad.push(`filledQuantity=${e.filledQuantity} > depth ${depthBase}`);
      if (bad.length) failures.push(`${side} ${unit} ${amountStr} k=${k}: ${bad.join(", ")}`);
    }
    expect(n).toBeGreaterThanOrEqual(3000);
    expect(failures.length, `${failures.length}/${n}\n${failures.slice(0, 5).join("\n")}`).toBe(0);
  });

  it("one tick above the depth of levels 1..k (k < n) always spills into level k+1 (no tolerance)", () => {
    const rand = prng(9001);
    const failures: string[] = [];
    let n = 0;
    for (let i = 0; n < 3000 && i < 20000; i++) {
      const { book, sd } = genBook(rand);
      const side: ExecutionSide = rand() < 0.5 ? "buy" : "sell";
      const unit: AmountUnit = rand() < 0.5 ? "base" : "quote";
      const levels = side === "buy" ? book.asks : book.bids;
      if (levels.length < 2) continue;
      const k = int(rand, 1, levels.length - 1);
      const tickStr = unit === "base" ? dec(1n, sd) : "0.01";
      const amountQ = add(depthQ(levels, k, unit), qs(tickStr));
      const amountStr = decimal(amountQ);
      const amount = Number(amountStr);
      if (amount > 1e15 || !representable(amount, amountQ)) continue;
      n++;
      const e = walk(book, side, amount, unit);
      const ref = refExec(book, side, amountStr, unit);
      // one cent can span several tiny-notional levels: the exact walk decides how many, but it is always > k
      if (
        !(ref.levelsConsumed > k) ||
        e.levelsConsumed !== ref.levelsConsumed ||
        e.worstPrice !== Number(ref.worstPrice) ||
        (e.status === "complete") !== ref.complete
      ) {
        failures.push(`${side} ${unit} ${amountStr} k=${k}: levels=${e.levelsConsumed} ref=${ref.levelsConsumed} worst=${e.worstPrice} ref=${ref.worstPrice} status=${e.status}`);
      }
    }
    expect(n).toBeGreaterThanOrEqual(2000);
    expect(failures.length, `${failures.length}/${n}\n${failures.slice(0, 5).join("\n")}`).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 2. what the 1e-12 tolerance can hide (characterisation of the documented contract)
// ---------------------------------------------------------------------------

describe("no fill tolerance: every shortfall is reported exactly (round 3a, rewritten from the 1e-12 contract)", () => {
  const B: [number, number][] = [[99, 1]];

  it("FILL_TOLERANCE is no longer exported, and exactSum / exactProduct are gone from book.ts", () => {
    expect((analyticsModule as Record<string, unknown>).FILL_TOLERANCE).toBeUndefined();
    expect((bookModule as Record<string, unknown>).exactSum).toBeUndefined();
    expect((bookModule as Record<string, unknown>).exactProduct).toBeUndefined();
    expect(typeof bookModule.exactDifference).toBe("function");
    expect(typeof bookModule.decimalPlaces).toBe("function");
  });

  it("base 1e15 vs visible 999999999999000 (integer lots): the 1000-unit shortfall is partial, unfilled exactly 1000", () => {
    const e = estimateExecution(B, [[100, 999_999_999_999_000]], { side: "buy", amount: 1e15, amountUnit: "base" }, { midprice: 99.5 });
    expect(e.status).toBe("partial");
    expect(e.unfilledAmount).toBe(1000);
    expect(e.filledQuantity).toBe(999_999_999_999_000);
    expect(e.fillPct).toBeLessThan(100);
    const p = estimateExecution(B, [[100, 999_999_999_998_999]], { side: "buy", amount: 1e15, amountUnit: "base" }, { midprice: 99.5 });
    expect(p.status).toBe("partial");
    expect(p.unfilledAmount).toBe(1001);
    const c = estimateExecution(B, [[100, 1e15]], { side: "buy", amount: 1e15, amountUnit: "base" }, { midprice: 99.5 });
    expect(c.status).toBe("complete");
    expect(c.unfilledAmount).toBe(0);
  });

  it("base 1e15 vs size 999999999999000.5: partial, unfilled exactly 999.5", () => {
    const e = estimateExecution(B, [[100, 999_999_999_999_000.5]], { side: "buy", amount: 1e15, amountUnit: "base" }, { midprice: 99.5 });
    expect(e.status).toBe("partial");
    expect(e.unfilledAmount).toBe(999.5);
  });

  it("quote 1e12 vs visible notional 1e12 - 1: partial by exactly 1; 1e15 quote vs 1e15 - 1000: partial by exactly 1000", () => {
    const e = estimateExecution(B, [[100, 9_999_999_999.99]], { side: "buy", amount: 1e12, amountUnit: "quote" }, { midprice: 99.5 });
    expect(e.status).toBe("partial");
    expect(e.unfilledAmount).toBe(1);
    const p = estimateExecution(B, [[100, 9_999_999_999.98]], { side: "buy", amount: 1e12, amountUnit: "quote" }, { midprice: 99.5 });
    expect(p.status).toBe("partial");
    expect(p.unfilledAmount).toBe(2);
    const big = estimateExecution(B, [[100, 9_999_999_999_990]], { side: "buy", amount: 1e15, amountUnit: "quote" }, { midprice: 99.5 });
    expect(big.status).toBe("partial");
    expect(big.unfilledAmount).toBe(1000);
    const c = estimateExecution(B, [[100, 10_000_000_000]], { side: "buy", amount: 1e12, amountUnit: "quote" }, { midprice: 99.5 });
    expect(c.status).toBe("complete");
  });

  it("realistic scale: 1e9 quote short by 1e-6 and 1e6 base short by 1e-6 are both partial by exactly that", () => {
    const e = estimateExecution(B, [[100, 9_999_999.99]], { side: "buy", amount: 1e9, amountUnit: "quote" }, { midprice: 99.5 });
    expect(e.status).toBe("partial");
    expect(e.unfilledAmount).toBe(1);
    const c = estimateExecution(B, [[100, 9_999_999.99999999]], { side: "buy", amount: 1e9, amountUnit: "quote" }, { midprice: 99.5 });
    expect(c.status).toBe("partial");
    expect(c.unfilledAmount).toBe(0.000001);
    const b = estimateExecution(B, [[100, 999_999.999999]], { side: "buy", amount: 1e6, amountUnit: "base" }, { midprice: 99.5 });
    expect(b.status).toBe("partial");
    expect(b.unfilledAmount).toBe(0.000001);
    const b2 = estimateExecution(B, [[100, 999_999.999998]], { side: "buy", amount: 1e6, amountUnit: "base" }, { midprice: 99.5 });
    expect(b2.status).toBe("partial");
    expect(b2.unfilledAmount).toBe(0.000002);
    // 0.7 + 0.1 against 0.8: complete, no spill (the motivating float case)
    const s = estimateExecution(B, [[100, 0.7], [101, 0.1], [102, 5]], { side: "buy", amount: 0.8, amountUnit: "base" }, { midprice: 99.5 });
    expect(s.status).toBe("complete");
    expect(s.levelsConsumed).toBe(2);
    expect(s.worstPrice).toBe(101);
  });

  it("an order a hair above the visible side (relative 1e-15..1e-12) matches the exact walk and never fills more than the visible side", () => {
    const rand = prng(31337);
    for (let i = 0; i < 2000; i++) {
      const { book } = genBook(rand);
      const side: ExecutionSide = rand() < 0.5 ? "buy" : "sell";
      const unit: AmountUnit = rand() < 0.5 ? "base" : "quote";
      const levels = side === "buy" ? book.asks : book.bids;
      const total = depthQ(levels, levels.length, unit);
      // inside the tolerance: amount = total x (1 + f) with f below 1e-12
      const f = qe(`${int(rand, 1, 999)}e-15`);
      const amountStr = decimal(mul(total, add(q(1n), f)), 80);
      const amount = Number(Number(amountStr).toPrecision(17));
      if (!(amount > 0) || amount > 1e15) continue;
      const e = walk(book, side, amount, unit);
      const ref = refExec(book, side, decimal(qd(amount), 400), unit);
      expect(e.status === "complete", `${side} ${unit} ${amount}`).toBe(ref.complete);
      if (!ref.complete) expect(e.unfilledAmount).toBe(num(ref.unfilled));
      const totBase = num(depthQ(levels, levels.length, "base"));
      const totQuote = num(depthQ(levels, levels.length, "quote"));
      expect(e.filledQuantity).toBeLessThanOrEqual(totBase * (1 + 4 * Number.EPSILON));
      expect(e.filledQuoteNotional).toBeLessThanOrEqual(totQuote * (1 + 4 * Number.EPSILON));
    }
  });
});

// ---------------------------------------------------------------------------
// 3. exactSum / exactProduct / exactDifference vs an exact reference
// ---------------------------------------------------------------------------

describe("decimal helpers vs exact rationals", () => {
  const SPECIAL = [
    0, 1, 1e-8, 2e-8, 1e21, 1.5e21, 1e-7, 3e-7, 0.1, 0.2, 0.3, 0.7, 0.8, 100.1, 300.3, 1e15, 9007199254740993,
    1234567890.123456789, 0.12345678901234567, 1e-101, 1.23e-105, 5e-324, 1.7976931348623157e308, 1e300, 1e-300,
    45390.1, 45390.2, 0.0000012345, 123456789012.5,
  ];

  function randomNumber(rand: () => number): number {
    const r = rand();
    if (r < 0.15) return SPECIAL[int(rand, 0, SPECIAL.length - 1)]!;
    const digits = int(rand, 1, 20);
    let s = String(int(rand, 1, 9));
    for (let i = 1; i < digits; i++) s += String(int(rand, 0, 9));
    const exp = r < 0.3 ? int(rand, -120, 30) : int(rand, -14, 16);
    return Number(`${s}e${exp - digits + 1}`);
  }

  /**
   * Compare each helper with plain float and with the exact result over 200k random pairs.
   * `limitUlps` is the allowed excess error over plain float, in ulps of the exact result.
   */
  function runHelpers(limitUlps: number) {
    const rand = prng(8);
    const worst = { sum: 0, product: 0, difference: 0 };
    const worseThanPlain = { sum: 0, product: 0, difference: 0 };
    const overLimit = { sum: 0, product: 0, difference: 0 };
    const failures: string[] = [];
    const N = 200_000;
    for (let i = 0; i < N; i++) {
      let a = randomNumber(rand);
      let b = randomNumber(rand);
      if (rand() < 0.2) b = -b;
      if (rand() < 0.1) a = -a;
      if (rand() < 0.05) b = a; // equal inputs
      const A = qd(a);
      const Bq = qd(b);
      // round 3a: exactSum / exactProduct were removed from src; sum and product now go through decimal.ts
      // (decToNumber of an exact decAdd / decMul), which must be correctly rounded, i.e. never worse than plain
      const viaDec = (f: typeof decAdd) => decToNumber(f(toDec(a), toDec(b)));
      const checks: [keyof typeof worst, number, number, Q, number][] = [
        ["sum", viaDec(decAdd), a + b, add(A, Bq), Math.max(Math.abs(a), Math.abs(b))],
        ["difference", exactDifference(a, b), a - b, sub(A, Bq), Math.max(Math.abs(a), Math.abs(b))],
        ["product", decToNumber(decMulRef(a, b)), a * b, mul(A, Bq), Math.abs(a * b)],
      ];
      for (const [name, got, plain, exact, scale] of checks) {
        if (Number.isNaN(got)) {
          failures.push(`${name}(${a}, ${b}) is NaN`);
          continue;
        }
        if (!Number.isFinite(plain)) {
          if (got !== plain) failures.push(`${name}(${a}, ${b}) = ${got}, plain ${plain}`);
          continue;
        }
        if (!Number.isFinite(got)) {
          failures.push(`${name}(${a}, ${b}) = ${got}, plain ${plain}`);
          continue;
        }
        // identical to plain float (including -0 on an underflowing product): never worse than plain
        if (Object.is(got, plain)) continue;
        const exactNum = num(exact);
        if (sgn(exact) !== 0 && exactNum !== 0 && Math.sign(got) !== sgn(exact)) failures.push(`${name}(${a}, ${b}) = ${got}: wrong sign`);
        if (sgn(exact) === 0 && got !== 0) failures.push(`${name}(${a}, ${b}) = ${got}, exact 0`);
        const u = safeUlp(name === "product" ? exactNum : Math.max(scale, Math.abs(exactNum)));
        const eGot = errOf(got, exact);
        const ePlain = errOf(plain, exact);
        const excess = (eGot - ePlain) / u;
        if (excess > 0) worseThanPlain[name]++;
        if (excess > worst[name]) worst[name] = excess;
        if (excess > limitUlps) {
          overLimit[name]++;
          failures.push(`${name}(${a}, ${b}) = ${got}, plain ${plain}, exact ~${exactNum}: ${excess.toFixed(2)} ulp worse`);
        }
      }
    }
    console.log(
      `[r2] helpers over ${N} pairs (limit ${limitUlps} ulp): worst excess over plain float in ulps sum=${worst.sum.toFixed(3)} difference=${worst.difference.toFixed(3)} product=${worst.product.toFixed(3)}; worse than plain: ${JSON.stringify(worseThanPlain)}; over limit: ${JSON.stringify(overLimit)}`,
    );
    return failures;
  }

  it("never NaN, never Infinity where plain float is finite, never a wrong sign, never more than 4 ulp worse than plain float (200k pairs)", () => {
    const failures = runHelpers(4);
    expect(failures.length, `${failures.length} failures\n${failures.slice(0, 8).join("\n")}`).toBe(0);
  });

  it("acceptance criterion: never more than 1 ulp worse than plain float (200k pairs)", () => {
    // Round 2 failure (exactProduct 1.27 ulp) concerned a helper that no longer exists; the product is now the
    // decimal.ts exact product converted once. Same assertion, unchanged limit.
    const failures = runHelpers(1);
    expect(failures.length, `${failures.length} failures\n${failures.slice(0, 8).join("\n")}`).toBe(0);
  });

  it("specific forms: exponent notation, >15 significant digits, >100 decimals, 0, huge", () => {
    const exactSum = (a: number, b: number) => decToNumber(decAdd(toDec(a), toDec(b)));
    const exactProduct = (a: number, b: number) => decToNumber(decMulRef(a, b));
    expect(exactSum(1e-8, 2e-8)).toBe(3e-8);
    expect(exactSum(1e21, 1e-8)).toBe(1e21);
    expect(exactSum(0, 0)).toBe(0);
    expect(exactSum(0.1, 0.2)).toBe(0.3);
    expect(exactSum(1e-101, 2e-101)).toBe(3e-101); // exact decimal now, at any number of places
    expect(exactDifference(1e21, 1e-8)).toBe(1e21);
    expect(exactDifference(1e-8, 1e21)).toBe(-1e21);
    expect(exactDifference(0.3, 0.1)).toBe(0.2);
    expect(exactDifference(1e-101, 2e-101)).toBeLessThan(0);
    expect(exactDifference(5e-324, 0)).toBe(5e-324);
    expect(exactDifference(0, 5e-324)).toBe(-5e-324);
    expect(exactProduct(100.1, 3)).toBe(300.3);
    expect(exactProduct(1e-8, 1e21)).toBe(1e13);
    expect(exactProduct(1.7976931348623157e308, 2)).toBe(Infinity); // same overflow as plain float, not NaN
    expect(exactProduct(0, 1e300)).toBe(0);
    expect(exactProduct(1e-200, 1e-200)).toBe(0); // underflow as plain float
    // QA round 3: exact decimal contract. The double 0.12345678901234567 prints as 0.12345678901234566; plus 1e-17
    // that is exactly 0.12345678901234567, whose nearest double is 0.12345678901234566 again. 0.12345678901234568
    // was the plain-float answer, not the exact one.
    expect(exactSum(0.12345678901234567, 0.00000000000000001)).toBe(Number("0.12345678901234567"));
    expect(exactSum(0.12345678901234567, 0.00000000000000001)).toBe(0.12345678901234566);
  });
});

// ---------------------------------------------------------------------------
// 4. microprice: >= 100k random top-of-book pairs incl. near-balanced sizes
// ---------------------------------------------------------------------------

/**
 * 6-significant-digit check: the published value must be within half a unit of the 6th digit of the
 * exact value. Exact values within 1e-13 (relative) of a rounding tie are excused: no double-precision
 * computation can be expected to resolve those.
 */
function within6(published: number, exact: Q): boolean {
  if (sgn(exact) === 0) return published === 0;
  const x = num(exact);
  const e = Math.floor(Math.log10(Math.abs(x)));
  const halfUnit = 0.5 * 10 ** (e - 5);
  if (errOf(published, exact) <= halfUnit * (1 + 1e-9)) return true;
  const unit = 10 ** (e - 5);
  const frac = Math.abs(x) / unit - Math.floor(Math.abs(x) / unit);
  return Math.abs(frac - 0.5) * unit <= 1e-13 * Math.abs(x);
}
const sig6 = (x: number) => (x === 0 ? 0 : Number(x.toPrecision(6)));

function topPair(rand: () => number, sizeSigMax: number): { book: RefBook; kind: string } {
  const pd = int(rand, 0, 10);
  const pDigits = int(rand, Math.max(1, pd - 9), Math.min(12, pd + 8));
  const bid = digitsInt(rand, pDigits) + 10n;
  const ask = bid + BigInt(rand() < 0.6 ? 1 : int(rand, 2, 50));
  const sd = int(rand, 0, 10);
  const sDigits = int(rand, 1, sizeSigMax);
  const bq = digitsInt(rand, sDigits);
  const r = rand();
  let aq: bigint;
  let kind: string;
  if (r < 0.05) {
    aq = bq;
    kind = "equal";
  } else if (r < 0.45) {
    const d = BigInt(int(rand, 1, 3));
    aq = rand() < 0.5 ? bq + d : bq > d ? bq - d : bq + d;
    kind = "near-balanced";
  } else {
    aq = digitsInt(rand, int(rand, 1, sizeSigMax));
    kind = "random";
  }
  return { book: { bids: [[dec(bid, pd), dec(bq, sd)]], asks: [[dec(ask, pd), dec(aq, sd)]] }, kind };
}

describe("microprice vs exact reference (>= 100k random top-of-book pairs)", () => {
  function runPairs(seed: number, N: number, sizeSigMax: number) {
    const rand = prng(seed);
    const fails: string[] = [];
    const counts: Record<string, { n: number; bpsWrong: number }> = {};
    let containment = 0;
    let consistency = 0;
    let equalNotExact = 0;
    let altWrong = 0;
    let maxRel = 0;
    let maxWrongBps = 0;
    for (let i = 0; i < N; i++) {
      const { book, kind } = topPair(rand, sizeSigMax);
      const bids = toLevels(book.bids);
      const asks = toLevels(book.asks);
      // the reference uses the decimals the doubles stand for (what the implementation receives)
      const refBook: RefBook = {
        bids: [[String(bids[0]![0]), String(bids[0]![1])]],
        asks: [[String(asks[0]![0]), String(asks[0]![1])]],
      };
      if (refBook.bids[0]!.concat(refBook.asks[0]!).some((s) => s.includes("e"))) continue;
      const t = computeTopOfBook(bids, asks);
      const r = refTop(refBook);
      const c = (counts[kind] ??= { n: 0, bpsWrong: 0 });
      c.n++;
      const [bp] = bids[0]!;
      const [ap] = asks[0]!;
      if (!(t.microprice! >= bp && t.microprice! <= ap)) {
        containment++;
        fails.push(`containment ${JSON.stringify(book)}`);
      }
      if (Math.abs(t.microprice! - t.midprice! - t.micropriceDeviation!) > 2 * ulp(t.midprice!) && t.microprice !== ap && t.microprice !== bp) {
        consistency++;
        fails.push(`micro-mid != deviation ${JSON.stringify(book)}`);
      }
      if (kind === "equal" && (t.microprice !== t.midprice || t.micropriceDeviation !== 0)) equalNotExact++;
      // diagnostic only: the same formula with the size difference taken in decimal arithmetic
      const [, bq] = bids[0]!;
      const [, aq] = asks[0]!;
      const altImb = decToNumber(decSub(toDec(bq), toDec(aq))) / decToNumber(decAdd(toDec(bq), toDec(aq)));
      const alt = ((exactDifference(ap, bp) * altImb) / 2 / (bp / 2 + ap / 2)) * 10_000;
      if (!within6(sig6(alt), r.devBps)) altWrong++;
      const relErr = sgn(r.devBps) === 0 ? 0 : errOf(t.micropriceDeviationBps!, r.devBps) / Math.abs(num(r.devBps));
      if (relErr > maxRel) maxRel = relErr;
      if (!within6(sig6(t.micropriceDeviationBps!), r.devBps)) {
        c.bpsWrong++;
        maxWrongBps = Math.max(maxWrongBps, Math.abs(num(r.devBps)));
        if (fails.length < 50) fails.push(`bps ${kind} ${JSON.stringify(book)}: published ${sig6(t.micropriceDeviationBps!)} exact ${num(r.devBps)}`);
      }
      if (Math.sign(t.micropriceDeviation!) !== sgn(r.dev)) fails.push(`sign ${JSON.stringify(book)}`);
    }
    return { fails, counts, containment, consistency, equalNotExact, altWrong, maxRel, maxWrongBps };
  }
  const summary = (r: ReturnType<typeof runPairs>) =>
    `${JSON.stringify(r.counts)} containment=${r.containment} consistency=${r.consistency} equalNotExact=${r.equalNotExact} maxRelErr(bps)=${r.maxRel.toExponential(2)} largest |bps| published wrong=${r.maxWrongBps.toExponential(3)}; with decimal size difference: ${r.altWrong} wrong`;

  it("realistic sizes (<= 9 significant digits, 0-10 decimals): containment, micro - mid == deviation, 6-digit bps correct, 120k pairs", () => {
    const r = runPairs(1215, 120_000, 9);
    console.log(`[r2] microprice realistic: ${summary(r)}`);
    expect(r.containment).toBe(0);
    expect(r.consistency).toBe(0);
    expect(r.equalNotExact).toBe(0);
    expect(r.fails.length, r.fails.slice(0, 6).join("\n")).toBe(0);
  });

  it("adversarial sizes (10-12 significant digits with fractional parts, near-balanced): 6-digit bps must still be correct", () => {
    const r = runPairs(1216, 120_000, 12);
    console.log(`[r2] microprice adversarial: ${summary(r)}`);
    expect(r.containment).toBe(0);
    expect(r.consistency).toBe(0);
    expect(r.equalNotExact).toBe(0);
    expect(r.fails.length, `${r.fails.length} failures\n${r.fails.slice(0, 6).join("\n")}`).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 5. rounded tool output with 16+ significant-digit prices
// ---------------------------------------------------------------------------

describe("rounded tool output with 16-17 significant-digit prices", () => {
  beforeEach(() => {
    resetState();
    pinClock();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("300 books x 3 venues: vwap in [best, worst], buy vwap >= bestAsk, sell vwap <= bestBid, mid/micro inside the spread, fills within the visible side", async () => {
    const rand = prng(1617);
    let book: RefBook = { bids: [["1", "1"]], asks: [["2", "1"]] };
    installFetch(routeBook((c) => fixedBook(book.bids, book.asks)(c)));
    const failures: string[] = [];
    let displayOverQty = 0;
    let displayOverQuote = 0;
    let rawVsParsed = 0;
    let checked = 0;
    for (let i = 0; i < 300; i++) {
      const pd = int(rand, 11, 13);
      const top = digitsInt(rand, int(rand, 16, 17) - pd) * 10n ** BigInt(pd) + digitsInt(rand, pd);
      const sd = int(rand, 0, 8);
      const mk = (start: bigint, dir: bigint, n: number): StrLevel[] =>
        Array.from({ length: n }, (_, j) => [dec(start + dir * BigInt(j * int(rand, 1, 3)), pd), dec(digitsInt(rand, int(rand, 1, 8)), sd)] as StrLevel);
      book = { bids: mk(top, -1n, int(rand, 1, 8)), asks: mk(top + BigInt(int(rand, 1, 3)), 1n, int(rand, 1, 8)) };
      // 17-digit decimals can collapse to the same double: keep each side strictly monotone as doubles
      const mono = (side: StrLevel[], better: (a: number, b: number) => boolean) => {
        const out: StrLevel[] = [];
        for (const l of side) if (out.length === 0 || better(Number(out[out.length - 1]![0]), Number(l[0]))) out.push(l);
        return out;
      };
      book.bids = mono(book.bids, (prev, x) => x < prev);
      book.asks = mono(book.asks, (prev, x) => x > prev);
      if (!(Number(book.bids[0]![0]) < Number(book.asks[0]![0]))) continue;
      const reqs = Array.from({ length: 1 + int(rand, 0, 5) }, () => {
        const side: ExecutionSide = rand() < 0.5 ? "buy" : "sell";
        const unit: AmountUnit = rand() < 0.5 ? "base" : "quote";
        const levels = side === "buy" ? book.asks : book.bids;
        const k = int(rand, 1, levels.length);
        const exact = depthQ(levels, k, unit);
        const scaled = rand() < 0.3 ? exact : mul(exact, qe(`${int(rand, 1, 1999)}e-3`));
        return { side, amount: Number(num(scaled).toPrecision(int(rand, 3, 17))), amount_unit: unit };
      }).filter((x) => x.amount > 0 && x.amount <= 1e15);
      if (reqs.length === 0) continue;
      const venue = VENUES[i % 3]!;
      const r = await orderbook(venue, { estimates: reqs });
      const tag = `case ${i} ${venue}`;
      if (r.isError) {
        failures.push(`${tag}: error ${r.raw.content[0]!.text.slice(0, 200)}`);
        continue;
      }
      const d = r.data;
      const t = d.analytics.topOfBook;
      if (!(t.microprice >= d.bestBid && t.microprice <= d.bestAsk)) failures.push(`${tag}: microprice ${t.microprice} outside [${d.bestBid}, ${d.bestAsk}]`);
      if (!(t.midprice >= d.bestBid && t.midprice <= d.bestAsk)) failures.push(`${tag}: midprice ${t.midprice} outside`);
      for (const [j, e] of d.analytics.executionEstimates.entries()) {
        const req = reqs[j]!;
        const levels = req.side === "buy" ? book.asks : book.bids;
        const totBase = num(depthQ(levels, levels.length, "base"));
        const totQuote = num(depthQ(levels, levels.length, "quote"));
        const lo = Math.min(e.bestPrice, e.worstPrice);
        const hi = Math.max(e.bestPrice, e.worstPrice);
        if (!(e.vwap >= lo && e.vwap <= hi)) failures.push(`${tag}/${j}: vwap ${e.vwap} outside [${lo}, ${hi}]`);
        if (req.side === "buy" && !(e.vwap >= d.bestAsk)) failures.push(`${tag}/${j}: buy vwap ${e.vwap} < bestAsk ${d.bestAsk}`);
        if (req.side === "sell" && !(e.vwap <= d.bestBid)) failures.push(`${tag}/${j}: sell vwap ${e.vwap} > bestBid ${d.bestBid}`);
        // QA round 3: the tool rounds filledQuantity and filledQuoteNotional to 15 significant digits (were 12 / 10)
        // and there is no fill tolerance any more. Bound each by the visible total at the same display precision,
        // with only a few ulps of float-conversion slack (the 1e-12 tolerance factor is gone).
        const bound = (tot: number, digits: number) => {
          const raw = tot * (1 + 4 * Number.EPSILON);
          return Math.max(raw, Number(raw.toPrecision(digits)));
        };
        if (!(e.filledQuantity <= bound(totBase, 15))) failures.push(`${tag}/${j}: filledQuantity ${e.filledQuantity} > visible ${totBase}`);
        if (!(e.filledQuoteNotional <= bound(totQuote, 15))) failures.push(`${tag}/${j}: filledQuoteNotional ${e.filledQuoteNotional} > visible ${totQuote}`);
        if (e.filledQuantity > totBase * (1 + 1e-12)) displayOverQty++;
        if (e.filledQuoteNotional > totQuote * (1 + 1e-12)) displayOverQuote++;
        checked++;
        if (e.status === "complete") {
          if (req.amount_unit === "base" && e.filledQuantity !== req.amount) failures.push(`${tag}/${j}: complete base filledQuantity ${e.filledQuantity} != ${req.amount}`);
          if (req.amount_unit === "quote" && e.filledQuoteNotional !== req.amount) failures.push(`${tag}/${j}: complete quote filledQuoteNotional != amount`);
        }
        // QA round 3: status agrees with the exact walk exactly (no tolerance), as do levels consumed and worst price.
        // The server parses each 16-17 digit price string to a double, so the book it walks is the as-parsed decimal
        // book (String(Number(x))). Levels/worst are compared against an exact walk of THAT book; status against both.
        const ref = refExec(book, req.side, decimal(qd(req.amount), 400), req.amount_unit);
        const parsed: RefBook = {
          bids: book.bids.map(([p, s]) => [decimal(qd(Number(p)), 400), decimal(qd(Number(s)), 400)] as StrLevel),
          asks: book.asks.map(([p, s]) => [decimal(qd(Number(p)), 400), decimal(qd(Number(s)), 400)] as StrLevel),
        };
        const refP = refExec(parsed, req.side, decimal(qd(req.amount), 400), req.amount_unit);
        if (ref.levelsConsumed !== refP.levelsConsumed || ref.complete !== refP.complete) rawVsParsed++;
        if (!refP.complete && e.status !== "partial") failures.push(`${tag}/${j}: exact walk partial (unfilled ${decimal(refP.unfilled, 40)}) but ${e.status}`);
        if (refP.complete && e.status !== "complete") failures.push(`${tag}/${j}: exact walk complete but ${e.status}`);
        if (e.levelsConsumed !== refP.levelsConsumed) failures.push(`${tag}/${j}: levelsConsumed ${e.levelsConsumed} != exact ${refP.levelsConsumed}`);
        if (e.worstPrice !== Number(refP.worstPrice)) failures.push(`${tag}/${j}: worstPrice ${e.worstPrice} != exact ${refP.worstPrice}`);
      }
      expect(r.raw.content[0]!.text).not.toMatch(/NaN|Infinity/);
    }
    console.log(`[r2] tool 16-17 digit prices: ${checked} estimates; display rounding above the raw visible total: filledQuantity ${displayOverQty}, filledQuoteNotional ${displayOverQuote}; raw-string vs as-parsed exact walks differ (input price quantisation) in ${rawVsParsed}`);
    expect(checked).toBeGreaterThan(500);
    expect(failures.length, `${failures.length}\n${failures.slice(0, 6).join("\n")}`).toBe(0);
  });
});
