/**
 * Independent reference arithmetic for the Phase B analytics tests.
 *
 * Exact rationals over BigInt, built from the same decimal strings the
 * exchanges send. Nothing here calls src/orderbook/analytics.ts: expected
 * values are re-derived from the definitions so that a wrong formula in the
 * code under test makes the tests fail.
 */

/** mulberry32, identical to test/obhelpers.ts prng (duplicated so this module has no vitest import). */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface Q {
  n: bigint;
  d: bigint; // always > 0
}

function gcd(a: bigint, b: bigint): bigint {
  a = a < 0n ? -a : a;
  b = b < 0n ? -b : b;
  while (b !== 0n) [a, b] = [b, a % b];
  return a;
}

export function q(n: bigint, d: bigint = 1n): Q {
  if (d === 0n) throw new Error("division by zero");
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  const g = gcd(n, d) || 1n;
  return { n: n / g, d: d / g };
}

/** Exact rational from a plain decimal string ("0.00123", "45390.1"). */
export function qs(s: string): Q {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new Error(`not a plain decimal: ${s}`);
  const frac = m[3] ?? "";
  const n = BigInt(m[2]! + frac) * (m[1] === "-" ? -1n : 1n);
  return q(n, 10n ** BigInt(frac.length));
}

export const ZERO = q(0n);
export const add = (a: Q, b: Q): Q => q(a.n * b.d + b.n * a.d, a.d * b.d);
export const sub = (a: Q, b: Q): Q => q(a.n * b.d - b.n * a.d, a.d * b.d);
export const mul = (a: Q, b: Q): Q => q(a.n * b.n, a.d * b.d);
export const div = (a: Q, b: Q): Q => q(a.n * b.d, a.d * b.n);
export const cmp = (a: Q, b: Q): number => {
  const l = a.n * b.d;
  const r = b.n * a.d;
  return l < r ? -1 : l > r ? 1 : 0;
};
export const minQ = (a: Q, b: Q): Q => (cmp(a, b) <= 0 ? a : b);
export const isZero = (a: Q): boolean => a.n === 0n;

/** Nearest double to the rational (via a 30-significant-digit decimal string). */
export function num(a: Q): number {
  if (a.n === 0n) return 0;
  const neg = a.n < 0n;
  let n = neg ? -a.n : a.n;
  const d = a.d;
  // scale so the integer quotient carries >= 30 digits
  const digitsN = n.toString().length;
  const digitsD = d.toString().length;
  const shift = Math.max(0, 32 - (digitsN - digitsD));
  const scaled = (n * 10n ** BigInt(shift)) / d;
  const text = `${neg ? "-" : ""}${scaled.toString()}e-${shift}`;
  return Number(text);
}

/** Exact decimal string of a rational whose denominator divides 10^k (throws otherwise). */
export function decimal(a: Q, maxPlaces = 60): string {
  for (let k = 0; k <= maxPlaces; k++) {
    const scale = 10n ** BigInt(k);
    if ((a.n * scale) % a.d === 0n) {
      const units = (a.n * scale) / a.d;
      const neg = units < 0n;
      const digits = (neg ? -units : units).toString().padStart(k + 1, "0");
      const s = k === 0 ? digits : `${digits.slice(0, digits.length - k)}.${digits.slice(digits.length - k)}`;
      return (neg ? "-" : "") + s;
    }
  }
  throw new Error("not a finite decimal");
}

// ---------------------------------------------------------------------------
// Books as exact decimal strings
// ---------------------------------------------------------------------------

export type StrLevel = [string, string];

export interface RefBook {
  bids: StrLevel[]; // best first
  asks: StrLevel[]; // best first
}

export const toLevels = (side: StrLevel[]): [number, number][] => side.map(([p, s]) => [Number(p), Number(s)]);

export interface RefBand {
  lower: Q;
  upper: Q;
  bidQty: Q;
  askQty: Q;
  bidNotional: Q;
  askNotional: Q;
  bidLevels: number;
  askLevels: number;
  bidCoverage: "complete" | "partial" | "unknown";
  askCoverage: "complete" | "partial" | "unknown";
}

export function refMid(book: RefBook): Q {
  return div(add(qs(book.bids[0]![0]), qs(book.asks[0]![0])), q(2n));
}

/** Exact band from the definition: bids >= M(1-B/1e4) and asks <= M(1+B/1e4) are inside. */
export function refBand(book: RefBook, bpsDecimal: string): RefBand {
  const M = refMid(book);
  const B = div(qs(bpsDecimal), q(10000n));
  const lower = mul(M, sub(q(1n), B));
  const upper = mul(M, add(q(1n), B));
  const side = (levels: StrLevel[], inside: (p: Q) => boolean) => {
    let qty = ZERO;
    let notional = ZERO;
    let count = 0;
    let beyond = false;
    for (const [ps, ss] of levels) {
      const p = qs(ps);
      if (!inside(p)) {
        beyond = true;
        continue; // keep scanning: the reference does not rely on sort order to decide membership
      }
      qty = add(qty, qs(ss));
      notional = add(notional, mul(p, qs(ss)));
      count++;
    }
    const coverage: "complete" | "partial" | "unknown" = levels.length === 0 ? "unknown" : beyond ? "complete" : "partial";
    return { qty, notional, count, coverage };
  };
  const b = side(book.bids, (p) => cmp(p, lower) >= 0);
  const a = side(book.asks, (p) => cmp(p, upper) <= 0);
  return {
    lower,
    upper,
    bidQty: b.qty,
    askQty: a.qty,
    bidNotional: b.notional,
    askNotional: a.notional,
    bidLevels: b.count,
    askLevels: a.count,
    bidCoverage: b.coverage,
    askCoverage: a.coverage,
  };
}

export function refImbalance(a: Q, b: Q): Q | null {
  const s = add(a, b);
  return isZero(s) ? null : div(sub(a, b), s);
}

export interface RefTop {
  mid: Q;
  micro: Q;
  dev: Q;
  devBps: Q;
  imb: Q;
}

export function refTop(book: RefBook): RefTop {
  const [bp, bq] = book.bids[0]!.map(qs) as [Q, Q];
  const [ap, aq] = book.asks[0]!.map(qs) as [Q, Q];
  const mid = div(add(bp, ap), q(2n));
  const micro = div(add(mul(ap, bq), mul(bp, aq)), add(bq, aq));
  const dev = sub(micro, mid);
  return { mid, micro, dev, devBps: mul(div(dev, mid), q(10000n)), imb: div(sub(bq, aq), add(bq, aq)) };
}

export interface RefExec {
  complete: boolean;
  filledQty: Q;
  filledNotional: Q;
  unfilled: Q; // in the requested unit
  levelsConsumed: number;
  worstPrice: string | null;
  vwap: Q | null;
}

/** Exact book walk. amount is a decimal string in the requested unit. */
export function refExec(book: RefBook, side: "buy" | "sell", amountStr: string, unit: "base" | "quote"): RefExec {
  const levels = side === "buy" ? book.asks : book.bids;
  let remaining = qs(amountStr);
  let filledQty = ZERO;
  let filledNotional = ZERO;
  let levelsConsumed = 0;
  let worstPrice: string | null = null;
  for (const [ps, ss] of levels) {
    if (isZero(remaining)) break;
    const p = qs(ps);
    const s = qs(ss);
    levelsConsumed++;
    worstPrice = ps;
    if (unit === "base") {
      const take = minQ(s, remaining);
      filledQty = add(filledQty, take);
      filledNotional = add(filledNotional, mul(take, p));
      remaining = sub(remaining, take);
    } else {
      const cap = mul(p, s);
      if (cmp(cap, remaining) >= 0) {
        filledQty = add(filledQty, div(remaining, p));
        filledNotional = add(filledNotional, remaining);
        remaining = ZERO;
      } else {
        filledQty = add(filledQty, s);
        filledNotional = add(filledNotional, cap);
        remaining = sub(remaining, cap);
      }
    }
  }
  return {
    complete: isZero(remaining),
    filledQty,
    filledNotional,
    unfilled: remaining,
    levelsConsumed,
    worstPrice,
    vwap: isZero(filledQty) ? null : div(filledNotional, filledQty),
  };
}

/** Exact direction-adjusted slippage in bps. */
export function refSlippage(side: "buy" | "sell", vwap: Q, ref: Q): Q {
  const diff = side === "buy" ? sub(vwap, ref) : sub(ref, vwap);
  return mul(div(diff, ref), q(10000n));
}

// ---------------------------------------------------------------------------
// Random valid books on a decimal grid
// ---------------------------------------------------------------------------

export interface GenOpts {
  minLevels?: number;
  maxLevels?: number;
}

/** A random valid (uncrossed, two-sided) book whose prices and sizes are exact decimals. */
export function randomBook(rand: () => number, opts: GenOpts = {}): RefBook {
  const minL = opts.minLevels ?? 1;
  const maxL = opts.maxLevels ?? 40;
  const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
  const pd = int(0, 8); // price decimals
  const sd = int(0, 6); // size decimals
  // price units between 1e3 and 1e7 ticks -> relative tick between 1e-7 and 1e-3
  const mag = int(3, 7);
  const bidTop = BigInt(int(10 ** (mag - 1) + 50, 10 ** mag));
  const spread = BigInt(int(1, 20));
  const nb = int(minL, maxL);
  const na = int(minL, maxL);
  const sizeUnits = () => {
    const r = rand();
    // mixture of magnitudes, including huge sizes
    const units = r < 0.1 ? int(1, 9) : r < 0.9 ? int(1, 1_000_000) : int(1, 2_000_000_000);
    return BigInt(units);
  };
  const fmtP = (u: bigint) => decimal(q(u, 10n ** BigInt(pd)));
  const fmtS = (u: bigint) => decimal(q(u, 10n ** BigInt(sd)));
  const bids: StrLevel[] = [];
  let p = bidTop;
  for (let i = 0; i < nb && p > 0n; i++) {
    bids.push([fmtP(p), fmtS(sizeUnits())]);
    p -= BigInt(int(1, 5));
  }
  const asks: StrLevel[] = [];
  p = bidTop + spread;
  for (let i = 0; i < na; i++) {
    asks.push([fmtP(p), fmtS(sizeUnits())]);
    p += BigInt(int(1, 5));
  }
  return { bids, asks };
}

/** Relative closeness with an absolute floor. */
export function close(actual: number, expected: number, rel = 1e-9, abs = 0): boolean {
  if (actual === expected) return true;
  return Math.abs(actual - expected) <= Math.max(abs, rel * Math.max(Math.abs(actual), Math.abs(expected)));
}

/** Unit in the last place of x. */
export function ulp(x: number): number {
  x = Math.abs(x);
  if (x === 0) return Number.MIN_VALUE;
  const e = Math.floor(Math.log2(x));
  return 2 ** (e - 52);
}

/** Round to n significant digits, the way the tool layer documents it. */
export function sig(x: number, n: number): number {
  return x === 0 || !Number.isFinite(x) ? x : Number(x.toPrecision(n));
}
