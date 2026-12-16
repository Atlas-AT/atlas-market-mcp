import { MarketError } from "../errors.js";
import { requestJson } from "../http.js";
import { baseOf } from "./binance.js";
import {
  eventNotional,
  eventTime,
  type FeedSpec,
  type LiquidationEvent,
  type LiquidationSide,
  type ParsedMessage,
} from "./stream.js";

const NAME = "bybit" as const;

export const BYBIT_WS_URL = "wss://stream.bybit.com/v5/public/linear";
export const BYBIT_TOPIC_PREFIX = "allLiquidation.";
/** Bybit asks clients to send a JSON ping every 20 seconds. */
export const BYBIT_PING_INTERVAL_MS = 20_000;
/** Topics per subscribe request. */
export const BYBIT_SUBSCRIBE_BATCH = 50;
/**
 * Bybit has no all-market liquidation topic, and one public connection accepts
 * at most 21,000 characters of topic args (all ~850 USDT perps do not fit). The
 * whole-market view therefore covers the most-traded USDT perps only.
 */
export const BYBIT_MAX_MARKET_SYMBOLS = 500;
export const BYBIT_FALLBACK_SYMBOLS = ["BTCUSDT", "ETHUSDT", "SOLUSDT"] as const;

const TICKERS_URL = "https://api.bybit.com/v5/market/tickers?category=linear";
const MARKET_LIST_TTL_MS = 5 * 60 * 1000;
const USDT_PERP_PATTERN = /^[A-Z0-9]{1,20}USDT$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function positive(value: unknown): number | null {
  // Strings must be plain decimals, as Bybit sends them: no whitespace, signs, exponents or hex.
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * The most-traded USDT perps by 24h turnover, from the public REST tickers
 * (one request, cached for a few minutes). Throws a typed MarketError on failure.
 */
export async function bybitTopSymbols(limit = BYBIT_MAX_MARKET_SYMBOLS): Promise<string[]> {
  const raw = await requestJson({ exchange: NAME, url: TICKERS_URL, ttlMs: MARKET_LIST_TTL_MS });
  const list = isRecord(raw) && raw.retCode === 0 && isRecord(raw.result) ? raw.result.list : undefined;
  if (!Array.isArray(list)) {
    throw new MarketError("upstream_error", "bybit returned an unexpected tickers payload", { exchange: NAME });
  }
  const rows: Array<{ symbol: string; turnover: number }> = [];
  for (const item of list) {
    if (!isRecord(item) || typeof item.symbol !== "string" || !USDT_PERP_PATTERN.test(item.symbol)) continue;
    rows.push({ symbol: item.symbol, turnover: positive(item.turnover24h) ?? 0 });
  }
  if (rows.length === 0) {
    throw new MarketError("upstream_error", "bybit tickers listed no USDT perps", { exchange: NAME });
  }
  rows.sort((a, b) => b.turnover - a.turnover || (a.symbol < b.symbol ? -1 : 1));
  return rows.slice(0, Math.max(1, limit)).map((r) => r.symbol);
}

/**
 * Parse one allLiquidation data entry: { T, s, S, v, p }.
 * Per Bybit's docs `S` is the POSITION side: "When you receive a Buy update,
 * this means that a long position has been liquidated" (the opposite reading
 * of Binance's order side). `p` is the bankruptcy price, `v` the executed size.
 */
function parseEntry(raw: unknown, frameTs: unknown): LiquidationEvent | null {
  if (!isRecord(raw)) return null;
  const exchangeSymbol = typeof raw.s === "string" ? raw.s : "";
  const side: LiquidationSide | null =
    raw.S === "Buy" ? "long_liquidated" : raw.S === "Sell" ? "short_liquidated" : null;
  const price = positive(raw.p);
  const qty = positive(raw.v);
  const timeMs = eventTime(raw.T, frameTs);
  if (exchangeSymbol === "" || side === null || price === null || qty === null || timeMs === null) return null;
  const notional = eventNotional(price, qty);
  if (notional === null) return null;
  return {
    exchange: NAME,
    symbol: baseOf(exchangeSymbol),
    exchangeSymbol,
    side,
    price,
    qty,
    notional_usd: notional,
    time: new Date(timeMs).toISOString(),
    time_ms: timeMs,
    qty_basis: "executed",
  };
}

/** Parse a data frame of the allLiquidation topic. Control frames (subscribe/ping replies) yield nothing. */
export function parseBybitMessage(text: string): ParsedMessage {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { malformed: 1 };
  }
  if (!isRecord(body)) return { malformed: 1 };
  if (typeof body.op === "string") return {};
  if (typeof body.topic !== "string" || !body.topic.startsWith(BYBIT_TOPIC_PREFIX) || !Array.isArray(body.data)) {
    return { malformed: 1 };
  }
  const events: LiquidationEvent[] = [];
  let malformed = 0;
  for (const entry of body.data) {
    const event = parseEntry(entry, body.ts);
    if (event) events.push(event);
    else malformed++;
  }
  return { events, malformed };
}

/**
 * Feed for a list of Bybit linear symbols: subscribes to `allLiquidation.<symbol>`
 * in batches and sends the JSON ping Bybit asks for. A rejected batch is reported
 * as a warning; when every batch is rejected the feed fails.
 */
export function bybitFeed(symbols: readonly string[]): FeedSpec {
  const batches = new Map<string, string[]>();
  for (let i = 0; i < symbols.length; i += BYBIT_SUBSCRIBE_BATCH) {
    batches.set(`liq-${i / BYBIT_SUBSCRIBE_BATCH}`, symbols.slice(i, i + BYBIT_SUBSCRIBE_BATCH));
  }
  const rejected = new Set<string>();

  function onControl(body: Record<string, unknown>): ParsedMessage {
    if (body.op !== "subscribe" || body.success !== false) return {};
    const reqId = typeof body.req_id === "string" ? body.req_id : "";
    const batch = batches.get(reqId);
    const retMsg = typeof body.ret_msg === "string" ? body.ret_msg.slice(0, 200) : "unknown error";
    if (!batch) return { warning: `bybit rejected a subscription request: ${retMsg}` };
    rejected.add(reqId);
    if (rejected.size >= batches.size) {
      const single = symbols.length === 1;
      return {
        fatal: new MarketError(
          single && /handler not found/i.test(retMsg) ? "unknown_symbol" : "upstream_error",
          single
            ? `bybit rejected the liquidation subscription for ${symbols[0]}: ${retMsg}`
            : `bybit rejected every liquidation subscription: ${retMsg}`,
          { exchange: NAME },
        ),
      };
    }
    return {
      warning: `bybit rejected a subscription batch of ${batch.length} symbols (${batch[0]}...${batch[batch.length - 1]}); they are not covered: ${retMsg}`,
    };
  }

  return {
    exchange: NAME,
    url: BYBIT_WS_URL,
    subscribe: [...batches].map(([reqId, args]) =>
      JSON.stringify({ req_id: reqId, op: "subscribe", args: args.map((s) => `${BYBIT_TOPIC_PREFIX}${s}`) }),
    ),
    heartbeat: { intervalMs: BYBIT_PING_INTERVAL_MS, frame: JSON.stringify({ req_id: "hb", op: "ping" }) },
    // Every batch is subscribed again on a reconnect, so rejections of the previous connection no longer apply.
    onConnect() {
      rejected.clear();
    },
    parse(text) {
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        return { malformed: 1 };
      }
      if (isRecord(body) && typeof body.op === "string") return onControl(body);
      return parseBybitMessage(text);
    },
  };
}
