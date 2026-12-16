/**
 * Regression tests for the three liquidation fixes on this branch, each verified on its own:
 *   a. Binance market-type filter honours `st` in both placements: inside `o` (the live shape)
 *      and at event level (the documented shape). Either one saying non-UM drops the event.
 *   b. Binance qty is the accumulated filled quantity `z` (fallback `q`), repeated
 *      cumulative updates of a still-filling order are merged, not double counted.
 *   c. Bybit rejected-batch bookkeeping is reset on every (re)connect.
 * Fake WebSocket transport, fake timers, mocked fetch. No network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { binanceFeed, parseBinanceMessage, type BinanceOrderTracker } from "../src/liquidations/binance.js";
import { BYBIT_SUBSCRIBE_BATCH, bybitFeed } from "../src/liquidations/bybit.js";
import { collectFeed, type FeedResult, type FeedSpec } from "../src/liquidations/stream.js";
import { setStreamConfig } from "../src/liquidations/index.js";
import { installFetch, makeMarket, resetState, routeMarket, run, type Parsed } from "./helpers.js";
import { BYBIT_REJECT, DEFAULT_STREAM, binanceEvent, guardRealSockets, installFakeWs, resetLiquidationState, until } from "./wsfake.js";

const T0 = new Date("2026-12-15T12:00:00.000Z").getTime();

function track<T>(p: Promise<T>) {
  const st: { done: boolean; r?: T } = { done: false };
  p.then((r) => {
    st.done = true;
    st.r = r;
  });
  return st;
}

/**
 * A forceOrder event in the LIVE shape (st / ps inside o) with explicit order fields.
 * `o` patches the order object, `top` patches the event level (the documented placement of st / ps).
 */
function order(o: Record<string, unknown>, top: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    e: "forceOrder",
    E: ((o.T as number | undefined) ?? T0) + 5,
    o: { s: "BTCUSDT", S: "SELL", o: "LIMIT", f: "IOC", q: "10", p: "45000", ap: "45000", X: "FILLED", l: "10", z: "10", T: T0, ps: "BTCUSDT", st: 1, ...o },
    ...top,
  };
}

/** Event with st removed from o (so only the event-level placement, if any, carries it). */
function withoutNestedSt(ev: Record<string, unknown>): Record<string, unknown> {
  delete (ev.o as any).st;
  delete (ev.o as any).ps;
  return ev;
}

const parse = (ev: unknown, tracker?: BinanceOrderTracker, only: string | null = null) =>
  parseBinanceMessage(JSON.stringify(ev), only, tracker);

// ---------------------------------------------------------------------------
// Contract (round 3): an event is ignored when EITHER o.st OR the event-level st is present and is not
// 1 / "1". Absent in both places -> accepted (per-symbol stream shape).
describe("a. Binance market-type filter honours st in BOTH placements (o.st and event-level st)", () => {
  it.each<[string, unknown, number, number]>([
    ["1", 1, 1, 0],
    ['"1"', "1", 1, 0],
    ["2", 2, 0, 1],
    ['"2"', "2", 0, 1],
    ["3", 3, 0, 1],
    ['"01"', "01", 0, 1],
    ["1.5", 1.5, 0, 1],
    ["true", true, 0, 1],
  ])("nested o.st %s (no event-level st) -> events %i, ignored %i", (_label, st, events, ignored) => {
    const r = parse(order({ st }));
    expect(r.events ?? []).toHaveLength(events);
    expect(r.ignored).toBe(ignored);
    expect(r.malformed).toBe(0);
  });

  it.each<[string, unknown, number, number]>([
    ["1", 1, 1, 0],
    ['"1"', "1", 1, 0],
    ["2", 2, 0, 1],
    ['"2"', "2", 0, 1],
    ["3", 3, 0, 1],
  ])("event-level st %s (no o.st) -> events %i, ignored %i", (_label, st, events, ignored) => {
    const r = parse(withoutNestedSt(order({}, { st })));
    expect(r.events ?? []).toHaveLength(events);
    expect(r.ignored).toBe(ignored);
    expect(r.malformed).toBe(0);
  });

  it("absent in both places (per-symbol stream) -> accepted", () => {
    const ev = withoutNestedSt(order({}));
    expect("st" in ev).toBe(false);
    const r = parse(ev);
    expect(r.events).toHaveLength(1);
    expect(r.ignored).toBe(0);
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>, number]>([
    ["nested 1 + event-level 2 -> ignored", { st: 1 }, { st: 2 }, 0],
    ["nested 2 + event-level 1 -> ignored", { st: 2 }, { st: 1 }, 0],
    ['nested "1" + event-level 2 -> ignored', { st: "1" }, { st: "2" }, 0],
    ["nested 2 + event-level 2 -> ignored", { st: 2 }, { st: 2 }, 0],
    ['nested 1 + event-level "1" -> accepted', { st: 1 }, { st: "1" }, 1],
    ["nested 1 + event-level 1 -> accepted", { st: 1 }, { st: 1 }, 1],
  ])("both placements: %s", (_label, nested, top, events) => {
    const r = parse(order(nested, top));
    expect(r.events ?? []).toHaveLength(events);
    expect(r.ignored).toBe(1 - events);
    expect(r.malformed).toBe(0);
  });

  it("st: null in either place is fail-closed (ignored, not malformed); only absent, 1 and \"1\" are USDS-M", () => {
    // Round 4: null is a present value that is not 1, so it is treated as another contract family.
    for (const r of [parse(order({ st: null })), parse(withoutNestedSt(order({}, { st: null })))]) {
      expect(r.events ?? []).toHaveLength(0);
      expect(r.ignored).toBe(1);
      expect(r.malformed).toBe(0);
    }
    // Other present non-UM values are fail-closed too.
    for (const st of [0, 2, "2", "", "01", 1.5, true, {}, []]) {
      expect(parse(order({ st })).ignored, `st ${JSON.stringify(st)}`).toBe(1);
    }
    // absent, 1 and "1" are accepted.
    expect(parse(withoutNestedSt(order({}))).events).toHaveLength(1);
    expect(parse(order({ st: 1 })).events).toHaveLength(1);
    expect(parse(order({ st: "1" })).events).toHaveLength(1);
    // A null placement never overrides a real COIN-M marker in the other placement.
    expect(parse(order({ st: null }, { st: 2 })).ignored).toBe(1);
    expect(parse(order({ st: 2 }, { st: null })).ignored).toBe(1);
  });

  it("COIN-M in the all-market array is ignored without affecting UM siblings (live and documented placements)", () => {
    const frame = [
      order({ s: "BTCUSD_PERP", st: 2, ps: "BTCUSD" }),
      withoutNestedSt(order({ s: "ETHUSD_PERP" }, { st: 2, ps: "ETHUSD" })),
      order({ s: "ETHUSDT", ps: "ETHUSDT" }),
      withoutNestedSt(order({ s: "SOLUSDT" }, { st: 1, ps: "SOLUSDT" })),
    ];
    const r = parseBinanceMessage(JSON.stringify(frame));
    expect(r.events!.map((e) => e.exchangeSymbol)).toEqual(["ETHUSDT", "SOLUSDT"]);
    expect(r.ignored).toBe(2);
    expect(r.malformed).toBe(0);
  });

  it("a COIN-M event is ignored BEFORE the tracker sees it (no merge key is recorded for it)", () => {
    const tracker: BinanceOrderTracker = new Map();
    parse(order({ s: "BTCUSD_PERP", st: 2, X: "PARTIALLY_FILLED", z: "1" }), tracker);
    expect(tracker.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
describe("b. Binance quantity = accumulated filled z", () => {
  it("qty = z, notional = price x z, order_qty = q, last_filled_qty = l", () => {
    const r = parse(order({ q: "10", z: "4", l: "1.5", ap: "45010", X: "PARTIALLY_FILLED" }));
    const e = r.events![0]!;
    expect(e).toMatchObject({ qty: 4, qty_basis: "cumulative_filled", order_qty: 10, last_filled_qty: 1.5, price: 45010 });
    expect(e.notional_usd).toBe(45010 * 4);
  });

  it("z absent -> falls back to q with qty_basis original_order", () => {
    const ev = order({ q: "3" });
    delete (ev.o as any).z;
    const e = parse(ev).events![0]!;
    expect(e).toMatchObject({ qty: 3, qty_basis: "original_order", order_qty: 3, notional_usd: 135000 });
  });

  it("z = 0 -> ignored (nothing executed), not malformed, no event", () => {
    for (const z of ["0", 0, "0.000"]) {
      const r = parse(order({ z }));
      expect(r.events).toHaveLength(0);
      expect(r.ignored).toBe(1);
      expect(r.malformed).toBe(0);
    }
  });

  it.each(["-1", "abc", "", -2, "NaN", "Infinity", true])("malformed z %j -> malformed", (z) => {
    const r = parse(order({ z }));
    expect(r.events).toHaveLength(0);
    expect(r.malformed).toBe(1);
  });

  it("z larger than q is reported as z (what executed), with order_qty kept for comparison", () => {
    const e = parse(order({ q: "1", z: "2" })).events![0]!;
    expect(e.qty).toBe(2);
    expect(e.order_qty).toBe(1);
  });

  it("missing q with z present still reports z", () => {
    const ev = order({ z: "2" });
    delete (ev.o as any).q;
    const e = parse(ev).events![0]!;
    expect(e.qty).toBe(2);
    expect(e.order_qty).toBeUndefined();
  });
});

describe("b. merging repeated cumulative updates (tracker)", () => {
  it("partial then final of the same order -> one event updated in place, merged counted", () => {
    const tracker: BinanceOrderTracker = new Map();
    const r1 = parse(order({ z: "4", l: "4", X: "PARTIALLY_FILLED", ap: "45000", T: T0 }), tracker);
    expect(r1.events).toHaveLength(1);
    const first = r1.events![0]!;
    const r2 = parse(order({ z: "10", l: "6", X: "FILLED", ap: "44990", T: T0 + 50 }), tracker);
    expect(r2.events ?? []).toHaveLength(0);
    expect(r2.merged).toBe(1);
    // the event already handed out is updated in place
    expect(first).toMatchObject({ qty: 10, price: 44990, last_filled_qty: 6, time_ms: T0 + 50 });
    expect(first.notional_usd).toBe(44990 * 10);
  });

  it("several partial updates collapse to one event with the latest cumulative z", () => {
    const tracker: BinanceOrderTracker = new Map();
    const out: any[] = [];
    let merged = 0;
    for (const [z, X, t] of [["1", "NEW", 0], ["3", "PARTIALLY_FILLED", 10], ["3", "PARTIALLY_FILLED", 10], ["7", "PARTIALLY_FILLED", 20], ["10", "FILLED", 30]] as const) {
      const r = parse(order({ z, l: "1", X, T: T0 + t }), tracker);
      out.push(...(r.events ?? []));
      merged += r.merged ?? 0;
    }
    expect(out).toHaveLength(1);
    expect(merged).toBe(4);
    expect(out[0].qty).toBe(10);
  });

  it("two FILLED events with identical fields are two different orders and both count", () => {
    const tracker: BinanceOrderTracker = new Map();
    const a = parse(order({ T: T0 }), tracker);
    const b = parse(order({ T: T0 }), tracker);
    expect(a.events).toHaveLength(1);
    expect(b.events).toHaveLength(1);
    expect(b.merged ?? 0).toBe(0);
  });

  it("after a FILLED update, an identical-key partial update starts a new order", () => {
    const tracker: BinanceOrderTracker = new Map();
    parse(order({ X: "FILLED", z: "10", T: T0 }), tracker);
    const r = parse(order({ X: "PARTIALLY_FILLED", z: "2", T: T0 + 100 }), tracker);
    expect(r.events).toHaveLength(1);
    expect(r.merged ?? 0).toBe(0);
  });

  it("different order fields (side, q, p, o, f, symbol) are never merged", () => {
    const tracker: BinanceOrderTracker = new Map();
    parse(order({ X: "PARTIALLY_FILLED", z: "1" }), tracker);
    for (const patch of [{ S: "BUY" }, { q: "11" }, { p: "45001" }, { o: "MARKET" }, { f: "GTC" }, { s: "ETHUSDT" }]) {
      const r = parse(order({ X: "PARTIALLY_FILLED", z: "2", T: T0 + 1, ...patch }), tracker);
      expect(r.events, JSON.stringify(patch)).toHaveLength(1);
    }
  });

  it("without a tracker nothing is merged (backwards-compatible pure parse)", () => {
    const a = parse(order({ X: "PARTIALLY_FILLED", z: "4" }));
    const b = parse(order({ X: "FILLED", z: "10", T: T0 + 1 }));
    expect(a.events).toHaveLength(1);
    expect(b.events).toHaveLength(1);
    expect(b.merged).toBe(0);
  });

  it("original_order basis (no z) is never merged", () => {
    const tracker: BinanceOrderTracker = new Map();
    const a = order({ X: "PARTIALLY_FILLED" });
    delete (a.o as any).z;
    const b = order({ X: "FILLED", T: T0 + 1 });
    delete (b.o as any).z;
    expect(parse(a, tracker).events).toHaveLength(1);
    expect(parse(b, tracker).events).toHaveLength(1);
  });

  it("an out-of-order (older, smaller z) repeat of a still-filling order is not counted a second time", () => {
    const tracker: BinanceOrderTracker = new Map();
    const newer = parse(order({ X: "PARTIALLY_FILLED", z: "7", T: T0 + 20 }), tracker);
    const older = parse(order({ X: "PARTIALLY_FILLED", z: "4", T: T0 + 10 }), tracker);
    const all = [...(newer.events ?? []), ...(older.events ?? [])];
    // Same order, cumulative quantity: total liquidated is 7, not 7 + 4.
    expect(all.reduce((a, e) => a + e.qty, 0)).toBe(7);
  });
});

// ---------------------------------------------------------------------------
describe("b. merging through the feed and the tool", () => {
  beforeEach(() => {
    guardRealSockets();
    setStreamConfig({ ...DEFAULT_STREAM });
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    resetLiquidationState();
    vi.unstubAllGlobals();
  });

  it("collectFeed: stats.merged counts folded updates; the event list holds the final figure", async () => {
    const ws = installFakeWs();
    const st = track(collectFeed(binanceFeed(null), 1000));
    ws.last.open();
    ws.last.receive(order({ X: "PARTIALLY_FILLED", z: "4", T: T0 + 1 }));
    ws.last.receive([order({ X: "FILLED", z: "10", T: T0 + 2 }), order({ s: "ETHUSDT", q: "1", z: "1", p: "2500", ap: "2500", T: T0 + 3 })]);
    await vi.advanceTimersByTimeAsync(1000);
    const r = st.r as FeedResult;
    expect(r.events).toHaveLength(2);
    expect(r.stats.merged).toBe(1);
    expect(r.events.find((e) => e.exchangeSymbol === "BTCUSDT")!.qty).toBe(10);
  });

  it("the tracker survives a reconnect: an update after the drop is merged, not added", async () => {
    const ws = installFakeWs();
    const st = track(collectFeed(binanceFeed(null), 10_000));
    ws.sockets[0]!.open();
    ws.sockets[0]!.receive(order({ X: "PARTIALLY_FILLED", z: "4", T: T0 + 1 }));
    ws.sockets[0]!.drop(1006);
    await vi.advanceTimersByTimeAsync(250);
    ws.sockets[1]!.open();
    ws.sockets[1]!.receive(order({ X: "FILLED", z: "10", T: T0 + 400 }));
    await vi.advanceTimersByTimeAsync(10_000);
    const r = st.r as FeedResult;
    expect(r.events).toHaveLength(1);
    expect(r.events[0]!.qty).toBe(10);
    expect(r.stats.merged).toBe(1);
  });

  it("tool row: stats.mergedUpdates, a note, and summary notional from the final cumulative z", async () => {
    resetState();
    installFetch(routeMarket(makeMarket()));
    const ws = installFakeWs();
    const st = track<Parsed>(run("get_recent_liquidations", { exchange: "binance", window_seconds: 1 }));
    await until(() => ws.sockets.length === 1);
    ws.last.open();
    ws.last.receive(order({ X: "PARTIALLY_FILLED", z: "4", ap: "45000", T: T0 + 1 }));
    ws.last.receive(order({ X: "FILLED", z: "10", ap: "45000", T: T0 + 2 }));
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(0);
    const row = st.r!.data.results[0];
    expect(row.stats.mergedUpdates).toBe(1);
    expect(row.summary).toMatchObject({ count: 1, notional_usd: 450000 });
    expect(row.events[0]).toMatchObject({ qty: 10, qty_basis: "cumulative_filled", order_qty: 10 });
    expect(row.notes.some((n: string) => /1 repeated update\(s\).*merged/.test(n))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
describe("c. Bybit rejected batches are reset on every reconnect", () => {
  beforeEach(() => {
    guardRealSockets();
    setStreamConfig({ ...DEFAULT_STREAM });
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => resetLiquidationState());

  const symbols = Array.from({ length: BYBIT_SUBSCRIBE_BATCH + 5 }, (_, i) => `SYM${i}USDT`);
  const reject = (req_id: string) => ({ ...BYBIT_REJECT, req_id, ret_msg: `error:handler not found,topic:allLiquidation.${req_id}` });

  it("fixture sanity: >= 51 symbols means two batches", () => {
    expect(symbols.length).toBeGreaterThanOrEqual(51);
    expect(bybitFeed(symbols).subscribe).toHaveLength(2);
  });

  it("connection 1 rejects liq-0, drop, connection 2 rejects only liq-1 -> warnings, NOT fatal", async () => {
    const ws = installFakeWs();
    const st = track(collectFeed(bybitFeed(symbols), 10_000));
    ws.sockets[0]!.open();
    expect(ws.sockets[0]!.sentJson.map((f: any) => f.req_id)).toEqual(["liq-0", "liq-1"]);
    ws.sockets[0]!.receive(reject("liq-0"));
    await vi.advanceTimersByTimeAsync(1000);
    ws.sockets[0]!.drop(1006);
    await vi.advanceTimersByTimeAsync(250);
    expect(ws.sockets).toHaveLength(2);
    ws.sockets[1]!.open();
    expect(ws.sockets[1]!.sentJson.map((f: any) => f.req_id)).toEqual(["liq-0", "liq-1"]);
    ws.sockets[1]!.receive(reject("liq-1"));
    await vi.advanceTimersByTimeAsync(0);
    expect(st.done).toBe(false); // not torn down by a false "every subscription" verdict
    await vi.advanceTimersByTimeAsync(10_000);
    const r = st.r as FeedResult;
    expect(r.error).toBeUndefined();
    expect(r.rejected).toBeUndefined();
    expect(r.warnings.filter((w) => /rejected a subscription batch/.test(w))).toHaveLength(2);
  });

  it("both batches rejected on the SAME connection is still fatal", async () => {
    const ws = installFakeWs();
    const st = track(collectFeed(bybitFeed(symbols), 10_000));
    ws.last.open();
    ws.last.receive(reject("liq-0"));
    ws.last.receive(reject("liq-1"));
    await vi.advanceTimersByTimeAsync(0);
    expect(st.done).toBe(true);
    const r = st.r as FeedResult;
    expect(r.rejected).toBe(true);
    expect(r.error).toMatchObject({ type: "upstream_error" });
    expect(r.error!.message).toMatch(/rejected every liquidation subscription/);
    expect(r.stats.reconnects).toBe(0);
  });

  it("both batches rejected on the second connection (after a drop) is fatal", async () => {
    const ws = installFakeWs();
    const st = track(collectFeed(bybitFeed(symbols), 10_000));
    ws.sockets[0]!.open();
    ws.sockets[0]!.drop(1006);
    await vi.advanceTimersByTimeAsync(250);
    ws.sockets[1]!.open();
    ws.sockets[1]!.receive(reject("liq-0"));
    ws.sockets[1]!.receive(reject("liq-1"));
    await vi.advanceTimersByTimeAsync(0);
    expect(st.done).toBe(true);
    expect((st.r as FeedResult).error!.message).toMatch(/rejected every liquidation subscription/);
  });

  it("the same batch rejected on both connections is only a warning", async () => {
    const ws = installFakeWs();
    const st = track(collectFeed(bybitFeed(symbols), 5000));
    ws.sockets[0]!.open();
    ws.sockets[0]!.receive(reject("liq-0"));
    ws.sockets[0]!.drop(1006);
    await vi.advanceTimersByTimeAsync(250);
    ws.sockets[1]!.open();
    ws.sockets[1]!.receive(reject("liq-0"));
    await vi.advanceTimersByTimeAsync(5000);
    expect((st.r as FeedResult).error).toBeUndefined();
  });

  it("single symbol rejected is still fatal with unknown_symbol", async () => {
    const ws = installFakeWs();
    const st = track(collectFeed(bybitFeed(["NOTREALXYZUSDT"]), 10_000));
    ws.last.open();
    ws.last.receive(BYBIT_REJECT);
    await vi.advanceTimersByTimeAsync(0);
    const r = st.r as FeedResult;
    expect(r.error).toMatchObject({ type: "unknown_symbol", exchange: "bybit" });
    expect(r.rejected).toBe(true);
  });

  it("onConnect runs on every (re)connect, before any subscribe frame is sent", async () => {
    const ws = installFakeWs();
    const seen: number[] = [];
    const spec: FeedSpec = {
      exchange: "bybit",
      url: "wss://example.invalid/x",
      subscribe: ["a", "b"],
      onConnect: () => {
        seen.push(ws.last.sent.length);
      },
      parse: () => ({}),
    };
    const st = track(collectFeed(spec, 10_000));
    ws.sockets[0]!.open();
    ws.sockets[0]!.drop(1006);
    await vi.advanceTimersByTimeAsync(250);
    ws.sockets[1]!.open();
    expect(seen).toEqual([0, 0]);
    expect(ws.sockets[1]!.sent).toEqual(["a", "b"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(st.done).toBe(true);
  });

  it("onConnect throwing is treated as a connection failure, not an unhandled exception", async () => {
    const ws = installFakeWs();
    const spec: FeedSpec = {
      exchange: "bybit",
      url: "wss://example.invalid/x",
      subscribe: [],
      onConnect: () => {
        throw new Error("boom");
      },
      parse: () => ({}),
    };
    const st = track(collectFeed(spec, 10_000));
    ws.sockets[0]!.open();
    await vi.advanceTimersByTimeAsync(250);
    ws.sockets[1]?.open();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(st.done).toBe(true);
    expect((st.r as FeedResult).error).toMatchObject({ type: "network_error" });
  });
});
