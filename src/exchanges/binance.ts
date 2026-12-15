import { MarketError } from "../errors.js";
import { getHttpConfig, requestJson, requestJsonWithMeta } from "../http.js";
import { tupleLevels, validateBook } from "../orderbook/book.js";
import { firstExchangeTime, parseExchangeTimestamp } from "../orderbook/freshness.js";
import { kiloAlias, usdtSymbol } from "../symbols.js";
import { makeSymbolResolver } from "./alias.js";
import {
  asRecord,
  num,
  optNum,
  type BasisData,
  type ExchangeAdapter,
  type FundingData,
  type OpenInterestData,
  type OrderbookData,
  type TickerData,
} from "./types.js";

const NAME = "binance" as const;
const BASE_URL = "https://fapi.binance.com";
/** Valid `limit` values of GET /fapi/v1/depth (request weight 2, 2, 2, 2, 5, 10, 20). */
const DEPTH_LIMITS = [5, 10, 20, 50, 100, 500, 1000];
const MAX_DEPTH = 1000;
const FUNDING_INFO_TTL_MS = 10 * 60 * 1000;
const DEFAULT_FUNDING_INTERVAL_HOURS = 8;

function classify(symbol: string) {
  return (status: number, body: unknown): MarketError | undefined => {
    if (body && typeof body === "object") {
      const code = (body as Record<string, unknown>).code;
      if (status === 400 && (code === -1121 || code === -4141 || code === -4108)) {
        return new MarketError("unknown_symbol", `unknown symbol on binance: ${symbol}`, {
          exchange: NAME,
          status,
        });
      }
    }
    return undefined;
  };
}

function get(path: string, symbol: string, extra = "", ttlMs?: number): Promise<unknown> {
  return requestJson({
    exchange: NAME,
    url: `${BASE_URL}${path}?symbol=${encodeURIComponent(symbol)}${extra}`,
    classify: classify(symbol),
    ttlMs,
  });
}

/** PEPE -> PEPEUSDT, then 1000PEPEUSDT when the plain symbol is unknown. */
const resolver = makeSymbolResolver((base) => {
  const alias = kiloAlias(base);
  return alias ? [usdtSymbol(base), usdtSymbol(alias)] : [usdtSymbol(base)];
});
const withSymbol = resolver.withSymbol;

export function clearBinanceAliasCache(): void {
  resolver.clear();
}

async function premiumIndex(symbol: string): Promise<Record<string, unknown>> {
  return asRecord(await get("/fapi/v1/premiumIndex", symbol), "premiumIndex", NAME);
}

/** Funding interval in hours. Binance only lists symbols that deviate from the 8h default. */
async function fundingIntervalHours(symbol: string): Promise<number> {
  try {
    const info = await requestJson({
      exchange: NAME,
      url: `${BASE_URL}/fapi/v1/fundingInfo`,
      ttlMs: FUNDING_INFO_TTL_MS,
    });
    if (Array.isArray(info)) {
      for (const row of info) {
        if (row && typeof row === "object" && (row as Record<string, unknown>).symbol === symbol) {
          const h = optNum((row as Record<string, unknown>).fundingIntervalHours);
          if (h !== null && h > 0) return h;
        }
      }
    }
  } catch {
    // Best effort: fall back to the exchange default.
  }
  return DEFAULT_FUNDING_INTERVAL_HOURS;
}

export const binance: ExchangeAdapter = {
  name: NAME,
  maxDepth: MAX_DEPTH,
  liquidations: {
    supported: true,
    reason:
      "Observed live on the public WebSocket streams <symbol>@forceOrder / !forceOrder@arr (wss://fstream.binance.com/market/ws). Binance has no public REST liquidation endpoint and pushes at most one liquidation per symbol per 1000ms.",
  },

  getFunding(base) {
    return withSymbol<FundingData>(base, async (symbol) => {
      const [p, interval] = await Promise.all([premiumIndex(symbol), fundingIntervalHours(symbol)]);
      const next = optNum(p.nextFundingTime);
      return {
        exchangeSymbol: symbol,
        fundingRate: num(p.lastFundingRate, "lastFundingRate", NAME),
        fundingIntervalHours: interval,
        nextFundingTime: next !== null && next > 0 ? next : null,
        markPrice: optNum(p.markPrice),
      };
    });
  },

  getOpenInterest(base) {
    return withSymbol<OpenInterestData>(base, async (symbol) => {
      const [oiRaw, p] = await Promise.all([
        get("/fapi/v1/openInterest", symbol),
        premiumIndex(symbol).catch(() => undefined),
      ]);
      const oi = num(asRecord(oiRaw, "openInterest", NAME).openInterest, "openInterest", NAME);
      const price = p ? optNum(p.markPrice) : null;
      return {
        exchangeSymbol: symbol,
        openInterest: oi,
        openInterestUsd: price !== null ? oi * price : null,
        price,
      };
    });
  },

  getTicker(base) {
    return withSymbol<TickerData>(base, async (symbol) => {
      const t = asRecord(await get("/fapi/v1/ticker/24hr", symbol), "ticker", NAME);
      return {
        exchangeSymbol: symbol,
        lastPrice: num(t.lastPrice, "lastPrice", NAME),
        markPrice: null,
        change24hPct: optNum(t.priceChangePercent),
        volume24hBase: optNum(t.volume),
        volume24hUsd: optNum(t.quoteVolume),
      };
    });
  },

  getOrderbook(base, depth) {
    return withSymbol<OrderbookData>(base, async (symbol) => {
      const limit = DEPTH_LIMITS.find((l) => l >= depth) ?? MAX_DEPTH;
      // Order-book snapshots bypass the completed-response cache unless explicitly configured.
      const { value, meta } = await requestJsonWithMeta({
        exchange: NAME,
        url: `${BASE_URL}/fapi/v1/depth?symbol=${encodeURIComponent(symbol)}&limit=${limit}`,
        classify: classify(symbol),
        ttlMs: getHttpConfig().orderbookCacheTtlMs,
      });
      const d = asRecord(value, "depth", NAME);
      const book = validateBook(tupleLevels(d.bids, "bids", NAME), tupleLevels(d.asks, "asks", NAME), NAME);
      // E = message output time (when the snapshot was produced), T = transaction (matching-engine) time.
      const output = parseExchangeTimestamp(d.E);
      const engine = parseExchangeTimestamp(d.T);
      return {
        exchangeSymbol: symbol,
        bids: book.bids,
        asks: book.asks,
        timestamp: engine.value ?? output.value,
        exchangeTime: firstExchangeTime(output, engine),
        matchingEngineTime: engine.value,
        retrieval: meta,
        upstreamLimit: limit,
        diagnostics: book.diagnostics,
      };
    });
  },

  getBasis(base) {
    return withSymbol<BasisData>(base, async (symbol) => {
      const p = await premiumIndex(symbol);
      return {
        exchangeSymbol: symbol,
        markPrice: num(p.markPrice, "markPrice", NAME),
        indexPrice: num(p.indexPrice, "indexPrice", NAME),
      };
    });
  },
};
