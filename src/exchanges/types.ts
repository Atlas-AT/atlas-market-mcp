import { MarketError } from "../errors.js";
import type { ResponseMeta } from "../http.js";
import type { BookDiagnostics } from "../orderbook/book.js";
import type { ExchangeTime } from "../orderbook/freshness.js";
import type { Exchange } from "../symbols.js";

export interface FundingData {
  exchangeSymbol: string;
  /** Rate per funding interval as a fraction (0.0001 = 0.01%). The rate currently expected at the next settlement. */
  fundingRate: number;
  fundingIntervalHours: number;
  /** Next funding settlement, epoch ms. */
  nextFundingTime: number | null;
  /** Separately published prediction for the next settlement, where the exchange exposes one. */
  predictedFundingRate?: number | null;
  markPrice: number | null;
  note?: string;
}

export interface OpenInterestData {
  exchangeSymbol: string;
  /** Open interest in base-asset units (of the exchange contract, e.g. 1000PEPE). */
  openInterest: number;
  openInterestUsd: number | null;
  price: number | null;
  note?: string;
}

export interface TickerData {
  exchangeSymbol: string;
  lastPrice: number;
  markPrice: number | null;
  change24hPct: number | null;
  volume24hBase: number | null;
  volume24hUsd: number | null;
  note?: string;
}

export type Level = [price: number, size: number];

export interface OrderbookData {
  exchangeSymbol: string;
  /** Validated levels, best bid first: unique prices > 0, sizes > 0 (see orderbook/book.ts). */
  bids: Level[];
  /** Validated levels, best ask first. */
  asks: Level[];
  /**
   * Legacy exchange timestamp (epoch ms), kept exactly as 0.2.0 chose it per
   * venue: Binance `T` (matching-engine time, else `E`), Bybit `ts` (snapshot
   * generation time, not `cts`), Hyperliquid `time`. Null when missing or implausible.
   */
  timestamp: number | null;
  /** When the exchange produced the snapshot (Binance `E`, Bybit `ts`, Hyperliquid `time`). */
  exchangeTime: ExchangeTime;
  /** Matching-engine time behind the snapshot (Binance `T`, Bybit `cts`); null where not published. */
  matchingEngineTime: number | null;
  /** Local retrieval time and cache / coalescing provenance of the upstream response. */
  retrieval: ResponseMeta;
  /** Levels per side actually asked of the exchange (the venue's fixed cap where the endpoint takes no limit). */
  upstreamLimit: number;
  diagnostics: BookDiagnostics;
  note?: string;
}

export interface BasisData {
  exchangeSymbol: string;
  markPrice: number;
  indexPrice: number;
  note?: string;
}

export interface LiquidationSupport {
  /** True when a keyless public feed (WebSocket) exposes market liquidations. */
  supported: boolean;
  /** Which public feed is used, or why there is none. */
  reason: string;
}

export interface ExchangeAdapter {
  readonly name: Exchange;
  /** Max order-book levels per side obtainable from the public REST API. */
  readonly maxDepth: number;
  readonly liquidations: LiquidationSupport;
  getFunding(base: string): Promise<FundingData>;
  getOpenInterest(base: string): Promise<OpenInterestData>;
  getTicker(base: string): Promise<TickerData>;
  /** Fetch one snapshot with at least `depth` levels per side where the venue allows (bounded by maxDepth). */
  getOrderbook(base: string, depth: number): Promise<OrderbookData>;
  getBasis(base: string): Promise<BasisData>;
}

/** Parse a required numeric field from an upstream payload. */
export function num(value: unknown, field: string, exchange: string): number {
  const n = typeof value === "number" ? value : typeof value === "string" && value !== "" ? Number(value) : NaN;
  if (!Number.isFinite(n)) {
    throw new MarketError("upstream_error", `${exchange} returned an unexpected value for ${field}`, {
      exchange,
    });
  }
  return n;
}

/** Parse an optional numeric field; null when missing or malformed. */
export function optNum(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

export function asRecord(value: unknown, what: string, exchange: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new MarketError("upstream_error", `${exchange} returned an unexpected ${what} payload`, {
      exchange,
    });
  }
  return value as Record<string, unknown>;
}

/**
 * @deprecated Lenient legacy parser, kept for embedders. The adapters use the
 * strict shared validation in orderbook/book.ts (validateBook) instead.
 */
export function parseLevels(value: unknown, exchange: string): Level[] {
  if (!Array.isArray(value)) {
    throw new MarketError("upstream_error", `${exchange} returned an unexpected order book payload`, {
      exchange,
    });
  }
  return value.map((lvl) => {
    const pair = lvl as unknown[];
    return [num(pair?.[0], "price", exchange), num(pair?.[1], "size", exchange)] as Level;
  });
}

export function kiloNote(base: string, exchangeSymbol: string): string {
  return `"${base}" is listed as ${exchangeSymbol} here: prices and sizes are per 1000 ${base}`;
}
