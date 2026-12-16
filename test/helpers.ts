import { vi } from "vitest";
import { clearCache, setHttpConfig } from "../src/http.js";
import { clearAliasCaches } from "../src/exchanges/index.js";
import { callTool, type ToolResult } from "../src/tools.js";

export const DEFAULT_HTTP = {
  timeoutMs: 8000,
  cacheTtlMs: 3000,
  concurrency: 4,
  orderbookCacheTtlMs: 0,
  orderbookStaleMs: 5000,
};

export function resetState(): void {
  clearCache();
  clearAliasCaches();
  setHttpConfig({ ...DEFAULT_HTTP });
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export interface Call {
  url: string;
  host: string;
  path: string;
  params: URLSearchParams;
  method: string;
  body: any;
}

export type Handler = (call: Call, init: RequestInit | undefined) => Response | Promise<Response>;

/** Install a fetch stub that records every call and routes to `handler`. */
export function installFetch(handler: Handler) {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const u = new URL(href);
    const call: Call = {
      url: href,
      host: u.host,
      path: u.pathname,
      params: u.searchParams,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    return handler(call, init);
  });
  vi.stubGlobal("fetch", fn);
  return { calls, fn };
}

// ---------------------------------------------------------------------------
// Fixtures (shapes copied from real upstream responses)
// ---------------------------------------------------------------------------

export function bookSide(start: number, step: number, n: number, size = (i: number) => 1 + i): [string, string][] {
  return Array.from({ length: n }, (_, i) => [String(+(start + step * i).toFixed(6)), String(size(i))]);
}

export interface Market {
  binance: {
    premium: Record<string, any>;
    fundingInfo: any[];
    oi: Record<string, any>;
    ticker: Record<string, any>;
    depth: Record<string, { bids: [string, string][]; asks: [string, string][] }>;
  };
  bybit: {
    tickers: Record<string, any>;
    books: Record<string, { b: [string, string][]; a: [string, string][] }>;
    instruments: Record<string, any>;
  };
  hl: {
    universe: any[];
    ctxs: any[];
    predicted: any[];
    books: Record<string, { bids: any[]; asks: any[] }>;
  };
}

export function makeMarket(): Market {
  const hlLevels = (start: number, step: number, n: number) =>
    Array.from({ length: n }, (_, i) => ({ px: String(+(start + step * i).toFixed(6)), sz: String(1 + i), n: 1 }));
  return {
    binance: {
      premium: {
        BTCUSDT: {
          symbol: "BTCUSDT",
          markPrice: "45391.04",
          indexPrice: "45397.18",
          lastFundingRate: "0.00003192",
          nextFundingTime: 1797350400000,
          time: 1797340000000,
        },
        ETHUSDT: {
          symbol: "ETHUSDT",
          markPrice: "2500.5",
          indexPrice: "2500.0",
          lastFundingRate: "0.0001",
          nextFundingTime: 1797350400000,
          time: 1797340000000,
        },
        "1000PEPEUSDT": {
          symbol: "1000PEPEUSDT",
          markPrice: "0.0123",
          indexPrice: "0.0124",
          lastFundingRate: "-0.0002",
          nextFundingTime: 1797350400000,
          time: 1797340000000,
        },
      },
      fundingInfo: [
        { symbol: "1000PEPEUSDT", adjustedFundingRateCap: "0.02", adjustedFundingRateFloor: "-0.02", fundingIntervalHours: 4, disclaimer: false },
      ],
      oi: {
        BTCUSDT: { openInterest: "12345.6", symbol: "BTCUSDT", time: 1797340000000 },
        ETHUSDT: { openInterest: "1000", symbol: "ETHUSDT", time: 1797340000000 },
        "1000PEPEUSDT": { openInterest: "5000000", symbol: "1000PEPEUSDT", time: 1797340000000 },
      },
      ticker: {
        BTCUSDT: { symbol: "BTCUSDT", lastPrice: "45390.10", priceChangePercent: "-3.288", volume: "100000.5", quoteVolume: "4539000000.25" },
        ETHUSDT: { symbol: "ETHUSDT", lastPrice: "2500.1", priceChangePercent: "1.5", volume: "2000", quoteVolume: "5000000" },
        "1000PEPEUSDT": { symbol: "1000PEPEUSDT", lastPrice: "0.0123", priceChangePercent: "4.2", volume: "9000000", quoteVolume: "110700" },
      },
      depth: {
        BTCUSDT: { bids: bookSide(45390, -0.1, 1000), asks: bookSide(45390.1, 0.1, 1000) },
        ETHUSDT: { bids: bookSide(2500, -0.01, 1000), asks: bookSide(2500.01, 0.01, 1000) },
        "1000PEPEUSDT": { bids: bookSide(0.0123, -0.000001, 1000), asks: bookSide(0.012301, 0.000001, 1000) },
      },
    },
    bybit: {
      tickers: {
        BTCUSDT: {
          symbol: "BTCUSDT",
          lastPrice: "45373.10",
          indexPrice: "45386.92",
          markPrice: "45368.84",
          price24hPcnt: "-0.032884",
          openInterest: "72333.253",
          openInterestValue: "3281675782.04",
          turnover24h: "6600331061.9259",
          volume24h: "145702.4820",
          fundingRate: "0.00000218",
          nextFundingTime: "1797350400000",
          fundingIntervalHour: "8",
        },
        ETHUSDT: {
          symbol: "ETHUSDT",
          lastPrice: "2501",
          indexPrice: "2500",
          markPrice: "2501.5",
          price24hPcnt: "0.01",
          openInterest: "100",
          openInterestValue: "250150",
          turnover24h: "1000000",
          volume24h: "400",
          fundingRate: "0.0001",
          nextFundingTime: "1797350400000",
          fundingIntervalHour: "8",
        },
        "1000PEPEUSDT": {
          symbol: "1000PEPEUSDT",
          lastPrice: "0.01232",
          indexPrice: "0.01230",
          markPrice: "0.01231",
          price24hPcnt: "0.05",
          openInterest: "1000000",
          openInterestValue: "12310",
          turnover24h: "50000",
          volume24h: "4000000",
          fundingRate: "0.00005",
          nextFundingTime: "1797350400000",
          fundingIntervalHour: "4",
        },
      },
      books: {
        BTCUSDT: { b: bookSide(45373, -0.1, 500), a: bookSide(45373.1, 0.1, 500) },
        ETHUSDT: { b: bookSide(2501, -0.01, 500), a: bookSide(2501.01, 0.01, 500) },
        "1000PEPEUSDT": { b: bookSide(0.01231, -0.00001, 500), a: bookSide(0.01232, 0.00001, 500) },
      },
      instruments: {},
    },
    hl: {
      universe: [
        { name: "BTC", szDecimals: 5, maxLeverage: 40 },
        { name: "ETH", szDecimals: 4, maxLeverage: 25 },
        { name: "kPEPE", szDecimals: 0, maxLeverage: 10 },
        { name: "KAS", szDecimals: 0, maxLeverage: 5 },
      ],
      ctxs: [
        { funding: "0.0000125", openInterest: "30000.5", prevDayPx: "46000.0", dayNtlVlm: "2000000000.0", dayBaseVlm: "44000.0", premium: "0.0001", oraclePx: "45380.0", markPx: "45387.0", midPx: "45387.5" },
        { funding: "0.00002", openInterest: "500000", prevDayPx: "2400.0", dayNtlVlm: "800000000.0", dayBaseVlm: "320000.0", premium: "0.0", oraclePx: "2499.0", markPx: "2500.0", midPx: "2500.25" },
        { funding: "-0.00003", openInterest: "9000000000", prevDayPx: "0.0120", dayNtlVlm: "1000000.0", dayBaseVlm: "80000000.0", premium: "0.0", oraclePx: "0.01229", markPx: "0.01230", midPx: "0.012305" },
        { funding: "0.00001", openInterest: "100", prevDayPx: "0.08", dayNtlVlm: "100.0", dayBaseVlm: "1000.0", premium: "0.0", oraclePx: "0.08", markPx: "0.081", midPx: "0.0805" },
      ],
      predicted: [
        ["BTC", [["BinPerp", { fundingRate: "0.0001", nextFundingTime: 1797350400000 }], ["HlPerp", { fundingRate: "0.0000111", nextFundingTime: 1797343200000, fundingIntervalHours: 1 }], ["BybitPerp", { fundingRate: "0.0001", nextFundingTime: 1797350400000 }]]],
        ["ETH", [["HlPerp", { fundingRate: "0.000015", nextFundingTime: 1797343200000, fundingIntervalHours: 1 }]]],
        ["kPEPE", [["HlPerp", { fundingRate: "-0.00002", nextFundingTime: 1797343200000, fundingIntervalHours: 1 }]]],
      ],
      books: {
        BTC: { bids: hlLevels(45387, -1, 20), asks: hlLevels(45388, 1, 20) },
        ETH: { bids: hlLevels(2500, -0.1, 20), asks: hlLevels(2500.5, 0.1, 20) },
        kPEPE: { bids: hlLevels(0.0123, -0.000001, 20), asks: hlLevels(0.012301, 0.000001, 20) },
      },
    },
  };
}

/** Route a fetch call against the in-memory market, mimicking real upstream behaviour. */
export function routeMarket(m: Market): Handler {
  return (c) => {
    if (c.host === "fapi.binance.com") {
      const sym = c.params.get("symbol") ?? "";
      const bad = () => json({ code: -1121, msg: "Invalid symbol." }, 400);
      switch (c.path) {
        case "/fapi/v1/premiumIndex":
          return m.binance.premium[sym] ? json(m.binance.premium[sym]) : bad();
        case "/fapi/v1/fundingInfo":
          return json(m.binance.fundingInfo);
        case "/fapi/v1/openInterest":
          return m.binance.oi[sym] ? json(m.binance.oi[sym]) : bad();
        case "/fapi/v1/ticker/24hr":
          return m.binance.ticker[sym] ? json(m.binance.ticker[sym]) : bad();
        case "/fapi/v1/depth": {
          const d = m.binance.depth[sym];
          if (!d) return bad();
          const limit = Number(c.params.get("limit") ?? "500");
          if (![5, 10, 20, 50, 100, 500, 1000].includes(limit)) {
            return json({ code: -1100, msg: "Illegal characters found in parameter 'limit'" }, 400);
          }
          return json({ lastUpdateId: 1, E: 1797340000001, T: 1797340000000, bids: d.bids.slice(0, limit), asks: d.asks.slice(0, limit) });
        }
      }
      return json({ code: -1, msg: "not mocked" }, 404);
    }
    if (c.host === "api.bybit.com") {
      const sym = c.params.get("symbol") ?? "";
      const bad = () => json({ retCode: 10001, retMsg: "params error: symbol invalid", result: {}, retExtInfo: {}, time: 1 });
      switch (c.path) {
        case "/v5/market/tickers":
          return m.bybit.tickers[sym]
            ? json({ retCode: 0, retMsg: "OK", result: { category: "linear", list: [m.bybit.tickers[sym]] }, time: 1 })
            : bad();
        case "/v5/market/orderbook": {
          const b = m.bybit.books[sym];
          if (!b) return bad();
          const limit = Number(c.params.get("limit") ?? "25");
          return json({ retCode: 0, retMsg: "OK", result: { s: sym, b: b.b.slice(0, limit), a: b.a.slice(0, limit), ts: 1797340000000, u: 1 }, time: 1 });
        }
        case "/v5/market/instruments-info":
          return m.bybit.instruments[sym]
            ? json({ retCode: 0, retMsg: "OK", result: { category: "linear", list: [m.bybit.instruments[sym]] } })
            : json({ retCode: 0, retMsg: "OK", result: { category: "linear", list: [] } });
      }
      return json({ retCode: 10404, retMsg: "not mocked", result: {} }, 404);
    }
    if (c.host === "api.hyperliquid.xyz" && c.path === "/info" && c.method === "POST") {
      switch (c.body?.type) {
        case "metaAndAssetCtxs":
          return json([{ universe: m.hl.universe, marginTables: [] }, m.hl.ctxs]);
        case "meta":
          return json({ universe: m.hl.universe, marginTables: [] });
        case "predictedFundings":
          return json(m.hl.predicted);
        case "l2Book": {
          const b = m.hl.books[c.body.coin];
          if (!b) return new Response("null", { status: 500 });
          return json({ coin: c.body.coin, time: 1797340000000, levels: [b.bids, b.asks] });
        }
      }
      return new Response("null", { status: 500 });
    }
    return new Response("unmocked host", { status: 599 });
  };
}

export interface Parsed {
  isError: boolean;
  data: any;
  raw: ToolResult;
}

export async function run(name: string, args: unknown): Promise<Parsed> {
  const raw = await callTool(name, args);
  const text = raw.content[0]?.text ?? "";
  return { isError: raw.isError === true, data: JSON.parse(text), raw };
}

export function row(data: any, exchange: string, symbol?: string): any {
  const r = data.results.find((x: any) => x.exchange === exchange && (symbol === undefined || x.symbol === symbol));
  if (!r) throw new Error(`no row for ${exchange}/${symbol}`);
  return r;
}
