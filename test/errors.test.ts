import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setHttpConfig } from "../src/http.js";
import { installFetch, json, makeMarket, resetState, routeMarket, row, run, type Market } from "./helpers.js";

let m: Market;
beforeEach(() => {
  resetState();
  m = makeMarket();
});
afterEach(() => vi.unstubAllGlobals());

const EXCHANGES = ["binance", "bybit", "hyperliquid"] as const;

describe("HTTP status classification (every exchange)", () => {
  it.each([
    [451, "geo_blocked"],
    [403, "geo_blocked"],
    [429, "rate_limited"],
    [418, "rate_limited"],
    [500, "upstream_error"],
    [502, "upstream_error"],
    [404, "upstream_error"],
  ])("HTTP %i -> %s", async (status, type) => {
    installFetch(() => json({ code: 0, msg: "Service unavailable from a restricted location according to 'b. Eligibility'" }, status));
    for (const ex of EXCHANGES) {
      const { data, isError } = await run("get_ticker", { symbols: ["BTC"], exchanges: [ex] });
      expect(isError).toBe(true);
      const r = row(data, ex);
      expect(r.ok).toBe(false);
      expect(r.error).toMatchObject({ type, status, exchange: ex });
    }
  });

  it("451 message carries the upstream msg", async () => {
    installFetch(() => json({ code: 0, msg: "Service unavailable from a restricted location" }, 451));
    const { data } = await run("get_funding", { symbols: ["BTC"], exchanges: ["binance"] });
    expect(row(data, "binance").error.message).toContain("restricted location");
  });

  it("geo-block with non-JSON HTML body still classified", async () => {
    installFetch(() => new Response("<html>The Amazon CloudFront distribution is configured to block access from your country.</html>", { status: 403 }));
    const { data } = await run("get_orderbook", { symbol: "BTC", exchange: "bybit" });
    expect(data.error).toMatchObject({ type: "geo_blocked", status: 403, exchange: "bybit" });
  });
});

describe("timeout / network", () => {
  it("timeout via AbortController -> timeout", async () => {
    setHttpConfig({ timeoutMs: 40 });
    installFetch(
      (_c, init) =>
        new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener("abort", () => rej(new DOMException("This operation was aborted", "AbortError")));
        }),
    );
    const t0 = Date.now();
    const { data, isError } = await run("get_ticker", { symbols: ["BTC"] });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(isError).toBe(true);
    for (const ex of EXCHANGES) {
      expect(row(data, ex).error).toMatchObject({ type: "timeout", exchange: ex });
      expect(row(data, ex).error.message).toContain("40ms");
    }
  });

  it("timeout during body read -> timeout", async () => {
    setHttpConfig({ timeoutMs: 40 });
    installFetch((_c, init) => {
      const stream = new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode("{"));
          init?.signal?.addEventListener("abort", () => ctrl.error(new DOMException("aborted", "AbortError")));
        },
      });
      return new Response(stream, { status: 200 });
    });
    const { data } = await run("get_ticker", { symbols: ["BTC"], exchanges: ["binance"] });
    expect(row(data, "binance").error.type).toBe("timeout");
  });

  it("fetch rejection -> network_error", async () => {
    installFetch(() => Promise.reject(new TypeError("fetch failed")));
    const { data, isError } = await run("get_open_interest", { symbols: ["BTC"] });
    expect(isError).toBe(true);
    for (const ex of EXCHANGES) {
      expect(row(data, ex).error).toMatchObject({ type: "network_error", exchange: ex });
      expect(row(data, ex).error.message).toContain("fetch failed");
    }
  });

  it("orderbook (single exchange) network error -> isError with typed payload", async () => {
    installFetch(() => Promise.reject(new TypeError("getaddrinfo ENOTFOUND")));
    const { data, isError } = await run("get_orderbook", { symbol: "BTC", exchange: "hyperliquid" });
    expect(isError).toBe(true);
    expect(data.error).toMatchObject({ type: "network_error", exchange: "hyperliquid" });
  });
});

describe("unknown symbols", () => {
  it.each(["get_funding", "get_open_interest", "get_ticker", "get_basis"])("%s: unknown_symbol on every exchange", async (tool) => {
    installFetch(routeMarket(m));
    const { data, isError } = await run(tool, { symbols: ["ZZZZ"] });
    expect(isError).toBe(true);
    for (const ex of EXCHANGES) expect(row(data, ex).error).toMatchObject({ type: "unknown_symbol", exchange: ex });
  });

  it.each(EXCHANGES)("get_orderbook unknown symbol on %s", async (ex) => {
    const { calls } = installFetch(routeMarket(m));
    const { data, isError } = await run("get_orderbook", { symbol: "ZZZZ", exchange: ex });
    expect(isError).toBe(true);
    expect(data.error).toMatchObject({ type: "unknown_symbol", exchange: ex });
    if (ex === "hyperliquid") expect(calls.some((c) => c.body?.type === "l2Book")).toBe(false);
  });

  it("binance -4141 / -4108 codes are also unknown_symbol", async () => {
    for (const code of [-4141, -4108]) {
      resetState();
      installFetch(() => json({ code, msg: "Symbol is closed." }, 400));
      const { data } = await run("get_ticker", { symbols: ["BTC"], exchanges: ["binance"] });
      expect(row(data, "binance").error.type).toBe("unknown_symbol");
    }
  });

  it("binance 400 with another code is upstream_error, not unknown_symbol", async () => {
    installFetch(() => json({ code: -1100, msg: "Illegal characters" }, 400));
    const { data } = await run("get_ticker", { symbols: ["BTC"], exchanges: ["binance"] });
    expect(row(data, "binance").error).toMatchObject({ type: "upstream_error", status: 400 });
    expect(row(data, "binance").error.message).toContain("Illegal characters");
  });

  it("bybit retCode 0 with empty list -> unknown_symbol", async () => {
    installFetch(() => json({ retCode: 0, retMsg: "OK", result: { category: "linear", list: [] } }));
    const { data } = await run("get_ticker", { symbols: ["BTC"], exchanges: ["bybit"] });
    expect(row(data, "bybit").error.type).toBe("unknown_symbol");
  });
});

describe("bybit retCode handling", () => {
  it.each([10006, 10018])("retCode %i -> rate_limited", async (code) => {
    installFetch(() => json({ retCode: code, retMsg: "Too many visits!", result: {} }));
    const { data } = await run("get_ticker", { symbols: ["BTC"], exchanges: ["bybit"] });
    expect(row(data, "bybit").error).toMatchObject({ type: "rate_limited", exchange: "bybit" });
  });

  it("other non-zero retCode -> upstream_error with retMsg", async () => {
    installFetch(() => json({ retCode: 10002, retMsg: "invalid request, please check your server timestamp", result: {} }));
    const { data } = await run("get_basis", { symbols: ["BTC"], exchanges: ["bybit"] });
    expect(row(data, "bybit").error.type).toBe("upstream_error");
    expect(row(data, "bybit").error.message).toContain("10002");
    expect(row(data, "bybit").error.message).toContain("server timestamp");
  });

  it("retCode 10001 not about symbol -> upstream_error", async () => {
    installFetch(() => json({ retCode: 10001, retMsg: "params error: limit invalid", result: {} }));
    const { data } = await run("get_orderbook", { symbol: "BTC", exchange: "bybit" });
    expect(data.error.type).toBe("upstream_error");
  });
});

describe("malformed payloads -> upstream_error", () => {
  const cases: Array<[string, string, (m: Market) => void]> = [
    ["binance missing lastFundingRate", "binance", (mk) => delete mk.binance.premium.BTCUSDT.lastFundingRate],
    ["binance non-numeric lastFundingRate", "binance", (mk) => (mk.binance.premium.BTCUSDT.lastFundingRate = "abc")],
    ["bybit missing fundingRate", "bybit", (mk) => delete mk.bybit.tickers.BTCUSDT.fundingRate],
    ["bybit empty-string fundingRate", "bybit", (mk) => (mk.bybit.tickers.BTCUSDT.fundingRate = "")],
    ["hyperliquid missing funding", "hyperliquid", (mk) => delete mk.hl.ctxs[0].funding],
  ];
  it.each(cases)("%s", async (_label, ex, mutate) => {
    mutate(m);
    installFetch(routeMarket(m));
    const { data } = await run("get_funding", { symbols: ["BTC"], exchanges: [ex] });
    expect(row(data, ex).error).toMatchObject({ type: "upstream_error", exchange: ex });
  });

  it.each(EXCHANGES)("non-JSON 200 body on %s", async (ex) => {
    installFetch(() => new Response("<html>maintenance</html>", { status: 200 }));
    const { data } = await run("get_ticker", { symbols: ["BTC"], exchanges: [ex] });
    expect(row(data, ex).error).toMatchObject({ type: "upstream_error", exchange: ex });
    expect(row(data, ex).error.message).toContain("non-JSON");
  });

  it.each(EXCHANGES)("JSON null / wrong-shape 200 body on %s", async (ex) => {
    for (const body of [null, [], { foo: 1 }, "str", 42]) {
      resetState();
      installFetch(() => json(body));
      const { data } = await run("get_basis", { symbols: ["BTC"], exchanges: [ex] });
      expect(row(data, ex).error.type).toBe("upstream_error");
    }
  });

  it("hyperliquid universe/ctx length mismatch -> upstream_error for the missing coin only", async () => {
    m.hl.ctxs = m.hl.ctxs.slice(0, 2); // BTC, ETH have ctx; kPEPE, KAS do not
    installFetch(routeMarket(m));
    const { data, isError } = await run("get_ticker", { symbols: ["BTC", "kPEPE"], exchanges: ["hyperliquid"] });
    expect(isError).toBe(false);
    expect(row(data, "hyperliquid", "BTC").ok).toBe(true);
    expect(row(data, "hyperliquid", "1000PEPE").error.type).toBe("upstream_error");
  });

  it("hyperliquid universe entry without a name -> upstream_error", async () => {
    m.hl.universe[3] = { szDecimals: 1 };
    installFetch(routeMarket(m));
    const { data } = await run("get_ticker", { symbols: ["BTC"], exchanges: ["hyperliquid"] });
    expect(row(data, "hyperliquid").error.type).toBe("upstream_error");
  });

  it("order book with a non-numeric level -> upstream_error", async () => {
    m.binance.depth.BTCUSDT = { bids: [["abc", "1"]], asks: [["1", "1"]] };
    installFetch(routeMarket(m));
    const { data, isError } = await run("get_orderbook", { symbol: "BTC", exchange: "binance" });
    expect(isError).toBe(true);
    expect(data.error.type).toBe("upstream_error");
  });

  it("absurd nextFundingTime does not crash the tool (row-level error at worst)", async () => {
    m.bybit.tickers.BTCUSDT.nextFundingTime = "99999999999999999999";
    installFetch(routeMarket(m));
    const { data, raw } = await run("get_funding", { symbols: ["BTC"], exchanges: ["bybit", "hyperliquid"] });
    expect(raw.isError).toBeUndefined();
    expect(row(data, "hyperliquid").ok).toBe(true);
    // Since fix I: iso() returns null for an out-of-range timestamp and the row stays ok.
    const r = row(data, "bybit");
    expect(r.ok).toBe(true);
    expect(r.nextFundingTimeIso).toBeNull();
  });
});

describe("partial results", () => {
  it("binance 451 leaves bybit + hyperliquid ok; summary 2/1; not isError", async () => {
    const base = routeMarket(m);
    installFetch((c, i) =>
      c.host === "fapi.binance.com"
        ? json({ code: 0, msg: "Service unavailable from a restricted location according to 'b. Eligibility'" }, 451)
        : base(c, i),
    );
    for (const tool of ["get_funding", "get_open_interest", "get_ticker", "get_basis"]) {
      const { data, isError } = await run(tool, { symbols: ["BTC"] });
      expect(isError, tool).toBe(false);
      expect(data.summary, tool).toEqual({ ok: 2, failed: 1 });
      expect(row(data, "binance").error).toMatchObject({ type: "geo_blocked", status: 451, exchange: "binance" });
      expect(row(data, "bybit").ok).toBe(true);
      expect(row(data, "hyperliquid").ok).toBe(true);
      expect(typeof data.asOf).toBe("string");
    }
  });

  it("multi-symbol: summary counts every symbol x exchange row", async () => {
    const base = routeMarket(m);
    installFetch((c, i) => (c.host === "api.bybit.com" ? new Response("", { status: 403 }) : base(c, i)));
    const { data, isError } = await run("get_ticker", { symbols: ["BTC", "ETH", "NOPE"] });
    expect(isError).toBe(false);
    expect(data.results).toHaveLength(9);
    // ok: BTC/ETH on binance + hl = 4; failed: 3 bybit + NOPE on binance + hl = 5
    expect(data.summary).toEqual({ ok: 4, failed: 5 });
  });

  it("all failing -> isError true but still a results envelope", async () => {
    installFetch(() => json({}, 451));
    const { data, isError } = await run("get_open_interest", { symbols: ["BTC", "ETH"] });
    expect(isError).toBe(true);
    expect(data.summary).toEqual({ ok: 0, failed: 6 });
  });

  it("result rows are ordered symbol-major, exchange order preserved", async () => {
    installFetch(routeMarket(m));
    const { data } = await run("get_ticker", { symbols: ["ETH", "BTC"], exchanges: ["hyperliquid", "binance"] });
    expect(data.results.map((r: any) => `${r.symbol}/${r.exchange}`)).toEqual([
      "ETH/hyperliquid",
      "ETH/binance",
      "BTC/hyperliquid",
      "BTC/binance",
    ]);
  });
});
