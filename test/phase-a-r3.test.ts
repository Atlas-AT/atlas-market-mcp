/**
 * QA round 3 (Phase A acceptance gate, 0.2.1). Pins the fixes for N1-N4:
 *   N1  Binance COIN-M filter honours st in both placements (also see liq-fixes.test.ts section a).
 *   N2  imbalance(a, b) is (a-b)/(a+b) exactly whenever a + b is finite.
 *   N3  exactDifference never erases a real difference; a valid book never reports spread 0.
 *   N4  liquidation positive(): plain-decimal strings only (finite JSON numbers still accepted).
 * Plus regression probes for edge cases found in this round (section "R3 new findings").
 * Mocked fetch, fake WebSocket, pinned clock. No network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseBinanceMessage, type BinanceOrderTracker } from "../src/liquidations/binance.js";
import { bybitTopSymbols, parseBybitMessage } from "../src/liquidations/bybit.js";
import { setStreamConfig } from "../src/liquidations/index.js";
import { exactDifference, imbalance, summarizeBook } from "../src/orderbook/book.js";
import { installFetch, json, makeMarket, resetState, routeMarket, run, type Parsed } from "./helpers.js";
import { VENUES, decimalString, fixedBook, orderbook, pinClock, prng, routeBook } from "./obhelpers.js";
import { BYBIT_SAMPLE, DEFAULT_STREAM, binanceEvent, bybitEntry, bybitFrame, guardRealSockets, installFakeWs, resetLiquidationState, until } from "./wsfake.js";

const T0 = new Date("2026-12-15T12:00:00.000Z").getTime();

/** Live-shape forceOrder event (st / ps inside o). */
function ev(o: Record<string, unknown> = {}, top: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    e: "forceOrder",
    E: T0 + 5,
    o: { s: "BTCUSDT", S: "SELL", o: "LIMIT", f: "IOC", q: "2", p: "45000", ap: "45010", X: "FILLED", l: "2", z: "2", T: T0, ps: "BTCUSDT", st: 1, ...o },
    ...top,
  };
}
const bin = (x: unknown, tracker?: BinanceOrderTracker) => parseBinanceMessage(JSON.stringify(x), null, tracker);
const byb = (entries: Array<Record<string, unknown>>, ts: unknown = T0 + 9) =>
  parseBybitMessage(JSON.stringify({ topic: "allLiquidation.BTCUSDT", type: "snapshot", ts, data: entries }));

function track<T>(p: Promise<T>) {
  const st: { done: boolean; r?: T } = { done: false };
  p.then((r) => {
    st.done = true;
    st.r = r;
  });
  return st;
}

const NON_PLAIN = [" 5 ", "1e3", "0x10", "+5", "5.", ".5", "-1", "", "Infinity", "NaN", "1_000", "5\n"];

// ---------------------------------------------------------------------------
describe("N2: imbalance computes (a-b)/(a+b) directly when a + b is finite", () => {
  it("imbalance(3, 1) is exactly 0.5 (and the mirror -0.5); simple ratios are exact", () => {
    expect(imbalance(3, 1)).toBe(0.5);
    expect(imbalance(1, 3)).toBe(-0.5);
    expect(imbalance(2, 1)).toBe((2 - 1) / (2 + 1));
    expect(imbalance(0.3, 0.1)).toBe((0.3 - 0.1) / (0.3 + 0.1));
    expect(imbalance(7, 7)).toBe(0);
  });

  it("property: 50000 random pairs with a finite sum -> bit-identical to (a-b)/(a+b)", () => {
    const rand = prng(0x3a2);
    let n = 0;
    while (n < 50000) {
      const a = rand() * 10 ** Math.floor(rand() * 600 - 300);
      const b = rand() < 0.05 ? 0 : rand() * 10 ** Math.floor(rand() * 600 - 300);
      if (!(a + b > 0) || !Number.isFinite(a + b)) continue;
      expect(imbalance(a, b), `${a}, ${b}`).toBe((a - b) / (a + b));
      n++;
    }
  });

  it("overflow branch (a + b = Infinity) still answers in [-1, 1], antisymmetric", () => {
    const M = Number.MAX_VALUE;
    for (const [a, b] of [[M, M], [M, M * 0.75], [1.5e308, 0.5e308], [M, 1e308]] as const) {
      expect(Number.isFinite(a + b)).toBe(false);
      const v = imbalance(a, b)!;
      expect(v).toBeGreaterThanOrEqual(-1);
      expect(v).toBeLessThanOrEqual(1);
      // == not Object.is: imbalance(M, M) is 0 and its mirror is 0, not -0.
      expect(imbalance(b, a)! === -v, `${a}, ${b}`).toBe(true);
    }
  });

  it("tool: bid depth 3 vs ask depth 1 reports depthImbalance exactly 0.5 on every venue", async () => {
    pinClock();
    try {
      for (const venue of VENUES) {
        resetState();
        installFetch(routeBook(fixedBook([["100", "3"]], [["101", "1"]])));
        const r = await orderbook(venue);
        vi.unstubAllGlobals();
        expect(r.isError, venue).toBe(false);
        expect(r.data.depthImbalance, venue).toBe(0.5);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
describe("N3: exactDifference never erases a real difference", () => {
  it(">100 decimals: returns the raw a - b", () => {
    expect(exactDifference(2e-101, 1e-101)).toBe(2e-101 - 1e-101);
    expect(exactDifference(1e-300, 2e-300)).toBe(1e-300 - 2e-300);
    expect(exactDifference(1e-323, 5e-324)).toBe(5e-324);
    expect(exactDifference(5e-324, 1e-323)).toBe(-5e-324);
  });

  it("property: 50000 random pairs across 1e-320..1e300 -> 0 iff a === b, sign always matches a - b, finite", () => {
    const rand = prng(0x3a3);
    for (let n = 0; n < 50000; n++) {
      const mag = 10 ** Math.floor(rand() * 620 - 320);
      const a = Number((rand() * mag).toPrecision(1 + Math.floor(rand() * 17)));
      const b = rand() < 0.1 ? a : Number((a * (1 + (rand() - 0.5) * 10 ** -Math.floor(rand() * 16))).toPrecision(1 + Math.floor(rand() * 17)));
      if (!(a > 0) || !(b > 0)) continue;
      const d = exactDifference(a, b);
      expect(Number.isFinite(d), `${a} - ${b}`).toBe(true);
      if (a === b) expect(d, `${a} - ${b}`).toBe(0);
      else {
        expect(d, `${a} - ${b} -> ${d}`).not.toBe(0);
        expect(Math.sign(d), `${a} - ${b} -> ${d}`).toBe(Math.sign(a - b));
      }
    }
  });

  it("property: 20000 random VALID books (bid < ask, any magnitude incl. >100 decimals) never report spread 0 or spreadBps <= 0", () => {
    const rand = prng(0x3a4);
    for (let n = 0; n < 20000; n++) {
      const bid = Number((rand() * 10 ** Math.floor(rand() * 600 - 300)).toPrecision(1 + Math.floor(rand() * 17)));
      let ask = Number((bid * (1 + 10 ** -Math.floor(1 + rand() * 15))).toPrecision(17));
      if (!(bid > 0) || !Number.isFinite(ask)) continue;
      if (!(ask > bid)) ask = bid + Math.max(Number.MIN_VALUE, bid * Number.EPSILON);
      if (!(ask > bid) || !Number.isFinite(ask)) continue;
      const s = summarizeBook([[bid, 1]], [[ask, 1]], "valid");
      expect(s.spread, `${bid} / ${ask}`).toBeGreaterThan(0);
      expect(s.spreadBps!, `${bid} / ${ask}`).toBeGreaterThan(0);
    }
  });

  it("locked book still reports spread exactly 0", () => {
    expect(summarizeBook([[100.5, 1]], [[100.5, 1]], "locked").spread).toBe(0);
  });

  it("tool: a valid book priced with 120 decimals reports spread > 0 on every venue", async () => {
    const bid = decimalString(1n, 120);
    const ask = decimalString(2n, 120);
    pinClock();
    try {
      for (const venue of VENUES) {
        resetState();
        installFetch(routeBook(fixedBook([[bid, "1"]], [[ask, "1"]])));
        const r = await orderbook(venue);
        vi.unstubAllGlobals();
        expect(r.isError, `${venue}: ${JSON.stringify(r.data)}`).toBe(false);
        expect(r.data.integrity.status, venue).toBe("valid");
        expect(r.data.spread, venue).toBeGreaterThan(0);
        expect(r.data.spreadBps, venue).toBeGreaterThan(0);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
describe("N4: Binance liquidation numbers must be plain decimals", () => {
  it("baseline (live shape): decimal strings for q/p/ap/l/z, numbers for T/E -> one event", () => {
    const r = bin(ev());
    expect(r.malformed).toBe(0);
    expect(r.events![0]).toMatchObject({ price: 45010, qty: 2, order_qty: 2, last_filled_qty: 2, time_ms: T0 });
  });

  it("finite JSON numbers are still accepted for q / p / ap / z", () => {
    const e = bin(ev({ q: 2, p: 45000, ap: 45010, z: 2, l: 2 })).events![0]!;
    expect(e).toMatchObject({ price: 45010, qty: 2, order_qty: 2 });
  });

  it.each(NON_PLAIN)("p %j AND ap %j both non-plain -> malformed", (bad) => {
    const r = bin(ev({ p: bad, ap: bad }));
    expect(r.events ?? []).toHaveLength(0);
    expect(r.malformed).toBe(1);
  });

  // Round 4 contract: ap absent / null / "" -> p; ap a valid decimal > 0 -> ap; ap == 0 -> p;
  // ap present but malformed -> the event is malformed (never silently priced at p).
  it.each(NON_PLAIN.filter((b) => b !== ""))("ap %j (present, malformed) with a valid p -> malformed, not priced at p", (bad) => {
    const r = bin(ev({ ap: bad, p: "45000" }));
    expect(r.events ?? []).toHaveLength(0);
    expect(r.malformed).toBe(1);
  });

  it.each<[string, unknown, number]>([
    ["absent", undefined, 45000],
    ["null", null, 45000],
    ["empty string", "", 45000],
    ["\"0\"", "0", 45000],
    ["0 (number)", 0, 45000],
    ["\"0.0\"", "0.0", 45000],
    ["\"45010\"", "45010", 45010],
    ["45010.5 (number)", 45010.5, 45010.5],
  ])("ap %s (%j) with p \"45000\" -> priced at %s", (_label, ap, price) => {
    const x = ev({ p: "45000" });
    if (ap === undefined) delete (x.o as any).ap;
    else (x.o as any).ap = ap;
    const r = bin(x);
    expect(r.malformed).toBe(0);
    expect(r.events![0]!.price).toBe(price);
    expect(r.events![0]!.notional_usd).toBe(price * 2);
  });

  it.each([-1, -0.5, "abc", true, {}, []])("ap %j of a non-decimal type/sign -> malformed", (bad) => {
    const r = bin(ev({ ap: bad }));
    expect(r.events ?? []).toHaveLength(0);
    expect(r.malformed).toBe(1);
  });

  it("ap == 0 with a malformed p -> malformed (no usable price)", () => {
    const r = bin(ev({ ap: "0", p: "1e3" }));
    expect(r.events ?? []).toHaveLength(0);
    expect(r.malformed).toBe(1);
  });

  it.each(NON_PLAIN)("p %j with a valid ap -> event priced at ap (p unused)", (bad) => {
    const r = bin(ev({ p: bad, ap: "45010" }));
    expect(r.malformed).toBe(0);
    expect(r.events![0]!.price).toBe(45010);
  });

  it.each(NON_PLAIN)("q %j with z absent (q is the quantity) -> malformed", (bad) => {
    const x = ev({ q: bad });
    delete (x.o as any).z;
    const r = bin(x);
    expect(r.events ?? []).toHaveLength(0);
    expect(r.malformed).toBe(1);
  });

  it.each(NON_PLAIN)("q %j with a valid z -> event kept at qty z, order_qty omitted (pinned; see QA report)", (bad) => {
    const r = bin(ev({ q: bad, z: "2" }));
    expect(r.malformed).toBe(0);
    expect(r.events![0]!.qty).toBe(2);
    expect("order_qty" in r.events![0]!).toBe(false);
  });

  it.each([" 5 ", "1e3", "0x10"])("T %j as a string -> falls back to E", (bad) => {
    const r = bin(ev({ T: bad }));
    expect(r.events![0]!.time_ms).toBe(T0 + 5);
  });

  it("T and E both non-plain strings -> malformed", () => {
    const r = bin(ev({ T: "1e12" }, { E: "0x10" }));
    expect(r.malformed).toBe(1);
  });

  it("T as a plain-decimal string is accepted (numbers are the live shape)", () => {
    expect(bin(ev({ T: String(T0 + 1) })).events![0]!.time_ms).toBe(T0 + 1);
  });

  it("non-plain values in a frame do not affect well-formed siblings", () => {
    const r = parseBinanceMessage(JSON.stringify([ev({ s: "ETHUSDT" }), ev({ p: "1e3", ap: "0x10" }), ev({ s: "SOLUSDT", q: " 5 ", z: undefined })]));
    expect(r.events!.map((e) => e.exchangeSymbol)).toEqual(["ETHUSDT"]);
    expect(r.malformed).toBe(2);
  });
});

describe("N4: Bybit liquidation numbers must be plain decimals", () => {
  it("live sample (numbers for T/ts, decimal strings for v/p) is unaffected", () => {
    const r = parseBybitMessage(JSON.stringify(BYBIT_SAMPLE));
    expect(r.malformed).toBe(0);
    expect(r.events!.map((e) => [e.qty, e.price])).toEqual([
      [15000, 0.04295],
      [704.5, 0.04292],
    ]);
  });

  it.each(NON_PLAIN)("v %j -> malformed entry", (bad) => {
    const r = byb([{ ...bybitEntry("BTCUSDT", "Buy", "45000", "1", T0), v: bad }]);
    expect(r.events).toHaveLength(0);
    expect(r.malformed).toBe(1);
  });

  it.each(NON_PLAIN)("p %j -> malformed entry", (bad) => {
    const r = byb([{ ...bybitEntry("BTCUSDT", "Buy", "45000", "1", T0), p: bad }]);
    expect(r.events).toHaveLength(0);
    expect(r.malformed).toBe(1);
  });

  it("finite JSON numbers for v / p are accepted", () => {
    const r = byb([{ T: T0, s: "BTCUSDT", S: "Sell", v: 0.5, p: 45000 }]);
    expect(r.events![0]).toMatchObject({ qty: 0.5, price: 45000, notional_usd: 22500, side: "short_liquidated" });
  });

  it("T as a non-plain string falls back to the frame ts; both bad -> malformed", () => {
    expect(byb([{ ...bybitEntry("BTCUSDT", "Buy", "1", "1", T0), T: "1e12" }], T0 + 9).events![0]!.time_ms).toBe(T0 + 9);
    expect(byb([{ ...bybitEntry("BTCUSDT", "Buy", "1", "1", T0), T: "0x10" }], "1e12").malformed).toBe(1);
  });

  it("good and bad entries in one frame: good one survives", () => {
    const r = parseBybitMessage(
      JSON.stringify(bybitFrame([bybitEntry("BTCUSDT", "Buy", "45000", "1", T0), { ...bybitEntry("BTCUSDT", "Buy", "1e3", "1", T0) }])),
    );
    expect(r.events).toHaveLength(1);
    expect(r.malformed).toBe(1);
  });
});

describe("N4: bybitTopSymbols turnover parsing (mocked REST)", () => {
  beforeEach(() => resetState());
  afterEach(() => vi.unstubAllGlobals());
  const tickers = (list: unknown[]) => json({ retCode: 0, retMsg: "OK", result: { category: "linear", list }, time: 1 });

  it("live-shape plain-decimal turnover strings sort correctly; JSON numbers accepted; non-plain strings count as 0", async () => {
    installFetch(() =>
      tickers([
        { symbol: "BTCUSDT", turnover24h: "6600331061.9214" },
        { symbol: "ETHUSDT", turnover24h: "3012345678.5" },
        { symbol: "SOLUSDT", turnover24h: 900000000 },
        { symbol: "XRPUSDT", turnover24h: "1e12" },
        { symbol: "DOGEUSDT", turnover24h: " 5000000000 " },
        { symbol: "ADAUSDT", turnover24h: "123.45" },
      ]),
    );
    expect(await bybitTopSymbols(10)).toEqual(["BTCUSDT", "ETHUSDT", "SOLUSDT", "ADAUSDT", "DOGEUSDT", "XRPUSDT"]);
  });
});

// ---------------------------------------------------------------------------
describe("Gate: the 7 MCP tools over an in-memory MCP transport (tools/list + one successful mocked call each)", () => {
  it("tools/list has exactly the 7 tools; each tool answers a valid mocked call without isError and with finite JSON", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const { createServer } = await import("../src/server.js");
    resetState();
    guardRealSockets();
    installFetch(routeMarket(makeMarket()));
    const ws = installFakeWs({ open: "auto" });
    setStreamConfig({ ...DEFAULT_STREAM });
    const server = createServer();
    const client = new Client({ name: "qa-r3", version: "0.0.0" });
    const [ct, stt] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(stt), client.connect(ct)]);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        "compare_funding",
        "get_basis",
        "get_funding",
        "get_open_interest",
        "get_orderbook",
        "get_recent_liquidations",
        "get_ticker",
      ]);
      const calls: Array<[string, Record<string, unknown>]> = [
        ["get_funding", { symbols: ["BTC"] }],
        ["get_open_interest", { symbols: ["BTC"] }],
        ["get_orderbook", { symbol: "BTC", exchange: "binance", depth: 5 }],
        ["get_ticker", { symbols: ["BTC"] }],
        ["compare_funding", { symbols: ["BTC", "ETH"] }],
        ["get_basis", { symbols: ["BTC"] }],
        ["get_recent_liquidations", { exchange: "binance", window_seconds: 1 }],
      ];
      for (const [name, args] of calls) {
        const res: any = await client.callTool({ name, arguments: args });
        const text: string = res.content?.[0]?.text ?? "";
        expect(res.isError, `${name}: ${text.slice(0, 300)}`).toBeFalsy();
        expect(text, name).not.toMatch(/NaN|Infinity/);
        const data = JSON.parse(text);
        expect(data.error, name).toBeUndefined();
      }
      expect(ws.sockets.length).toBe(1);
      expect(ws.sockets[0]!.url).toContain("fstream.binance.com/market/ws/!forceOrder@arr");
    } finally {
      await client.close();
      await server.close();
      resetLiquidationState();
      vi.unstubAllGlobals();
    }
  }, 15_000);
});

// ---------------------------------------------------------------------------
// New findings in round 3 (QA report, R3-1 and R3-2). These tests state the expected behaviour;
// they failed when written and pass since the fixes landed. They stay as regression tests.
describe("R3 new findings", () => {
  it("R3-2: an entry with an out-of-range time is malformed; well-formed siblings in the same Binance frame survive", () => {
    let r: ReturnType<typeof parseBinanceMessage> | undefined;
    expect(() => {
      r = parseBinanceMessage(JSON.stringify([ev({ s: "ETHUSDT" }), ev({ T: 1e20 }, { E: 1e20 })]));
    }).not.toThrow();
    expect(r!.events!.map((e) => e.exchangeSymbol)).toEqual(["ETHUSDT"]);
    expect(r!.malformed).toBe(1);
  });

  it("R3-2: same for a Bybit frame", () => {
    let r: ReturnType<typeof parseBybitMessage> | undefined;
    expect(() => {
      r = byb([bybitEntry("BTCUSDT", "Buy", "1", "1", T0), { ...bybitEntry("BTCUSDT", "Buy", "1", "1", T0), T: 1e20 }], 1e20);
    }).not.toThrow();
    expect(r!.events).toHaveLength(1);
    expect(r!.malformed).toBe(1);
  });

  describe("R3-1: get_recent_liquidations never serialises a non-finite notional as null", () => {
    beforeEach(() => {
      guardRealSockets();
      setStreamConfig({ ...DEFAULT_STREAM });
      vi.useFakeTimers();
      vi.setSystemTime(T0);
      resetState();
      installFetch(routeMarket(makeMarket()));
    });
    afterEach(() => {
      resetLiquidationState();
      vi.unstubAllGlobals();
    });

    it("an event whose price x qty overflows is not reported with notional_usd null, and summary totals stay numbers", async () => {
      const huge = "1" + "0".repeat(200); // a plain decimal: passes the N4 check
      const ws = installFakeWs();
      const st = track<Parsed>(run("get_recent_liquidations", { exchange: "binance", window_seconds: 1 }));
      await until(() => ws.sockets.length === 1);
      ws.last.open();
      ws.last.receive([binanceEvent("BTCUSDT", "SELL", huge, huge, T0 + 1), binanceEvent("ETHUSDT", "BUY", "2500", "1", T0 + 2)]);
      await vi.advanceTimersByTimeAsync(1000);
      await vi.advanceTimersByTimeAsync(0);
      const text = JSON.stringify(st.r!.data);
      expect(text).not.toMatch(/"notional_usd":null/);
      expect(typeof st.r!.data.results[0].summary.notional_usd).toBe("number");
      expect(typeof st.r!.data.summary.overall.notional_usd).toBe("number");
    });
  });
});
