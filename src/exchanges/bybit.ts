import { MarketError } from "../errors.js";
import { requestJson } from "../http.js";
import { kiloAlias, usdtSymbol } from "../symbols.js";
import { makeSymbolResolver } from "./alias.js";
import {
  asRecord,
  num,
  optNum,
  parseLevels,
  type BasisData,
  type ExchangeAdapter,
  type FundingData,
  type OpenInterestData,
  type OrderbookData,
  type TickerData,
} from "./types.js";

const NAME = "bybit" as const;
const BASE_URL = "https://api.bybit.com";
const INSTRUMENT_TTL_MS = 10 * 60 * 1000;
const DEFAULT_FUNDING_INTERVAL_HOURS = 8;
const MAX_DEPTH = 500;

/** GET a v5 market endpoint and unwrap the { retCode, retMsg, result } envelope. */
async function get(path: string, symbol: string, extra = "", ttlMs?: number): Promise<Record<string, unknown>> {
  const raw = await requestJson({
    exchange: NAME,
    url: `${BASE_URL}${path}?category=linear&symbol=${encodeURIComponent(symbol)}${extra}`,
    ttlMs,
  });
  const env = asRecord(raw, "response", NAME);
  const retCode = env.retCode;
  if (retCode !== 0) {
    const retMsg = typeof env.retMsg === "string" ? env.retMsg.slice(0, 200) : "unknown error";
    if (retCode === 10001 && /symbol/i.test(retMsg)) {
      throw new MarketError("unknown_symbol", `unknown symbol on bybit: ${symbol}`, { exchange: NAME });
    }
    if (retCode === 10006 || retCode === 10018) {
      throw new MarketError("rate_limited", `bybit rate limit hit (retCode ${retCode}); retry later`, {
        exchange: NAME,
      });
    }
    throw new MarketError("upstream_error", `bybit error ${String(retCode)}: ${retMsg}`, {
      exchange: NAME,
    });
  }
  return asRecord(env.result, "result", NAME);
}

function firstOfList(result: Record<string, unknown>, symbol: string): Record<string, unknown> {
  const list = result.list;
  if (!Array.isArray(list) || list.length === 0) {
    throw new MarketError("unknown_symbol", `unknown symbol on bybit: ${symbol}`, { exchange: NAME });
  }
  return asRecord(list[0], "list item", NAME);
}

/**
 * Bybit names 1000x contracts both ways: 1000PEPEUSDT but SHIB1000USDT.
 * PEPE -> PEPEUSDT, 1000PEPEUSDT, PEPE1000USDT; 1000SHIB -> 1000SHIBUSDT, SHIB1000USDT.
 */
const resolver = makeSymbolResolver((base) => {
  const out = [usdtSymbol(base)];
  const alias = kiloAlias(base);
  if (alias) out.push(usdtSymbol(alias));
  const unit = base.startsWith("1000") ? base.slice(4) : base;
  if (unit.length > 0) out.push(`${unit}1000USDT`);
  return out;
});
const withSymbol = resolver.withSymbol;

export function clearBybitAliasCache(): void {
  resolver.clear();
}

async function ticker(symbol: string): Promise<Record<string, unknown>> {
  return firstOfList(await get("/v5/market/tickers", symbol), symbol);
}

async function fundingIntervalHours(symbol: string, t: Record<string, unknown>): Promise<number> {
  const fromTicker = optNum(t.fundingIntervalHour);
  if (fromTicker !== null && fromTicker > 0) return fromTicker;
  try {
    const info = firstOfList(
      await get("/v5/market/instruments-info", symbol, "", INSTRUMENT_TTL_MS),
      symbol,
    );
    const minutes = optNum(info.fundingInterval);
    if (minutes !== null && minutes > 0) return minutes / 60;
  } catch {
    // Best effort: fall back to the exchange default.
  }
  return DEFAULT_FUNDING_INTERVAL_HOURS;
}

export const bybit: ExchangeAdapter = {
  name: NAME,
  maxDepth: MAX_DEPTH,
  liquidations: {
    supported: true,
    reason:
      "Observed live on the public WebSocket topic allLiquidation.<symbol> (wss://stream.bybit.com/v5/public/linear). Bybit v5 has no public REST liquidation endpoint and no all-market topic.",
  },

  getFunding(base) {
    return withSymbol<FundingData>(base, async (symbol) => {
      const t = await ticker(symbol);
      const next = optNum(t.nextFundingTime);
      return {
        exchangeSymbol: symbol,
        fundingRate: num(t.fundingRate, "fundingRate", NAME),
        fundingIntervalHours: await fundingIntervalHours(symbol, t),
        nextFundingTime: next !== null && next > 0 ? next : null,
        markPrice: optNum(t.markPrice),
      };
    });
  },

  getOpenInterest(base) {
    return withSymbol<OpenInterestData>(base, async (symbol) => {
      const t = await ticker(symbol);
      const oi = num(t.openInterest, "openInterest", NAME);
      const price = optNum(t.markPrice);
      return {
        exchangeSymbol: symbol,
        openInterest: oi,
        openInterestUsd: optNum(t.openInterestValue) ?? (price !== null ? oi * price : null),
        price,
      };
    });
  },

  getTicker(base) {
    return withSymbol<TickerData>(base, async (symbol) => {
      const t = await ticker(symbol);
      const pct = optNum(t.price24hPcnt);
      return {
        exchangeSymbol: symbol,
        lastPrice: num(t.lastPrice, "lastPrice", NAME),
        markPrice: optNum(t.markPrice),
        change24hPct: pct !== null ? pct * 100 : null,
        volume24hBase: optNum(t.volume24h),
        volume24hUsd: optNum(t.turnover24h),
      };
    });
  },

  getOrderbook(base, depth) {
    return withSymbol<OrderbookData>(base, async (symbol) => {
      const limit = Math.min(Math.max(depth, 1), MAX_DEPTH);
      const r = await get("/v5/market/orderbook", symbol, `&limit=${limit}`);
      return {
        exchangeSymbol: symbol,
        bids: parseLevels(r.b, NAME),
        asks: parseLevels(r.a, NAME),
        timestamp: optNum(r.ts),
      };
    });
  },

  getBasis(base) {
    return withSymbol<BasisData>(base, async (symbol) => {
      const t = await ticker(symbol);
      return {
        exchangeSymbol: symbol,
        markPrice: num(t.markPrice, "markPrice", NAME),
        indexPrice: num(t.indexPrice, "indexPrice", NAME),
      };
    });
  },
};
