import type { Level } from "../exchanges/types.js";
import {
  NOTIONAL_DIGITS,
  SIZE_DIGITS,
  classifyBook,
  exactDifference,
  roundSig,
  type IntegrityStatus,
} from "./book.js";
import {
  DEC_ZERO,
  dec,
  decAdd,
  decCmp,
  decMul,
  decSub,
  decToNumber,
  decimalImbalance,
  type Dec,
} from "./decimal.js";

/**
 * Deterministic liquidity analytics over ONE validated L2 snapshot. Pure: no
 * I/O, no clock, no rounding (the tool layer rounds for display).
 *
 * Everything here describes resting orders at one instant. None of it is
 * executed order flow, a forecast, or a trading signal, and nothing is ever
 * extrapolated beyond the levels in the snapshot.
 *
 * Inputs are levels that came through `validateBook`: bids best (highest)
 * first, asks best (lowest) first, unique prices > 0, sizes > 0. Prices are
 * quote currency per exchange instrument unit and sizes are exchange
 * instrument units, so price x size is quote notional.
 */

export const DEFAULT_BANDS_BPS: readonly number[] = [5, 10, 25, 50];
export const MIN_BAND_BPS = 0.1;
export const MAX_BAND_BPS = 1000;
export const MAX_BANDS = 8;
export const MAX_ESTIMATES = 10;
export const MAX_ESTIMATE_AMOUNT = 1e15;

/** Relative tolerance for float noise when comparing a level price with a band boundary. */
const BOUNDARY_TOLERANCE = 1e-12;

// ---------------------------------------------------------------------------
// Top of book and microprice
// ---------------------------------------------------------------------------

export interface TopOfBook {
  bestBid: number | null;
  bestAsk: number | null;
  /** Size resting at the best bid / best ask, in exchange instrument units. */
  bestBidQuantity: number | null;
  bestAskQuantity: number | null;
  /** (bestBid + bestAsk) / 2; null unless the book is valid or locked. */
  midprice: number | null;
  /**
   * (bestAsk x bestBidQuantity + bestBid x bestAskQuantity) / (bestBidQuantity + bestAskQuantity).
   * A top-of-book quantity-weighted estimator, not a calibrated predictive model.
   * Null unless the book is valid; always within [bestBid, bestAsk] when present.
   */
  microprice: number | null;
  /** microprice - midprice, in quote currency per exchange instrument unit. */
  micropriceDeviation: number | null;
  /** micropriceDeviation / midprice x 10,000. */
  micropriceDeviationBps: number | null;
  /** (bestBidQuantity - bestAskQuantity) / (bestBidQuantity + bestAskQuantity), within [-1, 1]. */
  quantityImbalance: number | null;
}

/**
 * Top-of-book figures. Microprice, its deviation and the top-of-book imbalance
 * need a valid two-sided book with positive total size; they are null for
 * crossed, locked, one-sided, empty and invalid books. A locked book keeps its
 * midprice (bid == ask) and nothing else.
 */
export function computeTopOfBook(bids: readonly Level[], asks: readonly Level[]): TopOfBook {
  const status = classifyBook(bids, asks);
  const none: TopOfBook = {
    bestBid: null,
    bestAsk: null,
    bestBidQuantity: null,
    bestAskQuantity: null,
    midprice: null,
    microprice: null,
    micropriceDeviation: null,
    micropriceDeviationBps: null,
    quantityImbalance: null,
  };
  if (status === "invalid") return none;

  const bid = bids[0];
  const ask = asks[0];
  const observed: TopOfBook = {
    ...none,
    bestBid: bid?.[0] ?? null,
    bestAsk: ask?.[0] ?? null,
    bestBidQuantity: bid?.[1] ?? null,
    bestAskQuantity: ask?.[1] ?? null,
  };
  if (bid === undefined || ask === undefined) return observed;
  if (status === "locked") return { ...observed, midprice: bid[0] };
  if (status !== "valid") return observed;

  const [bidPrice, bidQty] = bid;
  const [askPrice, askQty] = ask;
  const midprice = bidPrice / 2 + askPrice / 2;
  // Taken in exact decimal arithmetic: nearly equal sizes would otherwise lose digits to cancellation.
  const quantityImbalance = decimalImbalance(bidQty, askQty);
  if (quantityImbalance === null || !Number.isFinite(midprice) || !(midprice > 0)) {
    return { ...observed, midprice: Number.isFinite(midprice) ? midprice : null };
  }

  // With w = bidQty / (bidQty + askQty), microprice = bid + spread x w, and since the imbalance is
  // 2w - 1 the deviation from the midpoint is exactly spread x imbalance / 2. Computing the deviation
  // this way (instead of microprice - midprice) avoids cancelling two nearly equal numbers, and it
  // cannot overflow. More size on the bid gives a positive deviation: the microprice moves to the ask.
  const spread = exactDifference(askPrice, bidPrice);
  const deviation = (spread * quantityImbalance) / 2;
  let microprice = midprice + deviation;
  // Mathematically microprice is inside [bid, ask]; only float rounding at the edges is contained here.
  if (microprice > askPrice) microprice = askPrice;
  if (microprice < bidPrice) microprice = bidPrice;

  return {
    ...observed,
    midprice,
    microprice,
    micropriceDeviation: deviation,
    micropriceDeviationBps: (deviation / midprice) * 10_000,
    quantityImbalance,
  };
}

// ---------------------------------------------------------------------------
// Price-distance liquidity bands
// ---------------------------------------------------------------------------

/**
 * How much of a band one side of the snapshot covers.
 *
 *   complete  the snapshot holds a level beyond the band boundary, so every
 *             visible level inside the band is included
 *   partial   the snapshot ends inside the band: the observed figures are a
 *             lower bound and more liquidity may rest between the deepest
 *             returned level and the boundary
 *   unknown   no levels on this side, so nothing can be established
 *   invalid   no valid midpoint (crossed, locked, one-sided, empty or invalid
 *             book) or an invalid band width
 */
export type CoverageState = "complete" | "partial" | "unknown" | "invalid";

export interface DepthBand {
  /** Half-width of the band around the midpoint, in basis points. */
  bps: number;
  /** midpoint x (1 - bps / 10,000); bids at or above it are inside the band. */
  lowerBound: number | null;
  /** midpoint x (1 + bps / 10,000); asks at or below it are inside the band. */
  upperBound: number | null;
  /** Liquidity observed inside the band in this snapshot. A lower bound unless coverage is complete. */
  observed: {
    bidQuantity: number;
    askQuantity: number;
    bidNotional: number;
    askNotional: number;
    bidLevels: number;
    askLevels: number;
  };
  coverage: { bids: CoverageState; asks: CoverageState; overall: CoverageState };
  /** (bidQuantity - askQuantity) / (bidQuantity + askQuantity). Null unless both sides are complete. */
  quantityImbalance: number | null;
  /** (bidNotional - askNotional) / (bidNotional + askNotional). Null unless both sides are complete. */
  notionalImbalance: number | null;
}

interface DecimalLevel {
  price: Dec;
  size: Dec;
  /** price x size, exact. */
  notional: Dec;
  priceNumber: number;
  sizeNumber: number;
}

/**
 * Exact decimal view of one side of a book for the duration of ONE call.
 * Levels are converted on first use and running totals are extended on
 * demand, so several bands and estimates over the same snapshot convert each
 * level at most once and a small order converts only the levels it touches.
 * Nothing is remembered between calls: a caller may reuse or mutate its level
 * arrays freely.
 */
class DecimalSide {
  private readonly converted: DecimalLevel[] = [];
  /** cumulative[i] = exact totals of levels 0..i. */
  private readonly cumulative: Array<{ quantity: Dec; notional: Dec }> = [];

  constructor(private readonly levels: readonly Level[]) {}

  get length(): number {
    return this.levels.length;
  }

  at(index: number): DecimalLevel {
    for (let i = this.converted.length; i <= index; i++) {
      const [priceNumber, sizeNumber] = this.levels[i] as Level;
      const price = dec(priceNumber);
      const size = dec(sizeNumber);
      this.converted.push({ price, size, notional: decMul(price, size), priceNumber, sizeNumber });
    }
    return this.converted[index] as DecimalLevel;
  }

  /** Exact quantity and notional of the first `count` levels. */
  totals(count: number): { quantity: Dec; notional: Dec } {
    if (count <= 0) return { quantity: DEC_ZERO, notional: DEC_ZERO };
    for (let i = this.cumulative.length; i < count; i++) {
      const level = this.at(i);
      const previous = i === 0 ? { quantity: DEC_ZERO, notional: DEC_ZERO } : this.cumulative[i - 1]!;
      this.cumulative.push({
        quantity: decAdd(previous.quantity, level.size),
        notional: decAdd(previous.notional, level.notional),
      });
    }
    return this.cumulative[count - 1]!;
  }
}

interface SideInBand {
  quantity: number;
  notional: number;
  count: number;
  coverage: CoverageState;
}

function sideInBand(
  levels: readonly Level[],
  decimal: DecimalSide,
  boundary: number,
  side: "bids" | "asks",
): SideInBand {
  const tolerance = Math.abs(boundary) * BOUNDARY_TOLERANCE;
  let count = 0;
  let beyond = false;
  for (const [price] of levels) {
    const inside = side === "bids" ? price >= boundary - tolerance : price <= boundary + tolerance;
    if (!inside) {
      // Levels are best-first, so the first level past the boundary proves the band is fully covered.
      beyond = true;
      break;
    }
    count++;
  }
  // Sums are taken in exact decimal arithmetic and converted once, so 0.1 + 0.2 is 0.3.
  const totals = decimal.totals(count);
  const coverage: CoverageState = levels.length === 0 ? "unknown" : beyond ? "complete" : "partial";
  return {
    quantity: decToNumber(totals.quantity),
    notional: decToNumber(totals.notional),
    count,
    coverage,
  };
}

/**
 * Band imbalance from the sums as they are reported (12 significant digits for
 * quantities, 10 for notionals), exactly like the top-level depthImbalance: the
 * published ratio is reproducible from the published figures and decimal-equal
 * sides give exactly 0.
 */
function reportedImbalance(a: number, b: number, digits: number): number | null {
  return decimalImbalance(roundSig(a, digits), roundSig(b, digits));
}

function overallCoverage(a: CoverageState, b: CoverageState): CoverageState {
  if (a === "invalid" || b === "invalid") return "invalid";
  if (a === "complete" && b === "complete") return "complete";
  if (a === "unknown" && b === "unknown") return "unknown";
  return "partial";
}

function emptyBand(bps: number): DepthBand {
  return {
    bps,
    lowerBound: null,
    upperBound: null,
    observed: { bidQuantity: 0, askQuantity: 0, bidNotional: 0, askNotional: 0, bidLevels: 0, askLevels: 0 },
    coverage: { bids: "invalid", asks: "invalid", overall: "invalid" },
    quantityImbalance: null,
    notionalImbalance: null,
  };
}

/** True for a usable band width: a finite number within [MIN_BAND_BPS, MAX_BAND_BPS]. */
export function isValidBandBps(bps: unknown): bps is number {
  return typeof bps === "number" && Number.isFinite(bps) && bps >= MIN_BAND_BPS && bps <= MAX_BAND_BPS;
}

/** De-duplicate and sort band widths ascending. Throws RangeError on an invalid width or too many bands. */
export function normalizeBands(bandsBps: readonly number[] = DEFAULT_BANDS_BPS): number[] {
  for (const bps of bandsBps) {
    if (!isValidBandBps(bps)) {
      throw new RangeError(`band width must be a number from ${MIN_BAND_BPS} to ${MAX_BAND_BPS} bps`);
    }
  }
  const unique = [...new Set(bandsBps)].sort((a, b) => a - b);
  if (unique.length === 0 || unique.length > MAX_BANDS) {
    throw new RangeError(`between 1 and ${MAX_BANDS} bands are supported`);
  }
  return unique;
}

/**
 * Liquidity within +/- bps of the midpoint, per band. Bands are cumulative
 * (each includes the narrower ones). Imbalances are reported only when both
 * sides are completely covered: a ratio built from a truncated side would be
 * an artefact of where the snapshot happens to end.
 *
 * "complete" refers to the visible public book in this snapshot. Hidden and
 * iceberg liquidity, and RPI orders on Binance and Bybit, are never in it.
 */
export function computeDepthBands(
  bids: readonly Level[],
  asks: readonly Level[],
  midprice: number | null,
  bandsBps: readonly number[] = DEFAULT_BANDS_BPS,
): DepthBand[] {
  return bandsFor(bids, asks, new DecimalSide(bids), new DecimalSide(asks), midprice, bandsBps);
}

function bandsFor(
  bids: readonly Level[],
  asks: readonly Level[],
  decimalBids: DecimalSide,
  decimalAsks: DecimalSide,
  midprice: number | null,
  bandsBps: readonly number[],
): DepthBand[] {
  const usable =
    midprice !== null && Number.isFinite(midprice) && midprice > 0 && classifyBook(bids, asks) === "valid";
  return bandsBps.map((bps) => {
    if (!usable || !isValidBandBps(bps)) return emptyBand(bps);
    const lowerBound = midprice * (1 - bps / 10_000);
    const upperBound = midprice * (1 + bps / 10_000);
    if (!(lowerBound > 0) || !Number.isFinite(upperBound)) return emptyBand(bps);

    const bid = sideInBand(bids, decimalBids, lowerBound, "bids");
    const ask = sideInBand(asks, decimalAsks, upperBound, "asks");
    // A sum that does not fit a double (quantity or notional, either side) cannot be reported:
    // the band is flagged invalid instead of emitting Infinity or failing the call.
    if (
      !Number.isFinite(bid.quantity) ||
      !Number.isFinite(ask.quantity) ||
      !Number.isFinite(bid.notional) ||
      !Number.isFinite(ask.notional)
    ) {
      return emptyBand(bps);
    }
    const overall = overallCoverage(bid.coverage, ask.coverage);
    const complete = overall === "complete";
    return {
      bps,
      lowerBound,
      upperBound,
      observed: {
        bidQuantity: bid.quantity,
        askQuantity: ask.quantity,
        bidNotional: bid.notional,
        askNotional: ask.notional,
        bidLevels: bid.count,
        askLevels: ask.count,
      },
      coverage: { bids: bid.coverage, asks: ask.coverage, overall },
      quantityImbalance: complete ? reportedImbalance(bid.quantity, ask.quantity, SIZE_DIGITS) : null,
      notionalImbalance: complete ? reportedImbalance(bid.notional, ask.notional, NOTIONAL_DIGITS) : null,
    };
  });
}

// ---------------------------------------------------------------------------
// Hypothetical execution-cost estimation
// ---------------------------------------------------------------------------

export type ExecutionSide = "buy" | "sell";
/**
 * "base":  amount is a quantity in exchange instrument units (the unit of level sizes).
 * "quote": amount is quote currency: for a buy the amount to SPEND, for a sell the PROCEEDS to raise.
 */
export type AmountUnit = "base" | "quote";

export interface ExecutionRequest {
  side: ExecutionSide;
  amount: number;
  amountUnit: AmountUnit;
}

export type ExecutionStatus = "complete" | "partial" | "unavailable" | "invalid";

export type ExecutionReason =
  /** The visible levels in this snapshot ran out. This says nothing about liquidity deeper in the exchange's book. */
  | "insufficient_visible_depth"
  /** The side the order would consume has no levels in the snapshot. */
  | "no_visible_liquidity"
  /** The snapshot is crossed, locked, one-sided, empty or invalid, so no estimate is made. */
  | "snapshot_not_valid"
  /** The snapshot is known to be stale, so no estimate is made. */
  | "snapshot_stale"
  /** Liquidity is visible but a total overflowed or a filled quantity underflowed to 0, so no figure is given. */
  | "not_computable"
  /** The amount is not a finite number > 0 (or exceeds the supported maximum). */
  | "invalid_amount";

export interface ExecutionEstimate {
  side: ExecutionSide;
  requestedAmount: number;
  amountUnit: AmountUnit;
  status: ExecutionStatus;
  reason: ExecutionReason | null;
  /** Quantity filled from visible levels, in exchange instrument units. */
  filledQuantity: number;
  /** Sum of price x quantity over the consumed levels, in quote currency. */
  filledQuoteNotional: number;
  /** Requested amount not filled from visible levels, in the requested unit. 0 when complete. */
  unfilledAmount: number;
  /** Filled share of the requested amount, 0-100. Exactly 100 only when complete. */
  fillPct: number;
  /** filledQuoteNotional / filledQuantity over the filled part; null when nothing was filled. */
  vwap: number | null;
  /** Best executable price: best ask for a buy, best bid for a sell. */
  bestPrice: number | null;
  /** Price of the last level consumed. */
  worstPrice: number | null;
  /** Number of price levels touched, including a partially consumed last level. */
  levelsConsumed: number;
  /** Direction-adjusted cost of the filled part vs the midpoint, in bps. Positive is adverse. */
  slippageVsMidBps: number | null;
  /** Direction-adjusted cost of the filled part vs the best executable price, in bps. Never negative. */
  slippageVsBestBps: number | null;
}

export interface ExecutionContext {
  /** Midpoint of the snapshot; null when the book has none. */
  midprice: number | null;
  /** Set when the snapshot must not be used for estimates; every estimate is then "unavailable". */
  blocked?: "snapshot_not_valid" | "snapshot_stale" | null;
}

function emptyEstimate(
  request: ExecutionRequest,
  status: ExecutionStatus,
  reason: ExecutionReason,
  bestPrice: number | null = null,
): ExecutionEstimate {
  const amount = typeof request.amount === "number" && Number.isFinite(request.amount) ? request.amount : 0;
  return {
    side: request.side,
    requestedAmount: amount,
    amountUnit: request.amountUnit,
    status,
    reason,
    filledQuantity: 0,
    filledQuoteNotional: 0,
    unfilledAmount: status === "invalid" ? 0 : amount,
    fillPct: 0,
    vwap: null,
    bestPrice,
    worstPrice: null,
    levelsConsumed: 0,
    slippageVsMidBps: null,
    slippageVsBestBps: null,
  };
}

/** Direction-adjusted slippage in bps: positive means the execution is worse than the reference. */
export function slippageBps(side: ExecutionSide, vwap: number, reference: number): number | null {
  if (!Number.isFinite(vwap) || !Number.isFinite(reference) || !(reference > 0)) return null;
  const value = side === "buy" ? (vwap - reference) / reference : (reference - vwap) / reference;
  const bps = value * 10_000;
  return Number.isFinite(bps) ? bps : null;
}

/**
 * Walk the book for one hypothetical market order.
 *
 * A buy consumes asks from the lowest price upward; a sell consumes bids from
 * the highest price downward. The last level may be consumed in part. When the
 * visible levels run out the estimate is "partial": the figures cover only the
 * part that could be filled and nothing is assumed about deeper liquidity.
 *
 * The estimate excludes fees, latency, cancellations, hidden liquidity, market
 * reaction and exchange-specific order rules (lot size, price bands, limits).
 */
export function estimateExecution(
  bids: readonly Level[],
  asks: readonly Level[],
  request: ExecutionRequest,
  context: ExecutionContext,
): ExecutionEstimate {
  // The exact decimal view lives for this call only; nothing is cached across calls.
  const levels = request.side === "sell" ? bids : asks;
  return walkBook(bids, asks, new DecimalSide(levels), request, context);
}

function walkBook(
  bids: readonly Level[],
  asks: readonly Level[],
  book: DecimalSide,
  request: ExecutionRequest,
  context: ExecutionContext,
): ExecutionEstimate {
  const { side, amount, amountUnit } = request;
  if (
    (side !== "buy" && side !== "sell") ||
    (amountUnit !== "base" && amountUnit !== "quote") ||
    typeof amount !== "number" ||
    !Number.isFinite(amount) ||
    !(amount > 0) ||
    amount > MAX_ESTIMATE_AMOUNT
  ) {
    return emptyEstimate(request, "invalid", "invalid_amount");
  }
  if (context.blocked) return emptyEstimate(request, "unavailable", context.blocked);
  if (classifyBook(bids, asks) !== "valid") return emptyEstimate(request, "unavailable", "snapshot_not_valid");

  const levels = side === "buy" ? asks : bids;
  const best = levels[0];
  if (best === undefined) return emptyEstimate(request, "unavailable", "no_visible_liquidity");
  const bestPrice = best[0];

  // Prices, sizes and amounts are decimals, so the walk runs in exact decimal arithmetic: an order
  // that exactly matches the visible depth is complete and does not spill into the next level, and
  // an order one size step larger is partial by exactly that step. No tolerance is applied.
  const target = dec(amount);
  let filledInUnit: Dec = DEC_ZERO;
  /** Exact quantity and notional consumed so far (whole levels, plus an exact part of the last one). */
  let wholeQuantity: Dec = DEC_ZERO;
  let wholeNotional: Dec = DEC_ZERO;
  /** Quote orders only: quantity taken from a partly consumed final level (need / price, a float division). */
  let lastQuantity = 0;
  let levelsConsumed = 0;
  let worstPrice = bestPrice;
  let complete = false;

  for (let i = 0; i < levels.length; i++) {
    const need = decSub(target, filledInUnit);
    if (need.n <= 0n) {
      complete = true;
      break;
    }
    const level = book.at(i);
    const capacity = amountUnit === "base" ? level.size : level.notional;
    levelsConsumed++;
    worstPrice = level.priceNumber;
    const fits = decCmp(capacity, need);
    if (fits === 0) {
      // The level is consumed exactly.
      wholeQuantity = decAdd(wholeQuantity, level.size);
      wholeNotional = decAdd(wholeNotional, level.notional);
      filledInUnit = target;
      complete = true;
      break;
    }
    if (fits > 0) {
      // Final level, consumed in part: take only what is still needed.
      if (amountUnit === "base") {
        // Exact: the totals are summed as decimals and converted to a number once.
        wholeQuantity = decAdd(wholeQuantity, need);
        wholeNotional = decAdd(wholeNotional, decMul(need, level.price));
      } else {
        wholeNotional = decAdd(wholeNotional, need);
        lastQuantity = Math.min(level.sizeNumber, decToNumber(need) / level.priceNumber);
      }
      filledInUnit = target;
      complete = true;
      break;
    }
    wholeQuantity = decAdd(wholeQuantity, level.size);
    wholeNotional = decAdd(wholeNotional, level.notional);
    filledInUnit = decAdd(filledInUnit, capacity);
  }
  if (!complete && decCmp(filledInUnit, target) >= 0) complete = true;

  // The filled total in the requested unit is the requested amount itself when the order is complete.
  const filledQuantity =
    complete && amountUnit === "base" ? amount : decToNumber(wholeQuantity) + lastQuantity;
  const filledQuote = complete && amountUnit === "quote" ? amount : decToNumber(wholeNotional);
  const filledNumber = complete ? amount : decToNumber(filledInUnit);

  // Liquidity is visible, but the result does not fit a double (a total overflowed, or a tiny quote
  // order bought a quantity that underflowed to 0). No figure is invented.
  if (!Number.isFinite(filledQuantity) || !Number.isFinite(filledQuote) || !(filledQuantity > 0)) {
    return emptyEstimate(request, "unavailable", "not_computable", bestPrice);
  }

  // One level means the VWAP is that level's price exactly. Otherwise it is a weighted mean of the consumed
  // prices and lies between the best and worst of them; only float rounding at the edges is contained.
  let vwap = levelsConsumed === 1 ? bestPrice : filledQuote / filledQuantity;
  const low = Math.min(bestPrice, worstPrice);
  const high = Math.max(bestPrice, worstPrice);
  if (vwap < low) vwap = low;
  if (vwap > high) vwap = high;

  const unfilledAmount = complete ? 0 : decToNumber(decSub(target, filledInUnit));
  const fillPct = complete ? 100 : Math.min((filledNumber / amount) * 100, 100 * (1 - Number.EPSILON));

  return {
    side,
    requestedAmount: amount,
    amountUnit,
    status: complete ? "complete" : "partial",
    reason: complete ? null : "insufficient_visible_depth",
    filledQuantity,
    filledQuoteNotional: filledQuote,
    unfilledAmount,
    fillPct,
    vwap,
    bestPrice,
    worstPrice,
    levelsConsumed,
    slippageVsMidBps: context.midprice !== null ? slippageBps(side, vwap, context.midprice) : null,
    slippageVsBestBps: slippageBps(side, vwap, bestPrice),
  };
}

// ---------------------------------------------------------------------------
// Assembled analytics
// ---------------------------------------------------------------------------

export const ANALYTICS_LIMITATIONS: readonly string[] = [
  "Resting liquidity is not executed order flow: an imbalance describes orders waiting in the book, not buying or selling that happened.",
  "A snapshot can change before any order reaches the exchange; orders can be cancelled at any time.",
  "Visible depth is not the complete order book: the snapshot is a top-N view, and hidden, iceberg and RPI liquidity is never shown.",
  "Execution estimates are hypothetical book walks over this snapshot. They exclude fees, latency, cancellations, hidden liquidity, market reaction and exchange order rules, and are not execution guarantees.",
  "Microprice is a top-of-book quantity-weighted estimator, not a calibrated predictive model and not a forecast of the next price.",
  "A single REST snapshot cannot show spoofing, absorption, iceberg orders, aggressive buying or selling, CVD or directional conviction.",
];

export interface LiquidityAnalytics {
  methodology: "resting_l2_snapshot";
  /** Levels per side the analytics were computed over (the whole fetched snapshot, not just the listed top N). */
  snapshotLevels: { bids: number; asks: number };
  topOfBook: TopOfBook;
  depthBands: DepthBand[];
  executionEstimates: ExecutionEstimate[];
  limitations: readonly string[];
}

export interface AnalyticsOptions {
  bandsBps?: readonly number[];
  estimates?: readonly ExecutionRequest[];
  /** Integrity status of the snapshot, when already known. */
  integrityStatus?: IntegrityStatus;
  /** True when the snapshot is known to be stale: execution estimates are then withheld. */
  stale?: boolean;
}

/** All opt-in analytics for one snapshot. Never throws on a degenerate book: unavailable figures are null. */
export function analyzeLiquidity(
  bids: readonly Level[],
  asks: readonly Level[],
  options: AnalyticsOptions = {},
): LiquidityAnalytics {
  const status = options.integrityStatus ?? classifyBook(bids, asks);
  const topOfBook = computeTopOfBook(bids, asks);
  const midprice = status === "valid" ? topOfBook.midprice : null;
  const blocked = status !== "valid" ? "snapshot_not_valid" : options.stale ? "snapshot_stale" : null;
  // One exact decimal view per side, shared by every band and estimate of THIS call and then discarded.
  const decimalBids = new DecimalSide(bids);
  const decimalAsks = new DecimalSide(asks);
  return {
    methodology: "resting_l2_snapshot",
    snapshotLevels: { bids: bids.length, asks: asks.length },
    topOfBook,
    depthBands: bandsFor(
      bids,
      asks,
      decimalBids,
      decimalAsks,
      midprice,
      normalizeBands(options.bandsBps ?? DEFAULT_BANDS_BPS),
    ),
    executionEstimates: (options.estimates ?? [])
      .slice(0, MAX_ESTIMATES)
      .map((request) =>
        walkBook(bids, asks, request.side === "sell" ? decimalBids : decimalAsks, request, { midprice, blocked }),
      ),
    limitations: ANALYTICS_LIMITATIONS,
  };
}
