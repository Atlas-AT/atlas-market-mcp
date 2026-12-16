import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { installFetch, makeMarket, resetState, routeMarket, row, run, type Market } from "./helpers.js";

let m: Market;
beforeEach(() => {
  resetState();
  m = makeMarket();
});
afterEach(() => vi.unstubAllGlobals());

describe("order book edge cases", () => {
  it("empty book: nulls, zero depth, not an error", async () => {
    m.binance.depth.BTCUSDT = { bids: [], asks: [] };
    installFetch(routeMarket(m));
    const { data, isError } = await run("get_orderbook", { symbol: "BTC", exchange: "binance" });
    expect(isError).toBe(false);
    expect(data).toMatchObject({
      bestBid: null,
      bestAsk: null,
      mid: null,
      spread: null,
      spreadBps: null,
      // v0.2.1: an empty side has unknown depth (null), not 0.
      bidDepth: null,
      askDepth: null,
      bidDepthUsd: null,
      askDepthUsd: null,
      depthImbalance: null,
      levelsReturned: { bids: 0, asks: 0 },
      integrity: { status: "empty", analyticsValid: false },
    });
  });

  it("one-sided book: bid only -> imbalance null (v0.2.1), no spread", async () => {
    m.bybit.books.BTCUSDT = { b: [["100", "2"]], a: [] };
    installFetch(routeMarket(m));
    const { data } = await run("get_orderbook", { symbol: "BTC", exchange: "bybit" });
    expect(data.bestBid).toBe(100);
    expect(data.bestAsk).toBeNull();
    expect(data.spread).toBeNull();
    // v0.2.1: a missing side is not directional conviction; legacy returned +1.
    expect(data.depthImbalance).toBeNull();
    expect(data.bidDepth).toBe(2);
    expect(data.askDepth).toBeNull();
    expect(data.integrity.status).toBe("one_sided");
  });

  it("crossed book: negative spread is reported with a 'book is crossed' note", async () => {
    m.binance.depth.BTCUSDT = { bids: [["101", "1"]], asks: [["100", "1"]] };
    installFetch(routeMarket(m));
    const { data, isError } = await run("get_orderbook", { symbol: "BTC", exchange: "binance" });
    expect(isError).toBe(false);
    expect(data.spread).toBe(-1);
    // v0.2.1: spreadBps and mid are suppressed for crossed books (legacy: negative bps).
    expect(data.spreadBps).toBeNull();
    expect(data.mid).toBeNull();
    expect(data.integrity.status).toBe("crossed");
    expect(data.note).toContain("book is crossed");
  });

  it("locked book (spread 0) and normal book carry no crossed note", async () => {
    m.binance.depth.BTCUSDT = { bids: [["100", "1"]], asks: [["100", "1"]] };
    installFetch(routeMarket(m));
    const locked = await run("get_orderbook", { symbol: "BTC", exchange: "binance" });
    expect(locked.data.spread).toBe(0);
    expect(locked.data.note ?? "").not.toContain("crossed");
    const normal = await run("get_orderbook", { symbol: "ETH", exchange: "binance" });
    expect(normal.data.note).toBeUndefined();
  });

  it("crossed note is combined with the hyperliquid depth-cap and kilo notes", async () => {
    m.hl.books.kPEPE = { bids: [{ px: "0.0124", sz: "1", n: 1 }], asks: [{ px: "0.0123", sz: "1", n: 1 }] };
    installFetch(routeMarket(m));
    const { data } = await run("get_orderbook", { symbol: "PEPE", exchange: "hyperliquid", depth: 30 });
    expect(data.note).toContain("per 1000 PEPE");
    expect(data.note).toContain("book is crossed");
    expect(data.note).toContain("at most 20 levels");
  });

  it("unsorted upstream levels are sorted best-first before slicing", async () => {
    m.binance.depth.BTCUSDT = {
      bids: [["98", "1"], ["100", "1"], ["99", "1"]],
      asks: [["103", "1"], ["101", "1"], ["102", "1"]],
    };
    installFetch(routeMarket(m));
    const { data } = await run("get_orderbook", { symbol: "BTC", exchange: "binance", depth: 2 });
    expect(data.bids.map((b: any) => b.price)).toEqual([100, 99]);
    expect(data.asks.map((a: any) => a.price)).toEqual([101, 102]);
  });

  it("all-zero sizes -> imbalance null, not NaN", async () => {
    m.binance.depth.BTCUSDT = { bids: [["100", "0"]], asks: [["101", "0"]] };
    installFetch(routeMarket(m));
    const { data } = await run("get_orderbook", { symbol: "BTC", exchange: "binance" });
    expect(data.depthImbalance).toBeNull();
  });
});

describe("basis edge cases", () => {
  it.each(["0", "-5"])("index price %s -> upstream_error row, other rows unaffected", async (idx) => {
    m.binance.premium.BTCUSDT.indexPrice = idx;
    installFetch(routeMarket(m));
    const { data, isError } = await run("get_basis", { symbols: ["BTC"] });
    expect(isError).toBe(false);
    expect(row(data, "binance").error).toMatchObject({ type: "upstream_error", exchange: "binance" });
    expect(row(data, "binance").error.message).toMatch(/non-positive index/);
    expect(row(data, "bybit").ok).toBe(true);
  });
});

describe("hyperliquid edge cases", () => {
  it("null midPx on funding/oi/basis does not matter", async () => {
    m.hl.ctxs[0].midPx = null;
    installFetch(routeMarket(m));
    for (const t of ["get_funding", "get_open_interest", "get_basis"]) {
      const { data } = await run(t, { symbols: ["BTC"], exchanges: ["hyperliquid"] });
      expect(row(data, "hyperliquid").ok, t).toBe(true);
    }
  });

  it("null markPx on OI falls back to oraclePx", async () => {
    m.hl.ctxs[0].markPx = null;
    installFetch(routeMarket(m));
    const { data } = await run("get_open_interest", { symbols: ["BTC"], exchanges: ["hyperliquid"] });
    expect(row(data, "hyperliquid").price).toBe(45380);
  });

  it("ctx array longer than universe is harmless", async () => {
    m.hl.ctxs.push({ funding: "1" });
    installFetch(routeMarket(m));
    const { data } = await run("get_funding", { symbols: ["KAS"], exchanges: ["hyperliquid"] });
    expect(row(data, "hyperliquid").fundingRate).toBe(0.00001);
  });

  it("KAS resolves exactly and has no kilo note", async () => {
    installFetch(routeMarket(m));
    const { data } = await run("get_basis", { symbols: ["kas"], exchanges: ["hyperliquid"] });
    expect(row(data, "hyperliquid").exchangeSymbol).toBe("KAS");
    expect(row(data, "hyperliquid").note).not.toMatch(/1000/);
  });
});

describe("no stdout logging in server code", () => {
  function walk(dir: string): string[] {
    return readdirSync(dir).flatMap((f) => {
      const p = join(dir, f);
      return statSync(p).isDirectory() ? walk(p) : [p];
    });
  }
  it("src/ has no console.log / console.info / console.debug / process.stdout.write", () => {
    const offenders: string[] = [];
    for (const f of walk(join(__dirname, "..", "src"))) {
      const text = readFileSync(f, "utf8");
      text.split("\n").forEach((line, i) => {
        if (/console\.(log|info|debug|warn|table|dir)\(|process\.stdout\.write/.test(line)) offenders.push(`${f}:${i + 1}: ${line.trim()}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});
