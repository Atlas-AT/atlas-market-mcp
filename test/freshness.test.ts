/**
 * Snapshot freshness and HTTP provenance: exchange timestamps, staleness,
 * future/invalid timestamps, order-book cache (off by default), coalescing,
 * and failure after a cached success. Clock is always pinned; mocked fetch only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearCache, requestJsonWithMeta, setHttpConfig } from "../src/http.js";
import {
  DEFAULT_STALE_AFTER_MS,
  MAX_FUTURE_SKEW_MS,
  assessFreshness,
  firstExchangeTime,
  parseExchangeTimestamp,
} from "../src/orderbook/freshness.js";
import { installFetch, json, makeMarket, resetState, routeMarket, run } from "./helpers.js";
import { FIXTURE_TS, NOW, VENUES, bookBody, fixedBook, isBookCall, orderbook, pinClock, routeBook, type Venue } from "./obhelpers.js";

beforeEach(() => {
  resetState();
  pinClock();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const BIDS = [["100", "1"]];
const ASKS = [["101", "1"]];

// ---------------------------------------------------------------------------
describe("parseExchangeTimestamp / firstExchangeTime (pure)", () => {
  it("constants", () => {
    expect(DEFAULT_STALE_AFTER_MS).toBe(5000);
    expect(MAX_FUTURE_SKEW_MS).toBe(1000);
  });

  it.each([
    [1797340000000, 1797340000000],
    ["1797340000000", 1797340000000],
    [1_000_000_000_000, 1_000_000_000_000],
    [4_102_444_800_000, 4_102_444_800_000],
  ])("ok: %j", (input, value) => {
    expect(parseExchangeTimestamp(input)).toEqual({ value, state: "ok" });
  });

  it.each([undefined, null, ""])("missing: %j", (input) => {
    expect(parseExchangeTimestamp(input)).toEqual({ value: null, state: "missing" });
  });

  it.each([
    1797340000, // seconds
    1797340000000000, // microseconds
    -1797340000000,
    999_999_999_999,
    4_102_444_800_001,
    1797340000000.5,
    NaN,
    Infinity,
    "abc",
    "1797340000000.0",
    " 1797340000000",
    "-1797340000000",
    "1.79734e12",
    true,
    {},
  ])("invalid: %j", (input) => {
    expect(parseExchangeTimestamp(input)).toEqual({ value: null, state: "invalid" });
  });

  it("firstExchangeTime picks the first ok; invalid beats missing", () => {
    const ok = parseExchangeTimestamp(1797340000000);
    const bad = parseExchangeTimestamp("abc");
    const none = parseExchangeTimestamp(undefined);
    expect(firstExchangeTime(bad, ok)).toBe(ok);
    expect(firstExchangeTime(none, bad)).toEqual({ value: null, state: "invalid" });
    expect(firstExchangeTime(none, none)).toEqual({ value: null, state: "missing" });
  });
});

describe("assessFreshness (pure)", () => {
  const base = { fetchedAtMs: NOW, servedAtMs: NOW, cacheHit: false, requestCoalesced: false };
  const at = (ts: unknown) => parseExchangeTimestamp(ts);

  it("fresh", () => {
    const f = assessFreshness({ ...base, exchangeTime: at(NOW - 500), matchingEngineTime: NOW - 600 });
    expect(f).toEqual({
      exchangeTimestamp: NOW - 500,
      matchingEngineTimestamp: NOW - 600,
      fetchedAt: new Date(NOW).toISOString(),
      servedAt: new Date(NOW).toISOString(),
      snapshotAgeMs: 500,
      retrievalAgeMs: 0,
      cacheHit: false,
      requestCoalesced: false,
      status: "fresh",
      statusReason: null,
      staleAfterMs: 5000,
    });
  });

  it("boundary: exactly staleAfterMs old is fresh, 1 ms more is stale", () => {
    expect(assessFreshness({ ...base, exchangeTime: at(NOW - 5000) }).status).toBe("fresh");
    const f = assessFreshness({ ...base, exchangeTime: at(NOW - 5001) });
    expect(f).toMatchObject({ status: "stale", statusReason: "snapshot_age_exceeds_threshold", snapshotAgeMs: 5001 });
  });

  it("custom threshold", () => {
    expect(assessFreshness({ ...base, exchangeTime: at(NOW - 150), staleAfterMs: 100 }).status).toBe("stale");
  });

  it("missing -> unknown, age null, local time never substituted", () => {
    const f = assessFreshness({ ...base, exchangeTime: at(undefined) });
    expect(f).toMatchObject({ exchangeTimestamp: null, snapshotAgeMs: null, status: "unknown", statusReason: "missing_exchange_timestamp" });
  });

  it("invalid -> unknown / invalid_exchange_timestamp", () => {
    const f = assessFreshness({ ...base, exchangeTime: at(1797340000) });
    expect(f).toMatchObject({ exchangeTimestamp: null, snapshotAgeMs: null, status: "unknown", statusReason: "invalid_exchange_timestamp" });
  });

  it("future within 1000 ms is accepted with a small negative age; beyond is unknown", () => {
    expect(assessFreshness({ ...base, exchangeTime: at(NOW + 1000) })).toMatchObject({ status: "fresh", snapshotAgeMs: -1000 });
    expect(assessFreshness({ ...base, exchangeTime: at(NOW + 1) })).toMatchObject({ status: "fresh", snapshotAgeMs: -1 });
    expect(assessFreshness({ ...base, exchangeTime: at(NOW + 1001) })).toMatchObject({
      status: "unknown",
      statusReason: "future_exchange_timestamp",
      snapshotAgeMs: null,
      exchangeTimestamp: NOW + 1001,
    });
  });

  it("retrieval age alone can prove staleness (cache), even with a fresh-looking exchange time", () => {
    const f = assessFreshness({
      exchangeTime: at(NOW + 900),
      fetchedAtMs: NOW,
      servedAtMs: NOW + 5500,
      cacheHit: true,
      requestCoalesced: false,
    });
    expect(f).toMatchObject({ snapshotAgeMs: 4600, retrievalAgeMs: 5500, status: "stale", statusReason: "retrieval_age_exceeds_threshold" });
    const g = assessFreshness({ exchangeTime: at(undefined), fetchedAtMs: NOW, servedAtMs: NOW + 6000, cacheHit: true, requestCoalesced: false });
    expect(g).toMatchObject({ status: "stale", statusReason: "retrieval_age_exceeds_threshold", snapshotAgeMs: null });
  });

  it("snapshot staleness reason wins over retrieval staleness", () => {
    const f = assessFreshness({ exchangeTime: at(NOW - 10_000), fetchedAtMs: NOW - 9000, servedAtMs: NOW, cacheHit: true, requestCoalesced: false });
    expect(f.statusReason).toBe("snapshot_age_exceeds_threshold");
  });
});

// ---------------------------------------------------------------------------
describe("freshness through get_orderbook", () => {
  const venueStamps = (venue: Venue, ts: unknown): Record<string, unknown> =>
    venue === "binance" ? { E: ts, T: ts } : venue === "bybit" ? { ts, cts: ts } : { time: ts };

  async function fresh(venue: Venue, stamps: Record<string, unknown>, now = NOW) {
    vi.setSystemTime(now);
    installFetch(routeBook(fixedBook(BIDS, ASKS, stamps)));
    const r = await orderbook(venue);
    expect(r.isError, JSON.stringify(r.data)).toBe(false);
    return r.data;
  }

  describe.each(VENUES)("%s", (venue) => {
    it("fresh: age measured from the exchange timestamp; asOf === servedAt", async () => {
      const d = await fresh(venue, venueStamps(venue, FIXTURE_TS));
      expect(d.freshness).toMatchObject({
        exchangeTimestamp: FIXTURE_TS,
        snapshotAgeMs: 500,
        retrievalAgeMs: 0,
        status: "fresh",
        statusReason: null,
        staleAfterMs: 5000,
        cacheHit: false,
        requestCoalesced: false,
        fetchedAt: new Date(NOW).toISOString(),
        servedAt: new Date(NOW).toISOString(),
      });
      expect(d.asOf).toBe(d.freshness.servedAt);
      expect(d.timestamp).toBe(FIXTURE_TS);
    });

    it("stale", async () => {
      const d = await fresh(venue, venueStamps(venue, NOW - 5001));
      expect(d.freshness).toMatchObject({ status: "stale", statusReason: "snapshot_age_exceeds_threshold", snapshotAgeMs: 5001 });
      // staleness does not change integrity
      expect(d.integrity.status).toBe("valid");
    });

    it("stale threshold follows orderbookStaleMs", async () => {
      setHttpConfig({ orderbookStaleMs: 200 });
      const d = await fresh(venue, venueStamps(venue, NOW - 300));
      expect(d.freshness).toMatchObject({ status: "stale", staleAfterMs: 200 });
    });

    it("missing timestamp -> unknown, legacy timestamp null", async () => {
      const d = await fresh(venue, venueStamps(venue, undefined));
      expect(d.freshness).toMatchObject({
        exchangeTimestamp: null,
        matchingEngineTimestamp: null,
        snapshotAgeMs: null,
        status: "unknown",
        statusReason: "missing_exchange_timestamp",
      });
      expect(d.timestamp).toBeNull();
    });

    it.each([1797340000, -1, "abc", 1797340000000.5, "1.7e12", 99999999999999])(
      "invalid timestamp %j -> unknown / invalid_exchange_timestamp, legacy timestamp null",
      async (ts) => {
        const d = await fresh(venue, venueStamps(venue, ts));
        expect(d.freshness).toMatchObject({ exchangeTimestamp: null, snapshotAgeMs: null, status: "unknown", statusReason: "invalid_exchange_timestamp" });
        expect(d.timestamp).toBeNull();
      },
    );

    it("digit-string timestamp is accepted", async () => {
      const d = await fresh(venue, venueStamps(venue, String(FIXTURE_TS)));
      expect(d.freshness.exchangeTimestamp).toBe(FIXTURE_TS);
      expect(d.timestamp).toBe(FIXTURE_TS);
    });

    it("future by <= 1000 ms: accepted with a small negative age", async () => {
      const d = await fresh(venue, venueStamps(venue, FIXTURE_TS), FIXTURE_TS - 800);
      expect(d.freshness).toMatchObject({ status: "fresh", snapshotAgeMs: -800, exchangeTimestamp: FIXTURE_TS });
      const e = await fresh(venue, venueStamps(venue, FIXTURE_TS), FIXTURE_TS - 1000);
      expect(e.freshness).toMatchObject({ status: "fresh", snapshotAgeMs: -1000 });
    });

    it("future by > 1000 ms: unknown / future_exchange_timestamp, age null", async () => {
      const d = await fresh(venue, venueStamps(venue, FIXTURE_TS), FIXTURE_TS - 1001);
      expect(d.freshness).toMatchObject({ status: "unknown", statusReason: "future_exchange_timestamp", snapshotAgeMs: null });
    });
  });

  it("binance: exchangeTimestamp = E (fallback T), matchingEngineTimestamp = T, legacy timestamp = T ?? E", async () => {
    let d = await fresh("binance", { E: FIXTURE_TS + 1, T: FIXTURE_TS });
    expect(d.freshness).toMatchObject({ exchangeTimestamp: FIXTURE_TS + 1, matchingEngineTimestamp: FIXTURE_TS, snapshotAgeMs: 499 });
    expect(d.timestamp).toBe(FIXTURE_TS);
    resetState();
    d = await fresh("binance", { E: undefined, T: FIXTURE_TS });
    expect(d.freshness).toMatchObject({ exchangeTimestamp: FIXTURE_TS, matchingEngineTimestamp: FIXTURE_TS, status: "fresh" });
    resetState();
    d = await fresh("binance", { E: FIXTURE_TS + 1, T: undefined });
    expect(d.freshness).toMatchObject({ exchangeTimestamp: FIXTURE_TS + 1, matchingEngineTimestamp: null });
    expect(d.timestamp).toBe(FIXTURE_TS + 1);
    resetState();
    d = await fresh("binance", { E: "abc", T: FIXTURE_TS });
    expect(d.freshness).toMatchObject({ exchangeTimestamp: FIXTURE_TS, status: "fresh" });
  });

  it("bybit: exchangeTimestamp = ts (fallback cts), matchingEngineTimestamp = cts, legacy timestamp = ts", async () => {
    let d = await fresh("bybit", { ts: FIXTURE_TS + 2, cts: FIXTURE_TS });
    expect(d.freshness).toMatchObject({ exchangeTimestamp: FIXTURE_TS + 2, matchingEngineTimestamp: FIXTURE_TS });
    expect(d.timestamp).toBe(FIXTURE_TS + 2);
    resetState();
    d = await fresh("bybit", { ts: undefined, cts: FIXTURE_TS });
    expect(d.freshness).toMatchObject({ exchangeTimestamp: FIXTURE_TS, matchingEngineTimestamp: FIXTURE_TS, status: "fresh" });
    expect(d.timestamp).toBeNull();
  });

  it("hyperliquid: matchingEngineTimestamp is always null", async () => {
    const d = await fresh("hyperliquid", { time: FIXTURE_TS });
    expect(d.freshness.matchingEngineTimestamp).toBeNull();
  });
});

// ---------------------------------------------------------------------------
describe("order-book caching and coalescing", () => {
  const bookFetches = (calls: { host: string; path: string; body: any }[]) => calls.filter((c) => isBookCall(c as any) !== null).length;

  it.each(VENUES)("%s: disabled by default: two sequential identical calls -> two upstream book fetches, cacheHit false", async (venue) => {
    const { calls } = installFetch(routeBook(fixedBook(BIDS, ASKS)));
    const a = await orderbook(venue);
    vi.setSystemTime(NOW + 10);
    const b = await orderbook(venue);
    expect(bookFetches(calls)).toBe(2);
    expect(a.data.freshness.cacheHit).toBe(false);
    expect(b.data.freshness.cacheHit).toBe(false);
    expect(b.data.freshness.fetchedAt).toBe(new Date(NOW + 10).toISOString());
  });

  it("other tools keep their 3 s cache: two sequential get_ticker calls -> one fetch", async () => {
    const { fn } = installFetch(routeMarket(makeMarket()));
    await run("get_ticker", { symbols: ["BTC"], exchanges: ["binance"] });
    await run("get_ticker", { symbols: ["BTC"], exchanges: ["binance"] });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it.each(VENUES)("%s: cache enabled: hit preserves the original fetchedAt, grows retrievalAgeMs, exactly one fetch", async (venue) => {
    setHttpConfig({ orderbookCacheTtlMs: 10_000 });
    const { calls } = installFetch(routeBook(fixedBook(BIDS, ASKS)));
    const a = await orderbook(venue);
    vi.setSystemTime(NOW + 1200);
    const b = await orderbook(venue);
    expect(bookFetches(calls)).toBe(1);
    expect(a.data.freshness).toMatchObject({ cacheHit: false, retrievalAgeMs: 0, snapshotAgeMs: 500 });
    expect(b.data.freshness).toMatchObject({
      cacheHit: true,
      requestCoalesced: false,
      fetchedAt: a.data.freshness.fetchedAt,
      retrievalAgeMs: 1200,
      snapshotAgeMs: 1700,
      status: "fresh",
    });
    expect(b.data.asOf).toBe(new Date(NOW + 1200).toISOString());
    expect(b.data.asOf).not.toBe(b.data.freshness.fetchedAt);
  });

  it("cache enabled: a cached response older than the stale threshold is reported stale", async () => {
    setHttpConfig({ orderbookCacheTtlMs: 60_000 });
    const { calls } = installFetch(routeBook((c) => json(bookBody(isBookCall(c)!, BIDS, ASKS, { E: undefined, T: undefined }))));
    await orderbook("binance");
    vi.setSystemTime(NOW + 6000);
    const b = await orderbook("binance");
    expect(bookFetches(calls)).toBe(1);
    expect(b.data.freshness).toMatchObject({ cacheHit: true, retrievalAgeMs: 6000, status: "stale", statusReason: "retrieval_age_exceeds_threshold" });
  });

  it("cache enabled: a cached raw body is never mutated between calls (unsorted payload, different depth)", async () => {
    setHttpConfig({ orderbookCacheTtlMs: 10_000 });
    const bids = [["98", "1"], ["100", "0"], ["99", "2"], ["100.5", "3"]];
    const asks = [["103", "1"], ["101", "1"], ["102", "0"]];
    const { calls } = installFetch(routeBook(fixedBook(bids, asks)));
    const a = await orderbook("binance", { depth: 5 });
    const b = await orderbook("binance", { depth: 3 }); // same limit=5 URL -> cache hit
    expect(bookFetches(calls)).toBe(1);
    expect(b.data.freshness.cacheHit).toBe(true);
    for (const d of [a.data, b.data]) {
      expect(d.integrity.warnings.map((w: any) => w.code).sort()).toEqual(["levels_reordered", "zero_size_levels_removed"]);
      expect(d.bids[0]).toEqual({ price: 100.5, size: 3 });
    }
    expect(a.data.bids.map((x: any) => x.price)).toEqual([100.5, 99, 98]);
    expect(b.data.bids.map((x: any) => x.price)).toEqual([100.5, 99, 98]);
    const c = await orderbook("binance", { depth: 1 });
    expect(c.data.bids).toEqual([{ price: 100.5, size: 3 }]);
    expect(c.data.bidDepth).toBe(3);
  });

  it.each(VENUES)("%s: concurrent identical calls -> one book fetch, exactly one non-coalesced response, same fetchedAt", async (venue) => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { calls } = installFetch(
      routeBook(async (c) => {
        await gate;
        return json(bookBody(isBookCall(c)!, BIDS, ASKS));
      }),
    );
    const pending = [orderbook(venue), orderbook(venue), orderbook(venue), orderbook(venue)];
    await new Promise((r) => setTimeout(r, 20));
    vi.setSystemTime(NOW + 40);
    release();
    const results = await Promise.all(pending);
    expect(bookFetches(calls)).toBe(1);
    for (const r of results) expect(r.isError).toBe(false);
    const coalesced = results.map((r) => r.data.freshness.requestCoalesced);
    expect(coalesced.filter((x) => x === false)).toHaveLength(1);
    expect(coalesced.filter((x) => x === true)).toHaveLength(3);
    const fetchedAt = new Set(results.map((r) => r.data.freshness.fetchedAt));
    expect(fetchedAt.size).toBe(1);
    for (const r of results) expect(r.data.freshness.cacheHit).toBe(false);
  });

  it("concurrent calls with different depths share nothing they should not (different Bybit limits -> two fetches)", async () => {
    const { calls } = installFetch(routeBook(fixedBook(BIDS, ASKS)));
    await Promise.all([orderbook("bybit", { depth: 5 }), orderbook("bybit", { depth: 6 })]);
    expect(bookFetches(calls)).toBe(2);
  });

  it.each(VENUES)("%s: upstream failure after TTL expiry returns an error, never the old book", async (venue) => {
    setHttpConfig({ orderbookCacheTtlMs: 2000 });
    let failing = false;
    const { calls } = installFetch(
      routeBook((c) => (failing ? new Response(JSON.stringify({ msg: "boom" }), { status: 500 }) : json(bookBody(isBookCall(c)!, BIDS, ASKS)))),
    );
    const a = await orderbook(venue);
    expect(a.isError).toBe(false);
    failing = true;
    // inside the TTL: served from cache and marked as such
    vi.setSystemTime(NOW + 1000);
    const hit = await orderbook(venue);
    expect(hit.isError).toBe(false);
    expect(hit.data.freshness.cacheHit).toBe(true);
    expect(hit.data.freshness.fetchedAt).toBe(a.data.freshness.fetchedAt);
    // after the TTL: a fresh fetch is attempted and its failure is reported
    vi.setSystemTime(NOW + 2500);
    const b = await orderbook(venue);
    expect(b.isError).toBe(true);
    expect(b.data.error.type).toBe("upstream_error");
    expect(b.data.bestBid).toBeUndefined();
    expect(bookFetches(calls)).toBe(2);
    // and the failure is not cached either
    failing = false;
    const c = await orderbook(venue);
    expect(c.isError).toBe(false);
    expect(c.data.freshness.cacheHit).toBe(false);
  });

  it("with the default (cache disabled) an upstream failure right after a success is an error", async () => {
    let failing = false;
    installFetch(routeBook((c) => (failing ? new Response("bad", { status: 502 }) : json(bookBody(isBookCall(c)!, BIDS, ASKS)))));
    expect((await orderbook("bybit")).isError).toBe(false);
    failing = true;
    const b = await orderbook("bybit");
    expect(b.isError).toBe(true);
  });

  it("requestJsonWithMeta: ttl 0 never caches, coalesced joiners get the owner's fetchedAt", async () => {
    clearCache();
    let n = 0;
    installFetch(async () => {
      n++;
      await new Promise((r) => setTimeout(r, 5));
      return json({ n });
    });
    const opts = { exchange: "binance", url: "https://fapi.binance.com/x", ttlMs: 0 };
    const [a, b] = await Promise.all([requestJsonWithMeta(opts), requestJsonWithMeta(opts)]);
    expect(n).toBe(1);
    expect(a.meta).toEqual({ fetchedAt: NOW, cacheHit: false, coalesced: false });
    expect(b.meta).toEqual({ fetchedAt: NOW, cacheHit: false, coalesced: true });
    const c = await requestJsonWithMeta(opts);
    expect(n).toBe(2);
    expect(c.meta.cacheHit).toBe(false);
  });
});
