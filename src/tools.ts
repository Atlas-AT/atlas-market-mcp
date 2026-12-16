import { z } from "zod";
import { MarketError, toMarketError, type ErrorPayload } from "./errors.js";
import { adapters } from "./exchanges/index.js";
import type { ExchangeAdapter } from "./exchanges/types.js";
import { getHttpConfig } from "./http.js";
import {
  DEFAULT_BANDS_BPS,
  MAX_BANDS,
  MAX_BAND_BPS,
  MAX_ESTIMATES,
  MAX_ESTIMATE_AMOUNT,
  MIN_BAND_BPS,
  analyzeLiquidity,
  type DepthBand,
  type ExecutionEstimate,
  type LiquidityAnalytics,
} from "./orderbook/analytics.js";
import { assessIntegrity, summarizeBook } from "./orderbook/book.js";
import { assessFreshness } from "./orderbook/freshness.js";
import { describeInstrument } from "./orderbook/instrument.js";
import {
  DEFAULT_WINDOW_SECONDS,
  MAX_WINDOW_SECONDS,
  MIN_WINDOW_SECONDS,
  collectLiquidations,
} from "./liquidations/index.js";
import {
  EXCHANGES,
  MAX_SYMBOL_INPUT_LENGTH,
  SYMBOL_INPUT_PATTERN,
  normalizeSymbol,
  type Exchange,
} from "./symbols.js";

export const MAX_SYMBOLS = 20;
export const MAX_ORDERBOOK_DEPTH = 50;
export const DEFAULT_ORDERBOOK_DEPTH = 10;
/**
 * Levels per side fetched in the single upstream request made when analytics
 * are requested (bounded by each venue's maximum: Binance 1000 at request
 * weight 20 of 2400 per minute, Bybit 1000, Hyperliquid 20).
 */
export const ANALYTICS_MAX_LEVELS = 1000;

// ---------------------------------------------------------------------------
// Input schemas
// ---------------------------------------------------------------------------

const symbolSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_SYMBOL_INPUT_LENGTH)
  .regex(SYMBOL_INPUT_PATTERN, "letters/digits with an optional quote suffix, e.g. BTC, BTCUSDT, BTC-USDT, BTC/USDT")
  .describe("Perp symbol in any common form: BTC, btc, BTCUSDT, BTC-USDT, BTC/USDT");

const symbolsSchema = z
  .array(symbolSchema)
  .min(1)
  .max(MAX_SYMBOLS)
  .describe(`1-${MAX_SYMBOLS} symbols, e.g. ["BTC","ETH","SOL"]`);

const exchangeSchema = z.enum(EXCHANGES);

const exchangesSchema = z
  .array(exchangeSchema)
  .min(1)
  .max(EXCHANGES.length)
  .optional()
  .describe("Exchanges to query (default: all of binance, bybit, hyperliquid)");

const shapes = {
  get_funding: { symbols: symbolsSchema, exchanges: exchangesSchema },
  get_open_interest: { symbols: symbolsSchema, exchanges: exchangesSchema },
  get_ticker: { symbols: symbolsSchema, exchanges: exchangesSchema },
  get_basis: { symbols: symbolsSchema, exchanges: exchangesSchema },
  get_orderbook: {
    symbol: symbolSchema,
    exchange: exchangeSchema.describe("Exchange to query"),
    depth: z
      .number()
      .int()
      .min(1)
      .max(MAX_ORDERBOOK_DEPTH)
      .default(DEFAULT_ORDERBOOK_DEPTH)
      .describe(`Levels per side, 1-${MAX_ORDERBOOK_DEPTH} (default ${DEFAULT_ORDERBOOK_DEPTH}; Hyperliquid returns at most 20)`),
    analytics: z
      .boolean()
      .default(false)
      .describe(
        "Add the analytics block: top-of-book microprice and liquidity within price bands around the midpoint. Off by default to keep responses small. Implied when bands_bps or estimates is given",
      ),
    bands_bps: z
      .array(z.number().min(MIN_BAND_BPS).max(MAX_BAND_BPS))
      .min(1)
      .max(MAX_BANDS)
      .optional()
      .describe(
        `Half-widths of the liquidity bands around the midpoint in basis points, 1-${MAX_BANDS} values from ${MIN_BAND_BPS} to ${MAX_BAND_BPS} (default ${DEFAULT_BANDS_BPS.join(", ")}). Each band reports its own coverage: a band the snapshot does not reach is partial`,
      ),
    estimates: z
      .array(
        z.strictObject({
          side: z.enum(["buy", "sell"]).describe("buy consumes asks from the lowest price up; sell consumes bids from the highest price down"),
          amount: z.number().positive().max(MAX_ESTIMATE_AMOUNT).describe("Order size, greater than 0, in amount_unit"),
          amount_unit: z
            .enum(["base", "quote"])
            .describe(
              "base: amount is a quantity in exchange instrument units (the unit of level sizes, e.g. BTC, or 1000PEPE for 1000PEPEUSDT). quote: amount is quote currency (USDT; USD on Hyperliquid), the amount to spend for a buy or the proceeds to raise for a sell",
            ),
        }),
      )
      .min(1)
      .max(MAX_ESTIMATES)
      .optional()
      .describe(
        `Up to ${MAX_ESTIMATES} hypothetical market orders to walk through the snapshot, e.g. [{"side":"buy","amount":100000,"amount_unit":"quote"}]. Estimates only: no order is ever placed`,
      ),
  },
  get_recent_liquidations: {
    symbol: symbolSchema
      .optional()
      .describe(
        "Perp symbol in any common form (BTC, BTCUSDT, BTC-USDT). Omit for the whole market: every symbol on Binance, the most-traded USDT perps on Bybit",
      ),
    exchange: exchangeSchema
      .optional()
      .describe("Exchange to watch (default: all; hyperliquid has no public liquidation feed)"),
    window_seconds: z
      .number()
      .int()
      .min(MIN_WINDOW_SECONDS)
      .max(MAX_WINDOW_SECONDS)
      .default(DEFAULT_WINDOW_SECONDS)
      .describe(
        `Seconds to listen to the live feeds before answering, ${MIN_WINDOW_SECONDS}-${MAX_WINDOW_SECONDS} (default ${DEFAULT_WINDOW_SECONDS}). The call takes about this long`,
      ),
  },
  compare_funding: {
    symbols: symbolsSchema,
    annualize: z
      .boolean()
      .default(true)
      .describe("Rank by annualized % (default true); false ranks by 8h-equivalent %"),
    exchanges: exchangesSchema,
  },
} as const;

export type ToolName = keyof typeof shapes;

// ---------------------------------------------------------------------------
// Result helpers
// ---------------------------------------------------------------------------

export interface ToolResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

function ok(payload: unknown, isError = false): ToolResult {
  const result: ToolResult = { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
  if (isError) result.isError = true;
  return result;
}

function fail(err: unknown): ToolResult {
  return ok({ error: toMarketError(err).toJSON() }, true);
}

/** Round to a sensible number of significant digits for derived values. */
function round(value: number, digits = 8): number {
  if (!Number.isFinite(value) || value === 0) return value;
  return Number(value.toPrecision(digits));
}

function iso(ms: number | null): string | null {
  if (ms === null) return null;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function annualizedPct(rate: number, intervalHours: number): number {
  return round(rate * (24 / intervalHours) * 365 * 100, 6);
}

function rate8hPct(rate: number, intervalHours: number): number {
  return round(rate * (8 / intervalHours) * 100, 6);
}

function uniqueBases(symbols: string[]): string[] {
  return [...new Set(symbols.map(normalizeSymbol))];
}

function pickExchanges(exchanges?: Exchange[]): Exchange[] {
  return exchanges && exchanges.length > 0 ? [...new Set(exchanges)] : [...EXCHANGES];
}

type Row<T> =
  | ({ symbol: string; exchange: Exchange; ok: true } & T)
  | { symbol: string; exchange: Exchange; ok: false; error: ErrorPayload };

/** Run `fn` for every symbol x exchange pair; a failure only affects its own row. */
async function fanOut<T extends object>(
  bases: string[],
  exchanges: Exchange[],
  fn: (adapter: ExchangeAdapter, base: string) => Promise<T>,
): Promise<Row<T>[]> {
  const jobs: Promise<Row<T>>[] = [];
  for (const symbol of bases) {
    for (const exchange of exchanges) {
      jobs.push(
        fn(adapters[exchange], symbol).then(
          (data): Row<T> => ({ symbol, exchange, ok: true, ...data }),
          (err): Row<T> => ({ symbol, exchange, ok: false, error: toMarketError(err, exchange).toJSON() }),
        ),
      );
    }
  }
  return Promise.all(jobs);
}

function envelope<T>(rows: Row<T>[]): ToolResult {
  const okCount = rows.filter((r) => r.ok).length;
  return ok(
    {
      asOf: new Date().toISOString(),
      summary: { ok: okCount, failed: rows.length - okCount },
      results: rows,
    },
    okCount === 0,
  );
}

// ---------------------------------------------------------------------------
// Tool implementations
// ---------------------------------------------------------------------------

type Args<N extends ToolName> = z.infer<z.ZodObject<(typeof shapes)[N]>>;

async function fundingRows(bases: string[], exchanges: Exchange[]) {
  return fanOut(bases, exchanges, async (adapter, base) => {
    const f = await adapter.getFunding(base);
    return {
      exchangeSymbol: f.exchangeSymbol,
      fundingRate: f.fundingRate,
      fundingRatePct: round(f.fundingRate * 100, 6),
      fundingIntervalHours: f.fundingIntervalHours,
      annualizedPct: annualizedPct(f.fundingRate, f.fundingIntervalHours),
      nextFundingTime: f.nextFundingTime,
      nextFundingTimeIso: iso(f.nextFundingTime),
      ...(f.predictedFundingRate !== undefined ? { predictedFundingRate: f.predictedFundingRate } : {}),
      markPrice: f.markPrice,
      ...(f.note ? { note: f.note } : {}),
    };
  });
}

async function getFunding(args: Args<"get_funding">): Promise<ToolResult> {
  return envelope(await fundingRows(uniqueBases(args.symbols), pickExchanges(args.exchanges)));
}

async function getOpenInterest(args: Args<"get_open_interest">): Promise<ToolResult> {
  const rows = await fanOut(uniqueBases(args.symbols), pickExchanges(args.exchanges), async (adapter, base) => {
    const o = await adapter.getOpenInterest(base);
    return {
      exchangeSymbol: o.exchangeSymbol,
      openInterest: o.openInterest,
      openInterestUsd: o.openInterestUsd !== null ? round(o.openInterestUsd, 14) : null,
      price: o.price,
      ...(o.note ? { note: o.note } : {}),
    };
  });
  return envelope(rows);
}

async function getTicker(args: Args<"get_ticker">): Promise<ToolResult> {
  const rows = await fanOut(uniqueBases(args.symbols), pickExchanges(args.exchanges), async (adapter, base) => {
    const t = await adapter.getTicker(base);
    return {
      exchangeSymbol: t.exchangeSymbol,
      lastPrice: t.lastPrice,
      ...(t.markPrice !== null ? { markPrice: t.markPrice } : {}),
      change24hPct: t.change24hPct !== null ? round(t.change24hPct, 6) : null,
      volume24hBase: t.volume24hBase,
      volume24hUsd: t.volume24hUsd,
      ...(t.note ? { note: t.note } : {}),
    };
  });
  return envelope(rows);
}

async function getBasis(args: Args<"get_basis">): Promise<ToolResult> {
  const rows = await fanOut(uniqueBases(args.symbols), pickExchanges(args.exchanges), async (adapter, base) => {
    const b = await adapter.getBasis(base);
    if (!(b.indexPrice > 0)) {
      throw new MarketError("upstream_error", `${adapter.name} returned a non-positive index price`, {
        exchange: adapter.name,
      });
    }
    const basis = b.markPrice - b.indexPrice;
    return {
      exchangeSymbol: b.exchangeSymbol,
      markPrice: b.markPrice,
      indexPrice: b.indexPrice,
      basis: round(basis),
      basisBps: round((basis / b.indexPrice) * 10_000, 6),
      basisPct: round((basis / b.indexPrice) * 100, 6),
      ...(b.note ? { note: b.note } : {}),
    };
  });
  return envelope(rows);
}

/** value x factor for a positive value, or null when the input is null or the result is not a finite number > 0. */
function scaled(value: number | null, factor: number, divide = false): number | null {
  if (value === null) return null;
  const result = divide ? value / factor : value * factor;
  return Number.isFinite(result) && result > 0 ? result : null;
}

function roundOrNull(value: number | null, digits: number): number | null {
  return value === null ? null : round(value, digits);
}

/**
 * Fail closed if a non-finite number is about to be serialised. JSON.stringify
 * would silently turn NaN and Infinity into null; a typed error is more honest.
 */
function assertFinitePayload(value: unknown, path = "response"): void {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new MarketError("upstream_error", `refusing to serialise a non-finite number at ${path}`);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => assertFinitePayload(item, `${path}[${i}]`));
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) assertFinitePayload(item, `${path}.${key}`);
  }
}

const PRICE_DIGITS = 15;
const QUANTITY_DIGITS = 12;
const NOTIONAL_OUT_DIGITS = 10;
const RATIO_DIGITS = 6;

/**
 * Keep a value that was rounded for display inside the two prices it is known to lie between.
 * Display rounding alone could otherwise move it past a price that has more digits than the rounding keeps.
 */
function within(value: number | null, a: number | null, b: number | null): number | null {
  if (value === null || a === null || b === null) return value;
  return Math.min(Math.max(value, Math.min(a, b)), Math.max(a, b));
}

function formatBand(band: DepthBand) {
  return {
    bps: band.bps,
    lowerBound: roundOrNull(band.lowerBound, PRICE_DIGITS),
    upperBound: roundOrNull(band.upperBound, PRICE_DIGITS),
    coverage: band.coverage,
    observed: {
      bidQuantity: round(band.observed.bidQuantity, QUANTITY_DIGITS),
      askQuantity: round(band.observed.askQuantity, QUANTITY_DIGITS),
      bidNotional: round(band.observed.bidNotional, NOTIONAL_OUT_DIGITS),
      askNotional: round(band.observed.askNotional, NOTIONAL_OUT_DIGITS),
      bidLevels: band.observed.bidLevels,
      askLevels: band.observed.askLevels,
    },
    quantityImbalance: roundOrNull(band.quantityImbalance, RATIO_DIGITS),
    notionalImbalance: roundOrNull(band.notionalImbalance, RATIO_DIGITS),
  };
}

function formatEstimate(e: ExecutionEstimate, quoteCurrency: string) {
  const complete = e.status === "complete";
  return {
    side: e.side,
    requestedAmount: e.requestedAmount,
    amountUnit: e.amountUnit,
    quoteCurrency,
    status: e.status,
    reason: e.reason,
    // A complete fill reports the requested amount itself in the requested unit, not a rounded copy of it.
    // Fills are reported at 15 significant digits, so display rounding cannot show more than the book holds.
    filledQuantity:
      complete && e.amountUnit === "base" ? e.requestedAmount : round(e.filledQuantity, PRICE_DIGITS),
    filledQuoteNotional:
      complete && e.amountUnit === "quote" ? e.requestedAmount : round(e.filledQuoteNotional, PRICE_DIGITS),
    unfilledAmount: complete ? 0 : round(e.unfilledAmount, PRICE_DIGITS),
    // A partial fill never shows as 100, however close rounding brings it.
    fillPct: complete ? 100 : Math.min(round(e.fillPct, 10), 99.99999999),
    vwap: within(roundOrNull(e.vwap, PRICE_DIGITS), e.bestPrice, e.worstPrice),
    bestPrice: e.bestPrice,
    worstPrice: e.worstPrice,
    levelsConsumed: e.levelsConsumed,
    slippageVsMidBps: roundOrNull(e.slippageVsMidBps, RATIO_DIGITS),
    slippageVsBestBps: roundOrNull(e.slippageVsBestBps, RATIO_DIGITS),
  };
}

function formatAnalytics(a: LiquidityAnalytics, quoteCurrency: string, reliable: boolean, withEstimates: boolean) {
  const t = a.topOfBook;
  return {
    methodology: a.methodology,
    // True only when the snapshot is structurally valid AND fresh; otherwise treat every figure here with caution.
    reliable,
    quoteCurrency,
    snapshotLevels: a.snapshotLevels,
    topOfBook: {
      bestBidQuantity: t.bestBidQuantity,
      bestAskQuantity: t.bestAskQuantity,
      midprice: within(roundOrNull(t.midprice, PRICE_DIGITS), t.bestBid, t.bestAsk),
      microprice: within(roundOrNull(t.microprice, PRICE_DIGITS), t.bestBid, t.bestAsk),
      micropriceDeviation: roundOrNull(t.micropriceDeviation, 8),
      micropriceDeviationBps: roundOrNull(t.micropriceDeviationBps, RATIO_DIGITS),
      quantityImbalance: roundOrNull(t.quantityImbalance, RATIO_DIGITS),
    },
    depthBands: a.depthBands.map(formatBand),
    ...(withEstimates ? { executionEstimates: a.executionEstimates.map((e) => formatEstimate(e, quoteCurrency)) } : {}),
    limitations: a.limitations,
  };
}

async function getOrderbook(args: Args<"get_orderbook">): Promise<ToolResult> {
  const base = normalizeSymbol(args.symbol);
  const adapter = adapters[args.exchange];
  const depth = args.depth;
  const effectiveDepth = Math.min(depth, adapter.maxDepth);
  // Analytics are opt-in. When asked for, ONE deeper snapshot is fetched (the venue's maximum, at most
  // ANALYTICS_MAX_LEVELS per side) so that price bands and book walks see as much of the book as the
  // exchange allows in a single request. The listed levels and the legacy figures still cover `depth`.
  const wantAnalytics = args.analytics || args.bands_bps !== undefined || args.estimates !== undefined;
  const fetchDepth = wantAnalytics ? Math.min(adapter.maxDepth, ANALYTICS_MAX_LEVELS) : effectiveDepth;
  const book = await adapter.getOrderbook(base, fetchDepth);
  const servedAtMs = Date.now();

  // Integrity is a property of the whole snapshot; the legacy figures cover the returned top-N levels.
  const integrity = assessIntegrity(book.bids, book.asks, book.diagnostics);
  const bids = book.bids.slice(0, effectiveDepth);
  const asks = book.asks.slice(0, effectiveDepth);
  const s = summarizeBook(bids, asks, integrity.status);

  const instrument = describeInstrument(adapter.name, book.exchangeSymbol, args.symbol.trim());
  const m = instrument.contractMultiplier;
  const freshness = assessFreshness({
    exchangeTime: book.exchangeTime,
    matchingEngineTime: book.matchingEngineTime,
    fetchedAtMs: book.retrieval.fetchedAt,
    servedAtMs,
    cacheHit: book.retrieval.cacheHit,
    requestCoalesced: book.retrieval.coalesced,
    staleAfterMs: getHttpConfig().orderbookStaleMs,
  });

  const notes: string[] = [];
  if (book.note) notes.push(book.note);
  if (integrity.status === "crossed") {
    notes.push("book is crossed (best bid above best ask); the snapshot may be inconsistent");
  }
  if (depth > adapter.maxDepth) {
    notes.push(`${adapter.name} public REST returns at most ${adapter.maxDepth} levels per side`);
  }

  const payload = {
    // When this response was built (same instant as freshness.servedAt); NOT the time of the market data.
    asOf: new Date(servedAtMs).toISOString(),
    symbol: base,
    exchange: adapter.name,
    exchangeSymbol: book.exchangeSymbol,
    timestamp: book.timestamp,
    depthRequested: depth,
    levelsReturned: { bids: bids.length, asks: asks.length },
    bestBid: s.bestBid,
    bestAsk: s.bestAsk,
    // Kept at the 0.2.x rounding (12 significant digits) for backward compatibility. For prices with more
    // than 12 significant digits, which no supported venue sends, analytics.topOfBook.midprice is the
    // spread-contained value.
    mid: roundOrNull(s.mid, 12),
    spread: roundOrNull(s.spread, 8),
    spreadBps: roundOrNull(s.spreadBps, 6),
    bidDepth: roundOrNull(s.bidSize, 12),
    askDepth: roundOrNull(s.askSize, 12),
    // Legacy names: these are quote-currency notionals (see quoteCurrency), not FX-converted US dollars.
    bidDepthUsd: roundOrNull(s.bidNotional, 10),
    askDepthUsd: roundOrNull(s.askNotional, 10),
    // (bid - ask) / (bid + ask) over the returned levels, by quantity. Only for valid books.
    depthImbalance: roundOrNull(s.depthImbalance, 6),
    // The same ratio weighted by price x size (quote notional) over the returned levels. Only for valid books.
    notionalImbalance: roundOrNull(s.notionalImbalance, 6),
    quoteCurrency: instrument.quoteAsset,
    bidDepthQuote: roundOrNull(s.bidNotional, 10),
    askDepthQuote: roundOrNull(s.askNotional, 10),
    integrity,
    freshness,
    instrument,
    // The same snapshot per ONE underlying asset; null when the contract multiplier is unknown.
    normalized:
      m === null
        ? null
        : {
            unit: "underlying_asset",
            baseAsset: instrument.baseAsset,
            // A scaled value that leaves the double range (or a price that underflows to 0) is null,
            // not a failed call: the exchange-native figures above remain valid.
            bestBid: roundOrNull(scaled(s.bestBid, m, true), 12),
            bestAsk: roundOrNull(scaled(s.bestAsk, m, true), 12),
            mid: roundOrNull(scaled(s.mid, m, true), 12),
            bidDepth: roundOrNull(scaled(s.bidSize, m), 12),
            askDepth: roundOrNull(scaled(s.askSize, m), 12),
          },
    coverage: {
      requestedLevels: depth,
      effectiveRequestedLevels: effectiveDepth,
      exchangeMaxLevels: adapter.maxDepth,
      upstreamLevelsRequested: book.upstreamLimit,
      returnedLevels: { bids: bids.length, asks: asks.length },
      exchangeCapped: depth > adapter.maxDepth,
      // A REST snapshot is a top-N view. Fewer levels than requested does not prove the whole book was captured.
      fullBookKnown: false,
    },
    ...(wantAnalytics
      ? {
          analytics: formatAnalytics(
            analyzeLiquidity(book.bids, book.asks, {
              bandsBps: args.bands_bps,
              estimates: (args.estimates ?? []).map((e) => ({
                side: e.side,
                amount: e.amount,
                amountUnit: e.amount_unit,
              })),
              integrityStatus: integrity.status,
              stale: freshness.status === "stale",
            }),
            instrument.quoteAsset,
            integrity.analyticsValid && freshness.status === "fresh",
            args.estimates !== undefined,
          ),
        }
      : {}),
    bids: bids.map(([price, size]) => ({ price, size })),
    asks: asks.map(([price, size]) => ({ price, size })),
    ...(notes.length > 0 ? { note: notes.join("; ") } : {}),
  };
  assertFinitePayload(payload);
  return ok(payload);
}

async function getRecentLiquidations(args: Args<"get_recent_liquidations">): Promise<ToolResult> {
  // Liquidations are observed live over public WebSocket feeds for a short
  // window; nothing is historical and nothing is ever synthesised.
  const report = await collectLiquidations({
    base: args.symbol !== undefined ? normalizeSymbol(args.symbol) : null,
    exchanges: args.exchange ? [args.exchange] : [...EXCHANGES],
    windowSeconds: args.window_seconds,
  });
  assertFinitePayload(report.payload);
  return ok(report.payload, report.isError);
}

async function compareFunding(args: Args<"compare_funding">): Promise<ToolResult> {
  const bases = uniqueBases(args.symbols);
  const exchanges = pickExchanges(args.exchanges);
  const annualize = args.annualize;
  const rows = await fundingRows(bases, exchanges);
  const metric = annualize ? "annualizedPct" : "rate8hPct";

  const comparisons = bases.map((symbol) => {
    const mine = rows.filter((r) => r.symbol === symbol);
    const rates = mine
      .filter((r): r is Extract<typeof r, { ok: true }> => r.ok)
      .map((r) => ({
        exchange: r.exchange,
        exchangeSymbol: r.exchangeSymbol,
        fundingRate: r.fundingRate,
        fundingIntervalHours: r.fundingIntervalHours,
        rate8hPct: rate8hPct(r.fundingRate, r.fundingIntervalHours),
        annualizedPct: r.annualizedPct,
        nextFundingTimeIso: r.nextFundingTimeIso,
      }))
      .sort((a, b) => b[metric] - a[metric]);
    const errors = mine
      .filter((r): r is Extract<typeof r, { ok: false }> => !r.ok)
      .map((r) => ({ exchange: r.exchange, error: r.error }));

    const max = rates[0];
    const min = rates[rates.length - 1];
    const spread =
      max && min && rates.length >= 2
        ? {
            value: round(max[metric] - min[metric], 6),
            highest: { exchange: max.exchange, value: max[metric] },
            lowest: { exchange: min.exchange, value: min[metric] },
          }
        : null;

    return { symbol, spread, rates, ...(errors.length > 0 ? { errors } : {}) };
  });

  // Widest spread first; symbols without a computable spread last.
  comparisons.sort((a, b) => (b.spread?.value ?? -Infinity) - (a.spread?.value ?? -Infinity));

  const anyOk = comparisons.some((c) => c.rates.length > 0);
  return ok(
    {
      asOf: new Date().toISOString(),
      metric,
      metricDescription: annualize
        ? "simple annualized funding in % (rate x settlements per year, no compounding)"
        : "funding normalised to an 8h-equivalent rate in %",
      note: "spread = highest - lowest across exchanges; positive funding means longs pay shorts",
      comparisons,
    },
    !anyOk,
  );
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

export interface ToolDef<N extends ToolName = ToolName> {
  name: N;
  title: string;
  description: string;
  inputSchema: (typeof shapes)[N];
  run: (args: Args<N>) => Promise<ToolResult>;
}

function def<N extends ToolName>(
  name: N,
  title: string,
  description: string,
  run: (args: Args<N>) => Promise<ToolResult>,
): ToolDef<N> {
  return { name, title, description, inputSchema: shapes[name], run };
}

export const tools = [
  def(
    "get_funding",
    "Funding rates",
    "Current perp funding rate and next funding time per symbol and exchange (Binance USDS-M, Bybit linear, Hyperliquid). Rates are per funding interval; annualizedPct makes them comparable. Includes Hyperliquid's predicted rate.",
    getFunding,
  ),
  def(
    "get_open_interest",
    "Open interest",
    "Current perp open interest per symbol and exchange, in base units and USD.",
    getOpenInterest,
  ),
  def(
    "get_orderbook",
    "Order book",
    "Top N order-book levels for one symbol on one exchange from a single public REST snapshot, with spread (absolute and bps), bid/ask depth and quantity imbalance. Check three things before using the numbers: integrity.status (valid, locked, crossed, one_sided, empty; derived figures are null unless analyticsValid is true), freshness.status (fresh, stale, unknown; snapshotAgeMs is measured from the exchange timestamp) and coverage (a top-N view, never the whole book; Hyperliquid returns at most 20 levels per side). Prices and sizes are in exchange instrument units: see instrument (e.g. 1000PEPEUSDT and kPEPE are per 1000 PEPE; normalized gives per-underlying figures). Notionals are in quoteCurrency (USDT on Binance and Bybit, USD on Hyperliquid), not converted. This is resting liquidity at one instant, not executed order flow, and one snapshot cannot show spoofing, absorption or directional intent. Optional analytics (analytics: true, bands_bps, estimates) fetch one deeper snapshot and add: topOfBook microprice (a quantity-weighted top-of-book estimator, not a price forecast); depthBands, the liquidity within +/- N bps of the midpoint, where each band has coverage complete or partial and a partial band is only a lower bound with its imbalance withheld; and executionEstimates, a hypothetical market-order walk through the visible levels giving VWAP, slippage in bps (positive is adverse), fill percentage and status complete or partial. Use estimates to size the visible cost of an order, e.g. a 100000 USDT BTC buy; partial means the visible levels ran out, not that the exchange has no more liquidity. Estimates exclude fees, latency, cancellations and hidden liquidity and are not execution guarantees; no order is ever placed.",
    getOrderbook,
  ),
  def(
    "get_recent_liquidations",
    "Live liquidations",
    "Liquidations observed live on public WebSocket feeds (Binance USDS-M forceOrder, Bybit linear allLiquidation) during a short window: listens for window_seconds (default 10, max 30), then returns each event (side long_liquidated/short_liquidated, price, qty, notional_usd, time) plus count and notional totals by side. Not historical; a quiet market can return an empty window. Binance pushes at most one liquidation per symbol per second. Hyperliquid has no public liquidation feed (not_supported).",
    getRecentLiquidations,
  ),
  def(
    "get_ticker",
    "Tickers",
    "Perp price, 24h change % and 24h volume per symbol and exchange.",
    getTicker,
  ),
  def(
    "compare_funding",
    "Compare funding across exchanges",
    "Rank symbols by cross-exchange funding spread (highest minus lowest), annualized by default. Shows which exchange has the highest and lowest funding for each symbol.",
    compareFunding,
  ),
  def(
    "get_basis",
    "Perp basis",
    "Perp premium/discount per symbol and exchange: mark price vs index (oracle) price, in absolute terms, bps and %.",
    getBasis,
  ),
] as const;

const toolMap = new Map<string, ToolDef>(tools.map((t) => [t.name, t as unknown as ToolDef]));

/** JSON Schema advertised to MCP clients: strict (no extra keys), defaults optional. */
export function inputJsonSchema(tool: { inputSchema: z.ZodRawShape }): Record<string, unknown> {
  const { $schema: _omit, ...schema } = z.toJSONSchema(z.strictObject(tool.inputSchema), {
    io: "input",
  }) as Record<string, unknown>;
  return schema;
}

/**
 * Validate raw arguments and run a tool. Never throws: validation problems and
 * upstream failures come back as `isError` results with a typed error payload.
 */
export async function callTool(name: string, rawArgs: unknown): Promise<ToolResult> {
  const tool = toolMap.get(name);
  if (!tool) return fail(new MarketError("invalid_input", `unknown tool: ${name}`));

  const parsed = z.strictObject(tool.inputSchema).safeParse(rawArgs ?? {});
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((i) => `${i.path.length > 0 ? i.path.join(".") : "(root)"}: ${i.message}`)
      .join("; ");
    return fail(new MarketError("invalid_input", `invalid arguments for ${name}: ${detail}`));
  }

  try {
    return await tool.run(parsed.data as never);
  } catch (err) {
    return fail(err);
  }
}
