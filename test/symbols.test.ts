import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MarketError } from "../src/errors.js";
import { setHttpConfig } from "../src/http.js";
import { kiloAlias, normalizeSymbol, resolveHyperliquidCoin, usdtSymbol } from "../src/symbols.js";
import { installFetch, makeMarket, resetState, routeMarket, row, run } from "./helpers.js";

const HL_UNIVERSE = ["BTC", "ETH", "kPEPE", "KAS", "kSHIB", "SOL"];

describe("normalizeSymbol", () => {
  it.each(["BTC", "btc", "BTCUSDT", "BTC-USDT", "BTC/USDT", "BTC_USDT", "BTC/USDT:USDT", "BTC-PERP", " BTC ", "btcusdt", "BTC-USD", "BTC-USDC", "BTCPERP"])(
    "%s -> BTC",
    (input) => {
      expect(normalizeSymbol(input)).toBe("BTC");
    },
  );

  it.each(["kPEPE", "1000PEPE", "1000PEPEUSDT", "kPEPEUSDT", "kPEPE-USDT", "1000PEPE/USDT:USDT"])("%s -> 1000PEPE", (input) => {
    expect(normalizeSymbol(input)).toBe("1000PEPE");
  });

  it("does not strip un-separated USD (documented)", () => {
    expect(normalizeSymbol("BTCUSD")).toBe("BTCUSD");
  });

  it("KPEPE (uppercase K) is not treated as kilo notation", () => {
    expect(normalizeSymbol("KPEPE")).toBe("KPEPE");
    expect(normalizeSymbol("KAS")).toBe("KAS");
  });

  it("maps to the exchange symbols", () => {
    expect(usdtSymbol(normalizeSymbol("btc/usdt"))).toBe("BTCUSDT");
    expect(usdtSymbol(normalizeSymbol("kPEPE"))).toBe("1000PEPEUSDT");
    expect(resolveHyperliquidCoin(normalizeSymbol("BTC-PERP"), HL_UNIVERSE)).toBe("BTC");
    expect(resolveHyperliquidCoin(normalizeSymbol("1000PEPEUSDT"), HL_UNIVERSE)).toBe("kPEPE");
  });

  const bad: Array<[string, unknown]> = [
    ["empty", ""],
    ["whitespace only", "   "],
    ["too long (25)", "A".repeat(25)],
    ["space inside", "BTC USDT"],
    ["semicolon", "BTC;DROP"],
    ["path traversal", "../etc"],
    ["unicode", "BTC€"],
    ["unicode letters", "ビットコイン"],
    ["url-ish", "http://evil.com/x"],
    ["query-ish", "BTC?x=1"],
    ["percent", "BTC%20"],
    ["bad quote suffix EUR", "BTC-EUR"],
    ["bad quote suffix BTC", "ETH/BTC"],
    ["three suffixes", "BTC-USDT-PERP-SWAP"],
    ["trailing separator", "BTC-"],
    ["leading separator", "-BTC"],
    ["base too long after kilo", "kABCDEFGHIJKLMNO"],
  ];
  it.each(bad)("rejects %s", (_label, input) => {
    let err: unknown;
    try {
      normalizeSymbol(input as string);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MarketError);
    expect((err as MarketError).type).toBe("invalid_input");
  });

  it("rejects non-strings with invalid_input (not a TypeError)", () => {
    for (const v of [123, null, undefined, {}, ["BTC"]]) {
      expect(() => normalizeSymbol(v as never)).toThrow(MarketError);
    }
  });

  it("accepts exactly 24 characters, rejects 25", () => {
    expect("ABCDEFGHIJKLMN/USDT:USDT").toHaveLength(24);
    expect(normalizeSymbol("ABCDEFGHIJKLMN/USDT:USDT")).toBe("ABCDEFGHIJKLMN");
    expect(() => normalizeSymbol("ABCDEFGHIJKLMNO/USDT:USDT")).toThrow(MarketError);
    expect(normalizeSymbol("ABCDEFGHIJKLMNOP-USDT")).toBe("ABCDEFGHIJKLMNOP"); // base 16 ok
    expect(() => normalizeSymbol("ABCDEFGHIJKLMNOPQ")).toThrow(MarketError); // base 17 > 16
  });
});

describe("resolveHyperliquidCoin", () => {
  it("exact match", () => {
    expect(resolveHyperliquidCoin("BTC", HL_UNIVERSE)).toBe("BTC");
    expect(resolveHyperliquidCoin("KAS", HL_UNIVERSE)).toBe("KAS");
  });
  it("1000X -> kX and X -> kX", () => {
    expect(resolveHyperliquidCoin("1000PEPE", HL_UNIVERSE)).toBe("kPEPE");
    expect(resolveHyperliquidCoin("PEPE", HL_UNIVERSE)).toBe("kPEPE");
    expect(resolveHyperliquidCoin("SHIB", HL_UNIVERSE)).toBe("kSHIB");
  });
  it("kilo names are never matched case-insensitively", () => {
    expect(resolveHyperliquidCoin("KPEPE", HL_UNIVERSE)).toBeUndefined();
    expect(resolveHyperliquidCoin("KSHIB", HL_UNIVERSE)).toBeUndefined();
    // non-kilo names still match case-insensitively
    expect(resolveHyperliquidCoin("SOL", ["Sol"])).toBe("Sol");
  });
  it('"AS" never resolves to "KAS"', () => {
    expect(resolveHyperliquidCoin("AS", HL_UNIVERSE)).toBeUndefined();
    expect(resolveHyperliquidCoin("AS", ["KAS"])).toBeUndefined();
  });
  it("unknown -> undefined", () => {
    expect(resolveHyperliquidCoin("NOPE", HL_UNIVERSE)).toBeUndefined();
    expect(resolveHyperliquidCoin("1000NOPE", HL_UNIVERSE)).toBeUndefined();
  });
});

describe("kiloAlias", () => {
  it("prefixes 1000", () => {
    expect(kiloAlias("PEPE")).toBe("1000PEPE");
  });
  it("no alias for already-1000 bases", () => {
    expect(kiloAlias("1000PEPE")).toBeUndefined();
  });
  it("no alias when it would exceed the max base length", () => {
    expect(kiloAlias("ABCDEFGHIJKLM")).toBeUndefined(); // 13 + 4 = 17
    expect(kiloAlias("ABCDEFGHIJKL")).toBe("1000ABCDEFGHIJKL"); // 16
  });
});

describe("plain PEPE falls back to the 1000x contract end to end", () => {
  beforeEach(() => resetState());
  afterEach(() => vi.unstubAllGlobals());

  it("binance + bybit retry 1000PEPEUSDT after unknown PEPEUSDT; hyperliquid uses kPEPE; all carry a note", async () => {
    const { calls } = installFetch(routeMarket(makeMarket()));
    const { data, isError } = await run("get_ticker", { symbols: ["PEPE"] });
    expect(isError).toBe(false);
    expect(data.summary).toEqual({ ok: 3, failed: 0 });

    const bn = row(data, "binance");
    expect(bn.exchangeSymbol).toBe("1000PEPEUSDT");
    expect(bn.note).toMatch(/PEPE.*1000PEPEUSDT.*per 1000 PEPE/);
    const by = row(data, "bybit");
    expect(by.exchangeSymbol).toBe("1000PEPEUSDT");
    expect(by.note).toMatch(/per 1000 PEPE/);
    const hl = row(data, "hyperliquid");
    expect(hl.exchangeSymbol).toBe("kPEPE");
    expect(hl.note).toMatch(/"PEPE" is listed as kPEPE/);

    const bnSyms = calls.filter((c) => c.host === "fapi.binance.com").map((c) => c.params.get("symbol"));
    expect(bnSyms).toEqual(["PEPEUSDT", "1000PEPEUSDT"]);
    const bySyms = calls.filter((c) => c.host === "api.bybit.com").map((c) => c.params.get("symbol"));
    expect(bySyms).toEqual(["PEPEUSDT", "1000PEPEUSDT"]);
  });

  it("the learned alias is reused: second call goes straight to 1000PEPEUSDT and still has the note", async () => {
    setHttpConfigNoCache();
    const { calls } = installFetch(routeMarket(makeMarket()));
    await run("get_ticker", { symbols: ["PEPE"], exchanges: ["binance"] });
    calls.length = 0;
    const { data } = await run("get_ticker", { symbols: ["PEPE"], exchanges: ["binance"] });
    expect(calls.map((c) => c.params.get("symbol"))).toEqual(["1000PEPEUSDT"]);
    expect(row(data, "binance").note).toMatch(/per 1000 PEPE/);
  });

  it("kPEPE input queries 1000PEPEUSDT directly with no fallback note on binance", async () => {
    const { calls } = installFetch(routeMarket(makeMarket()));
    const { data } = await run("get_ticker", { symbols: ["kPEPE"] });
    expect(calls.filter((c) => c.host === "fapi.binance.com").map((c) => c.params.get("symbol"))).toEqual(["1000PEPEUSDT"]);
    expect(row(data, "binance").exchangeSymbol).toBe("1000PEPEUSDT");
    expect(row(data, "hyperliquid").exchangeSymbol).toBe("kPEPE");
    expect(row(data, "hyperliquid").note).toMatch(/per 1000 PEPE/);
  });

  it("unknown on both plain and 1000x reports the ORIGINAL unknown_symbol", async () => {
    installFetch(routeMarket(makeMarket()));
    const { data, isError } = await run("get_ticker", { symbols: ["NOPE"] });
    expect(isError).toBe(true);
    for (const ex of ["binance", "bybit", "hyperliquid"]) {
      expect(row(data, ex).error.type).toBe("unknown_symbol");
    }
    expect(row(data, "binance").error.message).toContain("NOPEUSDT");
    expect(row(data, "binance").error.message).not.toContain("1000NOPE");
  });

  it('"AS" on hyperliquid is unknown_symbol, never KAS', async () => {
    installFetch(routeMarket(makeMarket()));
    const { data } = await run("get_ticker", { symbols: ["AS"], exchanges: ["hyperliquid"] });
    expect(row(data, "hyperliquid").ok).toBe(false);
    expect(row(data, "hyperliquid").error.type).toBe("unknown_symbol");
  });

  it.each(["KPEPE", "kpepe", "Kpepe"])("%s is unknown_symbol on every exchange (k prefix is case-sensitive)", async (sym) => {
    const { calls } = installFetch(routeMarket(makeMarket()));
    const { data, isError } = await run("get_ticker", { symbols: [sym] });
    expect(isError).toBe(true);
    for (const ex of ["binance", "bybit", "hyperliquid"]) expect(row(data, ex).error.type).toBe("unknown_symbol");
    expect(calls.some((c) => c.body?.type === "l2Book")).toBe(false);
  });

  it("kPEPE / 1000PEPE / PEPE all still resolve to kPEPE on hyperliquid", async () => {
    installFetch(routeMarket(makeMarket()));
    for (const sym of ["kPEPE", "1000PEPE", "PEPE", "1000PEPEUSDT"]) {
      const { data } = await run("get_basis", { symbols: [sym], exchanges: ["hyperliquid"] });
      expect(row(data, "hyperliquid").exchangeSymbol, sym).toBe("kPEPE");
      expect(row(data, "hyperliquid").note, sym).toMatch(/per 1000 PEPE/);
    }
  });
});

function setHttpConfigNoCache() {
  setHttpConfig({ cacheTtlMs: 0 });
}
