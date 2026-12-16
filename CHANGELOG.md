# Changelog

All notable changes to atlas-market-mcp. Versions follow semantic versioning. Nothing here is tagged or published until the release is approved.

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
