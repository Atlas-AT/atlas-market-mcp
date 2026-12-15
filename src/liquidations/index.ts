import { MarketError, toMarketError, type ErrorPayload } from "../errors.js";
import { adapters } from "../exchanges/index.js";
import { EXCHANGES, type Exchange } from "../symbols.js";
import { BINANCE_SNAPSHOT_LIMITATION, binanceFeed, binanceStreamName } from "./binance.js";
import {
  BYBIT_FALLBACK_SYMBOLS,
  BYBIT_MAX_MARKET_SYMBOLS,
  BYBIT_TOPIC_PREFIX,
  bybitFeed,
  bybitTopSymbols,
} from "./bybit.js";
import { collectFeed, type FeedResult, type FeedSpec, type LiquidationEvent } from "./stream.js";

export {
  closeAllLiquidationFeeds,
  openLiquidationSocketCount,
  getStreamConfig,
  setStreamConfig,
} from "./stream.js";
export type { LiquidationEvent, LiquidationSide } from "./stream.js";

export const DEFAULT_WINDOW_SECONDS = 10;
export const MIN_WINDOW_SECONDS = 1;
export const MAX_WINDOW_SECONDS = 30;
/** Cap on event rows returned per exchange; summaries always cover every observed event. */
export const MAX_EVENTS_RETURNED = 200;

export interface SideTotals {
  count: number;
  notional_usd: number;
}

export interface LiquidationSummary extends SideTotals {
  long_liquidated: SideTotals;
  short_liquidated: SideTotals;
}

/** A USD amount as whole cents. Every reported notional goes through this one rounding. */
function toCents(value: number): number {
  return Math.round(value * 100);
}

function money(value: number): number {
  return toCents(value) / 100;
}

/**
 * Totals by side. Each event is rounded to cents first (exactly as it is
 * listed) and the integer cents are summed, so every total equals the sum of
 * the per-event `notional_usd` values a caller sees, with no float drift.
 */
export function summarize(events: readonly LiquidationEvent[]): LiquidationSummary {
  let longCount = 0;
  let shortCount = 0;
  let longCents = 0;
  let shortCents = 0;
  for (const e of events) {
    const cents = toCents(e.notional_usd);
    if (e.side === "long_liquidated") {
      longCount++;
      longCents += cents;
    } else {
      shortCount++;
      shortCents += cents;
    }
  }
  return {
    count: longCount + shortCount,
    notional_usd: (longCents + shortCents) / 100,
    long_liquidated: { count: longCount, notional_usd: longCents / 100 },
    short_liquidated: { count: shortCount, notional_usd: shortCents / 100 },
  };
}

interface Plan {
  spec: FeedSpec;
  /** Stream or topic description shown to the caller. */
  stream: string;
  coverage: string;
  notes: string[];
}

async function planBinance(base: string | null): Promise<Plan> {
  // The stream stays silent for an unknown symbol, so resolve it over REST first
  // (this also maps e.g. PEPE to 1000PEPEUSDT and surfaces geo-blocks as typed errors).
  const exchangeSymbol = base === null ? null : (await adapters.binance.getTicker(base)).exchangeSymbol;
  return {
    spec: binanceFeed(exchangeSymbol),
    stream: binanceStreamName(exchangeSymbol),
    coverage:
      exchangeSymbol === null
        ? "whole market: every Binance USDS-M symbol"
        : `single symbol: ${exchangeSymbol}`,
    notes: [BINANCE_SNAPSHOT_LIMITATION],
  };
}

async function planBybit(base: string | null): Promise<Plan> {
  const notes = [
    "Bybit reports the bankruptcy price of the liquidated position as price; side follows Bybit's documented position side (Buy = a long was liquidated).",
  ];
  if (base !== null) {
    const exchangeSymbol = (await adapters.bybit.getTicker(base)).exchangeSymbol;
    return {
      spec: bybitFeed([exchangeSymbol]),
      stream: `${BYBIT_TOPIC_PREFIX}${exchangeSymbol}`,
      coverage: `single symbol: ${exchangeSymbol}`,
      notes,
    };
  }

  let symbols: string[];
  let coverage: string;
  try {
    symbols = await bybitTopSymbols(BYBIT_MAX_MARKET_SYMBOLS);
    coverage = `partial market: Bybit has no all-market liquidation topic, so the ${symbols.length} most-traded USDT perps (by 24h turnover) were subscribed; smaller markets are not covered`;
  } catch (err) {
    symbols = [...BYBIT_FALLBACK_SYMBOLS];
    coverage = `default set only: ${symbols.join(", ")}`;
    notes.push(
      `Bybit has no all-market liquidation topic and the symbol list could not be fetched (${toMarketError(err, "bybit").message}), so only the default set was subscribed. Pass a symbol for a specific market.`,
    );
  }
  return {
    spec: bybitFeed(symbols),
    stream: `${BYBIT_TOPIC_PREFIX}<symbol> x ${symbols.length}`,
    coverage,
    notes,
  };
}

const planners: Partial<Record<Exchange, (base: string | null) => Promise<Plan>>> = {
  binance: planBinance,
  bybit: planBybit,
};

interface WindowInfo {
  from: string;
  to: string;
  /** Seconds actually spent connected and listening. */
  listenedSeconds: number;
  description: string;
}

export type LiquidationRow =
  | {
      exchange: Exchange;
      ok: true;
      supported: true;
      /** "partial" when the connection was lost before the window ended. */
      status: "ok" | "partial";
      stream: string;
      coverage: string;
      window: WindowInfo;
      stats: { messages: number; malformedSkipped: number; ignored: number; mergedUpdates: number; reconnects: number };
      summary: LiquidationSummary;
      eventsReturned: number;
      eventsTruncated: boolean;
      events: LiquidationEvent[];
      notes: string[];
      error?: ErrorPayload;
    }
  | { exchange: Exchange; ok: false; supported: boolean; error: ErrorPayload };

function seconds(ms: number): number {
  return Math.round(ms / 100) / 10;
}

function toRow(exchange: Exchange, plan: Plan, feed: FeedResult, windowSeconds: number): {
  row: LiquidationRow;
  events: LiquidationEvent[];
} {
  // Never connected, or the exchange refused the subscription: there is no window to report.
  if (feed.startedAt === null || feed.rejected) {
    const error =
      feed.error ??
      new MarketError("network_error", `${exchange} WebSocket never connected`, { exchange });
    return { row: { exchange, ok: false, supported: true, error: error.toJSON() }, events: [] };
  }

  const all = [...feed.events].sort((a, b) => a.time_ms - b.time_ms);
  let shown = all;
  const truncated = all.length > MAX_EVENTS_RETURNED;
  if (truncated) {
    // Keep the largest liquidations, still listed in time order.
    shown = [...all]
      .sort((a, b) => b.notional_usd - a.notional_usd)
      .slice(0, MAX_EVENTS_RETURNED)
      .sort((a, b) => a.time_ms - b.time_ms);
  }

  const from = new Date(feed.startedAt).toISOString();
  const notes = [...plan.notes, ...feed.warnings];
  if (all.length === 0) {
    notes.push(
      "No liquidations were observed in this window. That is normal in a quiet market; it does not mean the feed is broken. Try a longer window_seconds or omit symbol.",
    );
  }
  if (truncated) {
    notes.push(
      `${all.length} liquidations were observed; only the ${MAX_EVENTS_RETURNED} largest by notional are listed. The summary covers all of them.`,
    );
  }
  if (feed.stats.merged > 0) {
    notes.push(
      `${feed.stats.merged} repeated update(s) of a liquidation order that was still filling were merged into the event already listed, so its cumulative filled quantity is counted once.`,
    );
  }
  if (feed.stats.malformed > 0) {
    notes.push(`${feed.stats.malformed} malformed message(s) or entries were skipped.`);
  }

  const row: LiquidationRow = {
    exchange,
    ok: true,
    supported: true,
    status: feed.error ? "partial" : "ok",
    stream: plan.stream,
    coverage: plan.coverage,
    window: {
      from,
      to: new Date(feed.endedAt).toISOString(),
      listenedSeconds: seconds(feed.listenedMs),
      description: `events observed during a ${windowSeconds}s live window starting ${from}; not historical`,
    },
    stats: {
      messages: feed.stats.messages,
      malformedSkipped: feed.stats.malformed,
      ignored: feed.stats.ignored,
      mergedUpdates: feed.stats.merged,
      reconnects: feed.stats.reconnects,
    },
    summary: summarize(all),
    eventsReturned: shown.length,
    eventsTruncated: truncated,
    events: shown.map((e) => ({ ...e, notional_usd: money(e.notional_usd) })),
    notes,
  };
  if (feed.error) row.error = feed.error.toJSON();
  return { row, events: all };
}

async function runExchange(
  exchange: Exchange,
  base: string | null,
  windowSeconds: number,
): Promise<{ row: LiquidationRow; events: LiquidationEvent[] }> {
  const planner = planners[exchange];
  if (!planner) {
    const error = new MarketError(
      "not_supported",
      `recent liquidations are not supported on ${exchange}. ${adapters[exchange].liquidations.reason}`,
      { exchange },
    );
    return { row: { exchange, ok: false, supported: false, error: error.toJSON() }, events: [] };
  }
  try {
    const plan = await planner(base);
    const feed = await collectFeed(plan.spec, windowSeconds * 1000);
    return toRow(exchange, plan, feed, windowSeconds);
  } catch (err) {
    return {
      row: { exchange, ok: false, supported: true, error: toMarketError(err, exchange).toJSON() },
      events: [],
    };
  }
}

export interface LiquidationReport {
  payload: Record<string, unknown>;
  /** True when no exchange delivered a live window. */
  isError: boolean;
}

/**
 * Observe public liquidation feeds for a short live window and report what was seen.
 * Exchanges run in parallel and fail independently. Nothing is ever synthesised:
 * an exchange without a public feed gets a `not_supported` row.
 */
export async function collectLiquidations(opts: {
  base: string | null;
  exchanges: readonly Exchange[];
  windowSeconds: number;
}): Promise<LiquidationReport> {
  const { base, windowSeconds } = opts;
  const exchanges = [...new Set(opts.exchanges)];
  const requestedAt = new Date().toISOString();

  const outcomes = await Promise.all(exchanges.map((e) => runExchange(e, base, windowSeconds)));
  const results = outcomes.map((o) => o.row);

  const byExchange: Partial<Record<Exchange, LiquidationSummary>> = {};
  const allEvents: LiquidationEvent[] = [];
  outcomes.forEach((o, i) => {
    if (!o.row.ok) return;
    byExchange[exchanges[i] as Exchange] = o.row.summary;
    for (const e of o.events) allEvents.push(e);
  });

  const okCount = results.filter((r) => r.ok).length;
  const notSupported = results.filter((r) => !r.ok && !r.supported).length;

  const payload = {
    asOf: new Date().toISOString(),
    symbol: base,
    scope: base === null ? "whole_market" : "symbol",
    supportedExchanges: EXCHANGES.filter((e) => adapters[e].liquidations.supported),
    window: {
      requestedSeconds: windowSeconds,
      requestedAt,
      description: `events observed during a ${windowSeconds}s live window per exchange, opened after this call at ${requestedAt}; not historical. Each result's window.from/to gives the exact span.`,
    },
    limitations: [
      "Live observation only: liquidations that happened before the window opened are not included, and there is no history.",
      BINANCE_SNAPSHOT_LIMITATION,
      "An empty window is normal in a quiet market.",
    ],
    summary: {
      exchanges: { ok: okCount, failed: results.length - okCount - notSupported, notSupported },
      overall: summarize(allEvents),
      byExchange,
    },
    results,
  };
  return { payload, isError: okCount === 0 };
}
