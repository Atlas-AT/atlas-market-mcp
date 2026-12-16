/**
 * Order-book test helpers: raw upstream book payloads for each venue, a fetch
 * router that swaps only the book endpoint, a pinned clock, and a seeded PRNG.
 * Mocked fetch only; no network.
 */
import { vi } from "vitest";
import { json, makeMarket, routeMarket, run, type Call, type Handler, type Market, type Parsed } from "./helpers.js";

export type Venue = "binance" | "bybit" | "hyperliquid";
export const VENUES: Venue[] = ["binance", "bybit", "hyperliquid"];

/** Fixture exchange timestamps in test/helpers.ts routeMarket. */
export const FIXTURE_TS = 1797340000000;
/** A "now" 500 ms after the fixture timestamps: every fixture book is fresh at this instant. */
export const NOW = FIXTURE_TS + 500;

/** Fake only Date (setTimeout stays real so async fetch mocks still resolve). */
export function pinClock(ms = NOW): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ms);
}

export function isBookCall(c: Call): Venue | null {
  if (c.host === "fapi.binance.com" && c.path === "/fapi/v1/depth") return "binance";
  if (c.host === "api.bybit.com" && c.path === "/v5/market/orderbook") return "bybit";
  if (c.host === "api.hyperliquid.xyz" && c.body?.type === "l2Book") return "hyperliquid";
  return null;
}

export interface Stamps {
  /** Binance */
  E?: unknown;
  T?: unknown;
  /** Bybit */
  ts?: unknown;
  cts?: unknown;
  /** Hyperliquid */
  time?: unknown;
}

const DEFAULT_STAMPS: Required<Stamps> = { E: FIXTURE_TS, T: FIXTURE_TS, ts: FIXTURE_TS, cts: FIXTURE_TS, time: FIXTURE_TS };

function stampFields(keys: (keyof Stamps)[], s: Stamps): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    const v = k in s ? s[k] : DEFAULT_STAMPS[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/** Tuple levels -> Hyperliquid { px, sz, n } objects (anything that is not a 2-tuple is passed through unchanged). */
export function hlLevels(levels: unknown[]): unknown[] {
  return levels.map((l) => (Array.isArray(l) && l.length === 2 ? { px: l[0], sz: l[1], n: 1 } : l));
}

/** Raw upstream body for a venue's order-book endpoint. */
export function bookBody(venue: Venue, bids: unknown, asks: unknown, stamps: Stamps = {}, symbol = "BTCUSDT"): unknown {
  if (venue === "binance") return { lastUpdateId: 1, ...stampFields(["E", "T"], stamps), bids, asks };
  if (venue === "bybit") {
    return {
      retCode: 0,
      retMsg: "OK",
      result: { s: symbol, b: bids, a: asks, ...stampFields(["ts", "cts"], stamps), u: 1, seq: 1 },
      retExtInfo: {},
      time: FIXTURE_TS,
    };
  }
  return {
    coin: "BTC",
    ...stampFields(["time"], stamps),
    levels: [Array.isArray(bids) ? hlLevels(bids) : bids, Array.isArray(asks) ? hlLevels(asks) : asks],
  };
}

export type BookResponder = (c: Call) => Response | Promise<Response>;

/** routeMarket(m) with the order-book endpoint of every venue answered by `book`. */
export function routeBook(book: BookResponder, m: Market = makeMarket()): Handler {
  const base = routeMarket(m);
  return (c, init) => (isBookCall(c) ? book(c) : base(c, init));
}

/** Respond to the book endpoint with fixed levels (same levels on every venue, in its native shape). */
export function fixedBook(bids: unknown, asks: unknown, stamps: Stamps = {}): BookResponder {
  return (c) => json(bookBody(isBookCall(c)!, bids, asks, stamps));
}

/** Respond with raw JSON text (e.g. to send -0 or numbers JSON.stringify would rewrite). */
export function rawText(text: string): Response {
  return new Response(text, { status: 200, headers: { "content-type": "application/json" } });
}

export function orderbook(venue: Venue, args: Record<string, unknown> = {}): Promise<Parsed> {
  return run("get_orderbook", { symbol: "BTC", exchange: venue, ...args });
}

/** mulberry32: small deterministic PRNG for property-style loops. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Exact plain-decimal string for integer `units` scaled by 10^-decimals (no float formatting involved). */
export function decimalString(units: bigint, decimals: number): string {
  const digits = units.toString().padStart(decimals + 1, "0");
  if (decimals === 0) return digits;
  return `${digits.slice(0, digits.length - decimals)}.${digits.slice(digits.length - decimals)}`;
}
