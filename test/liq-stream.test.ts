import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { binanceFeed } from "../src/liquidations/binance.js";
import { bybitFeed } from "../src/liquidations/bybit.js";
import { collectFeed, type FeedResult, type FeedSpec } from "../src/liquidations/stream.js";
import {
  closeAllLiquidationFeeds,
  getStreamConfig,
  openLiquidationSocketCount,
  setStreamConfig,
} from "../src/liquidations/index.js";
import { setWsFactory } from "../src/ws.js";
import {
  BINANCE_SAMPLE,
  BYBIT_PONG,
  BYBIT_SAMPLE,
  DEFAULT_STREAM,
  binanceEvent,
  guardRealSockets,
  installFakeWs,
  resetLiquidationState,
} from "./wsfake.js";

const T0 = new Date("2026-12-15T12:00:00.000Z").getTime();

function track(p: Promise<FeedResult>) {
  const state: { done: boolean; result?: FeedResult } = { done: false };
  p.then((r) => {
    state.done = true;
    state.result = r;
  });
  return state;
}

async function settled() {
  // let close acks / terminate-close microtasks run
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  guardRealSockets();
  setStreamConfig({ ...DEFAULT_STREAM });
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});

afterEach(() => {
  resetLiquidationState();
});

describe("defaults", () => {
  it("stream config defaults match the spec", () => {
    expect(getStreamConfig()).toEqual({ connectTimeoutMs: 5000, closeGraceMs: 1000, reconnectDelayMs: 250, maxReconnects: 1 });
  });
});

describe("window timing", () => {
  it("resolves exactly windowMs after the first open (not after the call), not before; late events excluded", async () => {
    const ws = installFakeWs();
    const st = track(collectFeed(binanceFeed(null), 10_000));
    expect(ws.sockets).toHaveLength(1);
    expect(ws.last.url).toBe("wss://fstream.binance.com/market/ws/!forceOrder@arr");
    expect(ws.last.opts).toEqual({ handshakeTimeoutMs: 5000 });

    await vi.advanceTimersByTimeAsync(1234);
    ws.last.open();
    ws.last.receive(BINANCE_SAMPLE);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(st.done).toBe(false);
    ws.last.receive(binanceEvent("BTCUSDT", "BUY", 45000, 1, T0 + 11_000));
    await vi.advanceTimersByTimeAsync(1);
    expect(st.done).toBe(true);
    // after the window
    ws.last.receive(binanceEvent("ETHUSDT", "SELL", 2500, 1, T0 + 11_300));
    const r = st.result!;
    expect(r.events.map((e) => e.exchangeSymbol)).toEqual(["SAPIENUSDT", "BTCUSDT"]);
    expect(r.startedAt).toBe(T0 + 1234);
    expect(r.endedAt).toBe(T0 + 11_234);
    expect(r.listenedMs).toBe(10_000);
    expect(r.stats).toEqual({ messages: 2, malformed: 0, ignored: 0, merged: 0, reconnects: 0 });
    expect(r.warnings).toEqual([]);
    expect(r.error).toBeUndefined();
  });

  it("no subscribe frames for Binance; Bybit subscribe frames sent on open (not before)", async () => {
    const ws = installFakeWs();
    track(collectFeed(binanceFeed("BTCUSDT"), 1000));
    ws.last.open();
    expect(ws.last.sent).toEqual([]);
    const ws2 = installFakeWs();
    track(collectFeed(bybitFeed(["BTCUSDT", "ETHUSDT"]), 1000));
    expect(ws2.last.sent).toEqual([]);
    ws2.last.open();
    expect(ws2.last.sentJson).toEqual([{ req_id: "liq-0", op: "subscribe", args: ["allLiquidation.BTCUSDT", "allLiquidation.ETHUSDT"] }]);
    await vi.advanceTimersByTimeAsync(1000);
  });
});

describe("cleanup", () => {
  it("close() at window end; no terminate when the close handshake completes; no timers, no open sockets", async () => {
    const ws = installFakeWs({ ackClose: true });
    const st = track(collectFeed(binanceFeed(null), 2000));
    ws.last.open();
    expect(openLiquidationSocketCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(st.done).toBe(true);
    await settled();
    expect(ws.last.closeCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(ws.last.terminateCalls).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(openLiquidationSocketCount()).toBe(0);
  });

  it("terminate() after closeGraceMs when no close callback arrives; result is not delayed by the grace", async () => {
    const ws = installFakeWs({ ackClose: false });
    const st = track(collectFeed(binanceFeed(null), 2000));
    ws.last.open();
    await vi.advanceTimersByTimeAsync(2000);
    expect(st.done).toBe(true); // resolves immediately at window end
    expect(ws.last.closeCalls).toBe(1);
    expect(ws.last.terminateCalls).toBe(0);
    expect(openLiquidationSocketCount()).toBe(1); // still closing
    await vi.advanceTimersByTimeAsync(999);
    expect(ws.last.terminateCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(ws.last.terminateCalls).toBe(1);
    await settled();
    expect(openLiquidationSocketCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("closeAllLiquidationFeeds aborts an in-flight window: resolves now with an error, socket terminated", async () => {
    const ws = installFakeWs();
    const st = track(collectFeed(bybitFeed(["BTCUSDT"]), 30_000));
    ws.last.open();
    ws.last.receive(BYBIT_SAMPLE);
    await vi.advanceTimersByTimeAsync(3000);
    closeAllLiquidationFeeds();
    await settled();
    expect(st.done).toBe(true);
    expect(st.result!.error).toMatchObject({ type: "upstream_error", exchange: "bybit" });
    expect(st.result!.error!.message).toMatch(/aborted/);
    expect(st.result!.events).toHaveLength(2);
    expect(ws.last.terminateCalls).toBe(1);
    expect(ws.last.closeCalls).toBe(0);
    expect(openLiquidationSocketCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("closeAllLiquidationFeeds also kills sockets that are still in their closing grace", async () => {
    const ws = installFakeWs({ ackClose: false });
    track(collectFeed(binanceFeed(null), 1000));
    ws.last.open();
    await vi.advanceTimersByTimeAsync(1000);
    expect(openLiquidationSocketCount()).toBe(1);
    closeAllLiquidationFeeds();
    expect(ws.last.terminateCalls).toBe(1);
    await settled();
    expect(openLiquidationSocketCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("closeAllLiquidationFeeds aborts a window that has not opened yet", async () => {
    const ws = installFakeWs();
    const st = track(collectFeed(binanceFeed(null), 10_000));
    closeAllLiquidationFeeds();
    await settled();
    expect(st.done).toBe(true);
    expect(st.result!.startedAt).toBeNull();
    expect(ws.last.terminateCalls).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(openLiquidationSocketCount()).toBe(0);
  });
});

describe("Bybit heartbeat", () => {
  it("JSON ping every 20s while open, none after the window", async () => {
    const ws = installFakeWs();
    const st = track(collectFeed(bybitFeed(["BTCUSDT"]), 30_000));
    ws.last.open();
    const pings = () => ws.last.sent.filter((s) => s === JSON.stringify({ req_id: "hb", op: "ping" })).length;
    await vi.advanceTimersByTimeAsync(19_999);
    expect(pings()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(pings()).toBe(1);
    ws.last.receive(BYBIT_PONG);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(st.done).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pings()).toBe(1);
    expect(st.result!.stats.malformed).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("malformed handling in the stream", () => {
  it("parse() throwing counts as malformed and is skipped", async () => {
    const ws = installFakeWs();
    let n = 0;
    const spec: FeedSpec = {
      exchange: "binance",
      url: "wss://example.invalid/x",
      subscribe: [],
      parse: () => {
        n++;
        if (n === 1) throw new Error("boom");
        return { events: [], malformed: 2, ignored: 1, warning: "w" };
      },
    };
    const st = track(collectFeed(spec, 1000));
    ws.last.open();
    ws.last.receive("a");
    ws.last.receive("b");
    ws.last.receive("c");
    await vi.advanceTimersByTimeAsync(1000);
    expect(st.result!.stats).toEqual({ messages: 3, malformed: 5, ignored: 2, merged: 0, reconnects: 0 });
    expect(st.result!.warnings).toEqual(["w"]); // de-duplicated
  });

  it("bad frames among good ones: good events survive, malformed counted, COIN-M ignored", async () => {
    const ws = installFakeWs();
    const st = track(collectFeed(binanceFeed(null), 1000));
    ws.last.open();
    ws.last.receive("not json");
    ws.last.receive([BINANCE_SAMPLE, { e: "forceOrder", o: { s: "X", S: "?" } }, binanceEvent("BTCUSD_PERP", "SELL", 1, 1, 1, { st: 2, ps: "BTCUSD" })]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(st.result!.events).toHaveLength(1);
    expect(st.result!.stats).toEqual({ messages: 2, malformed: 2, ignored: 1, merged: 0, reconnects: 0 });
  });
});

describe("reconnect", () => {
  it("drop mid-window -> one reconnect after 250ms -> resubscribe -> events from both, warning, deadline unchanged", async () => {
    const ws = installFakeWs();
    const st = track(collectFeed(bybitFeed(["STRKUSDT"]), 10_000));
    ws.sockets[0]!.open();
    ws.sockets[0]!.receive(BYBIT_SAMPLE);
    await vi.advanceTimersByTimeAsync(3000);
    ws.sockets[0]!.drop(1006, "abnormal");
    expect(ws.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(249);
    expect(ws.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(ws.sockets).toHaveLength(2);
    const s2 = ws.sockets[1]!;
    expect(s2.url).toBe(ws.sockets[0]!.url);
    s2.open();
    expect(s2.sentJson[0]).toEqual({ req_id: "liq-0", op: "subscribe", args: ["allLiquidation.STRKUSDT"] });
    s2.receive({ ...BYBIT_SAMPLE, data: [{ T: T0 + 5000, s: "STRKUSDT", S: "Sell", v: "10", p: "0.05" }] });
    await vi.advanceTimersByTimeAsync(10_000 - 3250 - 1);
    expect(st.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(st.done).toBe(true);
    const r = st.result!;
    expect(r.events).toHaveLength(3);
    expect(r.stats.reconnects).toBe(1);
    expect(r.error).toBeUndefined();
    expect(r.endedAt - r.startedAt!).toBe(10_000);
    expect(r.listenedMs).toBe(9_750);
    expect(r.warnings.some((w) => /re-established after 250ms/.test(w))).toBe(true);
    await settled();
    expect(openLiquidationSocketCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("second drop -> no more reconnects: resolves immediately with partial events and an error", async () => {
    const ws = installFakeWs();
    const st = track(collectFeed(binanceFeed(null), 10_000));
    ws.sockets[0]!.open();
    ws.sockets[0]!.receive(BINANCE_SAMPLE);
    ws.sockets[0]!.fail("read ECONNRESET");
    await vi.advanceTimersByTimeAsync(250);
    ws.sockets[1]!.open();
    ws.sockets[1]!.receive(binanceEvent("BTCUSDT", "BUY", 1, 1, T0 + 1)); // was T = 1: implausible since round 4
    await vi.advanceTimersByTimeAsync(1000);
    ws.sockets[1]!.drop(1006);
    await settled();
    expect(st.done).toBe(true);
    expect(ws.sockets).toHaveLength(2);
    const r = st.result!;
    expect(r.events).toHaveLength(2);
    expect(r.error).toMatchObject({ type: "network_error", exchange: "binance" });
    expect(r.error!.message).toMatch(/closed during the window/);
    expect(r.stats.reconnects).toBe(1);
    expect(r.startedAt).toBe(T0);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(openLiquidationSocketCount()).toBe(0);
  });

  it("failure before the first open is retried once, then a typed error with startedAt null", async () => {
    const ws = installFakeWs();
    const st = track(collectFeed(binanceFeed(null), 10_000));
    ws.sockets[0]!.fail("getaddrinfo ENOTFOUND fstream.binance.com");
    await vi.advanceTimersByTimeAsync(250);
    expect(ws.sockets).toHaveLength(2);
    ws.sockets[1]!.fail("getaddrinfo ENOTFOUND fstream.binance.com");
    await settled();
    expect(st.done).toBe(true);
    expect(st.result!.startedAt).toBeNull();
    expect(st.result!.error).toMatchObject({ type: "network_error", exchange: "binance" });
    expect(st.result!.error!.message).toMatch(/ENOTFOUND/);
    expect(st.result!.stats.reconnects).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ws.sockets).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
    expect(openLiquidationSocketCount()).toBe(0);
  });

  it("failure before the first open, retry succeeds: window starts at the retry's open", async () => {
    const ws = installFakeWs();
    const st = track(collectFeed(binanceFeed(null), 5_000));
    ws.sockets[0]!.fail();
    await vi.advanceTimersByTimeAsync(250);
    ws.sockets[1]!.open();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(st.result!.startedAt).toBe(T0 + 250);
    expect(st.result!.error).toBeUndefined();
    expect(st.result!.stats.reconnects).toBe(1);
  });

  it("drop too close to the deadline is not retried; the window resolves early with the error", async () => {
    const ws = installFakeWs();
    const st = track(collectFeed(binanceFeed(null), 1_000));
    ws.last.open();
    await vi.advanceTimersByTimeAsync(900);
    ws.last.drop();
    await settled();
    expect(st.done).toBe(true);
    expect(ws.sockets).toHaveLength(1);
    expect(st.result!.error?.type).toBe("network_error");
  });

  it("window ends while the reconnect is still connecting -> error reported, pending socket terminated", async () => {
    const ws = installFakeWs();
    const st = track(collectFeed(binanceFeed(null), 2_000));
    ws.last.open();
    await vi.advanceTimersByTimeAsync(500);
    ws.last.drop();
    await vi.advanceTimersByTimeAsync(250);
    expect(ws.sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1_250);
    expect(st.done).toBe(true);
    expect(st.result!.error?.type).toBe("network_error");
    expect(ws.sockets[1]!.terminateCalls).toBe(1);
    await settled();
    expect(vi.getTimerCount()).toBe(0);
    expect(openLiquidationSocketCount()).toBe(0);
  });
});

describe("typed connection errors", () => {
  it("connect timeout -> timeout, not retried, socket terminated", async () => {
    const ws = installFakeWs();
    const st = track(collectFeed(binanceFeed(null), 10_000));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(st.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(st.done).toBe(true);
    expect(st.result!.error).toMatchObject({ type: "timeout", exchange: "binance" });
    expect(st.result!.startedAt).toBeNull();
    expect(ws.last.terminateCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ws.sockets).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(openLiquidationSocketCount()).toBe(0);
  });

  it.each([
    [451, "geo_blocked"],
    [403, "geo_blocked"],
    [429, "rate_limited"],
    [418, "rate_limited"],
  ])("HTTP %i on upgrade -> %s with status, no retry", async (status, type) => {
    const ws = installFakeWs();
    const st = track(collectFeed(bybitFeed(["BTCUSDT"]), 10_000));
    ws.last.refuse(status);
    await settled();
    expect(st.done).toBe(true);
    expect(st.result!.error).toMatchObject({ type, status, exchange: "bybit" });
    expect(st.result!.error!.message).toMatch(/WebSocket upgrade refused/);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ws.sockets).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(openLiquidationSocketCount()).toBe(0);
  });

  it("other HTTP status on upgrade -> upstream_error", async () => {
    const ws = installFakeWs();
    const st = track(collectFeed(binanceFeed(null), 10_000));
    ws.last.refuse(502);
    await settled();
    expect(st.result!.error).toMatchObject({ type: "upstream_error", status: 502 });
  });

  it("error message mentioning a timeout maps to type timeout", async () => {
    const ws = installFakeWs();
    const st = track(collectFeed(binanceFeed(null), 10_000));
    ws.last.fail("Opening handshake has timed out");
    await vi.advanceTimersByTimeAsync(250);
    ws.last.fail("Opening handshake has timed out");
    await settled();
    expect(st.result!.error?.type).toBe("timeout");
  });

  it("factory throwing synchronously -> retried once, then network_error; never rejects; nothing leaks", async () => {
    let calls = 0;
    setWsFactory(() => {
      calls++;
      throw new Error("Invalid URL");
    });
    const st = track(collectFeed(binanceFeed(null), 10_000));
    await vi.advanceTimersByTimeAsync(250);
    await settled();
    expect(calls).toBe(2);
    expect(st.done).toBe(true);
    expect(st.result!.error).toMatchObject({ type: "network_error", exchange: "binance" });
    expect(st.result!.error!.message).toMatch(/Invalid URL/);
    expect(vi.getTimerCount()).toBe(0);
    expect(openLiquidationSocketCount()).toBe(0);
  });

  it("handlers firing synchronously inside the factory (httpStatus before the handle is returned) still terminates the socket", async () => {
    const ws = installFakeWs({ onCreate: (s) => s.handlers.httpStatus(451) });
    const st = track(collectFeed(binanceFeed(null), 10_000));
    await settled();
    expect(st.result!.error?.type).toBe("geo_blocked");
    expect(ws.last.terminateCalls).toBe(1);
    expect(openLiquidationSocketCount()).toBe(0);
  });

  it("Bybit: every subscription rejected -> fatal error ends the window early", async () => {
    const ws = installFakeWs();
    const st = track(collectFeed(bybitFeed(["NOTREALXYZUSDT"]), 10_000));
    ws.last.open();
    ws.last.receive({ success: false, ret_msg: "error:handler not found,topic:allLiquidation.NOTREALXYZUSDT", conn_id: "x", req_id: "liq-0", op: "subscribe" });
    await settled();
    expect(st.done).toBe(true);
    expect(st.result!.error?.type).toBe("unknown_symbol");
    expect(ws.sockets).toHaveLength(1); // fatal is not retried
    expect(vi.getTimerCount()).toBe(0);
    expect(openLiquidationSocketCount()).toBe(0);
  });
});
