/**
 * get_recent_liquidations end to end at the tool and MCP layers, with a fake
 * WebSocket transport, mocked REST fetch and fake timers. No real network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";
import { adapters } from "../src/exchanges/index.js";
import { collectLiquidations, MAX_EVENTS_RETURNED, openLiquidationSocketCount, setStreamConfig } from "../src/liquidations/index.js";
import { installFetch, json, makeMarket, resetState, routeMarket, run, type Call, type Handler, type Parsed } from "./helpers.js";
import {
  BINANCE_SAMPLE,
  BYBIT_SAMPLE,
  DEFAULT_STREAM,
  binanceEvent,
  bybitEntry,
  bybitFrame,
  guardRealSockets,
  installFakeWs,
  resetLiquidationState,
  until,
  type FakeSocket,
} from "./wsfake.js";

const T0 = new Date("2026-12-15T12:00:00.000Z").getTime();

function tickersList(rows: Array<{ symbol: string; turnover24h: string }>) {
  return json({ retCode: 0, retMsg: "OK", result: { category: "linear", list: rows }, time: 1 });
}

/** routeMarket plus the Bybit whole-market tickers list (no symbol param). */
function route(list?: Array<{ symbol: string; turnover24h: string }> | "fail"): Handler {
  const base = routeMarket(makeMarket());
  return (c, i) => {
    if (c.host === "api.bybit.com" && c.path === "/v5/market/tickers" && !c.params.get("symbol")) {
      if (list === "fail" || list === undefined) return new Response("bad gateway", { status: 502 });
      return tickersList(list);
    }
    return base(c, i);
  };
}

function track(p: Promise<Parsed>) {
  const st: { done: boolean; r?: Parsed } = { done: false };
  p.then((r) => {
    st.done = true;
    st.r = r;
  });
  return st;
}

async function finishWindow(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  await vi.advanceTimersByTimeAsync(0);
}

function wsCalls(calls: Call[]) {
  return calls.map((c) => `${c.host}${c.path}?${c.params.toString()}`);
}

beforeEach(() => {
  resetState();
  guardRealSockets();
  setStreamConfig({ ...DEFAULT_STREAM });
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});

afterEach(() => {
  resetLiquidationState();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
describe("tool: symbol mode, both feeds ok", () => {
  it("resolves symbols over REST, opens one socket per exchange, summary math, row shape, cleanup", async () => {
    const { calls } = installFetch(route());
    const ws = installFakeWs();
    const st = track(run("get_recent_liquidations", { symbol: "btc" }));
    await until(() => ws.sockets.length === 2, "two sockets");
    // REST resolution only, hyperliquid never touched
    expect(wsCalls(calls).sort()).toEqual([
      "api.bybit.com/v5/market/tickers?category=linear&symbol=BTCUSDT",
      "fapi.binance.com/fapi/v1/ticker/24hr?symbol=BTCUSDT",
    ]);
    const bin = ws.byUrl("binance")[0]!;
    const byb = ws.byUrl("bybit")[0]!;
    expect(bin.url).toBe("wss://fstream.binance.com/market/ws/btcusdt@forceOrder");
    expect(byb.url).toBe("wss://stream.bybit.com/v5/public/linear");
    bin.open();
    byb.open();
    expect(byb.sentJson).toEqual([{ req_id: "liq-0", op: "subscribe", args: ["allLiquidation.BTCUSDT"] }]);
    bin.receive(binanceEvent("BTCUSDT", "SELL", 45000, 2, T0 + 100)); // long 90000
    bin.receive(binanceEvent("BTCUSDT", "BUY", 45010, 0.5, T0 + 200)); // short 22505
    bin.receive(binanceEvent("ETHUSDT", "SELL", 2500, 1, T0 + 300)); // other symbol: ignored
    byb.receive(bybitFrame([bybitEntry("BTCUSDT", "Buy", 44990, 1, T0 + 150), bybitEntry("BTCUSDT", "Sell", 45020, 0.1, T0 + 250)]));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(st.done).toBe(false);
    await finishWindow(1);
    expect(st.done).toBe(true);
    const { data, isError } = st.r!;
    expect(isError).toBe(false);
    expect(data.symbol).toBe("BTC");
    expect(data.scope).toBe("symbol");
    expect(data.supportedExchanges).toEqual(["binance", "bybit"]);
    expect(data.window.requestedSeconds).toBe(10);
    expect(data.limitations.length).toBeGreaterThan(0);
    expect(data.results.map((r: any) => r.exchange)).toEqual(["binance", "bybit", "hyperliquid"]);

    const b = data.results[0];
    expect(b).toMatchObject({ exchange: "binance", ok: true, supported: true, status: "ok", stream: "btcusdt@forceOrder", coverage: "single symbol: BTCUSDT" });
    expect(b.stats).toEqual({ messages: 3, malformedSkipped: 0, ignored: 1, mergedUpdates: 0, reconnects: 0 });
    expect(b.window.listenedSeconds).toBe(10);
    expect(b.window.from).toBe(new Date(T0).toISOString());
    expect(b.window.to).toBe(new Date(T0 + 10_000).toISOString());
    expect(b.summary).toEqual({
      count: 2,
      notional_usd: 112505,
      long_liquidated: { count: 1, notional_usd: 90000 },
      short_liquidated: { count: 1, notional_usd: 22505 },
    });
    expect(b.eventsReturned).toBe(2);
    expect(b.eventsTruncated).toBe(false);
    expect(b.events[0]).toEqual({
      exchange: "binance",
      symbol: "BTC",
      exchangeSymbol: "BTCUSDT",
      side: "long_liquidated",
      price: 45000,
      qty: 2,
      notional_usd: 90000,
      time: new Date(T0 + 100).toISOString(),
      time_ms: T0 + 100,
      qty_basis: "cumulative_filled",
      order_qty: 2,
      last_filled_qty: 2,
    });
    expect(b.error).toBeUndefined();

    const y = data.results[1];
    expect(y).toMatchObject({ exchange: "bybit", ok: true, status: "ok", stream: "allLiquidation.BTCUSDT" });
    expect(y.summary).toEqual({
      count: 2,
      notional_usd: 49492,
      long_liquidated: { count: 1, notional_usd: 44990 },
      short_liquidated: { count: 1, notional_usd: 4502 },
    });
    expect(y.events.map((e: any) => e.side)).toEqual(["long_liquidated", "short_liquidated"]);

    expect(data.results[2]).toMatchObject({ exchange: "hyperliquid", ok: false, supported: false, error: { type: "not_supported", exchange: "hyperliquid" } });

    expect(data.summary.exchanges).toEqual({ ok: 2, failed: 0, notSupported: 1 });
    expect(data.summary.overall).toEqual({
      count: 4,
      notional_usd: 161997,
      long_liquidated: { count: 2, notional_usd: 134990 },
      short_liquidated: { count: 2, notional_usd: 27007 },
    });
    expect(Object.keys(data.summary.byExchange).sort()).toEqual(["binance", "bybit"]);
    expect(data.summary.byExchange.binance).toEqual(b.summary);

    await vi.advanceTimersByTimeAsync(0);
    expect(bin.closeCalls).toBe(1);
    expect(byb.closeCalls).toBe(1);
    expect(bin.terminateCalls + byb.terminateCalls).toBe(0);
    expect(openLiquidationSocketCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("events are listed in time order and notional is rounded to cents (summary = sum of listed cents)", async () => {
    installFetch(route());
    const ws = installFakeWs();
    const st = track(run("get_recent_liquidations", { symbol: "BTC", exchange: "binance", window_seconds: 1 }));
    await until(() => ws.sockets.length === 1);
    ws.last.open();
    ws.last.receive(binanceEvent("BTCUSDT", "SELL", "0.333", "1", T0 + 500));
    ws.last.receive(binanceEvent("BTCUSDT", "SELL", "0.333", "1", T0 + 100));
    ws.last.receive(binanceEvent("BTCUSDT", "SELL", "0.333", "1", T0 + 300));
    await finishWindow(1000);
    const r = st.r!.data.results[0];
    expect(r.events.map((e: any) => e.time_ms)).toEqual([T0 + 100, T0 + 300, T0 + 500]);
    expect(r.events.map((e: any) => e.notional_usd)).toEqual([0.33, 0.33, 0.33]);
    // Summary equals the sum of the listed values (3 x 0.33), not round(0.999) = 1.00.
    expect(r.summary.notional_usd).toBe(0.99);
    expect(r.summary.long_liquidated).toEqual({ count: 3, notional_usd: 0.99 });
  });

  it("PEPE resolves to 1000PEPEUSDT on both exchanges (stream and topic)", async () => {
    installFetch(route());
    const ws = installFakeWs();
    const st = track(run("get_recent_liquidations", { symbol: "PEPE", window_seconds: 1 }));
    await until(() => ws.sockets.length === 2);
    const bin = ws.byUrl("binance")[0]!;
    const byb = ws.byUrl("bybit")[0]!;
    expect(bin.url).toBe("wss://fstream.binance.com/market/ws/1000pepeusdt@forceOrder");
    bin.open();
    byb.open();
    expect(byb.sentJson[0].args).toEqual(["allLiquidation.1000PEPEUSDT"]);
    bin.receive(binanceEvent("1000PEPEUSDT", "BUY", "0.0123", "1000", T0 + 1));
    await finishWindow(1000);
    const { data } = st.r!;
    expect(data.results[0].stream).toBe("1000pepeusdt@forceOrder");
    expect(data.results[0].events[0]).toMatchObject({ symbol: "1000PEPE", exchangeSymbol: "1000PEPEUSDT", side: "short_liquidated" });
    expect(data.results[1].stream).toBe("allLiquidation.1000PEPEUSDT");
  });
});

// ---------------------------------------------------------------------------
describe("tool: per-exchange failures and partial results", () => {
  it("unknown symbol on REST resolution -> per-exchange unknown_symbol rows, no sockets, isError", async () => {
    installFetch(route());
    const ws = installFakeWs();
    const { data, isError } = await run("get_recent_liquidations", { symbol: "NOTREALXYZ" });
    expect(isError).toBe(true);
    expect(ws.sockets).toHaveLength(0);
    for (const ex of ["binance", "bybit"]) {
      const r = data.results.find((x: any) => x.exchange === ex);
      expect(r).toMatchObject({ ok: false, supported: true, error: { type: "unknown_symbol", exchange: ex } });
    }
    expect(data.summary.exchanges).toEqual({ ok: 0, failed: 2, notSupported: 1 });
  });

  it("Binance geo-blocked on upgrade (451) + Bybit ok -> not isError, typed binance row, no retry", async () => {
    installFetch(route([{ symbol: "BTCUSDT", turnover24h: "1" }]));
    const ws = installFakeWs();
    const st = track(run("get_recent_liquidations", { window_seconds: 2 }));
    await until(() => ws.sockets.length === 2);
    ws.byUrl("binance")[0]!.refuse(451);
    const byb = ws.byUrl("bybit")[0]!;
    byb.open();
    byb.receive(BYBIT_SAMPLE);
    await finishWindow(2000);
    const { data, isError } = st.r!;
    expect(isError).toBe(false);
    expect(ws.byUrl("binance")).toHaveLength(1);
    expect(data.results[0]).toMatchObject({ exchange: "binance", ok: false, supported: true, error: { type: "geo_blocked", status: 451, exchange: "binance" } });
    expect(data.results[1]).toMatchObject({ exchange: "bybit", ok: true, status: "ok" });
    expect(data.summary.exchanges).toEqual({ ok: 1, failed: 1, notSupported: 1 });
    expect(data.summary.overall.count).toBe(2);
    expect(Object.keys(data.summary.byExchange)).toEqual(["bybit"]);
    expect(openLiquidationSocketCount()).toBe(0);
  });

  it("both feeds fail -> isError with typed rows (403 geo_blocked, 429 rate_limited)", async () => {
    installFetch(route([{ symbol: "BTCUSDT", turnover24h: "1" }]));
    const ws = installFakeWs();
    const st = track(run("get_recent_liquidations", {}));
    await until(() => ws.sockets.length === 2);
    ws.byUrl("binance")[0]!.refuse(403);
    ws.byUrl("bybit")[0]!.refuse(429);
    await finishWindow(0);
    const { data, isError } = st.r!;
    expect(isError).toBe(true);
    expect(data.results[0].error).toMatchObject({ type: "geo_blocked", status: 403 });
    expect(data.results[1].error).toMatchObject({ type: "rate_limited", status: 429 });
    expect(ws.sockets).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("connect timeout -> typed timeout row after 5s", async () => {
    installFetch(route());
    const ws = installFakeWs();
    const st = track(run("get_recent_liquidations", { exchange: "binance" }));
    await until(() => ws.sockets.length === 1);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(st.done).toBe(false);
    await finishWindow(1);
    expect(st.r!.isError).toBe(true);
    expect(st.r!.data.results[0]).toMatchObject({ ok: false, supported: true, error: { type: "timeout", exchange: "binance" } });
    expect(ws.sockets).toHaveLength(1);
  });

  it("factory throwing synchronously -> typed network_error row, never rejects", async () => {
    installFetch(route());
    const { setWsFactory } = await import("../src/ws.js");
    let n = 0;
    setWsFactory(() => {
      n++;
      throw new Error("boom");
    });
    const st = track(run("get_recent_liquidations", { exchange: "binance" }));
    await finishWindow(300);
    expect(st.done).toBe(true);
    expect(n).toBe(2);
    expect(st.r!.data.results[0]).toMatchObject({ ok: false, error: { type: "network_error" } });
  });

  it("mid-window drop -> one reconnect -> ok row with reconnects=1 and a gap note; events from both connections", async () => {
    installFetch(route());
    const ws = installFakeWs();
    const st = track(run("get_recent_liquidations", { symbol: "BTC", exchange: "bybit", window_seconds: 5 }));
    await until(() => ws.sockets.length === 1);
    ws.sockets[0]!.open();
    ws.sockets[0]!.receive(bybitFrame([bybitEntry("BTCUSDT", "Buy", 100, 1, T0 + 1)]));
    await vi.advanceTimersByTimeAsync(1000);
    ws.sockets[0]!.drop();
    await vi.advanceTimersByTimeAsync(250);
    const s2 = ws.sockets[1]!;
    s2.open();
    expect(s2.sentJson[0]).toEqual({ req_id: "liq-0", op: "subscribe", args: ["allLiquidation.BTCUSDT"] });
    s2.receive(bybitFrame([bybitEntry("BTCUSDT", "Sell", 100, 2, T0 + 2000)]));
    await finishWindow(3750);
    const r = st.r!.data.results[0];
    expect(r).toMatchObject({ ok: true, status: "ok" });
    expect(r.stats.reconnects).toBe(1);
    expect(r.summary.count).toBe(2);
    expect(r.window.listenedSeconds).toBe(4.8);
    expect(r.notes.some((n: string) => /re-established after 250ms/.test(n))).toBe(true);
  });

  it("second drop -> ok row with status partial and the error; not isError", async () => {
    installFetch(route());
    const ws = installFakeWs();
    const st = track(run("get_recent_liquidations", { symbol: "BTC", exchange: "binance", window_seconds: 10 }));
    await until(() => ws.sockets.length === 1);
    ws.sockets[0]!.open();
    ws.sockets[0]!.receive(binanceEvent("BTCUSDT", "SELL", 10, 1, T0 + 1));
    ws.sockets[0]!.fail("read ECONNRESET");
    await vi.advanceTimersByTimeAsync(250);
    ws.sockets[1]!.open();
    await vi.advanceTimersByTimeAsync(1000);
    ws.sockets[1]!.drop(1006);
    await finishWindow(0);
    expect(st.done).toBe(true);
    const { data, isError } = st.r!;
    expect(isError).toBe(false);
    expect(data.results[0]).toMatchObject({ ok: true, status: "partial", error: { type: "network_error" } });
    expect(data.results[0].summary.count).toBe(1);
  });

  it("failure before first open, retried once, then typed error row", async () => {
    installFetch(route());
    const ws = installFakeWs();
    const st = track(run("get_recent_liquidations", { symbol: "BTC", exchange: "binance" }));
    await until(() => ws.sockets.length === 1);
    ws.sockets[0]!.fail("getaddrinfo ENOTFOUND");
    await vi.advanceTimersByTimeAsync(250);
    ws.sockets[1]!.fail("getaddrinfo ENOTFOUND");
    await finishWindow(0);
    expect(st.r!.data.results[0]).toMatchObject({ ok: false, supported: true, error: { type: "network_error" } });
    expect(st.r!.isError).toBe(true);
  });
});

// ---------------------------------------------------------------------------
describe("tool: Bybit subscriptions", () => {
  it("rejection of a single-symbol subscription -> row carries unknown_symbol", async () => {
    installFetch(route());
    const ws = installFakeWs();
    const st = track(run("get_recent_liquidations", { symbol: "BTC", exchange: "bybit" }));
    await until(() => ws.sockets.length === 1);
    ws.last.open();
    ws.last.receive({ success: false, ret_msg: "error:handler not found,topic:allLiquidation.BTCUSDT", conn_id: "x", req_id: "liq-0", op: "subscribe" });
    await finishWindow(0);
    expect(st.done).toBe(true); // ends early, not after 10s
    const r = st.r!.data.results[0];
    // A fatal rejection of the subscription itself is an ok:false error row (supported:true),
    // so a Bybit-only call is isError.
    expect(r).toMatchObject({ exchange: "bybit", ok: false, supported: true, error: { type: "unknown_symbol" } });
    expect(r.error.message).toMatch(/handler not found/);
    expect(r.summary).toBeUndefined();
    expect(r.events).toBeUndefined();
    expect(st.r!.isError).toBe(true);
    expect(st.r!.data.summary.exchanges.failed).toBe(1);
  });

  it("whole market: USDT filter, sort by turnover desc, cap 500, batches of 50; one of several batches rejected -> warning, still ok", async () => {
    const list = [
      ...Array.from({ length: 620 }, (_, i) => ({ symbol: `C${String(i).padStart(3, "0")}USDT`, turnover24h: String(1000 + i) })),
      { symbol: "BTCPERP", turnover24h: "1e12" },
      { symbol: "BTC-26DEC26", turnover24h: "1e12" },
      { symbol: "ETHUSDC", turnover24h: "1e12" },
      { symbol: "TOOLONGSYMBOLNAMEXXXXXUSDT", turnover24h: "1e12" },
    ];
    const { calls } = installFetch(route(list));
    const ws = installFakeWs();
    const st = track(run("get_recent_liquidations", { exchange: "bybit", window_seconds: 1 }));
    await until(() => ws.sockets.length === 1);
    expect(wsCalls(calls)).toEqual(["api.bybit.com/v5/market/tickers?category=linear"]);
    ws.last.open();
    const frames = ws.last.sentJson;
    expect(frames).toHaveLength(10);
    expect(frames.map((f: any) => f.req_id)).toEqual(Array.from({ length: 10 }, (_, i) => `liq-${i}`));
    const topics = frames.flatMap((f: any) => f.args);
    expect(frames.every((f: any) => f.op === "subscribe" && f.args.length === 50)).toBe(true);
    expect(topics[0]).toBe("allLiquidation.C619USDT");
    expect(topics[499]).toBe("allLiquidation.C120USDT");
    expect(topics.some((t: string) => /PERP|USDC|-|TOOLONG/.test(t))).toBe(false);
    ws.last.receive({ success: false, ret_msg: "error:too many topics", conn_id: "x", req_id: "liq-3", op: "subscribe" });
    await finishWindow(1000);
    const r = st.r!.data.results[0];
    expect(r).toMatchObject({ ok: true, status: "ok", stream: "allLiquidation.<symbol> x 500" });
    expect(r.coverage).toMatch(/500 most-traded USDT perps/);
    expect(r.notes.some((n: string) => /rejected a subscription batch of 50/.test(n))).toBe(true);
    expect(st.r!.data.scope).toBe("whole_market");
  });

  it("whole market list is cached between calls", async () => {
    const { calls } = installFetch(route([{ symbol: "BTCUSDT", turnover24h: "5" }]));
    installFakeWs({ open: "auto" });
    const a = track(run("get_recent_liquidations", { exchange: "bybit", window_seconds: 1 }));
    await finishWindow(1000);
    const b = track(run("get_recent_liquidations", { exchange: "bybit", window_seconds: 1 }));
    await finishWindow(1000);
    expect(a.done && b.done).toBe(true);
    expect(calls.filter((c) => c.host === "api.bybit.com")).toHaveLength(1);
  });

  it("whole market list fetch fails -> BTC/ETH/SOL fallback with a note", async () => {
    installFetch(route("fail"));
    const ws = installFakeWs();
    const st = track(run("get_recent_liquidations", { exchange: "bybit", window_seconds: 1 }));
    await until(() => ws.sockets.length === 1);
    ws.last.open();
    expect(ws.last.sentJson).toEqual([
      { req_id: "liq-0", op: "subscribe", args: ["allLiquidation.BTCUSDT", "allLiquidation.ETHUSDT", "allLiquidation.SOLUSDT"] },
    ]);
    await finishWindow(1000);
    const r = st.r!.data.results[0];
    expect(r).toMatchObject({ ok: true, coverage: "default set only: BTCUSDT, ETHUSDT, SOLUSDT", stream: "allLiquidation.<symbol> x 3" });
    expect(r.notes.some((n: string) => /could not be fetched/.test(n))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
describe("tool: windows, empty, truncation", () => {
  it("empty window -> ok row, zero counts, quiet-market note", async () => {
    installFetch(route());
    const ws = installFakeWs();
    const st = track(run("get_recent_liquidations", { exchange: "binance", window_seconds: 3 }));
    await until(() => ws.sockets.length === 1);
    expect(ws.last.url).toBe("wss://fstream.binance.com/market/ws/!forceOrder@arr");
    ws.last.open();
    await finishWindow(3000);
    const { data, isError } = st.r!;
    expect(isError).toBe(false);
    const r = data.results[0];
    expect(r).toMatchObject({ ok: true, status: "ok", eventsReturned: 0, eventsTruncated: false, events: [], stream: "!forceOrder@arr" });
    expect(r.coverage).toMatch(/whole market/);
    expect(r.summary).toEqual({ count: 0, notional_usd: 0, long_liquidated: { count: 0, notional_usd: 0 }, short_liquidated: { count: 0, notional_usd: 0 } });
    expect(r.notes.some((n: string) => /No liquidations were observed/.test(n))).toBe(true);
    expect(data.summary.overall.count).toBe(0);
    expect(data.scope).toBe("whole_market");
    expect(data.symbol).toBeNull();
  });

  it("truncates at 200: keeps the largest by notional, in time order; summary covers all", async () => {
    installFetch(route());
    const ws = installFakeWs();
    const st = track(run("get_recent_liquidations", { exchange: "binance", window_seconds: 1 }));
    await until(() => ws.sockets.length === 1);
    ws.last.open();
    const n = 250;
    // notional = i+1 (price 1, qty i+1); times reversed so time order != size order
    const batch = Array.from({ length: n }, (_, i) => binanceEvent("BTCUSDT", i % 2 ? "BUY" : "SELL", 1, i + 1, T0 + (n - i)));
    ws.last.receive(batch);
    await finishWindow(1000);
    const r = st.r!.data.results[0];
    expect(MAX_EVENTS_RETURNED).toBe(200);
    expect(r.eventsReturned).toBe(200);
    expect(r.events).toHaveLength(200);
    expect(r.eventsTruncated).toBe(true);
    expect(r.summary.count).toBe(250);
    expect(r.summary.notional_usd).toBe((250 * 251) / 2);
    expect(Math.min(...r.events.map((e: any) => e.notional_usd))).toBe(51);
    const times = r.events.map((e: any) => e.time_ms);
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(r.notes.some((x: string) => /250 liquidations were observed; only the 200 largest/.test(x))).toBe(true);
    expect(st.r!.data.summary.overall.count).toBe(250);
  });

  it("malformed frames are skipped, counted and noted; good entries in the same frame survive; st:2 ignored", async () => {
    installFetch(route());
    const ws = installFakeWs();
    const st = track(run("get_recent_liquidations", { exchange: "binance", window_seconds: 1 }));
    await until(() => ws.sockets.length === 1);
    ws.last.open();
    ws.last.receive("{not json");
    ws.last.receive([BINANCE_SAMPLE, { e: "forceOrder", o: { s: "X" } }, binanceEvent("BTCUSD_PERP", "SELL", 1, 1, 1, { st: 2, ps: "BTCUSD" })]);
    await finishWindow(1000);
    const r = st.r!.data.results[0];
    expect(r.stats).toEqual({ messages: 2, malformedSkipped: 2, ignored: 1, mergedUpdates: 0, reconnects: 0 });
    expect(r.summary.count).toBe(1);
    expect(r.events[0]).toMatchObject({ exchangeSymbol: "SAPIENUSDT", side: "long_liquidated", price: 0.04092, qty: 239 });
    expect(r.notes.some((x: string) => /2 malformed/.test(x))).toBe(true);
  });

  it("window_seconds omitted -> 10s; window_seconds 30 -> resolves at exactly 30s after open", async () => {
    installFetch(route());
    const ws = installFakeWs();
    const st = track(run("get_recent_liquidations", { exchange: "binance", window_seconds: 30 }));
    await until(() => ws.sockets.length === 1);
    await vi.advanceTimersByTimeAsync(700);
    ws.last.open();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(st.done).toBe(false);
    await finishWindow(1);
    expect(st.done).toBe(true);
    expect(st.r!.data.window.requestedSeconds).toBe(30);
    expect(st.r!.data.results[0].window.listenedSeconds).toBe(30);
  });
});

// ---------------------------------------------------------------------------
describe("tool: hyperliquid and validation", () => {
  it("hyperliquid -> not_supported, isError, zero sockets, zero fetches", async () => {
    const { fn } = installFetch(route());
    const ws = installFakeWs();
    const { data, isError } = await run("get_recent_liquidations", { symbol: "BTC", exchange: "hyperliquid" });
    expect(isError).toBe(true);
    expect(fn).not.toHaveBeenCalled();
    expect(ws.sockets).toHaveLength(0);
    expect(data.results).toEqual([
      { exchange: "hyperliquid", ok: false, supported: false, error: expect.objectContaining({ type: "not_supported", exchange: "hyperliquid" }) },
    ]);
    expect(data.summary.exchanges).toEqual({ ok: 0, failed: 0, notSupported: 1 });
  });

  it("adapters advertise liquidations.supported: binance/bybit true, hyperliquid false", () => {
    expect(adapters.binance.liquidations.supported).toBe(true);
    expect(adapters.bybit.liquidations.supported).toBe(true);
    expect(adapters.hyperliquid.liquidations.supported).toBe(false);
  });

  it("collectLiquidations de-duplicates exchanges", async () => {
    const r = await collectLiquidations({ base: null, exchanges: ["hyperliquid", "hyperliquid"], windowSeconds: 1 });
    expect((r.payload.results as unknown[]).length).toBe(1);
  });

  it.each([
    ["window_seconds 0", { window_seconds: 0 }],
    ["window_seconds 31", { window_seconds: 31 }],
    ["window_seconds 1.5", { window_seconds: 1.5 }],
    ["window_seconds '10'", { window_seconds: "10" }],
    ["window_seconds null", { window_seconds: null }],
    ["window_seconds negative", { window_seconds: -5 }],
    ["unknown key", { symbols: ["BTC"] }],
    ["unknown key windowSeconds", { windowSeconds: 5 }],
    ["bad symbol", { symbol: "BTC;DROP" }],
    ["unsupported quote", { symbol: "BTC-EUR" }],
    ["bad exchange", { exchange: "okx" }],
  ])("%s -> invalid_input, no sockets, no fetches", async (_label, args) => {
    const { fn } = installFetch(route());
    const ws = installFakeWs();
    const { data, isError } = await run("get_recent_liquidations", args);
    expect(isError).toBe(true);
    expect(data.error.type).toBe("invalid_input");
    expect(ws.sockets).toHaveLength(0);
    expect(fn).not.toHaveBeenCalled();
  });

  it("missing window_seconds defaults to 10", async () => {
    installFetch(route());
    const ws = installFakeWs({ open: "auto" });
    const st = track(run("get_recent_liquidations", { exchange: "binance" }));
    await until(() => ws.sockets.length === 1);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(st.done).toBe(false);
    await finishWindow(1);
    expect(st.r!.data.window.requestedSeconds).toBe(10);
  });
});

// ---------------------------------------------------------------------------
describe("MCP layer", () => {
  async function connect() {
    const server = createServer();
    const client = new Client({ name: "atlas-test-client", version: "0.0.0" });
    const [ct, stt] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(stt), client.connect(ct)]);
    return { server, client };
  }

  it("tools/list advertises window_seconds bounds and default", async () => {
    vi.useRealTimers();
    const { server, client } = await connect();
    try {
      const { tools } = await client.listTools();
      const liq = tools.find((t) => t.name === "get_recent_liquidations")!;
      const s = liq.inputSchema as any;
      expect(s.additionalProperties).toBe(false);
      expect(s.required ?? []).toEqual([]);
      expect(Object.keys(s.properties).sort()).toEqual(["exchange", "symbol", "window_seconds"]);
      expect(s.properties.window_seconds).toMatchObject({ type: "integer", minimum: 1, maximum: 30, default: 10 });
      expect(liq.annotations).toMatchObject({ readOnlyHint: true });
      expect(liq.title ?? (liq.annotations as any)?.title).toBe("Live liquidations");
      expect(liq.description).toMatch(/WebSocket/);
      expect(liq.description).not.toMatch(/not supported by .* public REST/);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("tools/call through the in-memory client works with the fake socket", async () => {
    vi.useRealTimers();
    installFetch(route());
    const { server, client } = await connect();
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const ws = installFakeWs();
    try {
      let res: any;
      const p = client.callTool({ name: "get_recent_liquidations", arguments: { symbol: "SAPIEN", exchange: "binance", window_seconds: 2 } }).then((r) => (res = r));
      await until(() => ws.sockets.length === 1 || res !== undefined, "socket or result");
      // SAPIEN is not in the mocked REST market, so expect a typed unknown_symbol (REST resolution happens first)
      if (res === undefined) throw new Error("unexpected socket for an unknown symbol");
      await p;
      expect(res.isError).toBe(true);
      expect(JSON.parse(res.content[0].text).results[0].error.type).toBe("unknown_symbol");

      let res2: any;
      const p2 = client.callTool({ name: "get_recent_liquidations", arguments: { symbol: "BTC", exchange: "binance", window_seconds: 2 } }).then((r) => (res2 = r));
      await until(() => ws.sockets.length === 1, "socket");
      ws.last.open();
      ws.last.receive(binanceEvent("BTCUSDT", "SELL", 45000, 1, T0 + 5));
      await finishWindow(2000);
      await until(() => res2 !== undefined, "result");
      await p2;
      expect(res2.isError).toBeFalsy();
      const data = JSON.parse(res2.content[0].text);
      expect(data.results[0]).toMatchObject({ ok: true, status: "ok", summary: { count: 1, notional_usd: 45000 } });
      expect(openLiquidationSocketCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      await client.close();
      await server.close();
    }
  });
});
