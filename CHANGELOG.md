# Changelog

All notable changes to atlas-market-mcp. Versions follow semantic versioning. Nothing here is tagged or published until the release is approved.

## 0.3.0 - Liquidity intelligence (unreleased)

Builds on 0.2.1. Everything here is additive: a call without the new inputs returns what 0.2.1 returns plus one field (`notionalImbalance`). There is no new tool and no new dependency. 0.2.1 can be released on its own from the Phase A checkpoint commit.

In a call that asks for analytics, `integrity` describes the deeper snapshot that is fetched for it, so a warning can refer to a level below the listed top N. In `coverage`, only `upstreamLevelsRequested` reflects the deeper request; the other fields still describe the listed `depth` levels, and `analytics.snapshotLevels` says how many levels were analysed.

### Added

- **`notionalImbalance`** on `get_orderbook`, next to `depthImbalance`: the same ratio with each level weighted by price x size. Present in default responses; `null` unless the book is `valid`.
- **Opt-in `analytics` block** on `get_orderbook`, requested with `analytics: true`, `bands_bps` or `estimates`:
  - `topOfBook`: midprice, microprice (a top-of-book quantity-weighted estimator), its deviation in price and bps, and the top-of-book quantity imbalance.
  - `depthBands`: observed bid and ask quantity and quote notional within 5, 10, 25 and 50 bps of the midpoint (or custom `bands_bps`), with coverage per side (`complete`, `partial`, `unknown`, `invalid`). Imbalances are given only for bands that are complete on both sides.
  - `executionEstimates`: a hypothetical market-order walk through the visible levels for up to 10 orders, in base or quote units, with VWAP, best and worst price, levels consumed, fill percentage, direction-adjusted slippage against the midpoint and the best price, and a status of `complete`, `partial`, `unavailable` or `invalid`.
  - `reliable`, `snapshotLevels`, `quoteCurrency` and a fixed list of `limitations`.
- New optional `get_orderbook` inputs: `analytics` (boolean, default `false`), `bands_bps` (1-8 numbers, 0.1-1000) and `estimates` (1-10 objects `{side, amount, amount_unit}`).
- When analytics are requested, one deeper snapshot is fetched: the venue's maximum, at most 1000 levels per side.

### Changed

- The `get_orderbook` tool description and the server instructions text describe the new metadata and analytics.

### Fixed after independent audit (before any 0.3.0 release)

- Liquidity bands: a quantity sum too large for a floating-point number made the call fail. Such a band is now reported with coverage `invalid`.
- Liquidity bands: sums are exact decimals and imbalances come from the sums as reported, so `0.1 + 0.2` against `0.3` gives exactly `0` instead of `9.25e-17`.
- Execution estimates no longer keep any state between calls, and a result that does not fit a floating-point number is `unavailable` with reason `not_computable`.
- `normalized`: a scaled value outside the floating-point range is `null` instead of failing the call.
- Binance liquidations (changes behaviour of 0.2.1): the rule that merges repeated updates of one order is narrower. An order is tracked only when its original quantity, price, type and time in force are all present; any status other than `NEW` or `PARTIALLY_FILLED` (for example `EXPIRED` or `CANCELED`) closes it, so a later liquidation with the same figures is counted separately; and a late partial update that arrives after the final one is not counted twice. A zero-fill frame with a bad price or time is counted as malformed, not ignored.

### Known limitation

- The top-level `mid` keeps its 0.2.x rounding to 12 significant digits so default output stays unchanged. If an exchange ever sent prices with more than 12 significant digits, the rounded `mid` could sit a hair outside the spread; `analytics.topOfBook.midprice` (15 digits, contained in the spread) does not have this problem. No supported exchange sends such prices.

### Not included

Persistent WebSocket order books, order book history, heatmaps, spoofing, absorption or iceberg detection, predictive signals, cross-exchange liquidity ranking (planned for 0.4.0), order execution and authentication are out of scope.

## 0.2.1 - Order book reliability and data integrity (unreleased)

No new tools, no new inputs and no new dependencies. `get_orderbook` gains fields; a few existing fields change on malformed or degenerate books, as listed under "Changed".

### Added

- **Strict order book validation**, shared by all three adapters. Prices must be finite and above zero, sizes finite and not negative, numeric strings plain decimals, levels well formed, and each price unique per side. A snapshot that fails is rejected with `upstream_error`.
- **`integrity`** on `get_orderbook`: `status` (`valid`, `locked`, `crossed`, `one_sided`, `empty`), `analyticsValid` and machine-readable `warnings`.
- **`freshness`** on `get_orderbook`: exchange timestamp, matching-engine timestamp, `fetchedAt`, `servedAt`, `snapshotAgeMs`, `retrievalAgeMs`, `cacheHit`, `requestCoalesced`, and a `status` of `fresh`, `stale` or `unknown` with a reason.
- **`instrument`** and **`normalized`** on `get_orderbook`: exchange instrument unit, underlying asset, quote and settle currency, contract multiplier and its basis, and the same top-of-book and depth per one underlying asset.
- **`coverage`** on `get_orderbook`: requested, effective and exchange-maximum levels, levels returned per side, `exchangeCapped` and `fullBookKnown`.
- **`quoteCurrency`, `bidDepthQuote`, `askDepthQuote`**: depth notional with its currency stated.
- Liquidation events carry `qty_basis`; Binance events also carry `order_qty` and `last_filled_qty`. Rows carry `stats.mergedUpdates`.
- Settings `ATLAS_MARKET_ORDERBOOK_CACHE_TTL_MS` (default `0`) and `ATLAS_MARKET_ORDERBOOK_STALE_MS` (default `5000`).

### Changed

- **Order book responses are no longer cached by default.** Each `get_orderbook` call fetches a new snapshot. Identical calls in flight at the same time still share one upstream request. All other tools keep the 3 s cache.
- Malformed order book levels (negative size, zero or negative price, duplicate price, malformed numeric string) now fail with `upstream_error`. Before, a negative size could produce an imbalance outside -1 to +1.
- Zero-size levels are dropped before any calculation.
- Crossed book: `mid`, `spreadBps` and `depthImbalance` are `null` (they were computed before). `spread` keeps the observed negative value.
- Locked book: `depthImbalance` is `null`.
- One-sided book: `depthImbalance` is `null` (it was +1 or -1) and the missing side's depth fields are `null` (they were `0`).
- Empty book: depth fields are `null` (they were `0`).
- `timestamp` is `null` when the exchange value is not a plausible epoch-millisecond integer.
- `depthImbalance` is computed from the depth sums as reported, so equal reported depths give exactly `0`.
- Bybit maximum order book depth is 1000 levels, as documented by Bybit (the adapter used 500).
- Binance liquidations: the COIN-M filter reads the symbol type `st` both inside the order object, where live frames carry it, and at event level, where Binance's documentation shows it. Behaviour on live traffic is unchanged; the documented placement is now covered too.
- Binance liquidations: a symbol type of `"1"` (string) is accepted as USDS-M; any other present value, including `null`, is ignored.
- Binance liquidations: an order with nothing filled yet (`z` of 0) produces no event and is counted in `stats.ignored`. A present but malformed average price makes the event malformed instead of falling back to the order price.
- Liquidation price and quantity strings must be plain decimals; values such as `"1e3"` or `"0x10"` are treated as malformed. Events with an implausible time or a notional that is not a finite plausible amount (above 1e12 in quote currency) are skipped as malformed instead of failing the frame or serializing `null`.
- `spread` is rounded to the decimal places of the two prices, so `100.00000002 - 100.00000001` reports `1e-8` where it reported `1.0000001e-8`. `spreadBps` follows from it.
- Already on main since the 0.2.0 version bump: liquidation summary totals are the sum of the per-event notionals rounded to cents, exact while a side's total is below 2^53 cents.

### Fixed

- **Binance liquidations, quantity.** Notional used the original order quantity. It now uses the accumulated filled quantity, and a repeated update of an order that is still filling is not counted twice.
- **Bybit liquidations, reconnect.** Subscription rejections from before a reconnect no longer count against the new connection, which could turn a partial rejection into a failure of the whole feed.
