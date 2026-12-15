import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callTool, tools } from "../src/tools.js";
import { installFetch, makeMarket, resetState, routeMarket, run } from "./helpers.js";

beforeEach(() => resetState());
afterEach(() => vi.unstubAllGlobals());

async function expectInvalid(name: string, args: unknown, msg?: RegExp) {
  const { fn } = installFetch(() => {
    throw new Error("network must not be touched on invalid input");
  });
  let res;
  try {
    res = await callTool(name, args);
  } catch (e) {
    throw new Error(`callTool threw: ${String(e)}`);
  }
  expect(res.isError).toBe(true);
  const data = JSON.parse(res.content[0]!.text);
  expect(data.error.type).toBe("invalid_input");
  if (msg) expect(data.error.message).toMatch(msg);
  expect(fn).not.toHaveBeenCalled();
}

describe("callTool validation never throws and returns invalid_input", () => {
  const multi = ["get_funding", "get_open_interest", "get_ticker", "get_basis", "compare_funding"];

  it.each(multi)("%s: missing symbols", (t) => expectInvalid(t, {}, /symbols/));
  it.each(multi)("%s: empty symbols array", (t) => expectInvalid(t, { symbols: [] }, /symbols/));
  it.each(multi)("%s: 21 symbols", (t) => expectInvalid(t, { symbols: Array.from({ length: 21 }, (_, i) => `C${i}`) }, /symbols/));
  it.each(multi)("%s: non-string symbol", (t) => expectInvalid(t, { symbols: ["BTC", 42] }, /symbols\.1/));
  it.each(multi)("%s: symbols not an array", (t) => expectInvalid(t, { symbols: "BTC" }));
  it.each(multi)("%s: unknown exchange", (t) => expectInvalid(t, { symbols: ["BTC"], exchanges: ["kraken"] }, /exchanges/));
  it.each(multi)("%s: empty exchanges array", (t) => expectInvalid(t, { symbols: ["BTC"], exchanges: [] }));
  it.each(multi)("%s: unknown extra key", (t) => expectInvalid(t, { symbols: ["BTC"], foo: 1 }, /foo|unrecognized/i));
  it.each(multi)("%s: injection-ish symbol", (t) => expectInvalid(t, { symbols: ["BTC;DROP"] }));
  it.each(multi)("%s: bad quote suffix (passes schema, rejected by normalizer)", (t) => expectInvalid(t, { symbols: ["BTC-EUR"] }, /EUR/));
  it.each(multi)("%s: empty-string symbol", (t) => expectInvalid(t, { symbols: [""] }));
  it.each(multi)("%s: whitespace symbol", (t) => expectInvalid(t, { symbols: ["   "] }));
  it.each(multi)("%s: 25-char symbol", (t) => expectInvalid(t, { symbols: ["A".repeat(25)] }));
  it.each(multi)("%s: null args", (t) => expectInvalid(t, null));
  it.each(multi)("%s: array args", (t) => expectInvalid(t, ["BTC"]));

  it("exactly 20 symbols is accepted", async () => {
    installFetch(routeMarket(makeMarket()));
    const res = await callTool("get_ticker", { symbols: Array.from({ length: 20 }, (_, i) => `C${i}`), exchanges: ["hyperliquid"] });
    const data = JSON.parse(res.content[0]!.text);
    expect(data.results).toHaveLength(20);
  });

  it("compare_funding: annualize must be boolean", () => expectInvalid("compare_funding", { symbols: ["BTC"], annualize: "yes" }));

  it.each([0, 51, 2.5, -1, "10", null, Number.NaN, Infinity])("get_orderbook depth %s", (depth) =>
    expectInvalid("get_orderbook", { symbol: "BTC", exchange: "binance", depth }, /depth/),
  );
  it("get_orderbook: missing exchange", () => expectInvalid("get_orderbook", { symbol: "BTC" }, /exchange/));
  it("get_orderbook: unknown exchange", () => expectInvalid("get_orderbook", { symbol: "BTC", exchange: "okx" }));
  it("get_orderbook: missing symbol", () => expectInvalid("get_orderbook", { exchange: "binance" }, /symbol/));
  it("get_orderbook: symbols (plural) is an unknown key", () => expectInvalid("get_orderbook", { symbols: ["BTC"], exchange: "binance" }));
  it("get_orderbook: path traversal symbol", () => expectInvalid("get_orderbook", { symbol: "../../x", exchange: "binance" }));
  it("get_orderbook: url-ish symbol", () => expectInvalid("get_orderbook", { symbol: "BTC&limit=5000", exchange: "binance" }));
  it("get_recent_liquidations: unknown key", () => expectInvalid("get_recent_liquidations", { symbols: ["BTC"] }));
  it("get_recent_liquidations: bad exchange", () => expectInvalid("get_recent_liquidations", { exchange: "ftx" }));
  it("unknown tool", () => expectInvalid("get_everything", {}, /unknown tool/));
  it("unknown tool with prototype-ish name", () => expectInvalid("__proto__", {}, /unknown tool/));
  it("unknown tool: constructor", () => expectInvalid("constructor", {}, /unknown tool/));

  it("get_orderbook depth defaults to 10", async () => {
    installFetch(routeMarket(makeMarket()));
    const { data } = await run("get_orderbook", { symbol: "BTC", exchange: "bybit" });
    expect(data.depthRequested).toBe(10);
    expect(data.levelsReturned).toEqual({ bids: 10, asks: 10 });
  });

  it("registry has exactly the 7 documented tools", () => {
    expect(tools.map((t) => t.name).sort()).toEqual(
      ["compare_funding", "get_basis", "get_funding", "get_open_interest", "get_orderbook", "get_recent_liquidations", "get_ticker"].sort(),
    );
  });
});

describe("de-duplication of inputs", () => {
  it("equivalent symbols and duplicate exchanges collapse to one row", async () => {
    const { calls } = installFetch(routeMarket(makeMarket()));
    const { data } = await run("get_ticker", { symbols: ["BTC", "btc", "BTCUSDT", "BTC/USDT:USDT"], exchanges: ["binance", "binance"] });
    expect(data.results).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  it("compare_funding de-dups symbols too", async () => {
    installFetch(routeMarket(makeMarket()));
    const { data } = await run("compare_funding", { symbols: ["ETH", "eth-usdt"] });
    expect(data.comparisons).toHaveLength(1);
  });

  it("exchanges list with duplicates beyond 3 entries (e.g. 4) - is it accepted after de-dup?", async () => {
    installFetch(routeMarket(makeMarket()));
    const res = await callTool("get_ticker", { symbols: ["BTC"], exchanges: ["binance", "binance", "bybit", "bybit"] });
    const data = JSON.parse(res.content[0]!.text);
    // Documented behaviour: duplicates are de-duplicated. Observed: max(3) is checked before de-dup.
    expect(data.error?.type ?? "ok").toBe("invalid_input");
  });
});
