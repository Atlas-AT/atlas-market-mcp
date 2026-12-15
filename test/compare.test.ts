import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installFetch, json, makeMarket, resetState, routeMarket, run, type Market } from "./helpers.js";

let m: Market;
beforeEach(() => {
  resetState();
  m = makeMarket();
});
afterEach(() => vi.unstubAllGlobals());

const ann = (rate: number, h: number) => rate * (24 / h) * 365 * 100;
const r8 = (rate: number, h: number) => rate * (8 / h) * 100;

describe("compare_funding", () => {
  it("annualize=true (default): ranks symbols by spread, rates sorted desc, highest/lowest", async () => {
    installFetch(routeMarket(m));
    const { data, isError } = await run("compare_funding", { symbols: ["ETH", "BTC"] });
    expect(isError).toBe(false);
    expect(data.metric).toBe("annualizedPct");
    // BTC: bn 3.49524, by 0.23871, hl 10.95 -> spread 10.71129; ETH: 10.95, 10.95, 17.52 -> 6.57
    expect(data.comparisons.map((c: any) => c.symbol)).toEqual(["BTC", "ETH"]);
    const btc = data.comparisons[0];
    expect(btc.rates.map((r: any) => r.exchange)).toEqual(["hyperliquid", "binance", "bybit"]);
    expect(btc.spread.highest).toEqual({ exchange: "hyperliquid", value: 10.95 });
    expect(btc.spread.lowest.exchange).toBe("bybit");
    // spread is rounded to 6 significant digits by tools.ts
    expect(btc.spread.value).toBeCloseTo(ann(0.0000125, 1) - ann(0.00000218, 8), 4);
    const eth = data.comparisons[1];
    expect(eth.spread.value).toBeCloseTo(17.52 - 10.95, 6);
    expect(btc).not.toHaveProperty("errors");
    // each rate row carries both metrics
    const hl = btc.rates[0];
    expect(hl.rate8hPct).toBeCloseTo(r8(0.0000125, 1), 10);
    expect(hl.fundingIntervalHours).toBe(1);
  });

  it("annualize=false ranks by 8h-equivalent %", async () => {
    // Make the two metrics disagree in ranking order is not possible (both linear in rate/interval),
    // so check metric + values.
    installFetch(routeMarket(m));
    const { data } = await run("compare_funding", { symbols: ["BTC", "1000PEPE"], annualize: false });
    expect(data.metric).toBe("rate8hPct");
    expect(data.metricDescription).toMatch(/8h/);
    const pepe = data.comparisons.find((c: any) => c.symbol === "1000PEPE");
    // binance 1000PEPE: -0.0002 per 4h -> -0.04 %/8h; bybit 0.00005 per 4h -> 0.01; hl -0.00003 per 1h -> -0.024
    const byEx = Object.fromEntries(pepe.rates.map((r: any) => [r.exchange, r.rate8hPct]));
    expect(byEx.binance).toBeCloseTo(r8(-0.0002, 4), 10);
    expect(byEx.bybit).toBeCloseTo(r8(0.00005, 4), 10);
    expect(byEx.hyperliquid).toBeCloseTo(r8(-0.00003, 1), 10);
    expect(pepe.rates.map((r: any) => r.exchange)).toEqual(["bybit", "hyperliquid", "binance"]);
    expect(pepe.spread.value).toBeCloseTo(r8(0.00005, 4) - r8(-0.0002, 4), 8);
    const btc = data.comparisons.find((c: any) => c.symbol === "BTC");
    expect(btc.spread.value).toBeCloseTo(r8(0.0000125, 1) - r8(0.00000218, 8), 8);
    // ranking by spread desc
    const spreads = data.comparisons.map((c: any) => c.spread.value);
    expect([...spreads].sort((a, b) => b - a)).toEqual(spreads);
  });

  it("only one exchange ok: spread null, errors preserved, not isError", async () => {
    const base = routeMarket(m);
    installFetch((c, i) => {
      if (c.host === "fapi.binance.com") return json({ code: 0, msg: "Service unavailable from a restricted location" }, 451);
      if (c.host === "api.bybit.com") return new Response("<html>403 Forbidden</html>", { status: 403 });
      return base(c, i);
    });
    const { data, isError } = await run("compare_funding", { symbols: ["BTC"] });
    expect(isError).toBe(false);
    const c = data.comparisons[0];
    expect(c.spread).toBeNull();
    expect(c.rates).toHaveLength(1);
    expect(c.rates[0].exchange).toBe("hyperliquid");
    expect(c.errors).toEqual([
      { exchange: "binance", error: expect.objectContaining({ type: "geo_blocked", status: 451, exchange: "binance" }) },
      { exchange: "bybit", error: expect.objectContaining({ type: "geo_blocked", status: 403, exchange: "bybit" }) },
    ]);
  });

  it("symbols without a spread sort after those with one", async () => {
    installFetch(routeMarket(m));
    // KAS is only on hyperliquid -> spread null
    const { data } = await run("compare_funding", { symbols: ["KAS", "BTC", "NOPE", "ETH"] });
    const order = data.comparisons.map((c: any) => c.symbol);
    expect(order.slice(0, 2)).toEqual(["BTC", "ETH"]);
    expect(new Set(order.slice(2))).toEqual(new Set(["KAS", "NOPE"]));
    const nope = data.comparisons.find((c: any) => c.symbol === "NOPE");
    expect(nope.rates).toEqual([]);
    expect(nope.errors.map((e: any) => e.error.type)).toEqual(["unknown_symbol", "unknown_symbol", "unknown_symbol"]);
  });

  it("all failing -> isError", async () => {
    installFetch(() => new Response("x", { status: 503 }));
    const { data, isError } = await run("compare_funding", { symbols: ["BTC"] });
    expect(isError).toBe(true);
    expect(data.comparisons[0].errors).toHaveLength(3);
  });

  it("exchanges subset", async () => {
    const { calls } = installFetch(routeMarket(m));
    const { data } = await run("compare_funding", { symbols: ["BTC"], exchanges: ["bybit", "hyperliquid"] });
    expect(calls.some((c) => c.host === "fapi.binance.com")).toBe(false);
    expect(data.comparisons[0].rates.map((r: any) => r.exchange).sort()).toEqual(["bybit", "hyperliquid"]);
  });
});
