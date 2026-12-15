/**
 * Summary-vs-listed-events rounding consistency for get_recent_liquidations.
 *
 * Regression for: each listed event's notional_usd is rounded to cents, but the old
 * summarize() summed the RAW float notionals and rounded once, so with many fractional
 * events the totals did not equal the sum of the listed values. Every dataset here is
 * checked to actually trigger the old formula (old total differs by >= 1 cent), so these
 * tests fail on the old behaviour.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { summarize, type LiquidationEvent } from "../src/liquidations/index.js";
import { installFetch, makeMarket, resetState, routeMarket, run, type Parsed } from "./helpers.js";
import { DEFAULT_STREAM, binanceEvent, bybitEntry, bybitFrame, guardRealSockets, installFakeWs, resetLiquidationState, until } from "./wsfake.js";
import { setStreamConfig } from "../src/liquidations/index.js";

const T0 = new Date("2026-12-15T12:00:00.000Z").getTime();

type Side = "long_liquidated" | "short_liquidated";

/** Integer cents of a value already rounded to cents (as listed / as summarised). */
const c = (v: number) => Math.round(v * 100);
/** OLD summarize formula: round(sum of raw) to cents, returned as integer cents. */
const oldCents = (raw: number[]) => Math.round(raw.reduce((a, b) => a + b, 0) * 100);
/** NEW / listed: sum of per-event rounded cents. */
const listedCents = (raw: number[]) => raw.reduce((a, b) => a + Math.round(b * 100), 0);

interface Spec {
  side: Side;
  price: string;
  qty: string;
}

/**
 * Deterministic fractional dataset: prices with x.xx3 / x.xx5 / x.xx7 fractions and qty 1 or 3,
 * so per-event rounding drifts from the raw sum. Longs skew to .xx3 (rounds down), shorts to
 * .xx7/.xx5 (rounds up), guaranteeing the old formula is off by many cents on each side.
 */
function dataset(nPerSide: number, seed: number): Spec[] {
  const out: Spec[] = [];
  const longFracs = ["003", "013", "005", "023", "007"];
  const shortFracs = ["007", "017", "005", "027", "003"];
  for (let i = 0; i < nPerSide; i++) {
    const whole = 10 + ((i * 37 + seed) % 900);
    const qty = i % 4 === 0 ? "3" : "1";
    out.push({ side: "long_liquidated", price: `${whole}.${longFracs[i % longFracs.length]}`, qty });
    out.push({ side: "short_liquidated", price: `${whole + 1}.${shortFracs[i % shortFracs.length]}`, qty });
  }
  return out;
}

/** Raw notional exactly as the parsers compute it (price * qty from the string fields). */
const rawNotional = (s: Spec) => parseFloat(s.price) * parseFloat(s.qty);

function sideRaw(specs: Spec[], side: Side): number[] {
  return specs.filter((s) => s.side === side).map(rawNotional);
}

/** Asserts the dataset demonstrably triggers the old bug on each side. */
function assertTriggersOldBug(specs: Spec[]): void {
  for (const side of ["long_liquidated", "short_liquidated"] as const) {
    const raw = sideRaw(specs, side);
    expect(Math.abs(oldCents(raw) - listedCents(raw)), `old formula drift on ${side}`).toBeGreaterThanOrEqual(1);
  }
  const all = specs.map(rawNotional);
  expect(Math.abs(oldCents(all) - listedCents(all)), "old formula drift overall").toBeGreaterThanOrEqual(1);
}

/** Row summary vs its listed events, in integer cents; returns the per-side listed cents. */
function checkRow(r: any): { long: number; short: number; count: number } {
  expect(r.ok).toBe(true);
  expect(r.eventsTruncated).toBe(false);
  expect(r.eventsReturned).toBe(r.events.length);
  let long = 0;
  let short = 0;
  let nl = 0;
  let ns = 0;
  for (const e of r.events) {
    // listed value is already exactly at cent precision
    expect(Math.abs(e.notional_usd * 100 - c(e.notional_usd))).toBeLessThan(1e-6);
    if (e.side === "long_liquidated") {
      long += c(e.notional_usd);
      nl++;
    } else {
      short += c(e.notional_usd);
      ns++;
    }
  }
  const s = r.summary;
  expect(s.count).toBe(r.events.length);
  expect(s.long_liquidated.count).toBe(nl);
  expect(s.short_liquidated.count).toBe(ns);
  // exact integer-cent equality, and the float value is exactly cents/100
  expect(c(s.long_liquidated.notional_usd)).toBe(long);
  expect(c(s.short_liquidated.notional_usd)).toBe(short);
  expect(c(s.notional_usd)).toBe(long + short);
  expect(s.long_liquidated.notional_usd).toBe(long / 100);
  expect(s.short_liquidated.notional_usd).toBe(short / 100);
  expect(s.notional_usd).toBe((long + short) / 100);
  // also with a 1e-6 epsilon against a plain float sum of the listed values
  const fl = r.events.filter((e: any) => e.side === "long_liquidated").reduce((a: number, e: any) => a + e.notional_usd, 0);
  const fs = r.events.filter((e: any) => e.side === "short_liquidated").reduce((a: number, e: any) => a + e.notional_usd, 0);
  expect(Math.abs(s.long_liquidated.notional_usd - fl)).toBeLessThan(1e-6);
  expect(Math.abs(s.short_liquidated.notional_usd - fs)).toBeLessThan(1e-6);
  expect(Math.abs(s.notional_usd - (fl + fs))).toBeLessThan(1e-6);
  return { long, short, count: r.events.length };
}

function ev(side: Side, n: number, i = 0): LiquidationEvent {
  return { exchange: "binance", symbol: "X", exchangeSymbol: "XUSDT", side, price: n, qty: 1, notional_usd: n, time: "", time_ms: i } as LiquidationEvent;
}

// ---------------------------------------------------------------------------
describe("summarize: totals equal the sum of per-event cents", () => {
  it("3 x 0.333 -> 0.99 (old formula gave 1.00)", () => {
    const raw = [0.333, 0.333, 0.333];
    expect(oldCents(raw)).toBe(100); // the old bug
    expect(listedCents(raw)).toBe(99);
    const s = summarize(raw.map((n) => ev("long_liquidated", n)));
    expect(s).toEqual({ count: 3, notional_usd: 0.99, long_liquidated: { count: 3, notional_usd: 0.99 }, short_liquidated: { count: 0, notional_usd: 0 } });
  });

  it("many fractional events on both sides (300) match per side and overall", () => {
    const specs = dataset(150, 7);
    assertTriggersOldBug(specs);
    const events = specs.map((s, i) => ev(s.side, rawNotional(s), i));
    const sum = summarize(events);
    const lc = listedCents(sideRaw(specs, "long_liquidated"));
    const sc = listedCents(sideRaw(specs, "short_liquidated"));
    expect(sum.count).toBe(300);
    expect(sum.long_liquidated).toEqual({ count: 150, notional_usd: lc / 100 });
    expect(sum.short_liquidated).toEqual({ count: 150, notional_usd: sc / 100 });
    expect(sum.notional_usd).toBe((lc + sc) / 100);
    // overall summary of the union == sum of the per-part summaries (cents)
    const a = summarize(events.slice(0, 137));
    const b = summarize(events.slice(137));
    expect(c(sum.notional_usd)).toBe(c(a.notional_usd) + c(b.notional_usd));
    expect(c(sum.long_liquidated.notional_usd)).toBe(c(a.long_liquidated.notional_usd) + c(b.long_liquidated.notional_usd));
    expect(c(sum.short_liquidated.notional_usd)).toBe(c(a.short_liquidated.notional_usd) + c(b.short_liquidated.notional_usd));
  });

  it("large notionals keep exact cents (no float drift over many events)", () => {
    const raw = Array.from({ length: 500 }, (_, i) => 123456.785 + i * 1000.001);
    const s = summarize(raw.map((n, i) => ev(i % 2 ? "short_liquidated" : "long_liquidated", n, i)));
    expect(c(s.notional_usd)).toBe(listedCents(raw));
    expect(Number.isInteger(Math.round(s.notional_usd * 100))).toBe(true);
    expect(Math.abs(s.notional_usd * 100 - listedCents(raw))).toBeLessThan(1e-3);
  });
});

// ---------------------------------------------------------------------------
describe("tool path (fake sockets): row, byExchange and overall equal the listed events", () => {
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

  async function runBoth(binSpecs: Spec[], bybSpecs: Spec[]): Promise<Parsed> {
    installFetch(routeMarket(makeMarket()));
    const ws = installFakeWs();
    let done: Parsed | undefined;
    void run("get_recent_liquidations", { symbol: "BTC", window_seconds: 1 }).then((r) => (done = r));
    await until(() => ws.sockets.length === 2, "two sockets");
    const bin = ws.byUrl("binance")[0]!;
    const byb = ws.byUrl("bybit")[0]!;
    bin.open();
    byb.open();
    // Binance: SELL = long liquidated; one message per event.
    binSpecs.forEach((s, i) => bin.receive(binanceEvent("BTCUSDT", s.side === "long_liquidated" ? "SELL" : "BUY", s.price, s.qty, T0 + 1 + i * 2)));
    // Bybit: Buy = long liquidated; frames of 10 entries.
    for (let k = 0; k < bybSpecs.length; k += 10) {
      const entries = bybSpecs
        .slice(k, k + 10)
        .map((s, j) => bybitEntry("BTCUSDT", s.side === "long_liquidated" ? "Buy" : "Sell", s.price, s.qty, T0 + 2 + (k + j) * 2));
      byb.receive(bybitFrame(entries));
    }
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(0);
    await until(() => done !== undefined, "tool result");
    return done!;
  }

  it("180 fractional events per exchange (90 long + 90 short each): exact cent equality everywhere", async () => {
    const binSpecs = dataset(90, 3);
    const bybSpecs = dataset(90, 11);
    assertTriggersOldBug(binSpecs);
    assertTriggersOldBug(bybSpecs);
    assertTriggersOldBug([...binSpecs, ...bybSpecs]);

    const { data, isError } = await runBoth(binSpecs, bybSpecs);
    expect(isError).toBe(false);
    const b = data.results.find((r: any) => r.exchange === "binance");
    const y = data.results.find((r: any) => r.exchange === "bybit");
    expect(b.events).toHaveLength(180);
    expect(y.events).toHaveLength(180);

    const bt = checkRow(b);
    const yt = checkRow(y);

    // The listed values are exactly the per-event cents of the raw data, so the summary
    // demonstrably differs from what the old formula would have produced.
    expect(bt.long).toBe(listedCents(sideRaw(binSpecs, "long_liquidated")));
    expect(bt.short).toBe(listedCents(sideRaw(binSpecs, "short_liquidated")));
    expect(yt.long).toBe(listedCents(sideRaw(bybSpecs, "long_liquidated")));
    expect(yt.short).toBe(listedCents(sideRaw(bybSpecs, "short_liquidated")));
    expect(c(b.summary.long_liquidated.notional_usd)).not.toBe(oldCents(sideRaw(binSpecs, "long_liquidated")));
    expect(c(y.summary.short_liquidated.notional_usd)).not.toBe(oldCents(sideRaw(bybSpecs, "short_liquidated")));

    // byExchange mirrors the rows; overall == sum over exchanges == sum of all listed events.
    const { overall, byExchange } = data.summary;
    expect(byExchange.binance).toEqual(b.summary);
    expect(byExchange.bybit).toEqual(y.summary);
    expect(Object.keys(byExchange).sort()).toEqual(["binance", "bybit"]);
    expect(overall.count).toBe(360);
    expect(overall.long_liquidated.count).toBe(b.summary.long_liquidated.count + y.summary.long_liquidated.count);
    expect(overall.short_liquidated.count).toBe(b.summary.short_liquidated.count + y.summary.short_liquidated.count);
    expect(c(overall.long_liquidated.notional_usd)).toBe(bt.long + yt.long);
    expect(c(overall.short_liquidated.notional_usd)).toBe(bt.short + yt.short);
    expect(c(overall.notional_usd)).toBe(bt.long + bt.short + yt.long + yt.short);
    expect(overall.notional_usd).toBe((bt.long + bt.short + yt.long + yt.short) / 100);
    expect(Math.abs(overall.notional_usd - (b.summary.notional_usd + y.summary.notional_usd))).toBeLessThan(1e-6);
    // and the old overall formula would have been wrong for this data
    expect(c(overall.notional_usd)).not.toBe(oldCents([...binSpecs, ...bybSpecs].map(rawNotional)));
  });

  it("truncated row (260 events > 200): summary covers all observed events at per-event cents", async () => {
    const binSpecs = dataset(130, 5);
    assertTriggersOldBug(binSpecs);
    const { data } = await runBoth(binSpecs, []);
    const b = data.results.find((r: any) => r.exchange === "binance");
    expect(b.eventsTruncated).toBe(true);
    expect(b.events).toHaveLength(200);
    expect(b.summary.count).toBe(260);
    const allL = listedCents(sideRaw(binSpecs, "long_liquidated"));
    const allS = listedCents(sideRaw(binSpecs, "short_liquidated"));
    expect(c(b.summary.long_liquidated.notional_usd)).toBe(allL);
    expect(c(b.summary.short_liquidated.notional_usd)).toBe(allS);
    expect(c(b.summary.notional_usd)).toBe(allL + allS);
    // listed subset sums to strictly less than the summary (60 smallest omitted)
    const listed = b.events.reduce((a: number, e: any) => a + c(e.notional_usd), 0);
    expect(listed).toBeLessThan(allL + allS);
    const y = data.results.find((r: any) => r.exchange === "bybit");
    expect(y.summary).toEqual({ count: 0, notional_usd: 0, long_liquidated: { count: 0, notional_usd: 0 }, short_liquidated: { count: 0, notional_usd: 0 } });
    expect(data.summary.overall).toEqual(b.summary);
  });
});
