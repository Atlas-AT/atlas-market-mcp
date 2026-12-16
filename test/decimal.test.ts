/**
 * QA round 3 (v0.3.0): src/orderbook/decimal.ts against an independent BigInt
 * rational reference, and the exact-decimal book walk in estimateExecution.
 *
 * Every expectation is computed with BigInt rationals built from decimal
 * strings (test/analytics-ref.ts) or from String(x); nothing here re-uses
 * decimal.ts to compute an expected value. Loops are seeded and bounded
 * (<= 5,000 iterations; BigInt operands below 1e30 in the arithmetic loops).
 */
import { describe, expect, it } from "vitest";
import { analyzeLiquidity, estimateExecution, MAX_ESTIMATE_AMOUNT, type AmountUnit, type ExecutionSide } from "../src/orderbook/analytics.js";
import { DEC_ZERO, dec, decAdd, decCmp, decimalImbalance, decMul, decSub, decToNumber, type Dec } from "../src/orderbook/decimal.js";
import { add, cmp, decimal, div, mul, prng, q, qs, refExec, sub, toLevels, type Q, type RefBook, type StrLevel } from "./analytics-ref.js";

// ---------------------------------------------------------------------------
// helpers (BigInt only)
// ---------------------------------------------------------------------------

/** Exact rational of any JS number string, exponent forms included. */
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
const qd = (x: number): Q => qe(String(x));
/** The rational a Dec stands for. */
const qOf = (a: Dec): Q => q(a.n, 10n ** BigInt(a.p));
const eqQ = (a: Q, b: Q) => cmp(a, b) === 0;
const absQ = (a: Q): Q => (a.n < 0n ? q(-a.n, a.d) : a);
const int = (rand: () => number, lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
function digitsInt(rand: () => number, digits: number): bigint {
  let s = String(int(rand, 1, 9));
  for (let i = 1; i < digits; i++) s += String(int(rand, 0, 9));
  return BigInt(s);
}
/** n x 10^-places as a plain decimal string. */
function plain(n: bigint, places: number): string {
  return decimal(q(n, 10n ** BigInt(places)), places + 1);
}
/** Plain decimal string of the shortest round-trip form of a double. */
const plainOf = (x: number): string => decimal(qd(x), 400);

/** A double with a random sign, 1-17 significant digits, and a decimal exponent in [loExp, hiExp]. */
function randomDouble(rand: () => number, loExp: number, hiExp: number, signed = true): number {
  const digits = int(rand, 1, 17);
  const mant = digitsInt(rand, digits).toString();
  const e = int(rand, loExp, hiExp);
  const x = Number(`${signed && rand() < 0.5 ? "-" : ""}${mant[0]}.${mant.slice(1) || "0"}e${e}`);
  return x;
}

// ---------------------------------------------------------------------------
// 1. round trip
// ---------------------------------------------------------------------------

describe("dec / decToNumber round trip", () => {
  it("decToNumber(dec(x)) === x for 5,000 seeded random doubles across the exponent range (exponent forms included)", () => {
    const rand = prng(31337);
    const bits = new DataView(new ArrayBuffer(8));
    let n = 0;
    let exponentForms = 0;
    const failures: string[] = [];
    while (n < 5000) {
      let x: number;
      if (n % 2 === 0) {
        // random bit patterns: every exponent, subnormals included
        bits.setUint32(0, Math.floor(rand() * 2 ** 32));
        bits.setUint32(4, Math.floor(rand() * 2 ** 32));
        x = bits.getFloat64(0);
        if (!Number.isFinite(x)) continue;
      } else {
        x = randomDouble(rand, -320, 308);
        if (!Number.isFinite(x)) continue;
      }
      if (String(x).includes("e")) exponentForms++;
      const back = decToNumber(dec(x));
      if (!(back === x)) failures.push(`${x} -> ${back}`);
      // the Dec is exactly the shortest decimal of x
      if (!eqQ(qOf(dec(x)), qd(x))) failures.push(`${x}: dec value is not String(x)`);
      n++;
    }
    expect(exponentForms).toBeGreaterThan(2000);
    expect(failures, failures.slice(0, 5).join("\n")).toEqual([]);
  });

  it("specific forms: 1e21, 1e-7, 5e-324, MAX_VALUE, MIN_VALUE, 0.1, 123.456, 1e15, -1.5e-10", () => {
    for (const x of [1e21, 1e-7, 5e-324, Number.MAX_VALUE, Number.MIN_VALUE, 0.1, 123.456, 1e15, -1.5e-10, 1.7976931348623157e308, 2.2250738585072014e-308]) {
      expect(decToNumber(dec(x)), String(x)).toBe(x);
      expect(eqQ(qOf(dec(x)), qd(x)), String(x)).toBe(true);
    }
  });

  it("-0: decToNumber(dec(-0)) === -0 (sign of zero is not preserved: the result is +0)", () => {
    const back = decToNumber(dec(-0));
    expect(back === -0).toBe(true);
    expect(back === 0).toBe(true);
    // characterisation: Object.is(back, -0) is false; harmless for prices, sizes and amounts (all > 0)
    expect(Object.is(back, 0)).toBe(true);
  });

  it("dec rejects NaN and +/-Infinity with RangeError; DEC_ZERO is 0", () => {
    for (const x of [NaN, Infinity, -Infinity]) expect(() => dec(x)).toThrow(RangeError);
    expect(decToNumber(DEC_ZERO)).toBe(0);
    expect(decCmp(DEC_ZERO, dec(0))).toBe(0);
    expect(decCmp(DEC_ZERO, dec(5e-324))).toBe(-1);
  });
});

// ---------------------------------------------------------------------------
// 2. add / sub / mul / cmp exact
// ---------------------------------------------------------------------------

describe("decAdd / decSub / decMul / decCmp exact against BigInt (2,000 pairs)", () => {
  it("2,000 seeded pairs with up to 17 significant digits in 1e-12 .. 1e15 (signed)", () => {
    const rand = prng(4242);
    const failures: string[] = [];
    let n = 0;
    while (n < 2000) {
      const a = randomDouble(rand, -12, 15);
      const b = n % 10 === 0 ? a : n % 10 === 1 ? -a : randomDouble(rand, -12, 15);
      const da = dec(a);
      const db = dec(b);
      // keep BigInt operands below 1e30
      const bound = 10n ** 30n;
      const absn = (x: bigint) => (x < 0n ? -x : x);
      if (absn(da.n) >= bound || absn(db.n) >= bound) continue;
      const qa = qd(a);
      const qb = qd(b);
      const tag = `${a} ${b}`;
      if (!eqQ(qOf(decAdd(da, db)), add(qa, qb))) failures.push(`add ${tag}`);
      if (!eqQ(qOf(decSub(da, db)), sub(qa, qb))) failures.push(`sub ${tag}`);
      if (!eqQ(qOf(decMul(da, db)), mul(qa, qb))) failures.push(`mul ${tag}`);
      if (decCmp(da, db) !== cmp(qa, qb)) failures.push(`cmp ${tag}: ${decCmp(da, db)} vs ${cmp(qa, qb)}`);
      if (decCmp(db, da) !== -cmp(qa, qb)) failures.push(`cmp antisym ${tag}`);
      // converted once, the sum is the correctly rounded double of the exact sum
      const s = decToNumber(decAdd(da, db));
      const exactStr = decimal(add(qa, qb), 400);
      if (s !== Number(exactStr)) failures.push(`add->number ${tag}: ${s} vs ${Number(exactStr)}`);
      n++;
    }
    expect(failures, failures.slice(0, 6).join("\n")).toEqual([]);
  });

  it("classic float traps are exact: 0.1+0.2, 0.7+0.1, 100.1x3, 0.3-0.1, 1e-8+2e-8", () => {
    expect(decToNumber(decAdd(dec(0.1), dec(0.2)))).toBe(0.3);
    expect(decToNumber(decAdd(dec(0.7), dec(0.1)))).toBe(0.8);
    expect(decToNumber(decMul(dec(100.1), dec(3)))).toBe(300.3);
    expect(decToNumber(decSub(dec(0.3), dec(0.1)))).toBe(0.2);
    expect(decToNumber(decAdd(dec(1e-8), dec(2e-8)))).toBe(3e-8);
    expect(decCmp(decAdd(dec(0.1), dec(0.2)), dec(0.3))).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 3. decimalImbalance
// ---------------------------------------------------------------------------

describe("decimalImbalance against an exact rational reference", () => {
  /** |published - exact| within half a unit of the 12th significant digit of exact. */
  function within12(published: number, exact: Q): boolean {
    if (exact.n === 0n) return published === 0;
    const x = Math.abs(Number(decimal(q(exact.n * 10n ** 40n / exact.d, 10n ** 40n), 41)));
    const e = Math.floor(Math.log10(x));
    // half unit of the 12th digit, as an exact rational
    const half = e - 11 >= 0 ? q(5n * 10n ** BigInt(e - 11), 10n) : q(5n, 10n ** BigInt(11 - e + 1));
    return cmp(absQ(sub(qd(published), exact)), half) <= 0;
  }

  it("2,000 seeded pairs (40% near-balanced): in [-1, 1], antisymmetric, 0 iff equal, correct to 12 significant digits", () => {
    const rand = prng(9001);
    const failures: string[] = [];
    let near = 0;
    for (let i = 0; i < 2000; i++) {
      const places = int(rand, 0, 10);
      const an = digitsInt(rand, int(rand, 1, 15));
      let bn: bigint;
      const r = rand();
      if (r < 0.05) bn = an;
      else if (r < 0.45) {
        const d = BigInt(int(rand, 1, 3));
        bn = rand() < 0.5 ? an + d : an > d ? an - d : an + d;
        near++;
      } else bn = digitsInt(rand, int(rand, 1, 15));
      const a = Number(plain(an, places));
      const b = Number(plain(bn, places));
      const qa = qd(a);
      const qb = qd(b);
      const got = decimalImbalance(a, b);
      const rev = decimalImbalance(b, a);
      const tag = `(${a}, ${b})`;
      if (got === null || rev === null) {
        failures.push(`${tag}: null`);
        continue;
      }
      if (!(got >= -1 && got <= 1)) failures.push(`${tag}: ${got} outside [-1, 1]`);
      if (rev !== -got) failures.push(`${tag}: not antisymmetric ${got} vs ${rev}`);
      if (eqQ(qa, qb) !== (got === 0)) failures.push(`${tag}: equal=${eqQ(qa, qb)} but ${got}`);
      const exact = div(sub(qa, qb), add(qa, qb));
      if (!within12(got, exact)) failures.push(`${tag}: ${got} vs exact ${decimal(q(exact.n * 10n ** 30n / exact.d, 10n ** 30n), 31)}`);
    }
    expect(near).toBeGreaterThan(600);
    expect(failures, failures.slice(0, 6).join("\n")).toEqual([]);
  });

  it("null only when both are 0; one side 0 gives exactly +/-1; extremes stay finite", () => {
    expect(decimalImbalance(0, 0)).toBeNull();
    expect(decimalImbalance(1, 0)).toBe(1);
    expect(decimalImbalance(0, 1)).toBe(-1);
    expect(decimalImbalance(5e-324, 0)).toBe(1);
    expect(decimalImbalance(1e300, 1e300)).toBe(0);
    expect(decimalImbalance(1e300, 1e-300)).toBe(1);
    expect(decimalImbalance(1.7976931348623157e308, 5e-324)).toBe(1);
    const v = decimalImbalance(1.0000000000000002, 1);
    expect(v).not.toBeNull();
    expect(v! > 0 && v! < 1e-15).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 4. book walk exact against a BigInt reference
// ---------------------------------------------------------------------------

function randomDecimalBook(rand: () => number): RefBook {
  const pd = int(rand, 0, 6);
  const sd = int(rand, 0, 8);
  const top = digitsInt(rand, int(rand, 2, 8)) + 10n;
  const spread = BigInt(int(rand, 1, 5));
  const mk = (start: bigint, dir: bigint, n: number): StrLevel[] => {
    const out: StrLevel[] = [];
    let p = start;
    for (let j = 0; j < n; j++) {
      if (p <= 0n) break;
      out.push([plain(p, pd), plain(digitsInt(rand, int(rand, 1, 8)), sd)]);
      p += dir * BigInt(int(rand, 1, 5));
    }
    return out;
  };
  return { bids: mk(top, -1n, int(rand, 1, 12)), asks: mk(top + spread, 1n, int(rand, 1, 12)) };
}

describe("estimateExecution: exact-depth and depth-plus-one-step orders vs a BigInt reference walk", () => {
  it("1,000 random decimal books, base and quote, steps 1 .. 1e-12: status, levelsConsumed, worstPrice exact", () => {
    const rand = prng(20261216);
    const failures: string[] = [];
    let cases = 0;
    let skipped = 0;
    let partials = 0;
    for (let i = 0; i < 1000; i++) {
      const book = randomDecimalBook(rand);
      if (book.bids.length === 0) continue;
      const side: ExecutionSide = rand() < 0.5 ? "buy" : "sell";
      const unit: AmountUnit = rand() < 0.5 ? "base" : "quote";
      const levels = side === "buy" ? book.asks : book.bids;
      const k = int(rand, 1, levels.length);
      let depth = q(0n);
      for (const [p, s] of levels.slice(0, k)) depth = add(depth, unit === "base" ? qs(s) : mul(qs(p), qs(s)));
      const step = q(1n, 10n ** BigInt(int(rand, 0, 12)));
      const bids = toLevels(book.bids);
      const asks = toLevels(book.asks);
      for (const target of [depth, add(depth, step)]) {
        const amountStr = decimal(target, 400);
        const amount = Number(amountStr);
        // only amounts whose double IS the intended decimal (a 20-digit decimal cannot be passed as a number)
        if (plainOf(amount) !== amountStr || !(amount > 0) || amount > MAX_ESTIMATE_AMOUNT) {
          skipped++;
          continue;
        }
        const ref = refExec(book, side, amountStr, unit);
        const e = estimateExecution(bids, asks, { side, amount, amountUnit: unit }, { midprice: null });
        cases++;
        const tag = `book ${i} ${side} ${unit} ${amountStr} k=${k}/${levels.length}`;
        if (e.status !== (ref.complete ? "complete" : "partial")) failures.push(`${tag}: status ${e.status}, ref complete=${ref.complete}`);
        if (e.levelsConsumed !== ref.levelsConsumed) failures.push(`${tag}: levels ${e.levelsConsumed} vs ${ref.levelsConsumed}`);
        if (e.worstPrice !== Number(ref.worstPrice)) failures.push(`${tag}: worst ${e.worstPrice} vs ${ref.worstPrice}`);
        if (!ref.complete) {
          partials++;
          // the shortfall is reported exactly (correctly rounded once)
          if (e.unfilledAmount !== Number(decimal(ref.unfilled, 400))) failures.push(`${tag}: unfilled ${e.unfilledAmount} vs ${decimal(ref.unfilled, 400)}`);
          if (!(e.fillPct < 100)) failures.push(`${tag}: partial with fillPct ${e.fillPct}`);
        } else {
          if (e.unfilledAmount !== 0 || e.fillPct !== 100) failures.push(`${tag}: complete with unfilled ${e.unfilledAmount} fillPct ${e.fillPct}`);
        }
        if (target === depth && (e.status !== "complete" || e.levelsConsumed !== k)) failures.push(`${tag}: exact depth not complete at k`);
      }
    }
    expect(cases).toBeGreaterThan(1500);
    expect(partials).toBeGreaterThan(100);
    expect(skipped).toBeLessThan(500);
    expect(failures, `${failures.length} failures\n${failures.slice(0, 6).join("\n")}`).toEqual([]);
  });

  it("one size step above the whole visible side is partial with unfilledAmount exactly that step (base and quote)", () => {
    const bids: [number, number][] = [[100, 1], [99.5, 0.3]];
    const asks: [number, number][] = [[101, 0.7], [101.5, 0.1]];
    for (const step of [1, 1e-3, 1e-8, 1e-12]) {
      const b = estimateExecution(bids, asks, { side: "buy", amount: Number(decimal(add(qs("0.8"), qe(String(step))), 40)), amountUnit: "base" }, { midprice: null });
      expect(b.status, `base ${step}`).toBe("partial");
      expect(b.unfilledAmount, `base ${step}`).toBe(step);
      expect(b.levelsConsumed).toBe(2);
      // sell quote: depth 100 + 29.85 = 129.85
      const s = estimateExecution(bids, asks, { side: "sell", amount: Number(decimal(add(qs("129.85"), qe(String(step))), 40)), amountUnit: "quote" }, { midprice: null });
      expect(s.status, `quote ${step}`).toBe("partial");
      expect(s.unfilledAmount, `quote ${step}`).toBe(step);
    }
    const exact = estimateExecution(bids, asks, { side: "sell", amount: 129.85, amountUnit: "quote" }, { midprice: null });
    expect(exact.status).toBe("complete");
    expect(exact.levelsConsumed).toBe(2);
    expect(exact.worstPrice).toBe(99.5);
  });
});

// ---------------------------------------------------------------------------
// 5. extreme sizes
// ---------------------------------------------------------------------------

describe("1e300-size book", () => {
  const finiteDeep = (v: unknown): boolean => {
    if (typeof v === "number") return Number.isFinite(v);
    if (v === null || typeof v !== "object") return true;
    return Object.values(v as Record<string, unknown>).every(finiteDeep);
  };

  it("analyzeLiquidity and estimates on 1e300 sizes do not throw and produce no NaN/Infinity", () => {
    const bids: [number, number][] = [[45000, 1e300], [44999.5, 1e300]];
    const asks: [number, number][] = [[45000.5, 1e300], [45001, 1e300]];
    const estimates = [
      { side: "buy" as const, amount: MAX_ESTIMATE_AMOUNT, amountUnit: "base" as const },
      { side: "sell" as const, amount: MAX_ESTIMATE_AMOUNT, amountUnit: "quote" as const },
      { side: "buy" as const, amount: 1e-12, amountUnit: "quote" as const },
      { side: "sell" as const, amount: 1, amountUnit: "base" as const },
    ];
    let out!: ReturnType<typeof analyzeLiquidity>;
    expect(() => {
      out = analyzeLiquidity(bids, asks, { bandsBps: [0.1, 5, 1000], estimates });
    }).not.toThrow();
    expect(finiteDeep(out)).toBe(true);
    expect(JSON.stringify(out)).not.toMatch(/NaN|Infinity/);
    for (const e of out.executionEstimates) {
      expect(e.status).toBe("complete");
      expect(e.levelsConsumed).toBe(1);
    }
    // 1e300 x 1e300 size book with price 1e10: notional 1e310 is not a double; still no throw, and the walk is exact
    const huge = estimateExecution([[1e10, 1e300]], [[1.1e10, 1e300]], { side: "buy", amount: 1e15, amountUnit: "quote" }, { midprice: null });
    expect(huge.status).toBe("complete");
    expect(finiteDeep(huge)).toBe(true);
  });
});
