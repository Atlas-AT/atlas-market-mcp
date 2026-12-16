# Engineering and test report: atlas-market-mcp 0.2.1 and 0.3.0

Date: 2026-12-16. Branch: `feat/orderbook-hardening` (local only, not pushed). Author of all commits: Trader Atlas.

Scope: milestone v0.2.1 (order book reliability and data integrity) and milestone v0.3.0 (liquidity analytics), as defined in the hardening brief.

## Readiness verdicts

| Milestone | Verdict | Basis |
| --- | --- | --- |
| **v0.2.1 Reliability** | **Released** (commit `7799838` is public on `origin/main` with tag `v0.2.1`; not touched by this work). One defect found afterwards by the independent audit applies to it: the Binance liquidation merge rule (M3, section 20). It is fixed on this branch only. | 1130 of 1130 unit tests at that commit, build and type-check clean, all three venues verified live. Contains documented behaviour changes on malformed and degenerate books (section 8). |
| **v0.3.0 Liquidity Intelligence** | **Ready for review; release after the reviewer accepts the open points in section 16.** The independent audit rated it ship-with-fixes; every blocking finding is fixed and tested (section 20). | 1477 of 1477 unit tests at `ccdb290`, build and type-check clean. All three venues were verified live at `a1119c0`, including independent recomputation of bands and estimates; the audit fixes after that were verified by unit tests only, not re-run live. Additive over 0.2.1 for default calls. |

Neither verdict is a claim of production readiness on the strength of unit tests alone. What was and was not verified against live exchanges is stated in section 13, and remaining limits in section 15.

Nothing was pushed, tagged, released or published. No pull request was opened or changed.

## Who tested

All test writing and running was delegated to the `tester` subagent (Opus 5.5), run in the foreground each round. The lead (Claude Fable 5.2) wrote the implementation, fixed what the tester reported, and ran only type-checks, three live probes during the audit and one live call to capture the example in section 10. The tester never edited `src/`; tests that exposed an implementation bug were left failing until the implementation was fixed.

Tester rounds: baseline, Phase A rounds 1 to 4, Phase B rounds 1 to 3, final live check and review. Three tester calls in between were cut off by a session end, a machine suspend and an expired login; none of them had changed any file, and each was re-run.

## 1. Initial repository state and baseline

- Repository `/workspace/founderbot/builds/atlas-market-mcp`, branch `main`, HEAD `6a2ee2e` ("Add works-with frame under hero"), working tree clean, version 0.2.0.
- Baseline at `6a2ee2e`: `npm run build` clean, `npx tsc --noEmit` clean, `npm test` 13 files, **432 tests, 432 passed**, 0 failed, 0 skipped (stable over 4 repeats).
- Open PR #5 (CSV export, external contributor) reviewed from the saved description and diff only. It was not applied or merged. Conflict analysis is in section 16.
- Official documentation read during the audit: Binance USDS-M Futures (order book, liquidation streams, general info, change log), Bybit V5 (order book, all-liquidation, WebSocket connect, rate limit, instruments), Hyperliquid (info endpoint, rate limits, contract specifications).

Exchange semantics established in the audit:

| Topic | Binance USDS-M | Bybit linear | Hyperliquid |
| --- | --- | --- | --- |
| Price | quote per exchange instrument unit, decimal string | same | same (`px`) |
| Quantity | exchange instrument units, decimal string | same | same (`sz`) |
| Kilo contracts | `1000PEPEUSDT`: unit is 1000 PEPE; no multiplier field | `1000PEPEUSDT`, `SHIB1000USDT`; `baseCoin` is `1000PEPE` / `SHIB1000`; no multiplier field | `kPEPE`: unit is 1000 PEPE; no multiplier field |
| Snapshot time | `E` message output time, `T` transaction time | `ts` system generation time, `cts` matching-engine time | `time` |
| Max depth | 1000 (limits 5, 10, 20, 50, 100, 500, 1000) | 1000 (documented 1 to 1000) | 20 per side |
| Rate limit | 2400 weight per minute; depth weight 2, 2, 2, 2, 5, 10, 20 | 600 requests per 5 s per IP | 1200 weight per minute; `l2Book` weight 2 |
| Excluded from the book | RPI orders (documented) | RPI orders (documented) | not documented |
| Quote / settle | USDT / USDT | USDT / USDT | quoted in USD, settled in USDC; oracle USDT-denominated for most assets, no conversion applied by the venue |

## 2. Confirmed audit findings

| # | Finding | Evidence | Outcome |
| --- | --- | --- | --- |
| C1 | A negative size passed validation and produced an imbalance outside -1 to +1 (bid 100 x 10, ask 101 x -5 gave +3). | Code reading; regression test. | Fixed: such a snapshot is rejected with `upstream_error`. |
| C2 | Crossed books were reported with a text note only and full analytics. | Code reading. | Fixed: machine-readable `integrity`; undefined or unreliable figures are `null`. |
| C3 | `asOf` was generated at response time while a 3 s cache could serve older data, with no way to tell. | Code reading. | Fixed: `freshness` block; order books are not cached by default. |
| C4 | Kilo-contract units were only described in a free-text note. | Code reading. | Fixed: `instrument` and `normalized` blocks. |
| C5 | Binance liquidation notional used the original order quantity `q`, not the filled quantity `z`. | Binance docs: `q` original, `l` last filled, `z` accumulated filled. | Fixed: `qty` is `z`; `qty_basis`, `order_qty`, `last_filled_qty` exposed; repeated updates of a filling order merged. |
| C6 | Bybit subscription rejections persisted across a reconnect. | Code reading; failing regression scenario. | Fixed: connection-scoped state reset through a new `onConnect` hook. |
| C7 | Bybit adapter capped depth at 500. | Bybit docs say 1 to 1000; live call with `limit=1000` returned 1000 x 1000. | Fixed: 1000. |
| C8 | A request such as `BTC-USDC` silently returned the USDT market. | Code reading. | Not changed in routing; now surfaced in `instrument.warnings`. |

Found by the tester during this work and fixed (all before the gates):

- Imbalance returned `null` when a + b overflowed; float noise gave an imbalance of 9e-17 for equal depths; spread showed `1.0000001e-8`; coverage could report more levels than the venue cap; an out-of-order liquidation update was counted twice.
- A liquidation frame with an out-of-range time threw and dropped the whole frame; an overflowing notional was serialized as `null` (both present in 0.2.0).
- Book walk: an order equal to the visible depth could be reported partial or spill into the next level (float accumulation); the microprice deviation lost digits for nearly balanced sizes. Both removed by moving the walk and the top-of-book imbalance to exact decimal arithmetic.

## 3. Rejected or corrected audit assumptions

| Assumption | What was found | Outcome |
| --- | --- | --- |
| "Binance market-type filtering inspects a nested field instead of the documented event-level field." | The documentation does show `st` at event level. **Live traffic does not:** on the public `!forceOrder@arr` stream `st` and `ps` sit inside the order object `o` (lead: 55 of 55 frames; tester: 251 of 251 frames, 3 of them COIN-M with `st: 2`; later 13 of 13). The original code was right for live traffic. | The first fix (`615b630`) followed the documentation and would have let COIN-M events through. It was corrected in `9b184c1`: the filter now honours both placements. Both commits are kept in history so the correction is visible. |
| A missing or malformed timestamp can be replaced with the local time. | Rejected by design. | Age is `null` and status `unknown`. |
| Fewer levels than requested means the whole book was captured. | Cannot be proven from a REST snapshot. | `coverage.fullBookKnown` is always `false`; a band whose side ends inside it is `partial`. |
| USDT, USDC and USD can be treated as one "USD". | Not the same; Hyperliquid quotes in USD and settles in USDC. | `quoteCurrency` is stated; nothing is converted; legacy `...Usd` names kept and documented. |
| Any numeric prefix is a known multiplier. | Only the 1000 family could be verified (cross-venue price agreement). | `10000SATS`, `1000000MOG`, `1MBABYDOGE` report `contractMultiplier: null`, `multiplierBasis: "unknown"`. |
| A float tolerance is acceptable for "order equals visible depth". | A relative tolerance of 1e-12 hid real shortfalls at extreme sizes. | Removed; the walk is exact. |

## 4. Phase A summary (v0.2.1)

- **Validation** (`src/orderbook/book.ts`), shared by all adapters: prices finite and above zero; sizes finite and not negative; numeric strings plain decimals only; levels well formed; a price unique per side (duplicates rejected, never aggregated); zero-size levels dropped first; bids sorted descending, asks ascending; non-finite totals rejected; a final guard refuses to serialize `NaN` or `Infinity`.
- **Integrity**: `integrity { status, analyticsValid, warnings[{code, message}] }` with `valid`, `locked`, `crossed`, `one_sided`, `empty` (`invalid` is never serialized; malformed payloads are typed errors).
- **Freshness** (`src/orderbook/freshness.ts`, `src/http.ts`): `exchangeTimestamp`, `matchingEngineTimestamp`, `fetchedAt`, `servedAt`, `snapshotAgeMs`, `retrievalAgeMs`, `cacheHit`, `requestCoalesced`, `status`, `statusReason`, `staleAfterMs`. Order book responses are not cached by default; identical in-flight requests still share one upstream call; every other tool keeps the 3 s cache. New settings `ATLAS_MARKET_ORDERBOOK_CACHE_TTL_MS` (0) and `ATLAS_MARKET_ORDERBOOK_STALE_MS` (5000).
- **Instrument and units** (`src/orderbook/instrument.ts`): `instrument`, `normalized`, `quoteCurrency`, `bidDepthQuote`, `askDepthQuote`.
- **Coverage**: `coverage { requestedLevels, effectiveRequestedLevels, exchangeMaxLevels, upstreamLevelsRequested, returnedLevels, exchangeCapped, fullBookKnown }`.
- **Liquidations**: C5 and C6 fixed; `st` handled per section 3; events need a plausible time and a finite, positive notional of at most 1e12; number strings must be plain decimals.

Phase A gate (tester round 4): all items PASS; 1130 of 1130 tests; no unresolved correctness failure.

## 5. Phase B summary (v0.3.0)

- Pure modules: `src/orderbook/analytics.ts` (no I/O, no clock, no rounding) and `src/orderbook/decimal.ts` (exact decimal arithmetic on BigInt).
- `get_orderbook` gains optional inputs `analytics` (boolean, default `false`), `bands_bps` (1 to 8 numbers, 0.1 to 1000) and `estimates` (1 to 10 objects `{side, amount, amount_unit}`). Any of them turns on the `analytics` block and makes the tool fetch **one** deeper snapshot (venue maximum, at most 1000 levels per side).
- `analytics`: `methodology`, `reliable`, `quoteCurrency`, `snapshotLevels`, `topOfBook` (midprice, microprice, deviation, deviation bps, top-of-book imbalance), `depthBands` (observed quantities and notionals, per-side coverage, imbalances only when both sides are complete), `executionEstimates`, `limitations`.
- Default responses gain exactly one field: `notionalImbalance`.
- No new tool was added. Cross-exchange ranking, WebSocket books, history, heatmaps, spoofing/absorption/iceberg detection, signals, execution and authentication were not implemented.

## 6. Files changed

53 files, +26,461 / -154 against `6a2ee2e`, measured at `ccdb290` (15,571 of the added lines are one JSON regression fixture; later edits to this report are not counted).

- New source: `src/orderbook/book.ts`, `freshness.ts`, `instrument.ts`, `analytics.ts`, `decimal.ts`.
- Changed source: `src/tools.ts`, `src/http.ts`, `src/server.ts`, `src/exchanges/{types,binance,bybit,hyperliquid}.ts`, `src/liquidations/{stream,binance,bybit,index}.ts`.
- Not touched: `src/symbols.ts`, `src/errors.ts`, `src/ws.ts`, `src/index.ts`, `src/exchanges/{alias,index}.ts`, `LICENSE`, `tsconfig.json`, assets.
- Docs: `README.md`, new `CHANGELOG.md`, this report. `TEST_REPORT.md` (0.1.0) is unchanged.
- Tests: 18 new test files; 5 new helper and fixture files (`test/analytics-ref.ts`, `test/obhelpers.ts`, `test/phase-a-cases.ts`, `test/fixtures/phase-a-default-orderbook.json`, `test/fixtures/stdio-fetch-stub.mjs`); 6 existing test files updated (`cache`, `edge`, `liq-parse`, `liq-stream`, `liq-tool`, `mcp`; the audit counted 5) and 2 existing helpers updated (`test/helpers.ts`, `test/wsfake.ts`). New script `scripts/smoke-orderbook.ts`.
- `package.json`: version only. **No dependency added or changed.**

## 7. Public schema changes

`get_orderbook` input (all new inputs optional; unknown keys still rejected):

| Input | Type | Default |
| --- | --- | --- |
| `analytics` | boolean | `false` |
| `bands_bps` | array of 1 to 8 numbers, each 0.1 to 1000 | 5, 10, 25, 50 when analytics are on |
| `estimates` | array of 1 to 10 `{side: buy/sell, amount: > 0 and <= 1e15, amount_unit: base/quote}` | none |

`get_orderbook` output, added: `integrity`, `freshness`, `instrument`, `normalized`, `coverage`, `quoteCurrency`, `bidDepthQuote`, `askDepthQuote` (0.2.1); `notionalImbalance` and optional `analytics` (0.3.0). No field was removed or renamed.

`get_recent_liquidations` output, added: per event `qty_basis`, and for Binance `order_qty`, `last_filled_qty`; per row `stats.mergedUpdates`.

Other five tools: inputs and outputs unchanged. Tool description of `get_orderbook` and the server instructions text changed. Server version string 0.3.0.

## 8. Backward compatibility

**Verdict: compatible for well-formed two-sided books; intentionally not compatible on malformed and degenerate books and on Binance liquidation quantity.** A consumer that only reads fields that existed in 0.2.0 from a valid book sees the same values.

Legacy values that can differ from 0.2.0, each listed in `CHANGELOG.md`:

| Case | 0.2.0 | Now | Why |
| --- | --- | --- | --- |
| Malformed level (negative size, price <= 0, duplicate price, non-decimal string) | computed anyway | `upstream_error` | correctness |
| Zero-size level | counted as a level | dropped | brief A1 |
| Crossed book | `mid`, `spreadBps`, `depthImbalance` computed | `null` (`spread` keeps the negative value) | not actionable |
| Locked book | `depthImbalance` computed | `null` | not reliable |
| One-sided book | `depthImbalance` +1 or -1; missing side depth `0` | `null` | no directional conclusion; nothing observed is not zero |
| Empty book | depths `0` | `null` | no levels is not zero liquidity |
| `timestamp` | any number passed through | `null` unless a plausible epoch-ms integer | integrity |
| `spread` | float noise possible | rounded to the prices' decimals | precision |
| Two identical `get_orderbook` calls within 3 s | second served from cache | both fetched | brief A3 |
| Binance liquidation `qty`, `notional_usd` | from `q` | from `z` | C5 |
| Liquidation strings such as `"1e3"`, out-of-range time, notional above 1e12 | accepted or crashed the frame | skipped as malformed | integrity |

0.3.0 over 0.2.1 is additive. A regression test compares 111 default calls against the output of the Phase A checkpoint, key order included: identical except for the added `notionalImbalance`.

Decision recorded: the tester found that the legacy top-level `mid` (12 significant digits) can land a hair outside the spread when prices carry more than 12 significant digits (for example bid 100.0000000001 and ask 100.0000000002 round to a `mid` of 100). Containing it would have changed default output, which the brief asks to keep stable, and no supported venue sends such prices. `mid` was therefore left exactly as in 0.2.x, and the limitation is in `CHANGELOG.md`. `analytics.topOfBook.midprice` is the contained value.

## 9. Financial methodology

All prices are quote currency per exchange instrument unit; all sizes are exchange instrument units; price x size is quote notional. Nothing is converted between currencies.

- Mid = (bestBid + bestAsk) / 2. Spread = bestAsk - bestBid. Spread bps = spread / mid x 10,000.
- Quantity imbalance = (bidQty - askQty) / (bidQty + askQty); notional imbalance = the same over price x size. Both lie in [-1, 1] and are `null` when the denominator is zero or the book is not `valid`. A value outside the range throws instead of being clamped.
- Microprice = (bestAsk x bestBidQty + bestBid x bestAskQty) / (bestBidQty + bestAskQty). Computed as mid + spread x imbalance / 2 with the size difference and sum taken exactly. Always within [bestBid, bestAsk].
- Band B bps around mid M: lower = M x (1 - B/10,000), upper = M x (1 + B/10,000); bids >= lower and asks <= upper are inside (inclusive; relative tolerance 1e-12 on the boundary comparison only, for float noise in the boundary itself). A side is `complete` only if the snapshot holds a level beyond the boundary; otherwise `partial`. Imbalances are given only when both sides are complete.
- Execution estimate: buy walks asks upward, sell walks bids downward, last level partly consumed. `base` = exchange instrument quantity; `quote` = quote currency to spend (buy) or proceeds to raise (sell). Slippage bps: buy (vwap - ref) / ref x 10,000; sell (ref - vwap) / ref x 10,000; positive is adverse; references are the mid and the best executable price. Level consumption and completion are decided in exact decimal arithmetic with no tolerance. Nothing is extrapolated beyond visible levels. Estimates are withheld when the snapshot is not `valid` or is known to be stale.
- Rounding at the tool layer only: analytics prices, band bounds, `vwap` and estimate fills 15 significant digits; depth and band quantity sums 12; depth and band notionals 10; `fillPct` 10 (a partial fill is capped at 99.99999999); `micropriceDeviation` 8; ratios, imbalances and bps figures (including both slippage figures) 6; legacy fields keep their 0.2.x rounding.
- These describe resting liquidity in one snapshot. They are not executed order flow, forecasts or signals, and exclude fees, latency, cancellations, hidden liquidity, market reaction and exchange order rules.

## 10. Before and after example

Before (0.2.0), keys of a `get_orderbook` response, from the source at `6a2ee2e`: `asOf, symbol, exchange, exchangeSymbol, timestamp, depthRequested, levelsReturned, bestBid, bestAsk, mid, spread, spreadBps, bidDepth, askDepth, bidDepthUsd, askDepthUsd, depthImbalance, bids, asks, note?`.

After (0.3.0), live Binance BTC, depth 2, 2026-12-16 11:52 UTC (unedited; `bids`/`asks` shown compactly):

```json
{ "asOf": "2026-12-16T11:52:11.948Z", "symbol": "BTC", "exchange": "binance", "exchangeSymbol": "BTCUSDT",
  "timestamp": 1797421931696, "depthRequested": 2, "levelsReturned": { "bids": 2, "asks": 2 },
  "bestBid": 43983.3, "bestAsk": 43983.4, "mid": 43983.35, "spread": 0.1, "spreadBps": 0.0227359,
  "bidDepth": 11.857, "askDepth": 1.345, "bidDepthUsd": 521509.9875, "askDepthUsd": 59157.6732,
  "depthImbalance": 0.796243, "notionalImbalance": 0.796243,
  "quoteCurrency": "USDT", "bidDepthQuote": 521509.9875, "askDepthQuote": 59157.6732,
  "integrity": { "status": "valid", "analyticsValid": true, "warnings": [] },
  "freshness": { "exchangeTimestamp": 1797421931699, "matchingEngineTimestamp": 1797421931696,
    "fetchedAt": "2026-12-16T11:52:11.947Z", "servedAt": "2026-12-16T11:52:11.948Z", "snapshotAgeMs": 249,
    "retrievalAgeMs": 1, "cacheHit": false, "requestCoalesced": false, "status": "fresh", "statusReason": null, "staleAfterMs": 5000 },
  "instrument": { "requestedSymbol": "BTC", "exchangeSymbol": "BTCUSDT", "exchangeBaseAsset": "BTC", "baseAsset": "BTC",
    "quoteAsset": "USDT", "settleAsset": "USDT", "marketType": "linear_perpetual", "contractMultiplier": 1,
    "multiplierBasis": "none", "quantityUnit": "exchange_instrument", "priceUnit": "quote_per_exchange_instrument" },
  "normalized": { "unit": "underlying_asset", "baseAsset": "BTC", "bestBid": 43983.3, "bestAsk": 43983.4, "mid": 43983.35, "bidDepth": 11.857, "askDepth": 1.345 },
  "coverage": { "requestedLevels": 2, "effectiveRequestedLevels": 2, "exchangeMaxLevels": 1000, "upstreamLevelsRequested": 5,
    "returnedLevels": { "bids": 2, "asks": 2 }, "exchangeCapped": false, "fullBookKnown": false },
  "bids": [ { "price": 43983.3, "size": 11.851 }, { "price": 43983.2, "size": 0.006 } ],
  "asks": [ { "price": 43983.4, "size": 1.343 }, { "price": 43983.5, "size": 0.002 } ] }
```

The `analytics` block from a second live call a moment later, with `bands_bps: [10]` and one estimate (the `limitations` strings omitted here):

```json
{ "methodology": "resting_l2_snapshot", "reliable": true, "quoteCurrency": "USDT", "snapshotLevels": { "bids": 1000, "asks": 1000 },
  "topOfBook": { "bestBidQuantity": 16.726, "bestAskQuantity": 0.959, "midprice": 43984.95, "microprice": 43984.9945773254,
    "micropriceDeviation": 0.044577325, "micropriceDeviationBps": 0.0101347, "quantityImbalance": 0.891547 },
  "depthBands": [ { "bps": 10, "lowerBound": 43940.96505, "upperBound": 44028.93495,
    "coverage": { "bids": "complete", "asks": "complete", "overall": "complete" },
    "observed": { "bidQuantity": 147.346, "askQuantity": 155.677, "bidNotional": 6477709.935, "askNotional": 6851488.35, "bidLevels": 393, "askLevels": 392 },
    "quantityImbalance": -0.027493, "notionalImbalance": -0.0280421 } ],
  "executionEstimates": [ { "side": "buy", "requestedAmount": 100000, "amountUnit": "quote", "quoteCurrency": "USDT",
    "status": "complete", "reason": null, "filledQuantity": 2.27344794044101, "filledQuoteNotional": 100000, "unfilledAmount": 0,
    "fillPct": 100, "vwap": 43986.0522957925, "bestPrice": 43985, "worstPrice": 43990, "levelsConsumed": 41,
    "slippageVsMidBps": 0.250607, "slippageVsBestBps": 0.23924 } ] }
```

Worth noticing in that example: the top of book is 89% bid-heavy by quantity while the 10 bps band is slightly ask-heavy. The two figures answer different questions, which is why both are labelled as resting liquidity and neither as direction.

## 11. Test results

| Point | Files | Tests | Passed | Failed | Skipped |
| --- | --- | --- | --- | --- | --- |
| Baseline `6a2ee2e` | 13 | 432 | 432 | 0 | 0 |
| Phase A round 1 | 20 | 879 | 872 | 7 | 0 |
| Phase A round 2 | 21 | 945 | 941 | 4 | 0 |
| Phase A round 3 | 22 | 1071 | 1068 | 3 | 0 |
| **Phase A gate (`7799838`)** | 23 | 1130 | **1130** | 0 | 0 |
| Phase B round 1 | 27 | 1268 | 1263 | 5 | 0 |
| Phase B round 2 | 29 | 1396 | 1393 | 3 | 0 |
| Phase B checkpoint (`a1119c0`) | 30 | 1407 | **1407** | 0 | 0 |
| **After audit fixes (`ccdb290`)** | 31 | 1477 | **1477** | 0 | 0 |

Final vitest summary at `ccdb290`, verbatim (identical on two runs; the `a1119c0` suite of 1407 was identical on three):

```
 Test Files  31 passed (31)
      Tests  1477 passed (1477)
   Duration  18.17s
```

Every failure in the intermediate rows was a test written by the tester that exposed an implementation defect (or, in Phase B rounds 2 and 3, a contract the lead then replaced). None was resolved by weakening an assertion; where a test encoded a contract that was deliberately changed, the change is listed in the tester reports and summarised in section 2.

Per file at `ccdb290`: audit-fixes 70 (new), and unchanged from `a1119c0`: alias 20, analytics-arith-r2 16, analytics-bands 40, analytics-execution 60, analytics-microprice 10, analytics-tool 28, book-validation 152, cache 18, compare 6, coverage 19, decimal 11, edge 14, errors 46, exchanges 43, freshness 92, instrument 64, integrity 75, liq-fixes 54, liq-parse 33, liq-rounding 5, liq-stream 27, liq-tool 36, mcp-orderbook 5, mcp 27, phase-a-default-regression 112, phase-a-r2 66, phase-a-r3 124, phase-a-r4 45, symbols 58, validation 101.

Property tests use a hand-written seeded generator (no dependency) and compare against an independent exact BigInt reference. Invariants checked on thousands of random books: imbalance in [-1, 1]; microprice inside the spread; cumulative band liquidity never decreases as the band widens; filled never exceeds requested or the visible side; fill percentage in [0, 100] and exactly 100 only when complete; complete fills have zero unfilled; buy VWAP not below best ask, sell VWAP not above best bid; slippage versus best never negative and never lower for a larger order; no `NaN` or `Infinity` in serialized output.

Legacy tests whose expectations changed, all for a documented behaviour change: cache defaults (two new settings); empty, one-sided and crossed book in `edge.test.ts`; version strings; `get_orderbook` input property list; Binance liquidation samples (new fields, `z`-based quantity, `z` of 0 ignored); feed stats (`merged`, `mergedUpdates`); Binance fixtures with times of 1 or 4 ms (now implausible) moved to real epoch values.

## 12. Build and type-check

`npm run build` (`tsc -p tsconfig.json`) and `npx tsc -p tsconfig.json --noEmit`: clean at baseline, at `7799838` and at `a1119c0`. Strict TypeScript settings unchanged. `tsc` covers `src/`; test files are compiled by vitest.

## 13. Live exchange verification

Public endpoints only, no credentials, sequential calls at least 250 ms apart. Runs: 2026-12-15 (audit probes, Phase A, Phase B round 1 and 2) and 2026-12-16 11:47 to 11:52 UTC (final).

| Venue | Verdict | What was verified live |
| --- | --- | --- |
| Binance USDS-M | **Verified** | Response shape; `E`/`T` 2 to 19 ms apart; snapshot age 230 to 320 ms; `limit=1000` returns 1000 x 1000; `PEPE` resolves to `1000PEPEUSDT`; quote USDT; bands, microprice and estimates recomputed independently with 0 disagreements; liquidation stream shape. |
| Bybit linear | **Verified** | Response shape; `ts`/`cts`; `limit=1000` accepted and returned 1000 x 1000; `1000PEPEUSDT`, `SHIB1000USDT` instrument metadata; recomputation 0 disagreements. |
| Hyperliquid | **Verified** | Response shape; `time`; 20 levels per side at every depth requested; `kPEPE`; quote USD / settle USDC; wide bands correctly `partial`; a 100,000 quote sell of SOL correctly `partial` at 75.28%; recomputation 0 disagreements. |

Final analytics run (12 instruments x venues): all `valid` and `fresh`; microprice inside the spread in every call; every partial band had its imbalance withheld; no band was reported complete without a level beyond its boundary. Band coverage at 5/10/25/50 bps: Binance and Bybit BTC complete/complete/complete/partial even with 1000 levels; Hyperliquid BTC and SOL partial at all four.

Kilo multiplier check: PEPE per-underlying mid on the three venues 0.00000355205, 0.0000035515, 0.0000035525, maximum difference 2.8 bps, which confirms the 1000x unit on all three.

`npm run smoke` (all seven tools, with a live liquidation window): 85 rows, 72 ok, 0 unexpected, PASS. No venue was geo-blocked or rate limited from this location.

Not verified live:

- **COIN-M filtering in the final window.** No COIN-M liquidation arrived in the last 60 s tally. The evidence is the 2026-12-15 capture (3 COIN-M events with `st: 2` inside `o`) replayed verbatim in a unit test.
- **Repeated updates of a still-filling Binance liquidation order.** Never observed live (merged count was 0 in every window). The merge rule is tested only on synthetic frames, and the order identity is a proxy because the feed has no order id.
- **Bybit reconnect with a rejected batch.** Tested with the WebSocket fake only.
- Behaviour from a geo-blocked region, and behaviour under exchange rate limiting.
- The tester's final live step used 35 order-book calls where the brief to the tester said 26, because `npm run smoke` makes 9 of its own. No limit was hit.

## 14. Performance and payload size

| Measure | Value |
| --- | --- |
| Default depth-10 response (mocked Binance BTC) | 2,967 bytes (0.2.1 shape: 2,929; the 0.2.0 response was not measured) |
| Analytics response, 4 bands and 3 estimates | 8,040 bytes (live: 8.1 to 8.5 KB) |
| Default tool call, CPU | about 0.3 ms |
| Full analytics tool call on 2 x 1000 levels | about 3 ms |
| `analyzeLiquidity` typical (10 quote orders of 100,000, 1000 levels) | 0.48 ms median |
| `analyzeLiquidity` worst case (8 bands, 10 base orders of 1e15, 1000 levels) | 5.2 ms median, 24.8 ms max |
| Upstream requests per `get_orderbook` call | 1 (see F1 in section 15 for the first alias lookup) |
| Binance request weight | 2 by default (depth up to 50); 20 with analytics |

The default response roughly doubled in size against 0.2.0 because of the four metadata blocks (estimate; 0.2.0 was not measured directly). Analytics are opt-in for that reason.

## 15. Remaining limitations

- A REST snapshot is a top-N view at one instant. Hidden and iceberg liquidity is never visible; Binance and Bybit exclude RPI orders from this endpoint.
- Hyperliquid gives 20 levels per side, so wide bands there are usually `partial`. Its aggregated book (`nSigFigs`) was not used, because aggregated levels cannot be placed exactly against a band boundary.
- Dense books can be `partial` at 50 bps even with 1000 levels (BTC on Binance and Bybit, live).
- Freshness compares the exchange timestamp with the local clock; a skewed local clock shifts `snapshotAgeMs`. The 5 s stale threshold is a default, not a measured property of any venue.
- Contract multipliers come from the symbol convention; unverified prefixes report `null`.
- Band quantities and estimate fills are in exchange instrument units only; there is no per-underlying copy inside `analytics`.
- **F1 (low, present before this work):** the first lookup of an aliased symbol in a process (for example `PEPE` on Binance or Bybit) tries the plain symbol first and is rejected, so that one call makes two upstream requests. With analytics on, the rejected probe is sent at `limit=1000` (weight 20 on Binance). Later calls make one request.
- Liquidation totals are exact while one side's total is below 2^53 cents.
- Top-level `mid` with prices of more than 12 significant digits (section 8).
- `vwap` is a float rounded to 15 digits; its last digit can differ from the exact value.
- Unit tests cannot show behaviour under real rate limiting, geo-blocks or exchange incidents.

## 16. Unresolved blockers and open points

No blocker prevents review. Points that need a decision from the reviewer before release:

1. **Behaviour changes in 0.2.1** (section 8). They are deliberate and documented, but they change values existing consumers may read on degenerate books, and they stop caching order books.
2. **Binance `st` placement.** The code follows live traffic and also accepts the documented placement. If Binance changes either, the filter still holds, but the mismatch between its documentation and its stream is worth knowing.
3. **Liquidation merge rule** is unverified on live data (section 13).
4. **Commit history** contains `615b630` (wrong against live traffic) followed by its correction `9b184c1`. It was left as is for transparency; squashing them is a reviewer choice.
5. **PR #5 (CSV export) will need a small rebase.** Analysis from reading the saved diff against this branch; a dry-run `git apply --check` was not permitted in this environment, so this is not machine-verified:
   - `src/tools.ts`: the import hunk uses the line `import type { ExchangeAdapter, Level } ...` as context, which this branch changed (textual conflict, trivial). The liquidations hunk inserts its CSV branch directly above `return ok(report.payload, report.isError);`, where this branch added a finite-payload guard (textual conflict, trivial; the guard should run before the CSV branch as well).
   - `README.md`: the tools table hunk uses the `get_orderbook` row as context, which this branch rewrote (textual conflict, trivial). The appended CSV section does not conflict.
   - `test/mcp.test.ts` and `test/liq-tool.test.ts`: the PR edits the property-list assertions on lines this branch left unchanged, next to lines this branch did change; expect at most context fuzz.
   - Semantic: the PR's liquidation CSV lists its columns explicitly, so the new `qty_basis`, `order_qty` and `last_filled_qty` would be silently left out of CSV until added. The PR does not add `format` to `get_orderbook`, so it does not interact with the new inputs. Its "436 tests" figure will be stale.
   - `src/csv.ts` and `test/csv.test.ts` are new files and do not conflict.

## 17. Commits

On `feat/orderbook-hardening`, oldest first, all on top of `6a2ee2e`:

| Commit | Subject |
| --- | --- |
| `dcb84c6` | Add strict shared order book validation and snapshot integrity |
| `6022dbe` | Add snapshot freshness model and HTTP response provenance |
| `9804891` | Add machine-readable instrument identity and unit metadata |
| `88a91ef` | Wire validation, integrity, freshness, instrument and coverage into get_orderbook |
| `615b630` | Fix Binance liquidation market-type filter to read the event-level st field (superseded by `9b184c1`) |
| `779093d` | Report Binance liquidations by filled quantity and merge repeated cumulative updates |
| `02468f5` | Reset Bybit subscription rejections on every reconnect |
| `9b184c1` | Honour both placements of Binance st; harden liquidation merge and number parsing |
| `c9e87d7` | Reject liquidation events with implausible time, price or notional |
| `358ed49` | Fix order book edge cases found in test: imbalance overflow, float noise, spread precision |
| **`7799838`** | **Phase A checkpoint: v0.2.1** (version 0.2.1; releasable on its own) |
| `fdcf06e` | Add pure liquidity analytics: price bands, microprice, execution-cost walk |
| `28fe45f` | Expose opt-in liquidity analytics and notional imbalance in get_orderbook |
| `92b35dc` | Use exact decimal arithmetic for the book walk and top-of-book imbalance |
| **`a1119c0`** | **Phase B checkpoint: v0.3.0** (version 0.3.0) |
| `3f9b420` | Add v0.2.1 / v0.3.0 engineering and test report |
| `f745910` | Fix audit findings: band overflow and float noise, stateless estimates, narrower liquidation merge |
| `ccdb290` | Add regression tests for the audit findings |
| (next) | Audit-response section of this report and README test counts |

Departures from the brief's suggested commit sequence: bands, microprice and the execution walk arrived in one commit (`fdcf06e`) because they are one pure module; commit `c9e87d7` also carries the `get_orderbook` description text and the exchange-capped slicing, which should have been separate.

## 18. Release readiness

- **v0.2.1**: already public (`7799838` on `origin/main`, tag `v0.2.1`). This work did not touch `main` or any tag. The liquidation merge defect M3 is in that release; see section 20 for the options.
- **v0.3.0**: release candidate is the branch head. Requires 0.2.1's changes; it cannot be released without them.
- No tag, release, npm publish or push was made from this session.

## 19. Recommended next actions

1. Review the 0.2.1 behaviour changes (section 8) and decide whether the uncached order book default is acceptable for heavy users.
2. Review and, if accepted, tag `7799838` as v0.2.1, then the head as v0.3.0.
3. Ask the PR #5 author to rebase after merge and to add the three new liquidation fields to the CSV columns.
4. Fix F1 by probing aliases with the smallest depth limit before the real request, or by resolving the symbol through the ticker endpoint first.
5. Watch a busy liquidation window on Binance to confirm or refute that the same order is ever pushed twice, and tune or remove the merge rule accordingly.
6. Verify the wider multiplier prefixes (10000, 1000000, 1M) and add them to `instrument` once established.
7. For v0.4.0 (cross-exchange liquidity ranking): the `analytics` block is already the same shape on all venues and states its quote currency and units; a per-underlying copy of band quantities would be the main addition needed.

## 20. Response to the independent audit

An independent read-only audit of this branch at `3f9b420` (Gemini 4 Neon; no commands executed by the auditor) rated v0.3.0 ship-with-fixes. This section maps each finding to its fix and test. Fixes are in commit `f745910`, tests in `ccdb290` (`test/audit-fixes.test.ts`, 70 tests, written and run by the tester). Suite after the fixes: 31 files, 1477 tests, 1477 passed, on two runs. Default `get_orderbook` output is unchanged: the 112-test regression against the v0.2.1 checkpoint passes without edits.

The audit was right on every finding listed here. Two statements in the earlier version of this report were wrong because of them: that analytics never fail a call (H1) and that there was no open correctness failure in Phase B (H1, M1).

| Finding | Accepted | Fix | Test (in `test/audit-fixes.test.ts` unless noted) |
| --- | --- | --- | --- |
| **H1** band guard checked notional but not quantity; overflow threw or emitted `Infinity` | Yes | All four sums are checked. A band with a sum that does not fit a double is returned with coverage `invalid` and `null` imbalances; the call succeeds. | Pure function and `analyzeLiquidity` with the audit's 3-bid and 2-bid books; tool call on Binance with levels as numbers and as decimal strings (8 tests). |
| **M1** band imbalances from raw float sums (9.25e-17 for 0.3 against 0.3) | Yes | Band sums are exact decimals converted once; imbalances come from the sums as reported (12 and 10 significant digits), the same rule as the top-level `depthImbalance`. | 0.1 + 0.2 against 0.3 gives exactly 0; a decimal-equal notional case gives exactly 0; 2,000-book property; tool-level reproducibility on three venues. The band property test in `test/analytics-bands.test.ts` now requires exact sums. |
| **M2** module-level cache broke purity when a caller mutated a level array | Yes | The cache is removed. The exact decimal view is created per call and shared only by the bands and estimates of that call. | The audit's mutation example in both forms, for `estimateExecution` and `analyzeLiquidity` (4 tests). |
| **M3** Binance merge rule: `EXPIRED`/`CANCELED` left an order open; key built from missing `q`/`p`; `FILLED` before a late `PARTIALLY_FILLED` double counted | Yes | An order is tracked only when original quantity, price, order type and time in force are all present and valid, with quantity and price compared as numbers. Only `NEW` and `PARTIALLY_FILLED` keep an order open; any other status, or none, closes it. A still-open state that arrives after a later state of the same order is dropped. | Terminal, missing and unknown statuses give two events totalling 1.4 (5 tests); missing `q`, `p`, order type or time in force never merge (8); `"10"` and `"10.0"` are one order; `FILLED` before a late partial gives one event of 10; unchanged behaviours re-checked. |
| **L2** overflow reported as `no_visible_liquidity`; filled notional summed in float | Yes | Fills are summed as exact decimals and converted once. A result that does not fit a double is `unavailable` with the new reason `not_computable`. | Buy 2 base on [[0.1, 1], [0.2, 5]] gives notional exactly 0.3 and VWAP exactly 0.15; the overflow and the 1e-320 underflow cases give `not_computable`. |
| **L3** `normalized` depth overflow failed the default call | Yes | A scaled value outside the double range is `null`; `toUnderlying` returns `null` for the same case. Ordinary values are computed exactly as before. | `toUnderlying(1e-300, 1e306, 1000)` is `null`; default tool call on a `1000PEPE` book succeeds with `normalized.bidDepth: null`. |
| **L4** `decimalImbalance` accepted negative input; zero-fill frame with bad price or time counted as ignored | Yes | Negative or non-finite input throws `RangeError`; such a frame is counted as malformed. | 4 input cases; 3 frame cases. |
| **I1** README slippage digits; coverage wording; `timestamp` comment; smoke script digits; stale test comment | Yes | README states the rounding per field (slippage 6 digits) and that only `coverage.upstreamLevelsRequested` reflects the deeper snapshot; CHANGELOG matches; the `OrderbookData.timestamp` comment names the field per venue (Bybit `ts`); smoke script uses 15 digits; test comment reworded. | Documentation only. The smoke script change was not run (no live calls in the fix round). |
| Report discrepancies (file counts, `mid` threshold, rounding table, commit row) | Yes | Corrected in sections 6, 8, 9, 11 and 17 of this report. | n/a |
| Audit test gaps 7 and 8 (environment parsing, mixed Hyperliquid coalescing) | Yes | Tests added; no code change needed. | 20 environment cases with clamping; one coalescing test. |
| **L1** band boundary uses a relative float tolerance of 1e-12 instead of an exact comparison | Yes, **not fixed** | Deferred. The midpoint is itself a float, so an exact boundary needs the midpoint carried as an exact decimal through the band code; it was not trivial and the audit rates it unlikely on venues with at most 10-digit prices. Effect when it occurs: a level within 1e-12 relative outside the boundary is counted inside, and coverage can read `partial` where it is `complete`. It errs toward withholding an imbalance, not toward over-claiming coverage. | None. |
| **I2 / F1** first lookup of an aliased symbol probes at the analytics depth | Yes, **not fixed** | Unchanged; already listed in section 15. | None. |

Notes for the reviewer:

- **M3 and the public v0.2.1.** The merge rule as released in v0.2.1 has the M3 defect: a liquidation that follows an `EXPIRED` or `CANCELED` order with the same symbol, side, quantity and price inside one window can be merged into it and lost. No repeated update has been observed on live data in any window watched during this work, so the practical exposure is unknown rather than shown to be zero. The fix exists only on this branch. Options: ship it with v0.3.0, or cut a v0.2.2 from `main` with just the liquidation change. Nothing was done to `main` or to the tag.
- **Remaining edge of the merge rule.** The feed has no order id. A second order with identical proxy fields, arriving in the same millisecond as a closed one and with an equal or smaller filled amount while still open, would be dropped as a late update. This is the narrow case the rule accepts.
- **Not re-verified live.** The audit fixes were verified with unit tests only. The last live run (section 13) was on `a1119c0`, before them. The changed paths are the band sums, the estimate totals and the liquidation merge rule; a short `scripts/smoke-orderbook.ts --analytics` run before release would close that gap.
- **Which new tests discriminate.** The tester could not run the new tests against the pre-fix commit in this environment. From reading the diff, the H1, M1 (pure), M2, M3 a to d, L2, `toUnderlying` and L4 tests would have failed before the fix. Four would not have: the tool-level M1 reproducibility check (6-digit rounding hid the noise), the L3 tool call (JSON already printed `null` for the overflow, though the call path differed), the `NaN`/`Infinity` input cases of L4, and the M3 e and f cases, which pin behaviour that was meant to stay the same.
- **Performance after the fix.** `analyzeLiquidity` on 1000 levels per side: 0.8 ms median with 8 bands, 1.2 ms with 8 bands and 10 estimates (was 0.5 ms typical before bands used exact sums).
- **`615b630` and `9b184c1`** are still separate commits. `7799838` is public, so the history below it was left alone.
