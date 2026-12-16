/**
 * Phase B (0.3.0) regression: a default get_orderbook call (no analytics,
 * bands_bps or estimates) must return exactly the Phase A (0.2.1) payload plus
 * one added key, notionalImbalance. The Phase A payloads were recorded from
 * the Phase A src/tools.ts (commit 7799838) over the same cases, mocked fetch
 * and pinned clock (see test/phase-a-cases.ts).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installFetch, makeMarket, resetState, routeMarket, run } from "./helpers.js";
import { fixedBook, pinClock, routeBook } from "./obhelpers.js";
import { defaultCases } from "./phase-a-cases.js";

const PHASE_A: Record<string, { isError: boolean; payload: Record<string, unknown> }> = JSON.parse(
  readFileSync(join(__dirname, "fixtures", "phase-a-default-orderbook.json"), "utf8"),
);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("default get_orderbook output vs Phase A", () => {
  const cases = defaultCases();

  it("the recorded Phase A fixture covers every case", () => {
    expect(Object.keys(PHASE_A).sort()).toEqual(cases.map((c) => c.id).sort());
    expect(cases.length).toBeGreaterThanOrEqual(100);
  });

  for (const c of cases) {
    it(`${c.id}: identical to Phase A except the added notionalImbalance key`, async () => {
      resetState();
      pinClock();
      installFetch(c.book ? routeBook(fixedBook(c.book.bids, c.book.asks, c.book.stamps ?? {})) : routeMarket(makeMarket()));
      const r = await run("get_orderbook", { exchange: c.venue, ...c.args });
      const before = PHASE_A[c.id]!;
      expect(r.isError).toBe(before.isError);
      const now = r.data as Record<string, unknown>;
      expect(now).not.toHaveProperty("analytics");
      expect(now).toHaveProperty("notionalImbalance");
      const { notionalImbalance, ...rest } = now;
      expect(before.payload).not.toHaveProperty("notionalImbalance");
      expect(rest).toEqual(before.payload);
      // key order is part of the visible output too
      expect(Object.keys(rest)).toEqual(Object.keys(before.payload));
      // the new key is a ratio in [-1, 1] for valid books and null otherwise
      const valid = (now.integrity as { analyticsValid: boolean }).analyticsValid;
      if (valid) {
        expect(typeof notionalImbalance).toBe("number");
        expect(Math.abs(notionalImbalance as number)).toBeLessThanOrEqual(1);
      } else {
        expect(notionalImbalance).toBeNull();
      }
    });
  }
});
