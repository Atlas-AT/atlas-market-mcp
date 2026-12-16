/**
 * Strict order-book validation: pure functions (parseBookNumber, tupleLevels,
 * objectLevels, validateBook) and the same rules end to end through each of the
 * three adapters via get_orderbook. Mocked fetch only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MarketError } from "../src/errors.js";
import { objectLevels, parseBookNumber, tupleLevels, validateBook, type RawLevel } from "../src/orderbook/book.js";
import { installFetch, resetState } from "./helpers.js";
import { VENUES, fixedBook, orderbook, pinClock, rawText, routeBook, bookBody, type Venue } from "./obhelpers.js";

beforeEach(() => {
  resetState();
  pinClock();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const raw = (levels: Array<[unknown, unknown]>): RawLevel[] => levels.map(([price, size]) => ({ price, size }));

function expectBookError(fn: () => unknown, exchange: string, detail?: RegExp): void {
  let err: unknown;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(MarketError);
  const me = err as MarketError;
  expect(me.type).toBe("upstream_error");
  expect(me.message.startsWith(`${exchange} returned an invalid order book: `)).toBe(true);
  if (detail) expect(me.message).toMatch(detail);
}

// ---------------------------------------------------------------------------
describe("parseBookNumber (pure)", () => {
  it.each([
    ["0", 0],
    ["1", 1],
    ["100.0", 100],
    ["0.00000001", 1e-8],
    ["45390.10", 45390.1],
    ["1000000000000000", 1e15],
    [0, 0],
    [12.5, 12.5],
    [1e-8, 1e-8],
    [1e15, 1e15],
  ])("accepts %j -> %d", (input, expected) => {
    expect(parseBookNumber(input)).toBe(expected);
  });

  it.each([
    "",
    "   ",
    " 1 ",
    "1 ",
    " 1",
    "-5",
    "+1",
    "1e5",
    "1E5",
    "1e400",
    "0x10",
    "NaN",
    "Infinity",
    "-Infinity",
    ".5",
    "5.",
    "1,000",
    "1_000",
    "١٢",
    "1.2.3",
    "\t1",
    "1\n",
  ])("rejects malformed string %j", (input) => {
    expect(parseBookNumber(input)).toBeNull();
  });

  it.each([NaN, Infinity, -Infinity])("rejects non-finite number %d", (input) => {
    expect(parseBookNumber(input)).toBeNull();
  });

  it.each([null, undefined, true, false, {}, [], ["1"]])("rejects non-number type %j", (input) => {
    expect(parseBookNumber(input as unknown)).toBeNull();
  });

  it("a 400-digit decimal string overflows to Infinity and is rejected", () => {
    expect(parseBookNumber("9".repeat(400))).toBeNull();
    expect(parseBookNumber(`${"9".repeat(400)}.5`)).toBeNull();
  });

  it("negative finite numbers parse (sign checks are validateBook's job)", () => {
    expect(parseBookNumber(-5)).toBe(-5);
  });
});

// ---------------------------------------------------------------------------
describe("tupleLevels / objectLevels shape checks (pure)", () => {
  it.each([
    [[["100"]], /bids\[0\] is not a \[price, size\] pair/],
    [[["100", "1", "x"]], /bids\[0\] is not a \[price, size\] pair/],
    [[["100", "1"], "100,1"], /bids\[1\] is not a \[price, size\] pair/],
    [[null], /bids\[0\] is not a \[price, size\] pair/],
    [[{ price: "100", size: "1" }], /bids\[0\] is not a \[price, size\] pair/],
    [[[]], /bids\[0\] is not a \[price, size\] pair/],
  ])("tupleLevels rejects %j", (side, detail) => {
    expectBookError(() => tupleLevels(side, "bids", "binance"), "binance", detail);
  });

  it.each([null, undefined, "[]", {}, 5])("non-array side %j -> unexpected order book payload", (side) => {
    expect(() => tupleLevels(side, "asks", "bybit")).toThrowError(/^bybit returned an unexpected order book payload$/);
    expect(() => objectLevels(side, "asks", "hyperliquid", "px", "sz")).toThrowError(
      /^hyperliquid returned an unexpected order book payload$/,
    );
  });

  it.each([[[["1", "2"]]], [[null]], [["x"]], [[5]]])("objectLevels rejects non-object level %j", (side) => {
    expectBookError(() => objectLevels(side, "asks", "hyperliquid", "px", "sz"), "hyperliquid", /asks\[0\] is not a \{ px, sz \} level/);
  });

  it("objectLevels passes missing px/sz through as undefined, which validateBook then rejects", () => {
    const levels = objectLevels([{ sz: "1" }], "bids", "hyperliquid", "px", "sz");
    expect(levels).toEqual([{ price: undefined, size: "1" }]);
    expectBookError(() => validateBook(levels, [], "hyperliquid"), "hyperliquid", /bids\[0\] has an invalid price/);
    const noSize = objectLevels([{ px: "1" }], "bids", "hyperliquid", "px", "sz");
    expectBookError(() => validateBook(noSize, [], "hyperliquid"), "hyperliquid", /bids\[0\] has an invalid size/);
  });
});

// ---------------------------------------------------------------------------
describe("validateBook (pure)", () => {
  it.each([
    ["negative price", [["-1", "1"]], /invalid price/],
    ["zero price string", [["0", "1"]], /invalid price/],
    ["zero price number", [[0, 1]], /invalid price/],
    ["negative-zero price number", [[-0, 1]], /invalid price/],
    ["NaN price number", [[NaN, 1]], /invalid price/],
    ["Infinity price number", [[Infinity, 1]], /invalid price/],
    ["NaN price string", [["NaN", "1"]], /invalid price/],
    ["Infinity price string", [["Infinity", "1"]], /invalid price/],
    ["whitespace price", [["   ", "1"]], /invalid price/],
    ["empty price", [["", "1"]], /invalid price/],
    ["exponent price string", [["1e400", "1"]], /invalid price/],
    ["400-digit price string", [["9".repeat(400), "1"]], /invalid price/],
    ["null price", [[null, "1"]], /invalid price/],
    ["boolean price", [[true, "1"]], /invalid price/],
    ["negative size", [["100", "-1"]], /invalid size/],
    ["negative size number", [[100, -0.5]], /invalid size/],
    ["NaN size number", [[100, NaN]], /invalid size/],
    ["Infinity size number", [[100, Infinity]], /invalid size/],
    ["NaN size string", [["100", "NaN"]], /invalid size/],
    ["whitespace size", [["100", " "]], /invalid size/],
    ["signed size", [["100", "+1"]], /invalid size/],
    ["null size", [["100", null]], /invalid size/],
  ])("rejects %s", (_label, levels, detail) => {
    expectBookError(() => validateBook(raw(levels as Array<[unknown, unknown]>), [], "bybit"), "bybit", detail);
    // the same rule applies on the ask side
    expectBookError(() => validateBook([], raw(levels as Array<[unknown, unknown]>), "bybit"), "bybit", detail);
  });

  it("price x size overflow (1e200 x 1e200 as JSON numbers) is rejected, not reported as Infinity", () => {
    expectBookError(() => validateBook(raw([[1e200, 1e200]]), [], "binance"), "binance", /notional .* not a finite number/);
  });

  it("duplicate prices are rejected, including different spellings of the same number and zero-size duplicates", () => {
    expectBookError(() => validateBook(raw([["100", "1"], ["100", "2"]]), [], "binance"), "binance", /more than once/);
    expectBookError(() => validateBook(raw([["100", "1"], ["100.0", "2"]]), [], "binance"), "binance", /more than once/);
    expectBookError(() => validateBook(raw([["100", "1"], [100, "2"]]), [], "binance"), "binance", /more than once/);
    expectBookError(() => validateBook([], raw([["101", "0"], ["101", "3"]]), "binance"), "binance", /asks lists price 101 more than once/);
    expectBookError(() => validateBook(raw([["100", "1"], ["99", "1"], ["100.00", "0"]]), [], "binance"), "binance", /more than once/);
  });

  it("the same price on the bid and the ask side is not a duplicate (it is a locked book)", () => {
    const b = validateBook(raw([["100", "1"]]), raw([["100", "2"]]), "binance");
    expect(b.bids).toEqual([[100, 1]]);
    expect(b.asks).toEqual([[100, 2]]);
  });

  it("zero-size levels are dropped and counted per side; nothing else changes", () => {
    const b = validateBook(
      raw([["100", "0"], ["99", "2"], ["98", "0.0"], ["97", "1"]]),
      raw([["101", "0"], ["102", "5"]]),
      "bybit",
    );
    expect(b.bids).toEqual([[99, 2], [97, 1]]);
    expect(b.asks).toEqual([[102, 5]]);
    expect(b.diagnostics.zeroSizeLevelsRemoved).toEqual({ bids: 2, asks: 1 });
    expect(b.diagnostics.reordered).toEqual({ bids: false, asks: false });
  });

  it("negative zero size (JSON number) is treated as a zero-size level, not an error", () => {
    const b = validateBook(raw([[100, -0], [99, 1]]), [], "binance");
    expect(b.bids).toEqual([[99, 1]]);
    expect(b.diagnostics.zeroSizeLevelsRemoved.bids).toBe(1);
  });

  it("unsorted sides are re-sorted (bids desc, asks asc) and flagged", () => {
    const b = validateBook(
      raw([["98", "1"], ["100", "2"], ["99", "3"]]),
      raw([["103", "1"], ["101", "2"], ["102", "3"]]),
      "binance",
    );
    expect(b.bids.map((l) => l[0])).toEqual([100, 99, 98]);
    expect(b.asks.map((l) => l[0])).toEqual([101, 102, 103]);
    expect(b.diagnostics.reordered).toEqual({ bids: true, asks: true });
  });

  it("sorted input is not flagged as reordered", () => {
    const b = validateBook(raw([["100", "1"], ["99", "1"]]), raw([["101", "1"], ["102", "1"]]), "binance");
    expect(b.diagnostics.reordered).toEqual({ bids: false, asks: false });
  });

  it("does not mutate the raw input arrays", () => {
    const bids = raw([["98", "1"], ["100", "2"]]);
    const snapshot = JSON.parse(JSON.stringify(bids));
    validateBook(bids, [], "binance");
    expect(bids).toEqual(snapshot);
  });

  it("extremely small prices, 1e15 quantities and number/string mixes are accepted exactly", () => {
    const b = validateBook(
      raw([["0.00000002", "1000000000000000"], [0.00000001, 1e15]]),
      raw([["0.00000003", 1e15]]),
      "binance",
    );
    expect(b.bids).toEqual([[2e-8, 1e15], [1e-8, 1e15]]);
    expect(b.asks).toEqual([[3e-8, 1e15]]);
  });

  it("1000 shuffled levels per side are validated, de-duplicated by rule and sorted", () => {
    const bids: Array<[string, string]> = Array.from({ length: 1000 }, (_, i) => [String(10000 - i), "1"]);
    const asks: Array<[string, string]> = Array.from({ length: 1000 }, (_, i) => [String(10001 + i), "2"]);
    // deterministic shuffle
    const shuffled = [...bids].sort((a, b) => ((Number(a[0]) * 7919) % 1000) - ((Number(b[0]) * 7919) % 1000));
    const b = validateBook(raw(shuffled), raw(asks), "binance");
    expect(b.bids).toHaveLength(1000);
    expect(b.bids[0]).toEqual([10000, 1]);
    expect(b.bids[999]).toEqual([9001, 1]);
    expect(b.asks[0]).toEqual([10001, 2]);
    expect(b.diagnostics.reordered).toEqual({ bids: true, asks: false });
  });
});

// ---------------------------------------------------------------------------
describe("validation through every adapter (get_orderbook)", () => {
  async function expectToolBookError(venue: Venue, bids: unknown, asks: unknown, detail?: RegExp) {
    installFetch(routeBook(fixedBook(bids, asks)));
    const { isError, data } = await orderbook(venue);
    expect(isError).toBe(true);
    expect(data.error.type).toBe("upstream_error");
    expect(data.error.message.startsWith(`${venue} returned an invalid order book: `)).toBe(true);
    if (detail) expect(data.error.message).toMatch(detail);
    expect(JSON.stringify(data)).not.toMatch(/bestBid|depthImbalance/);
  }

  const good: Array<[string, string]> = [["100", "1"]];
  const goodAsk: Array<[string, string]> = [["101", "1"]];

  describe.each(VENUES)("%s", (venue) => {
    it("negative price", () => expectToolBookError(venue, [["-100", "1"]], goodAsk, /invalid price/));
    it("zero price", () => expectToolBookError(venue, good, [["0", "1"]], /invalid price/));
    it("negative quantity", () => expectToolBookError(venue, good, [["101", "-5"]], /invalid size/));
    it("whitespace-only numeric strings", () => expectToolBookError(venue, [["   ", "1"]], goodAsk, /invalid price/));
    it("padded numeric string", () => expectToolBookError(venue, [[" 100 ", "1"]], goodAsk, /invalid price/));
    it("NaN string", () => expectToolBookError(venue, good, [["101", "NaN"]], /invalid size/));
    it("Infinity string", () => expectToolBookError(venue, [["Infinity", "1"]], goodAsk, /invalid price/));
    it("exponent string 1e400", () => expectToolBookError(venue, [["1e400", "1"]], goodAsk, /invalid price/));
    it("400-digit decimal string overflows", () => expectToolBookError(venue, [["9".repeat(400), "1"]], goodAsk, /invalid price/));
    it("price x size overflow with JSON numbers", () => expectToolBookError(venue, [[1e200, 1e200]], goodAsk, /notional/));
    it("duplicate price levels (100 vs 100.0)", () => expectToolBookError(venue, [["100", "1"], ["100.0", "2"]], goodAsk, /more than once/));
    it("zero-size duplicate", () => expectToolBookError(venue, [["100", "1"], ["99", "1"], ["100", "0"]], goodAsk, /more than once/));
    it("the spec regression: bid [100, 10], ask [101, -5] is an upstream_error (legacy depthImbalance was +3)", () =>
      expectToolBookError(venue, [["100", "10"]], [["101", "-5"]], /asks\[0\] has an invalid size/));

    it("non-array side -> unexpected order book payload", async () => {
      installFetch(routeBook(fixedBook({ price: "100" }, goodAsk)));
      const { isError, data } = await orderbook(venue);
      expect(isError).toBe(true);
      expect(data.error.type).toBe("upstream_error");
      expect(data.error.message).toMatch(new RegExp(`^${venue} returned an unexpected (order book|l2Book) payload$`));
    });
  });

  describe.each(["binance", "bybit"] as const)("%s tuple shape", (venue) => {
    it.each([
      ["length 1", [["100"]]],
      ["length 3", [["100", "1", "2"]]],
      ["non-array level", ["100"]],
      ["null level", [null]],
      ["object level", [{ px: "100", sz: "1" }]],
    ])("%s is rejected", async (_label, bids) => {
      await expectToolBookError(venue, bids, goodAsk, /bids\[0\] is not a \[price, size\] pair/);
    });
  });

  describe("hyperliquid object shape", () => {
    it.each([
      ["array level", [["100", "1", "x"]]],
      ["null level", [null]],
      ["string level", ["100"]],
    ])("%s is rejected", async (_label, bids) => {
      await expectToolBookError("hyperliquid", bids, goodAsk, /bids\[0\] is not a \{ px, sz \} level/);
    });
    it("missing px", () => expectToolBookError("hyperliquid", [{ sz: "1", n: 1 }], goodAsk, /bids\[0\] has an invalid price/));
    it("missing sz", () => expectToolBookError("hyperliquid", [{ px: "100", n: 1 }], goodAsk, /bids\[0\] has an invalid size/));
    it("levels array with 3 entries is an unexpected payload", async () => {
      installFetch(routeBook(() => rawText(JSON.stringify({ coin: "BTC", time: 1797340000000, levels: [[], [], []] }))));
      const { isError, data } = await orderbook("hyperliquid");
      expect(isError).toBe(true);
      expect(data.error.message).toMatch(/hyperliquid returned an unexpected l2Book payload/);
    });
  });

  it("negative zero sizes in raw JSON are dropped as zero-size levels on every venue", async () => {
    for (const venue of VENUES) {
      resetState();
      const body = JSON.stringify(bookBody(venue, [[100, 7], [99, 1]], [[101, 1]])).replace("[100,7]", "[100,-0]").replace('"px":100,"sz":7', '"px":100,"sz":-0');
      expect(body).toContain("-0");
      installFetch(routeBook(() => rawText(body)));
      const { isError, data } = await orderbook(venue);
      expect(isError, venue).toBe(false);
      expect(data.bestBid).toBe(99);
      expect(data.integrity.warnings.map((w: any) => w.code)).toContain("zero_size_levels_removed");
      vi.unstubAllGlobals();
    }
  });

  it("no malformed book is ever partially served (every venue, every rule, error result has no book fields)", async () => {
    const cases: unknown[][] = [
      [[["100", "-0.0001"]], [["101", "1"]]],
      [[["100", "1"]], [["1e2", "1"]]],
      [[["100", "1"], ["100.000", "1"]], [["101", "1"]]],
    ];
    for (const venue of VENUES) {
      for (const [bids, asks] of cases) {
        resetState();
        installFetch(routeBook(fixedBook(bids, asks)));
        const r = await orderbook(venue);
        expect(r.isError).toBe(true);
        expect(Object.keys(r.data)).toEqual(["error"]);
        vi.unstubAllGlobals();
      }
    }
  });
});
