import { normalizeSymbol } from "../symbols.js";
import type { FeedSpec, LiquidationEvent, LiquidationSide, ParsedMessage } from "./stream.js";

const NAME = "binance" as const;

/**
 * Binance USDS-M futures market-data WebSocket. Since the 2026 endpoint split,
 * liquidation streams are only pushed on the `/market` route; the legacy
 * `wss://fstream.binance.com/ws/...` URL still accepts connections but stays silent.
 */
export const BINANCE_WS_BASE = "wss://fstream.binance.com/market/ws";
export const BINANCE_ALL_MARKET_STREAM = "!forceOrder@arr";

export const BINANCE_SNAPSHOT_LIMITATION =
  "Binance pushes at most one liquidation per symbol per 1000ms (a snapshot of the largest one in that interval), so smaller liquidations in a burst are missing and totals are a lower bound.";

export function binanceStreamName(exchangeSymbol: string | null): string {
  return exchangeSymbol === null ? BINANCE_ALL_MARKET_STREAM : `${exchangeSymbol.toLowerCase()}@forceOrder`;
}

/** Canonical base for an exchange symbol; the raw symbol when it has an unusual shape (e.g. dated futures). */
export function baseOf(exchangeSymbol: string): string {
  try {
    return normalizeSymbol(exchangeSymbol);
  } catch {
    return exchangeSymbol;
  }
}

function positive(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && value !== "" ? Number(value) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * forceOrder payload: { e: "forceOrder", E, o: { s, S, q, p, ap, X, T, ... } }.
 * `S` is the side of the liquidation ORDER: SELL closes a long, so a long was
 * liquidated; BUY closes a short, so a short was liquidated.
 */
function parseOne(raw: unknown, only: string | null, out: Required<Pick<ParsedMessage, "events">> & Counters): void {
  if (!isRecord(raw) || raw.e !== "forceOrder" || !isRecord(raw.o)) {
    out.malformed++;
    return;
  }
  const o = raw.o;
  // The all-market stream pushes the merged UM + CM universe. Binance documents the market type as the
  // EVENT-level field `st` (1 = UM, 2 = CM), a sibling of `o`. COIN-M sizes are in contracts, not base
  // units, so anything that is not UM is out of scope. The per-symbol stream carries no `st`.
  if (raw.st !== undefined && raw.st !== 1 && raw.st !== "1") {
    out.ignored++;
    return;
  }
  const exchangeSymbol = typeof o.s === "string" ? o.s : "";
  const side: LiquidationSide | null =
    o.S === "SELL" ? "long_liquidated" : o.S === "BUY" ? "short_liquidated" : null;
  // Average fill price when present, else the order price.
  const price = positive(o.ap) ?? positive(o.p);
  const qty = positive(o.q);
  const timeMs = positive(o.T) ?? positive(raw.E);
  if (exchangeSymbol === "" || side === null || price === null || qty === null || timeMs === null) {
    out.malformed++;
    return;
  }
  if (only !== null && exchangeSymbol !== only) {
    out.ignored++;
    return;
  }
  const event: LiquidationEvent = {
    exchange: NAME,
    symbol: baseOf(exchangeSymbol),
    exchangeSymbol,
    side,
    price,
    qty,
    notional_usd: price * qty,
    time: new Date(timeMs).toISOString(),
    time_ms: timeMs,
  };
  out.events.push(event);
}

interface Counters {
  malformed: number;
  ignored: number;
}

/** Parse one text frame of a forceOrder stream (raw or combined-stream wrapped, single event or array). */
export function parseBinanceMessage(text: string, only: string | null = null): ParsedMessage {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { malformed: 1 };
  }
  // Combined-stream wrapper: { stream, data }.
  if (isRecord(body) && typeof body.stream === "string" && "data" in body) body = body.data;
  // Reply to a JSON control request: { result, id }.
  if (isRecord(body) && "id" in body && "result" in body) return {};

  const out = { events: [] as LiquidationEvent[], malformed: 0, ignored: 0 };
  if (Array.isArray(body)) {
    for (const item of body) parseOne(item, only, out);
  } else {
    parseOne(body, only, out);
  }
  return out;
}

/**
 * Feed for one symbol (`<symbol>@forceOrder`) or the whole market (`!forceOrder@arr`).
 * The stream is selected by URL, so nothing is sent after connecting. Binance
 * keeps the link alive with ping frames, which the transport answers.
 */
export function binanceFeed(exchangeSymbol: string | null): FeedSpec {
  return {
    exchange: NAME,
    url: `${BINANCE_WS_BASE}/${binanceStreamName(exchangeSymbol)}`,
    subscribe: [],
    parse: (text) => parseBinanceMessage(text, exchangeSymbol),
  };
}
