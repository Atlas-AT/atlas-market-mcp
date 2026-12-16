/**
 * Default get_orderbook calls (no analytics inputs) used to compare 0.3.0
 * output with the Phase A (0.2.1) output recorded in
 * test/fixtures/phase-a-default-orderbook.json. The fixture was generated
 * once by running the Phase A src/tools.ts (commit 7799838) over these exact
 * cases with the same mocked fetch and pinned clock.
 */
import { FIXTURE_TS, type Stamps, type Venue, VENUES } from "./obhelpers.js";

export interface DefaultCase {
  id: string;
  venue: Venue;
  args: Record<string, unknown>;
  /** null: answer the book endpoint from makeMarket(); otherwise fixed levels. */
  book: { bids: unknown; asks: unknown; stamps?: Stamps } | null;
}

const SPECIAL: Record<string, { bids: unknown; asks: unknown; stamps?: Stamps }> = {
  crossed: { bids: [["101", "1"], ["100", "2"]], asks: [["100.5", "1"], ["102", "2"]] },
  locked: { bids: [["100", "1"], ["99", "2"]], asks: [["100", "3"], ["101", "2"]] },
  oneSided: { bids: [["100", "1"], ["99", "2"]], asks: [] },
  empty: { bids: [], asks: [] },
  zeroTop: { bids: [["100", "0"], ["99.5", "2"]], asks: [["100.5", "0"], ["101", "4"]] },
  unsorted: { bids: [["99", "2"], ["100", "1"]], asks: [["102", "2"], ["101", "1"]] },
  stale: { bids: [["100", "1"]], asks: [["101", "1"]], stamps: { E: FIXTURE_TS - 60_000, T: FIXTURE_TS - 60_000, ts: FIXTURE_TS - 60_000, cts: FIXTURE_TS - 60_000, time: FIXTURE_TS - 60_000 } },
  noStamp: { bids: [["100", "1"]], asks: [["101", "1"]], stamps: { E: undefined, T: undefined, ts: undefined, cts: undefined, time: undefined } },
  longDigits: {
    bids: [["45390.12345678901", "0.123456789012"], ["45390.12345678900", "7.000000000001"]],
    asks: [["45390.12345678902", "1.5"], ["45390.12345678903", "0.000000000001"]],
  },
  bigSizes: { bids: [["0.0000012345", "123456789012.5"], ["0.0000012344", "9"]], asks: [["0.0000012346", "98765432109.25"]] },
  imbalanced: { bids: [["100", "1000000"]], asks: [["100.01", "0.001"], ["100.02", "5"]] },
};

export function defaultCases(): DefaultCase[] {
  const out: DefaultCase[] = [];
  for (const venue of VENUES) {
    for (const symbol of ["BTC", "ETH", "PEPE"]) {
      for (const depth of [undefined, 1, 5, 20, 50]) {
        const args: Record<string, unknown> = { symbol };
        if (depth !== undefined) args.depth = depth;
        out.push({ id: `${venue}/${symbol}/depth=${depth ?? "default"}`, venue, args, book: null });
      }
    }
    for (const [name, book] of Object.entries(SPECIAL)) {
      for (const depth of [undefined, 1]) {
        const args: Record<string, unknown> = { symbol: "BTC" };
        if (depth !== undefined) args.depth = depth;
        out.push({ id: `${venue}/special:${name}/depth=${depth ?? "default"}`, venue, args, book });
      }
    }
  }
  return out;
}
