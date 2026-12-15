import { MarketError } from "../errors.js";
import { getHttpConfig, requestJson, requestJsonWithMeta } from "../http.js";
import { objectLevels, validateBook } from "../orderbook/book.js";
import { parseExchangeTimestamp } from "../orderbook/freshness.js";
import { resolveHyperliquidCoin } from "../symbols.js";
import {
  asRecord,
  kiloNote,
  num,
  optNum,
  type BasisData,
  type ExchangeAdapter,
  type FundingData,
  type OpenInterestData,
  type OrderbookData,
  type TickerData,
} from "./types.js";

const NAME = "hyperliquid" as const;
const URL = "https://api.hyperliquid.xyz/info";
const META_TTL_MS = 5 * 60 * 1000;
const FUNDING_INTERVAL_HOURS = 1;
const HOUR_MS = 60 * 60 * 1000;
/** l2Book returns at most 20 levels per side. */
const MAX_DEPTH = 20;

function post(body: Record<string, unknown>, ttlMs?: number): Promise<unknown> {
  return requestJson({ exchange: NAME, url: URL, method: "POST", body, ttlMs });
}

function unexpected(what: string): MarketError {
  return new MarketError("upstream_error", `hyperliquid returned an unexpected ${what} payload`, {
    exchange: NAME,
  });
}

function universeNames(meta: unknown): string[] {
  const universe = asRecord(meta, "meta", NAME).universe;
  if (!Array.isArray(universe)) throw unexpected("meta");
  return universe.map((u) => {
    const name = (u as Record<string, unknown> | null)?.name;
    if (typeof name !== "string") throw unexpected("meta");
    return name;
  });
}

function unknownSymbol(base: string): MarketError {
  return new MarketError("unknown_symbol", `unknown symbol on hyperliquid: ${base}`, {
    exchange: NAME,
  });
}

interface Resolved {
  coin: string;
  ctx: Record<string, unknown>;
}

/** Resolve a base to its coin name and live asset context (one request for all symbols). */
async function assetCtx(base: string): Promise<Resolved> {
  const raw = await post({ type: "metaAndAssetCtxs" });
  if (!Array.isArray(raw) || raw.length < 2 || !Array.isArray(raw[1])) {
    throw unexpected("metaAndAssetCtxs");
  }
  const names = universeNames(raw[0]);
  const coin = resolveHyperliquidCoin(base, names);
  if (coin === undefined) throw unknownSymbol(base);
  const ctx = (raw[1] as unknown[])[names.indexOf(coin)];
  return { coin, ctx: asRecord(ctx, "asset context", NAME) };
}

/** Predicted rate for Hyperliquid's own perp from the predictedFundings feed (best effort). */
async function predictedFunding(coin: string): Promise<number | null> {
  try {
    const raw = await post({ type: "predictedFundings" });
    if (!Array.isArray(raw)) return null;
    for (const entry of raw) {
      if (!Array.isArray(entry) || entry[0] !== coin || !Array.isArray(entry[1])) continue;
      for (const venue of entry[1] as unknown[]) {
        if (Array.isArray(venue) && venue[0] === "HlPerp" && venue[1] && typeof venue[1] === "object") {
          return optNum((venue[1] as Record<string, unknown>).fundingRate);
        }
      }
    }
  } catch {
    // Best effort only.
  }
  return null;
}

function withNote<T extends { note?: string }>(base: string, coin: string, out: T): T {
  if (coin.toUpperCase() !== base.toUpperCase()) {
    const unit = base.startsWith("1000") ? base.slice(4) : base;
    const kilo = kiloNote(unit, coin);
    out.note = out.note ? `${kilo}; ${out.note}` : kilo;
  }
  return out;
}

export const hyperliquid: ExchangeAdapter = {
  name: NAME,
  maxDepth: MAX_DEPTH,
  liquidations: {
    supported: false,
    reason:
      "Hyperliquid has no public market-wide liquidation feed: its WebSocket API rejects any liquidation subscription type, the public trades feed carries no liquidation flag, and liquidations only appear in per-address streams (userEvents, userFills), which this server does not use.",
  },

  async getFunding(base): Promise<FundingData> {
    const { coin, ctx } = await assetCtx(base);
    const predicted = await predictedFunding(coin);
    return withNote<FundingData>(base, coin, {
      exchangeSymbol: coin,
      fundingRate: num(ctx.funding, "funding", NAME),
      fundingIntervalHours: FUNDING_INTERVAL_HOURS,
      // Funding settles at the top of every hour.
      nextFundingTime: (Math.floor(Date.now() / HOUR_MS) + 1) * HOUR_MS,
      predictedFundingRate: predicted,
      markPrice: optNum(ctx.markPx),
    });
  },

  async getOpenInterest(base): Promise<OpenInterestData> {
    const { coin, ctx } = await assetCtx(base);
    const oi = num(ctx.openInterest, "openInterest", NAME);
    const price = optNum(ctx.markPx) ?? optNum(ctx.oraclePx);
    return withNote<OpenInterestData>(base, coin, {
      exchangeSymbol: coin,
      openInterest: oi,
      openInterestUsd: price !== null ? oi * price : null,
      price,
    });
  },

  async getTicker(base): Promise<TickerData> {
    const { coin, ctx } = await assetCtx(base);
    const mark = optNum(ctx.markPx);
    const last = optNum(ctx.midPx) ?? mark;
    if (last === null) throw unexpected("price");
    const prev = optNum(ctx.prevDayPx);
    return withNote(base, coin, {
      exchangeSymbol: coin,
      lastPrice: last,
      markPrice: mark,
      change24hPct: prev !== null && prev > 0 ? (last / prev - 1) * 100 : null,
      volume24hBase: optNum(ctx.dayBaseVlm),
      volume24hUsd: optNum(ctx.dayNtlVlm),
      note: "lastPrice is the order-book mid (Hyperliquid publishes no last-trade price here)",
    });
  },

  async getOrderbook(base, _depth): Promise<OrderbookData> {
    const names = universeNames(await post({ type: "meta" }, META_TTL_MS));
    const coin = resolveHyperliquidCoin(base, names);
    if (coin === undefined) throw unknownSymbol(base);
    // Order-book snapshots bypass the completed-response cache unless explicitly configured.
    const { value: raw, meta } = await requestJsonWithMeta({
      exchange: NAME,
      url: URL,
      method: "POST",
      body: { type: "l2Book", coin },
      ttlMs: getHttpConfig().orderbookCacheTtlMs,
    });
    const payload = asRecord(raw, "l2Book", NAME);
    const levels = payload.levels;
    if (!Array.isArray(levels) || levels.length !== 2) throw unexpected("l2Book");
    const book = validateBook(
      objectLevels(levels[0], "bids", NAME, "px", "sz"),
      objectLevels(levels[1], "asks", NAME, "px", "sz"),
      NAME,
    );
    const time = parseExchangeTimestamp(payload.time);
    return withNote<OrderbookData>(base, coin, {
      exchangeSymbol: coin,
      bids: book.bids,
      asks: book.asks,
      timestamp: time.value,
      exchangeTime: time,
      matchingEngineTime: null,
      retrieval: meta,
      // l2Book takes no limit: it always returns at most 20 levels per side.
      upstreamLimit: MAX_DEPTH,
      diagnostics: book.diagnostics,
    });
  },

  async getBasis(base): Promise<BasisData> {
    const { coin, ctx } = await assetCtx(base);
    return withNote(base, coin, {
      exchangeSymbol: coin,
      markPrice: num(ctx.markPx, "markPx", NAME),
      indexPrice: num(ctx.oraclePx, "oraclePx", NAME),
      note: "indexPrice is the Hyperliquid oracle price",
    });
  },
};
