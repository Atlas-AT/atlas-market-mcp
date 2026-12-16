/**
 * Exact decimal arithmetic for the few places where binary floating point
 * gives a visibly wrong answer: 0.7 + 0.1 is 0.7999999999999999 and
 * 100.1 x 3 is 300.29999999999995 in doubles.
 *
 * Exchange prices, sizes and order amounts are decimals. Every finite double
 * has an exact shortest decimal form, so a value is held as an integer count
 * of 10^-places units (a BigInt) and sums, differences, products and
 * comparisons are exact. No tolerance is involved anywhere.
 */

export interface Dec {
  /** The value is n x 10^-p. */
  n: bigint;
  p: number;
}

export const DEC_ZERO: Dec = { n: 0n, p: 0 };

function pow10(exponent: number): bigint {
  return 10n ** BigInt(exponent);
}

/** Exact decimal form of a finite number (its shortest round-trip representation). */
export function dec(value: number): Dec {
  if (!Number.isFinite(value)) throw new RangeError("dec() needs a finite number");
  const text = String(value);
  const e = text.indexOf("e");
  const mantissa = e === -1 ? text : text.slice(0, e);
  const exponent = e === -1 ? 0 : Number(text.slice(e + 1));
  const negative = mantissa.startsWith("-");
  const unsigned = negative ? mantissa.slice(1) : mantissa;
  const dot = unsigned.indexOf(".");
  const digits = dot === -1 ? unsigned : unsigned.slice(0, dot) + unsigned.slice(dot + 1);
  const fraction = dot === -1 ? 0 : unsigned.length - dot - 1;
  let n = BigInt(digits);
  let p = fraction - exponent;
  if (p < 0) {
    n *= pow10(-p);
    p = 0;
  }
  return { n: negative ? -n : n, p };
}

function align(a: Dec, b: Dec): [bigint, bigint, number] {
  if (a.p === b.p) return [a.n, b.n, a.p];
  return a.p > b.p ? [a.n, b.n * pow10(a.p - b.p), a.p] : [a.n * pow10(b.p - a.p), b.n, b.p];
}

export function decAdd(a: Dec, b: Dec): Dec {
  const [x, y, p] = align(a, b);
  return { n: x + y, p };
}

export function decSub(a: Dec, b: Dec): Dec {
  const [x, y, p] = align(a, b);
  return { n: x - y, p };
}

export function decMul(a: Dec, b: Dec): Dec {
  return { n: a.n * b.n, p: a.p + b.p };
}

/** Negative, zero or positive as a is below, equal to or above b. */
export function decCmp(a: Dec, b: Dec): number {
  const [x, y] = align(a, b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Nearest double to the exact value (correctly rounded by the number parser). */
export function decToNumber(a: Dec): number {
  return Number(`${a.n.toString()}e-${a.p}`);
}

/**
 * (a - b) / (a + b) for non-negative finite a and b, with the difference and
 * the sum taken exactly so that nearly equal inputs do not lose digits to
 * cancellation. Null when a + b is zero.
 */
export function decimalImbalance(a: number, b: number): number | null {
  if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b < 0) {
    throw new RangeError("decimalImbalance needs finite, non-negative inputs");
  }
  return decImbalance(dec(a), dec(b));
}

/** (x - y) / (x + y) for non-negative exact decimals. Null when x + y is zero. */
export function decImbalance(x: Dec, y: Dec): number | null {
  if (x.n < 0n || y.n < 0n) throw new RangeError("decImbalance needs non-negative inputs");
  const [nx, ny] = align(x, y);
  const sum = nx + ny;
  if (sum <= 0n) return null;
  const diff = nx - ny;
  if (diff === 0n) return 0;
  // Integer division carried to at least 20 significant digits, however small the ratio, then converted
  // once. |diff| <= sum exactly, so the result is within [-1, 1] by construction.
  const magnitude = diff < 0n ? -diff : diff;
  const scale = 20 + Math.max(0, sum.toString().length - magnitude.toString().length);
  const quotient = (diff * pow10(scale)) / sum;
  return Number(`${quotient.toString()}e-${scale}`);
}
