import { normalizeSymbol } from "../symbols.js";
import {
  eventNotional,
  eventTime,
  type FeedSpec,
  type LiquidationEvent,
  type LiquidationSide,
  type ParsedMessage,
} from "./stream.js";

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
  // Strings must be plain decimals, as Binance sends them: no whitespace, signs, exponents or hex.
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

function nonNegative(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * True when a symbol-type field is absent or says USDS-M (1). Any other present
 * value, including null, is treated as another contract family (fail closed).
 */
function isUsdsMargined(st: unknown): boolean {
  return st === undefined || st === 1 || st === "1";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * forceOrder payload: { e: "forceOrder", E, o: { s, S, o, f, q, p, ap, X, l, z, T, ps?, st? } }.
 * `S` is the side of the liquidation ORDER: SELL closes a long, so a long was
 * liquidated; BUY closes a short, so a short was liquidated.
 */
function parseOne(
  raw: unknown,
  only: string | null,
  out: Required<Pick<ParsedMessage, "events">> & Counters,
  tracker?: BinanceOrderTracker,
): void {
  if (!isRecord(raw) || raw.e !== "forceOrder" || !isRecord(raw.o)) {
    out.malformed++;
    return;
  }
  const o = raw.o;
  // The all-market stream pushes the merged UM + CM universe, with the market type in `st`
  // (1 = UM, 2 = CM). Live frames carry `st` INSIDE the order object `o` (verified on the public
  // stream, 2026-12-15), while Binance's documentation shows it at event level, next to `o`. Both
  // placements are honoured so a COIN-M event is filtered wherever the field appears. COIN-M sizes
  // are in contracts, not base units, so anything that is not UM is out of scope.
  if (!isUsdsMargined(o.st) || !isUsdsMargined(raw.st)) {
    out.ignored++;
    return;
  }
  const exchangeSymbol = typeof o.s === "string" ? o.s : "";
  const side: LiquidationSide | null =
    o.S === "SELL" ? "long_liquidated" : o.S === "BUY" ? "short_liquidated" : null;
  // Average fill price when Binance sends one; the order price only when it is absent or zero.
  // A present but malformed average price makes the event malformed: it is never silently
  // replaced by the order price, which for a liquidation is the bankruptcy price.
  let price: number | null;
  if (o.ap === undefined || o.ap === null || o.ap === "") {
    price = positive(o.p);
  } else {
    const average = nonNegative(o.ap);
    if (average === null) {
      out.malformed++;
      return;
    }
    price = average > 0 ? average : positive(o.p);
  }
  // Order trade time, else the event time; implausible values are not used.
  const timeMs = eventTime(o.T, raw.E);

  // Binance sends three quantities: q = original order quantity, l = last filled quantity,
  // z = accumulated filled quantity. The liquidated amount is what actually executed, so the
  // reported qty is z. Only when z is absent does it fall back to q, and says so in qty_basis.
  const orderQty = positive(o.q);
  const lastFilled = nonNegative(o.l);
  let qty: number | null;
  let basis: LiquidationEvent["qty_basis"];
  if (o.z !== undefined && o.z !== null) {
    const filled = nonNegative(o.z);
    if (filled === null) {
      out.malformed++;
      return;
    }
    if (filled === 0) {
      // A liquidation order with nothing executed yet: no liquidated quantity to report.
      // The rest of the frame must still be well formed to count as "ignored" rather than "malformed".
      if (exchangeSymbol === "" || side === null || price === null || timeMs === null) out.malformed++;
      else out.ignored++;
      return;
    }
    qty = filled;
    basis = "cumulative_filled";
  } else {
    qty = orderQty;
    basis = "original_order";
  }

  if (exchangeSymbol === "" || side === null || price === null || qty === null || timeMs === null) {
    out.malformed++;
    return;
  }
  const notional = eventNotional(price, qty);
  if (notional === null) {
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
    notional_usd: notional,
    time: new Date(timeMs).toISOString(),
    time_ms: timeMs,
    qty_basis: basis,
    ...(orderQty !== null ? { order_qty: orderQty } : {}),
    ...(lastFilled !== null ? { last_filled_qty: lastFilled } : {}),
  };

  // z is cumulative per order, and the same order can be pushed again while it is still filling.
  // Such a repeat replaces the earlier figure instead of being added to it. The payload has no
  // order id, so an order is identified by a proxy: symbol, side, original quantity, order price,
  // order type and time in force. The rule is kept deliberately narrow, because a wrong merge
  // silently drops a real liquidation:
  //   - an order is only tracked when every part of the proxy is present and valid (a key built
  //     from a missing q or p would lump unrelated orders together); q and p are compared as numbers;
  //   - an order stays open only while its status says it can still fill (NEW, PARTIALLY_FILLED).
  //     Any other status (FILLED, EXPIRED, EXPIRED_IN_MATCH, CANCELED, unknown or absent) closes it,
  //     so a later event with the same proxy is a different order and is counted;
  //   - a still-open state that arrives late, after a later state of the same order is on record
  //     (open or closed), is dropped instead of being counted a second time.
  const orderPrice = positive(o.p);
  if (
    tracker &&
    basis === "cumulative_filled" &&
    orderQty !== null &&
    orderPrice !== null &&
    typeof o.o === "string" &&
    o.o !== "" &&
    typeof o.f === "string" &&
    o.f !== ""
  ) {
    const key = [exchangeSymbol, side, String(orderQty), String(orderPrice), o.o, o.f].join("|");
    const open = o.X === "NEW" || o.X === "PARTIALLY_FILLED";
    const seen = tracker.get(key);
    if (seen) {
      const later = qty >= seen.event.qty && timeMs >= seen.event.time_ms;
      const earlier = qty <= seen.event.qty && timeMs <= seen.event.time_ms;
      if (!seen.final && later) {
        // A later state of the same order: it replaces the earlier figure.
        if (event.order_qty === undefined) delete seen.event.order_qty;
        if (event.last_filled_qty === undefined) delete seen.event.last_filled_qty;
        Object.assign(seen.event, event);
        seen.final = !open;
        out.merged++;
        return;
      }
      if (open && earlier) {
        // An earlier, still-open state of the order on record arriving late: already covered.
        out.merged++;
        return;
      }
    }
    tracker.set(key, { event, final: !open });
  }
  out.events.push(event);
}

interface Counters {
  malformed: number;
  ignored: number;
  merged: number;
}

/** Per-window memory of liquidation orders seen so far, used to merge repeated cumulative updates. */
export type BinanceOrderTracker = Map<string, { event: LiquidationEvent; final: boolean }>;

/**
 * Parse one text frame of a forceOrder stream (raw or combined-stream wrapped, single event or array).
 * With a `tracker`, a repeated update of a still-filling order updates the event already emitted
 * (in place) and is counted in `merged` instead of producing a second event.
 */
export function parseBinanceMessage(
  text: string,
  only: string | null = null,
  tracker?: BinanceOrderTracker,
): ParsedMessage {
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

  const out = { events: [] as LiquidationEvent[], malformed: 0, ignored: 0, merged: 0 };
  if (Array.isArray(body)) {
    for (const item of body) parseOne(item, only, out, tracker);
  } else {
    parseOne(body, only, out, tracker);
  }
  return out;
}

/**
 * Feed for one symbol (`<symbol>@forceOrder`) or the whole market (`!forceOrder@arr`).
 * The stream is selected by URL, so nothing is sent after connecting. Binance
 * keeps the link alive with ping frames, which the transport answers.
 */
export function binanceFeed(exchangeSymbol: string | null): FeedSpec {
  // One tracker per window: it survives a reconnect, so an order seen before the drop is not counted twice.
  const tracker: BinanceOrderTracker = new Map();
  return {
    exchange: NAME,
    url: `${BINANCE_WS_BASE}/${binanceStreamName(exchangeSymbol)}`,
    subscribe: [],
    parse: (text) => parseBinanceMessage(text, exchangeSymbol, tracker),
  };
}
