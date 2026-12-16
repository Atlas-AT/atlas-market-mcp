import { MarketError } from "../errors.js";
import type { Level } from "../exchanges/types.js";

/**
 * Shared, exchange-independent order-book validation and snapshot integrity.
 *
 * Every adapter extracts raw [price, size] pairs from its own payload shape and
 * hands them to `validateBook`, so all venues are held to the same rules:
 *
 *   - prices are finite and strictly positive, sizes finite and non-negative
 *   - numeric strings must be plain decimals ("0.00123"), as all three venues
 *     document; signs, exponents, hex, whitespace and empty strings are rejected
 *   - a price may appear only once per side (duplicates are never aggregated)
 *   - zero-size levels are dropped before anything is derived from the book
 *   - bids are sorted descending and asks ascending
 *
 * A malformed snapshot is rejected with a typed `upstream_error`; nothing is
 * clamped or repaired.
 */

export type BookSide = "bids" | "asks";

export interface RawLevel {
  price: unknown;
  size: unknown;
}

export interface BookDiagnostics {
  /** Levels the exchange sent with size 0, dropped before any calculation. */
  zeroSizeLevelsRemoved: { bids: number; asks: number };
  /** True when the exchange did not send that side best-first and it was re-sorted. */
  reordered: { bids: boolean; asks: boolean };
}

export interface ValidatedBook {
  /** Best (highest) bid first; unique prices; sizes > 0. */
  bids: Level[];
  /** Best (lowest) ask first; unique prices; sizes > 0. */
  asks: Level[];
  diagnostics: BookDiagnostics;
}

const PLAIN_DECIMAL = /^\d+(?:\.\d+)?$/;

export function bookError(exchange: string, detail: string): MarketError {
  return new MarketError("upstream_error", `${exchange} returned an invalid order book: ${detail}`, {
    exchange,
  });
}

/**
 * Parse one order-book number. Accepts a finite JSON number or a plain decimal
 * string; returns null for anything else (empty or whitespace-only strings,
 * signs, exponents, hex, "NaN", "Infinity", strings that overflow to Infinity,
 * booleans, null, objects).
 */
export function parseBookNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || !PLAIN_DECIMAL.test(value)) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Extract raw levels from the `[[price, size], ...]` shape (Binance, Bybit). */
export function tupleLevels(value: unknown, side: BookSide, exchange: string): RawLevel[] {
  if (!Array.isArray(value)) {
    throw new MarketError("upstream_error", `${exchange} returned an unexpected order book payload`, {
      exchange,
    });
  }
  return value.map((lvl, i) => {
    if (!Array.isArray(lvl) || lvl.length !== 2) {
      throw bookError(exchange, `${side}[${i}] is not a [price, size] pair`);
    }
    return { price: lvl[0] as unknown, size: lvl[1] as unknown };
  });
}

/** Extract raw levels from the `[{ px, sz }, ...]` shape (Hyperliquid). */
export function objectLevels(
  value: unknown,
  side: BookSide,
  exchange: string,
  priceKey: string,
  sizeKey: string,
): RawLevel[] {
  if (!Array.isArray(value)) {
    throw new MarketError("upstream_error", `${exchange} returned an unexpected order book payload`, {
      exchange,
    });
  }
  return value.map((lvl, i) => {
    if (lvl === null || typeof lvl !== "object" || Array.isArray(lvl)) {
      throw bookError(exchange, `${side}[${i}] is not a { ${priceKey}, ${sizeKey} } level`);
    }
    const rec = lvl as Record<string, unknown>;
    return { price: rec[priceKey], size: rec[sizeKey] };
  });
}

function validateSide(
  raw: readonly RawLevel[],
  side: BookSide,
  exchange: string,
): { levels: Level[]; zeroSizeRemoved: number; reordered: boolean } {
  const seen = new Set<number>();
  const levels: Level[] = [];
  let zeroSizeRemoved = 0;
  let reordered = false;
  let previous: number | null = null;

  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i] as RawLevel;
    const price = parseBookNumber(entry.price);
    if (price === null || !(price > 0)) {
      throw bookError(exchange, `${side}[${i}] has an invalid price (must be a finite number > 0)`);
    }
    const size = parseBookNumber(entry.size);
    if (size === null || size < 0) {
      throw bookError(exchange, `${side}[${i}] has an invalid size (must be a finite number >= 0)`);
    }
    if (seen.has(price)) {
      throw bookError(exchange, `${side} lists price ${price} more than once`);
    }
    seen.add(price);
    if (!Number.isFinite(price * size)) {
      throw bookError(exchange, `${side}[${i}] notional (price x size) is not a finite number`);
    }
    if (previous !== null && (side === "bids" ? price > previous : price < previous)) reordered = true;
    previous = price;

    if (size === 0) zeroSizeRemoved++;
    else levels.push([price, size]);
  }

  levels.sort(side === "bids" ? (a, b) => b[0] - a[0] : (a, b) => a[0] - b[0]);
  return { levels, zeroSizeRemoved, reordered };
}

/** Validate and normalise both sides of a snapshot. Throws `upstream_error` on any malformed level. */
export function validateBook(
  rawBids: readonly RawLevel[],
  rawAsks: readonly RawLevel[],
  exchange: string,
): ValidatedBook {
  const bids = validateSide(rawBids, "bids", exchange);
  const asks = validateSide(rawAsks, "asks", exchange);
  return {
    bids: bids.levels,
    asks: asks.levels,
    diagnostics: {
      zeroSizeLevelsRemoved: { bids: bids.zeroSizeRemoved, asks: asks.zeroSizeRemoved },
      reordered: { bids: bids.reordered, asks: asks.reordered },
    },
  };
}

// ---------------------------------------------------------------------------
// Snapshot integrity
// ---------------------------------------------------------------------------

/**
 * Structural state of a snapshot. Freshness and depth coverage are separate
 * dimensions: a `valid` book can still be stale or shallow.
 *
 *   valid     two-sided, best bid < best ask
 *   locked    two-sided, best bid == best ask
 *   crossed   two-sided, best bid > best ask
 *   one_sided only bids or only asks were returned
 *   empty     no levels on either side
 *   invalid   the levels break the validated-book contract (never serialised:
 *             malformed upstream payloads are rejected with an upstream_error)
 */
export type IntegrityStatus = "valid" | "locked" | "crossed" | "one_sided" | "empty" | "invalid";

export interface IntegrityWarning {
  code:
    | "crossed_book"
    | "locked_book"
    | "one_sided_book"
    | "empty_book"
    | "zero_size_levels_removed"
    | "levels_reordered";
  message: string;
}

export interface Integrity {
  status: IntegrityStatus;
  /** True only for `valid`: derived analytics (imbalance, microprice, bands, execution estimates) are meaningful. */
  analyticsValid: boolean;
  warnings: IntegrityWarning[];
}

function sideIsWellFormed(levels: readonly Level[], side: BookSide): boolean {
  let previous: number | null = null;
  for (const level of levels) {
    if (!Array.isArray(level) || level.length !== 2) return false;
    const [price, size] = level;
    if (typeof price !== "number" || typeof size !== "number") return false;
    if (!Number.isFinite(price) || !Number.isFinite(size) || !(price > 0) || !(size > 0)) return false;
    if (previous !== null && (side === "bids" ? price >= previous : price <= previous)) return false;
    previous = price;
  }
  return true;
}

/** Classify a snapshot. Pure; `invalid` is returned for input that did not come through `validateBook`. */
export function classifyBook(bids: readonly Level[], asks: readonly Level[]): IntegrityStatus {
  if (!Array.isArray(bids) || !Array.isArray(asks)) return "invalid";
  if (!sideIsWellFormed(bids, "bids") || !sideIsWellFormed(asks, "asks")) return "invalid";
  const bestBid = bids[0]?.[0];
  const bestAsk = asks[0]?.[0];
  if (bestBid === undefined && bestAsk === undefined) return "empty";
  if (bestBid === undefined || bestAsk === undefined) return "one_sided";
  if (bestBid > bestAsk) return "crossed";
  if (bestBid === bestAsk) return "locked";
  return "valid";
}

const ZERO_DIAGNOSTICS: BookDiagnostics = {
  zeroSizeLevelsRemoved: { bids: 0, asks: 0 },
  reordered: { bids: false, asks: false },
};

/** Integrity contract for a snapshot: status, whether analytics are meaningful, and machine-readable warnings. */
export function assessIntegrity(
  bids: readonly Level[],
  asks: readonly Level[],
  diagnostics: BookDiagnostics = ZERO_DIAGNOSTICS,
): Integrity {
  const status = classifyBook(bids, asks);
  const warnings: IntegrityWarning[] = [];
  switch (status) {
    case "crossed":
      warnings.push({
        code: "crossed_book",
        message: `best bid ${bids[0]?.[0]} is above best ask ${asks[0]?.[0]}: the snapshot is internally inconsistent and is not actionable liquidity; mid, spreadBps, imbalance and all derived analytics are suppressed`,
      });
      break;
    case "locked":
      warnings.push({
        code: "locked_book",
        message: `best bid equals best ask (${bids[0]?.[0]}): a locked book is a transitional or inconsistent state; imbalance and derived analytics are suppressed`,
      });
      break;
    case "one_sided":
      warnings.push({
        code: "one_sided_book",
        message: `only ${bids.length > 0 ? "bids" : "asks"} were returned: a missing side in a snapshot is not evidence of directional conviction; mid, spread and imbalance are undefined`,
      });
      break;
    case "empty":
      warnings.push({
        code: "empty_book",
        message:
          "the snapshot contains no levels: this does not mean the market has zero liquidity, only that none was returned",
      });
      break;
    default:
      break;
  }
  const zeros = diagnostics.zeroSizeLevelsRemoved;
  if (zeros.bids + zeros.asks > 0) {
    warnings.push({
      code: "zero_size_levels_removed",
      message: `${zeros.bids} bid and ${zeros.asks} ask level(s) with size 0 were dropped before any calculation`,
    });
  }
  if (diagnostics.reordered.bids || diagnostics.reordered.asks) {
    const sides = [diagnostics.reordered.bids ? "bids" : "", diagnostics.reordered.asks ? "asks" : ""]
      .filter((s) => s !== "")
      .join(" and ");
    warnings.push({
      code: "levels_reordered",
      message: `the exchange did not send ${sides} best-first; levels were re-sorted`,
    });
  }
  return { status, analyticsValid: status === "valid", warnings };
}

// ---------------------------------------------------------------------------
// Snapshot summary (the legacy get_orderbook figures)
// ---------------------------------------------------------------------------

export interface BookSummary {
  bestBid: number | null;
  bestAsk: number | null;
  /** (bestBid + bestAsk) / 2 for valid and locked books; null otherwise. */
  mid: number | null;
  /** bestAsk - bestBid for two-sided books (negative when crossed, 0 when locked); null otherwise. */
  spread: number | null;
  /** spread / mid x 10,000 for valid and locked books; null otherwise. */
  spreadBps: number | null;
  /** Sum of sizes over the given levels; null when that side has no levels. */
  bidSize: number | null;
  askSize: number | null;
  /** Sum of price x size over the given levels, in the quote currency; null when that side has no levels. */
  bidNotional: number | null;
  askNotional: number | null;
  /** (bidSize - askSize) / (bidSize + askSize); only for valid books, always within [-1, 1]. */
  depthImbalance: number | null;
  /** (bidNotional - askNotional) / (bidNotional + askNotional); only for valid books, always within [-1, 1]. */
  notionalImbalance: number | null;
}

/** Significant digits used when reporting size sums and quote-notional sums. */
export const SIZE_DIGITS = 12;
export const NOTIONAL_DIGITS = 10;

/** Round to a number of significant digits. Non-finite values and 0 pass through unchanged. */
export function roundSig(value: number, digits: number): number {
  if (!Number.isFinite(value) || value === 0) return value;
  return Number(value.toPrecision(digits));
}

/** Decimal places in the shortest decimal form of a finite number (handles exponent notation). */
export function decimalPlaces(value: number): number {
  const text = String(value);
  const exp = text.indexOf("e");
  const mantissa = exp === -1 ? text : text.slice(0, exp);
  const exponent = exp === -1 ? 0 : Number(text.slice(exp + 1));
  const dot = mantissa.indexOf(".");
  const fraction = dot === -1 ? 0 : mantissa.length - dot - 1;
  return Math.max(0, fraction - exponent);
}

/**
 * a - b for two decimal prices, rounded to the decimal places the inputs
 * carry, so that 100.00000002 - 100.00000001 is 0.00000001 and not
 * 1.0000001e-8.
 */
export function exactDifference(a: number, b: number): number {
  const places = Math.max(decimalPlaces(a), decimalPlaces(b));
  // toFixed handles at most 100 decimals; beyond that the raw difference is the best available.
  if (places > 100) return a - b;
  const diff = Number((a - b).toFixed(places));
  // Rounding must never erase a real difference or produce a non-finite value.
  return Number.isFinite(diff) && (diff !== 0 || a === b) ? diff : a - b;
}

function checkedSum(levels: readonly Level[], f: (l: Level) => number, what: string): number {
  let total = 0;
  for (const level of levels) total += f(level);
  if (!Number.isFinite(total)) {
    throw new MarketError("upstream_error", `order book ${what} is not a finite number`);
  }
  return total;
}

/**
 * (a - b) / (a + b) for non-negative a, b. Null when the denominator is zero.
 * A result outside [-1, 1] can only come from invalid input, so it throws
 * instead of being clamped.
 */
export function imbalance(a: number, b: number): number | null {
  if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b < 0) {
    throw new MarketError("upstream_error", "imbalance inputs must be finite and non-negative");
  }
  if (!(Math.max(a, b) > 0)) return null;
  let value: number;
  if (Number.isFinite(a + b)) {
    value = (a - b) / (a + b);
  } else {
    // a + b overflows the double range: scale by the larger input first.
    const scale = Math.max(a, b);
    value = (a / scale - b / scale) / (a / scale + b / scale);
  }
  if (!(value >= -1 && value <= 1)) {
    throw new MarketError("upstream_error", "imbalance fell outside [-1, 1]");
  }
  return value;
}

/** Summarise validated levels under a given integrity status. Unrounded; never returns NaN or Infinity. */
export function summarizeBook(
  bids: readonly Level[],
  asks: readonly Level[],
  status: IntegrityStatus,
): BookSummary {
  if (status === "invalid") {
    throw new MarketError("upstream_error", "cannot summarise an invalid order book");
  }
  const bestBid = bids[0]?.[0] ?? null;
  const bestAsk = asks[0]?.[0] ?? null;
  const twoSided = bestBid !== null && bestAsk !== null;
  const uncrossed = status === "valid" || status === "locked";

  const mid = twoSided && uncrossed ? bestBid / 2 + bestAsk / 2 : null;
  const spread = twoSided ? exactDifference(bestAsk, bestBid) : null;
  const spreadBps = spread !== null && mid !== null && mid > 0 ? (spread / mid) * 10_000 : null;

  const bidSize = bids.length > 0 ? checkedSum(bids, (l) => l[1], "bid depth") : null;
  const askSize = asks.length > 0 ? checkedSum(asks, (l) => l[1], "ask depth") : null;
  const bidNotional = bids.length > 0 ? checkedSum(bids, (l) => l[0] * l[1], "bid notional") : null;
  const askNotional = asks.length > 0 ? checkedSum(asks, (l) => l[0] * l[1], "ask notional") : null;

  // Imbalances are taken from the sums as they are reported (12 and 10 significant digits), so the
  // published ratio is reproducible from the published depths and carries no float accumulation
  // noise: 0.1 + 0.2 against 0.3 is exactly balanced.
  const analytics = status === "valid" && bidSize !== null && askSize !== null;
  return {
    bestBid,
    bestAsk,
    mid,
    spread,
    spreadBps,
    bidSize,
    askSize,
    bidNotional,
    askNotional,
    depthImbalance: analytics
      ? imbalance(roundSig(bidSize, SIZE_DIGITS), roundSig(askSize, SIZE_DIGITS))
      : null,
    notionalImbalance:
      analytics && bidNotional !== null && askNotional !== null
        ? imbalance(roundSig(bidNotional, NOTIONAL_DIGITS), roundSig(askNotional, NOTIONAL_DIGITS))
        : null,
  };
}
