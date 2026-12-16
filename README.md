<p align="center">
  <img src="assets/hero.png" alt="atlas-market-mcp: keyless crypto market data for your AI agent" width="100%">
</p>

<p align="center"><img src="assets/works-with.png" alt="Works with Claude Code, Claude Desktop, Cursor and Codex" width="100%"></p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green" alt="License: MIT"></a>
  <a href="https://modelcontextprotocol.io"><img src="https://img.shields.io/badge/MCP-server-6f42c1" alt="MCP server"></a>
  <img src="https://img.shields.io/badge/language-TypeScript-3178c6?logo=typescript&logoColor=white" alt="TypeScript">
  <img src="https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js&logoColor=white" alt="Node >=20">
  <img src="https://img.shields.io/badge/tests-1477%20passing-brightgreen" alt="Tests: 1477 passing">
  <a href="https://x.com/intent/post?text=Keyless%20crypto%20market-data%20MCP%20server%3A%20funding%2C%20OI%2C%20orderbook%2C%20basis%20and%20live%20liquidations%20for%20Claude%2FCursor%20agents.&url=https%3A%2F%2Fgithub.com%2FAtlas-AT%2Fatlas-market-mcp&via=traderatlas_"><img src="https://img.shields.io/badge/Share%20on%20X-000000?style=social&logo=x&logoColor=black" alt="Share on X"></a>
</p>

# atlas-market-mcp

**Keyless crypto perp market data for AI agents.** An [MCP](https://modelcontextprotocol.io) server that gives Claude, Codex, Cursor and any other MCP client live funding rates, open interest, order books, tickers and basis from **Binance USDS-M futures**, **Bybit linear** and **Hyperliquid**, plus liquidations observed live on Binance and Bybit. It runs locally over stdio, reads only public endpoints, and needs no API keys, no accounts and no wallets.

> Public data only, not financial advice.

## Features

- **No API keys, no accounts, no wallets.** Public REST endpoints and public WebSocket market feeds only.
- **Read-only.** There is no order placement and no private endpoint anywhere in the code.
- **Seven tools** covering funding, open interest, order book, ticker, cross-exchange funding spread, basis and live liquidations.
- **Three venues in one call.** Binance USDS-M, Bybit linear and Hyperliquid, queried in parallel. Symbols are accepted in any common form (`BTC`, `BTCUSDT`, `BTC-USDT`, `BTC/USDT`).
- **Honest by design.** If an exchange does not expose something publicly, the tool says so (`not_supported`) instead of inventing data.
- **Typed errors.** Geo-blocks, rate limits, timeouts and unknown symbols come back as structured tool results, never as protocol crashes.

## How it works

<p align="center">
  <img src="assets/how-it-works.png" alt="Diagram: AI agent, MCP over stdio, atlas-market-mcp, public Binance, Bybit and Hyperliquid endpoints plus public liquidation WebSocket streams" width="100%">
</p>

Your MCP client starts `atlas-market-mcp` as a local process and talks to it over stdio. Each tool call fans out to the public endpoints of the exchanges you ask for and returns JSON as text. Liquidations are the one exception: no exchange publishes them over keyless REST, so `get_recent_liquidations` opens read-only public WebSockets for a short window and closes them again.

## Quickstart

<p align="center">
  <img src="assets/quickstart.png" alt="Quickstart: requirements, add to your client, ask your agent, or build from a clone" width="100%">
</p>

Requires **Node.js 20 or newer** and **git**. This package is **not published to npm**. `npx` clones the repo from GitHub, installs its dependencies and runs the `prepare` script, which builds `dist/`.

### Claude Code

```bash
claude mcp add atlas-market -- npx -y github:Atlas-AT/atlas-market-mcp
```

### Claude Desktop

Add this to `claude_desktop_config.json`, then restart Claude Desktop:

```json
{ "mcpServers": { "atlas-market": { "command": "npx", "args": ["-y", "github:Atlas-AT/atlas-market-mcp"] } } }
```

### Cursor

Add this to `.cursor/mcp.json` (project) or `~/.cursor/mcp.json` (global):

```json
{ "mcpServers": { "atlas-market": { "command": "npx", "args": ["-y", "github:Atlas-AT/atlas-market-mcp"] } } }
```

### Codex

Add this to `~/.codex/config.toml`:

```toml
[mcp_servers.atlas-market]
command = "npx"
args = ["-y", "github:Atlas-AT/atlas-market-mcp"]
```

### Or build from a local clone

```bash
git clone https://github.com/Atlas-AT/atlas-market-mcp.git
cd atlas-market-mcp
npm install && npm run build
```

Then point your client at the built file, using the absolute path to the clone:

```bash
claude mcp add atlas-market -- node /path/to/atlas-market-mcp/dist/index.js
```

```json
{ "mcpServers": { "atlas-market": { "command": "node", "args": ["/path/to/atlas-market-mcp/dist/index.js"] } } }
```

```toml
[mcp_servers.atlas-market]
command = "node"
args = ["/path/to/atlas-market-mcp/dist/index.js"]
```

(The JSON form works for both Claude Desktop and Cursor; the TOML form is for Codex.) You can also run the server directly with `node dist/index.js`; it speaks MCP on stdin/stdout.

## Tools

<p align="center">
  <img src="assets/tools.png" alt="Seven read-only tools: get_funding, get_open_interest, get_orderbook, get_recent_liquidations, get_ticker, compare_funding, get_basis" width="100%">
</p>

| Tool | Input | Returns |
| --- | --- | --- |
| `get_funding` | `symbols[]`, `exchanges?` | Funding rate per interval, interval hours, annualized %, next funding time, mark price. Hyperliquid also returns `predictedFundingRate`. |
| `get_open_interest` | `symbols[]`, `exchanges?` | Open interest in base units and USD. |
| `get_orderbook` | `symbol`, `exchange`, `depth=10`, `analytics=false`, `bands_bps?`, `estimates?` | Top N bids/asks, best bid/ask, mid, spread (absolute and bps), bid/ask depth, quantity and notional imbalance, plus machine-readable `integrity`, `freshness`, `instrument` and `coverage` blocks. See [Order book reliability](#order-book-reliability). Optional `analytics`: microprice, liquidity within price bands and hypothetical execution-cost estimates. See [Liquidity analytics](#liquidity-analytics). |
| `get_recent_liquidations` | `symbol?`, `exchange?`, `window_seconds=10` | Liquidations **observed live** on Binance and Bybit public WebSocket feeds during a short window (1-30 s): one row per event plus count and notional by side, per exchange and overall. Not historical. Hyperliquid returns `not_supported`. |
| `get_ticker` | `symbols[]`, `exchanges?` | Price, 24h change %, 24h volume (base and USD). |
| `compare_funding` | `symbols[]`, `annualize=true`, `exchanges?` | Symbols ranked by cross-exchange funding spread (highest minus lowest), with per-exchange rates. |
| `get_basis` | `symbols[]`, `exchanges?` | Mark vs index price: basis in absolute terms, bps and %. |

Parameter notes:

- `symbols` takes 1-20 symbols; `exchanges` is any of `binance`, `bybit`, `hyperliquid` and defaults to all three.
- `depth` is 1-50 levels per side (default 10). Hyperliquid returns at most 20; `coverage` reports the cap.
- `analytics` (default `false`) adds the `analytics` block. `bands_bps` is 1-8 band half-widths from 0.1 to 1000 bps (default 5, 10, 25, 50). `estimates` is 1-10 hypothetical orders `{side, amount, amount_unit}`. Giving `bands_bps` or `estimates` turns analytics on.
- `window_seconds` is 1-30 (default 10). Omit `symbol` to watch the whole market.
- `annualize` (default `true`) ranks by annualized %; `false` ranks by the 8h-equivalent %.
- Unknown argument keys are rejected. Every tool returns JSON as text.

### Support matrix

| Capability | Binance USDS-M | Bybit linear | Hyperliquid |
| --- | --- | --- | --- |
| Funding rate + next funding time | Yes | Yes | Yes (hourly) |
| Open interest | Yes | Yes | Yes |
| Order book | Yes | Yes | Yes (max 20 levels per side) |
| Ticker | Yes | Yes | Yes (`lastPrice` is the book mid) |
| Basis (mark vs index) | Yes | Yes | Yes (index = oracle price) |
| **Liquidations (live window)** | **Yes** (WebSocket) | **Yes** (WebSocket) | **No** (no public feed) |

## Sample output

Real output from the built server, captured live on **2026-12-15 at 19:14 UTC** (about 30 seconds end to end). Nothing is mocked or edited; the numbers will differ every time you run it.

<p align="center">
  <img src="assets/sample-funding.png" alt="compare_funding for BTC, ETH, SOL and HYPE, annualized percent, with spread, highest and lowest exchange" width="49%">
  <img src="assets/sample-open-interest.png" alt="get_open_interest for BTC on Binance, Bybit and Hyperliquid" width="49%">
</p>
<p align="center">
  <img src="assets/sample-orderbook.png" alt="get_orderbook for BTC on Binance: top five levels, spread, depth and imbalance" width="49%">
  <img src="assets/sample-liquidations.png" alt="get_recent_liquidations over a 30 second window: four events, Hyperliquid not supported" width="49%">
</p>

Data conventions: `fundingRate` is a fraction per funding interval (0.0001 = 0.01%) and is the rate currently expected at the next settlement. `annualizedPct` is simple annualization (rate x settlements per year, no compounding). Positive funding means longs pay shorts. `depthImbalance` is (bid depth - ask depth) / (bid depth + ask depth) by quantity over the returned levels, so positive means more resting bids than asks. It describes resting orders in one snapshot, not executed buying or selling. The liquidation sample above was a quiet 30 seconds, which is why it shows only four small events.

## Example prompts

- "What's getting liquidated right now?" (listens to Binance and Bybit for a few seconds; see [Liquidations](#liquidations))
- "Watch SOL liquidations for 30 seconds. Are longs or shorts getting hit?"
- "Where is BTC funding most negative?"
- "Compare funding for BTC, ETH, SOL and HYPE across exchanges and rank the spreads."
- "How much open interest is in SOL on each exchange?"
- "Show me the top 20 levels of the ETH book on Hyperliquid. Are there more resting bids or asks?"
- "How much BTC liquidity is resting within 10 and 25 bps of the mid on Binance, and does the snapshot cover those bands?"
- "What would a 100,000 USDT market buy of BTC cost against the visible Binance book right now?"
- "Which of these perps trades at the biggest premium to index: BTC, ETH, DOGE, kPEPE?"

## Order book reliability

`get_orderbook` returns one public REST snapshot. Three separate questions decide how far its numbers can be trusted, and each has its own block in the response: is the snapshot structurally sound (`integrity`), how old is it (`freshness`), and how much of the book does it cover (`coverage`). A structurally valid snapshot can still be stale or shallow.

### Validation

Every venue goes through the same checks before anything is calculated. A snapshot that fails is rejected with an `upstream_error`; nothing is clamped or repaired.

- Prices must be finite and greater than zero. Sizes must be finite and not negative.
- Numeric strings must be plain decimals (`"0.00123"`), which is what all three exchanges document. Empty or whitespace-only strings, signs, exponents, hex, `NaN` and `Infinity` are rejected.
- A level must be a `[price, size]` pair (Binance, Bybit) or a `{px, sz}` object (Hyperliquid).
- A price may appear once per side. Duplicates are rejected, never added together.
- Levels with size 0 are dropped before best bid/ask, depth or imbalance are computed. Sides are sorted best-first.
- No `NaN` or `Infinity` is ever serialized, and `depthImbalance` is always within -1 and +1 without clamping.

### `integrity`

```json
"integrity": { "status": "valid", "analyticsValid": true, "warnings": [] }
```

| `status` | Meaning | `bestBid` / `bestAsk`, levels | `mid` | `spread` | `spreadBps` | depth fields | `depthImbalance` |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `valid` | Two-sided, best bid below best ask | as observed | yes | yes | yes | yes | yes (also `notionalImbalance`) |
| `locked` | Best bid equals best ask | as observed | yes | `0` | `0` | yes | `null` |
| `crossed` | Best bid above best ask | as observed | `null` | negative, as observed | `null` | observed sums | `null` |
| `one_sided` | Only bids or only asks came back | as observed | `null` | `null` | `null` | missing side is `null` | `null` |
| `empty` | No levels came back | `null` | `null` | `null` | `null` | `null` | `null` |

`analyticsValid` is `true` only for `valid`. A crossed or locked book is an inconsistent or transitional snapshot, not actionable liquidity. A one-sided book says a side was missing from this snapshot, not that the market has a direction. An empty book says nothing was returned, not that the market has zero liquidity. `warnings` is a list of `{code, message}` with the codes `crossed_book`, `locked_book`, `one_sided_book`, `empty_book`, `zero_size_levels_removed` and `levels_reordered`.

Compatibility: before 0.2.1 a crossed book still returned `mid`, `spreadBps` and `depthImbalance`, a one-sided book returned an imbalance of +1 or -1, and an empty side returned a depth of `0`. Those values are now `null`.

### `freshness`

```json
"freshness": {
  "exchangeTimestamp": 1797377883194, "matchingEngineTimestamp": 1797377883191,
  "fetchedAt": "2026-12-15T23:38:03.440Z", "servedAt": "2026-12-15T23:38:03.441Z",
  "snapshotAgeMs": 247, "retrievalAgeMs": 1, "cacheHit": false, "requestCoalesced": false,
  "status": "fresh", "statusReason": null, "staleAfterMs": 5000
}
```

- All timestamps ending in `Timestamp` are epoch milliseconds; `fetchedAt` and `servedAt` are ISO 8601 strings; fields ending in `Ms` are durations in milliseconds.
- `exchangeTimestamp` is when the exchange produced the snapshot: Binance `E` (message output time; `T` if `E` is unusable), Bybit `ts` (`cts` if `ts` is unusable), Hyperliquid `time`. `matchingEngineTimestamp` is Binance `T` or Bybit `cts`, and `null` on Hyperliquid.
- `fetchedAt` is when this server received the response. `servedAt` is when the tool response was built. The top-level `asOf` equals `servedAt`: it is the response time, not the time of the market data. The top-level `timestamp` is kept for compatibility (Binance `T`, or `E` if `T` is unusable; Bybit `ts`; Hyperliquid `time`).
- `snapshotAgeMs` is `servedAt - exchangeTimestamp`. It includes network latency and any difference between your clock and the exchange's, so a small negative value is possible.
- `retrievalAgeMs` is `servedAt - fetchedAt`: how long the snapshot sat inside this server. It is near zero unless the response came from the order book cache or waited on a shared request.
- `status` is `fresh`, `stale` (older than `staleAfterMs`, default 5000 ms) or `unknown`. `statusReason` explains anything other than `fresh`: `missing_exchange_timestamp`, `invalid_exchange_timestamp`, `future_exchange_timestamp` (more than 1000 ms ahead of the retrieval time), `snapshot_age_exceeds_threshold` or `retrieval_age_exceeds_threshold`.
- If the exchange sends no usable timestamp, `snapshotAgeMs` is `null` and the status is `unknown`. The local time is never substituted for it. The one exception to `unknown` is a cached response that has sat in this server longer than `staleAfterMs`: that is known to be old from the local clock alone, so it is reported `stale`.
- Order book responses are **not cached** by default, so every call fetches a new snapshot. Identical calls that are in flight at the same moment still share one upstream request; the ones that joined it report `requestCoalesced: true`. If you enable the order book cache (see [Configuration](#configuration)), hits report `cacheHit: true` and keep the original `fetchedAt`. A failed request never falls back to an older response.

### `instrument` and units

```json
"instrument": {
  "requestedSymbol": "PEPE", "exchangeSymbol": "1000PEPEUSDT", "exchangeBaseAsset": "1000PEPE",
  "baseAsset": "PEPE", "quoteAsset": "USDT", "settleAsset": "USDT", "marketType": "linear_perpetual",
  "contractMultiplier": 1000, "multiplierBasis": "symbol_convention",
  "quantityUnit": "exchange_instrument", "priceUnit": "quote_per_exchange_instrument"
}
```

- Every price and size in the response is in **exchange instrument units**, exactly as the exchange sent it. For `1000PEPEUSDT` (Binance, Bybit), `SHIB1000USDT` (Bybit) and `kPEPE` (Hyperliquid) one unit is 1000 of the underlying, so `contractMultiplier` is 1000.
- `normalized` repeats best bid, best ask, mid and depth per **one underlying asset** (prices divided by the multiplier, sizes multiplied by it). Quote notional is the same in both forms. Each value is `null` exactly when the field it is derived from is `null` (see the `integrity` table).
- No exchange publishes a multiplier field for these markets. The 1000x factor comes from the symbol convention (`multiplierBasis: "symbol_convention"`). Other numeric prefixes such as `10000SATS`, `1000000MOG` or `1MBABYDOGE` are reported with `contractMultiplier: null`, `multiplierBasis: "unknown"` and `normalized: null` instead of being guessed.
- `quoteCurrency`, `bidDepthQuote` and `askDepthQuote` give depth notional in the market's quote currency: USDT on Binance and Bybit, USD on Hyperliquid (quoted in USD, settled in USDC). USDT, USDC and USD are not treated as equal and nothing is converted. The older `bidDepthUsd` and `askDepthUsd` hold the same numbers and are kept for compatibility; read them as quote-currency amounts. All four are the sum of `price x size` over the returned levels of that side, and `null` when that side returned no levels.
- This server always queries the USDT market on Binance and Bybit. If you ask for `BTC-USDC`, `instrument.warnings` tells you the USDT market was used.

### `coverage`

```json
"coverage": {
  "requestedLevels": 50, "effectiveRequestedLevels": 20, "exchangeMaxLevels": 20, "upstreamLevelsRequested": 20,
  "returnedLevels": { "bids": 20, "asks": 20 }, "exchangeCapped": true, "fullBookKnown": false
}
```

`exchangeMaxLevels` is 1000 on Binance and Bybit and 20 on Hyperliquid. `fullBookKnown` is always `false`: a REST snapshot is a top-N view, and getting fewer levels than you asked for does not prove the whole book was captured. On Binance and Bybit, Retail Price Improvement (RPI) orders are excluded from this endpoint by the exchange, and hidden or iceberg liquidity is never visible on any venue.

## Liquidity analytics

`get_orderbook` can add an `analytics` block computed from the same snapshot. It is off by default so ordinary responses stay small. Everything in it is deterministic arithmetic over resting orders at one instant.

When analytics are requested the server makes **one** deeper upstream request: the venue's maximum, at most 1000 levels per side (Binance 1000 at request weight 20 of 2400 per minute, Bybit 1000, Hyperliquid 20). `analytics.snapshotLevels` says how many levels were analysed. The listed `bids`/`asks` and the top-level figures still cover `depth` levels. No exchange limit is bypassed and nothing beyond the fetched levels is assumed.

`analytics.reliable` is `true` only when `integrity.status` is `valid` and `freshness.status` is `fresh`. For any other integrity status the derived analytics are withheld: microprice and imbalances are `null`, band coverage is `invalid` and execution estimates are `unavailable`. Only raw observations remain (the best bid and ask sizes, and the midprice of a locked book).

In an analytics call, `integrity` describes the deeper snapshot that was fetched, so a warning such as `zero_size_levels_removed` can refer to a level below the listed top N. In `coverage`, only `upstreamLevelsRequested` reflects the deeper request; `requestedLevels`, `effectiveRequestedLevels`, `returnedLevels` and `exchangeCapped` still describe the listed `depth` levels. Use `analytics.snapshotLevels` for how many levels the analytics saw.

Band quantities and estimate fills are in exchange instrument units, like every other size in the response. For `1000PEPEUSDT` or `kPEPE` that is units of 1000 PEPE; multiply by `instrument.contractMultiplier` for underlying units. Notionals are in `quoteCurrency` and need no conversion.

### What the terms mean

| Term | What it is | What it is not |
| --- | --- | --- |
| Resting liquidity | Orders waiting in the book at the snapshot instant. | Trades. Orders can be cancelled before anyone trades against them. |
| Executed order flow | Trades that happened. This server does not report it from the order book. | Anything derivable from a single book snapshot. |
| Quantity imbalance (`depthImbalance`, `quantityImbalance`) | (bid quantity - ask quantity) / (bid quantity + ask quantity), from -1 to +1. | Buying or selling pressure that was executed. |
| Notional imbalance (`notionalImbalance`) | The same ratio with each level weighted by price x size, in quote currency. It differs from the quantity imbalance when levels sit at different prices. | A different signal of direction; it is the same resting orders, weighted by value. |
| Microprice | A top-of-book estimator that weights the best bid and ask by the size on the opposite side. | A calibrated predictive model, a forecast of the next price, or a trading signal. |
| Snapshot-based execution estimate | The cost of walking the visible levels of this snapshot with a hypothetical market order. | A realized execution cost. It excludes fees, latency, cancellations, hidden liquidity, market reaction and exchange order rules. |

A single REST snapshot cannot show spoofing, absorption, iceberg orders, aggressive buying or selling, CVD or directional conviction, and this server does not claim to detect any of them.

### Top of book and microprice

```
microprice = (bestAsk x bestBidQuantity + bestBid x bestAskQuantity) / (bestBidQuantity + bestAskQuantity)
```

`analytics.topOfBook` holds `bestBidQuantity`, `bestAskQuantity`, `midprice`, `microprice`, `micropriceDeviation` (microprice - midprice, in quote currency per exchange instrument unit), `micropriceDeviationBps` and `quantityImbalance` (best bid size against best ask size). More size on the bid moves the microprice towards the ask, and the other way round; equal sizes give the midpoint. A valid microprice always lies between the best bid and the best ask. It needs a valid two-sided book. For crossed, locked, one-sided and empty books `microprice`, its deviation and `quantityImbalance` are `null`; `bestBidQuantity` and `bestAskQuantity` still show what was observed, and a locked book keeps its `midprice`. The deviation is computed as spread x imbalance / 2, with the size difference and sum taken in exact decimal arithmetic. That is the same quantity as microprice - midprice without the loss of precision from subtracting nearly equal numbers.

### Liquidity bands

For midpoint `M` and band `B` in basis points, the band runs from `M x (1 - B/10000)` to `M x (1 + B/10000)`. Bids at or above the lower bound and asks at or below the upper bound are inside it. Bands are cumulative: the 25 bps band includes the 10 bps band.

```json
{ "bps": 10, "lowerBound": 44149.05675, "upperBound": 44237.44325,
  "coverage": { "bids": "complete", "asks": "partial", "overall": "partial" },
  "observed": { "bidQuantity": 152.4, "askQuantity": 98.1, "bidNotional": 6731000, "askNotional": 4336000, "bidLevels": 402, "askLevels": 1000 },
  "quantityImbalance": null, "notionalImbalance": null }
```

- `observed` is the liquidity seen inside the band in this snapshot: quantities in exchange instrument units, notionals in `quoteCurrency`.
- `coverage` is decided separately for bids and asks.
  - `complete`: the snapshot contains a level beyond the band boundary, so every visible level inside the band is counted.
  - `partial`: the snapshot ends inside the band. The observed figures are a **lower bound**; more liquidity may rest between the deepest returned level and the boundary.
  - `unknown`: that side has no levels.
  - `invalid`: there is no valid midpoint (the book is not `valid`), the band width is not usable, or a sum inside the band does not fit a floating-point number. The band's `observed` figures are then zero placeholders, not measurements.
- Band sums are taken in exact decimal arithmetic. The imbalances are computed from the sums as reported (12 significant digits for quantities, 10 for notionals), the same way as the top-level `depthImbalance`, so equal reported sides give exactly `0`.
- `quantityImbalance` and `notionalImbalance` are given only when both sides are `complete`. For a partial band they are `null`, because a ratio built from a truncated side reflects where the snapshot stopped, not the market.
- `complete` refers to the visible public book. Hidden and iceberg orders, and RPI orders on Binance and Bybit, are never part of it.
- Hyperliquid returns at most 20 levels per side, so wide bands on Hyperliquid are usually `partial`. Deep, dense books such as BTC on Binance can also be `partial` at 25 or 50 bps even with 1000 levels.

### Execution estimates

Each entry of `estimates` is `{ "side": "buy" | "sell", "amount": number, "amount_unit": "base" | "quote" }`.

- A **buy** consumes asks from the lowest price upward. A **sell** consumes bids from the highest price downward. The last level can be consumed in part.
- `amount_unit: "base"` means `amount` is a quantity in exchange instrument units, the same unit as level sizes (BTC for `BTCUSDT`, units of 1000 PEPE for `1000PEPEUSDT`).
- `amount_unit: "quote"` means `amount` is quote currency. For a buy it is the amount to **spend**; for a sell it is the **proceeds** to raise.

Each estimate returns `requestedAmount`, `amountUnit`, `quoteCurrency`, `status`, `reason`, `filledQuantity`, `filledQuoteNotional`, `unfilledAmount` (in the requested unit), `fillPct` (0-100), `vwap`, `bestPrice`, `worstPrice`, `levelsConsumed`, `slippageVsMidBps` and `slippageVsBestBps`.

```
buy:  slippage bps = (vwap - reference) / reference x 10000
sell: slippage bps = (reference - vwap) / reference x 10000
```

A positive value is an adverse cost. The references are the midpoint and the best executable price (best ask for a buy, best bid for a sell).

| `status` | Meaning |
| --- | --- |
| `complete` | The whole amount was filled from visible levels. |
| `partial` | The visible levels ran out (`reason: insufficient_visible_depth`). The figures cover only the part that could be filled. This is a statement about the snapshot, not about how much liquidity the exchange has. |
| `unavailable` | No estimate was made: the snapshot is not `valid` (`snapshot_not_valid`), is known to be stale (`snapshot_stale`), the side has no levels (`no_visible_liquidity`), or a total does not fit a floating-point number (`not_computable`; only with sizes or prices far outside anything an exchange lists). |
| `invalid` | The amount is not a finite number above zero and at most 1e15, or the side or unit is not recognised. Through the MCP tool such input is rejected as `invalid_input` before any request is made. |

The walk runs in exact decimal arithmetic, with no tolerance: an order that exactly matches the visible depth is `complete` and does not touch the next level, and an order one size step larger is `partial` by exactly that step. Which levels are consumed, and whether the order completes, is decided exactly. The filled totals are summed exactly and converted once. `vwap` and slippage are ordinary floating-point divisions of them. Display rounding: filled totals, `unfilledAmount` and `vwap` to 15 significant digits, `fillPct` to 10, both slippage figures to 6. For a partial fill, `vwap` and both slippage figures describe only the filled part.

Nothing is extrapolated beyond the visible levels and no fill is invented. These are hypothetical figures for one snapshot, not execution guarantees. No order is ever placed.

### Agent usage examples

1. **Inspect BTC liquidity within 10 and 25 bps.** `get_orderbook {"symbol":"BTC","exchange":"binance","bands_bps":[10,25]}`. Read `analytics.depthBands[].observed`, and check each band's `coverage` first.
2. **Compare observed bid and ask liquidity around the midpoint.** Same call with `"analytics":true`. Use a band's `quantityImbalance` and `notionalImbalance` only when its `coverage.overall` is `complete`. Describe the result as resting orders ("more resting bids than asks within 10 bps"), not as buying pressure.
3. **Estimate the hypothetical cost of a 100,000 USDT BTC buy.** `get_orderbook {"symbol":"BTC","exchange":"binance","estimates":[{"side":"buy","amount":100000,"amount_unit":"quote"}]}`. Report `vwap`, `slippageVsMidBps` and `status`, and say that fees, latency and hidden liquidity are excluded.
4. **Check whether the snapshot covers the band you care about.** Look at `analytics.depthBands[].coverage`. `partial` means the figures are a lower bound; say so, and do not quote an imbalance for that band.
5. **Explain why a one-sided or crossed snapshot supports no directional conclusion.** When `integrity.status` is `one_sided`, a side is missing from this snapshot, which can be an upstream gap; it is not evidence that nobody wants to trade that side. When it is `crossed`, the snapshot is internally inconsistent. In both cases `analyticsValid` is `false`, imbalances and microprice are `null` and execution estimates are `unavailable`.

## Liquidations

No exchange here publishes liquidations over keyless public REST, so `get_recent_liquidations` watches the **public WebSocket feeds** instead. Each call opens a read-only socket per exchange, listens for `window_seconds` (default 10, 1-30), closes the sockets and returns what it saw. The call takes the window plus one to three seconds of setup, so allow for that in client timeouts.

| Exchange | Feed | Notes |
| --- | --- | --- |
| **Binance USDS-M** | `wss://fstream.binance.com/market/ws` (`<symbol>@forceOrder`, or `!forceOrder@arr` for the whole market) | Binance pushes at most one liquidation per symbol per second (the largest in that interval), so totals are a lower bound. The whole-market stream also carries USDC-margined contracts; use `exchangeSymbol` to tell them apart. |
| **Bybit linear** | `wss://stream.bybit.com/v5/public/linear` (`allLiquidation.<symbol>`) | Pushes every liquidation. There is no all-market topic: without a `symbol` the tool subscribes to the 500 most-traded USDT perps by 24h turnover. |
| **Hyperliquid** | none | Not supported. There is no public all-market liquidation feed. |

Each event is normalised to:

```json
{ "exchange": "binance", "symbol": "BTC", "exchangeSymbol": "BTCUSDT", "side": "long_liquidated",
  "price": 45210.5, "qty": 0.25, "notional_usd": 11302.63, "time": "2026-12-15T15:53:21.138Z", "time_ms": 1797350001138,
  "qty_basis": "cumulative_filled", "order_qty": 0.25, "last_filled_qty": 0.1 }
```

`side` says whose position was closed out: `long_liquidated` or `short_liquidated`.

`qty` is the quantity that actually executed, in base units of the exchange contract (for `1000PEPEUSDT`, units of 1000 PEPE). `notional_usd` is `price x qty` in the contract's quote currency (USDT, or USDC for USDC-margined Binance contracts); the `usd` in the name is historical and nothing is converted. Each event carries `qty_basis` to say which exchange field `qty` came from:

- Binance: `cumulative_filled`, the accumulated filled quantity (`z`) of the liquidation order. `order_qty` (original quantity, `q`) and `last_filled_qty` (quantity of the most recent fill, `l`) are listed next to it in the same units as `qty`. `price` is the average fill price (`ap`), or the order price when Binance sends no average or an average of 0. If Binance sends no filled quantity the original quantity is used and `qty_basis` is `original_order`. An order with nothing filled yet is skipped and counted in `stats.ignored`.
- Bybit: `executed`, the executed size (`v`).

A Binance order that is pushed again while it is still filling updates the event already listed instead of being added a second time; `stats.mergedUpdates` counts those. The feed carries no order id, so an order is recognised by symbol, side, original quantity, price, order type and time in force. On the Binance whole-market stream, COIN-M events (`st: 2`) are ignored because their sizes are in contracts. Live frames carry `st` inside the order object while Binance's documentation shows it at event level; the filter honours both. An event with a malformed number, an implausible time or a notional that is not a finite plausible amount is skipped and counted in `stats.malformedSkipped`; the other events in the same frame are kept.

## Limits

<p align="center">
  <img src="assets/limits.png" alt="Honest limits: Hyperliquid liquidations unsupported, liquidations are a live 1-30 second window with no history buffer, public rate limits apply" width="100%">
</p>

- **Hyperliquid liquidations are unsupported.** Its public API has no all-market liquidation feed, so the tool returns `not_supported` for it rather than inferring anything.
- **Liquidations are a live window, not history.** You get what happened while the tool was listening (1-30 s, default 10 s). There is no backfill and no rolling buffer, and a quiet market can return an empty window.
- **Public rate limits apply.** The server uses an 8 s timeout per request, a 3 s response cache (order books are not cached), and at most 4 concurrent requests per exchange. Heavy polling can still hit an exchange's public limits (`rate_limited`).
- **Region blocks.** Binance blocks US IPs (HTTP 451) and Bybit blocks several regions (403); both surface as `geo_blocked`.

### Errors

Every error, including argument validation and unknown tool names, comes back as a tool result containing `{"error": {"type": "...", "message": "..."}}`.

| Error type | Meaning |
| --- | --- |
| `invalid_input` | Arguments failed validation. |
| `unknown_symbol` | The exchange does not list that perp. |
| `geo_blocked` | HTTP 451 or 403, on a REST request or on the WebSocket upgrade. |
| `rate_limited` | HTTP 429 or 418, or an exchange rate-limit code. |
| `timeout` | No response within the timeout (default 8 s), or a WebSocket that did not connect within 5 s. |
| `network_error` | DNS, TLS or connection failure, or a WebSocket that dropped and could not be re-established. |
| `upstream_error` | Any other exchange error or unexpected payload. |
| `not_supported` | The exchange has no public feed for this (liquidations on Hyperliquid). |

### Configuration

Optional environment variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `ATLAS_MARKET_TIMEOUT_MS` | `8000` | Per-request timeout. |
| `ATLAS_MARKET_CACHE_TTL_MS` | `3000` | Response cache TTL (`0` disables). Does not apply to order books. |
| `ATLAS_MARKET_ORDERBOOK_CACHE_TTL_MS` | `0` | Cache TTL for order book snapshots, 0-60000. `0` means every `get_orderbook` call fetches a new snapshot. |
| `ATLAS_MARKET_ORDERBOOK_STALE_MS` | `5000` | Age above which `freshness.status` is `stale`, 100-600000. |
| `ATLAS_MARKET_CONCURRENCY` | `4` | Max concurrent requests per exchange. |

## Development

```bash
npm install
npm run build
npm test
npm run smoke
```

- `npm run build` compiles TypeScript to `dist/`.
- `npm test` runs the unit tests with mocked HTTP and a mocked WebSocket: **1477 tests across 31 files, all passing** (see TEST_REPORT-v0.3.md; TEST_REPORT.md covers 0.1.0).
- `npx tsx scripts/smoke-orderbook.ts` is a bounded live check of `get_orderbook` on all three venues (`--quick`, `--analytics`, `--recheck`, `--no-ws`, `--ws-tally=N`).
- `npm run smoke` is a live check of every tool against the real public endpoints and feeds.

Endpoints used: `fapi.binance.com` (`/fapi/v1/premiumIndex`, `/fundingInfo`, `/openInterest`, `/depth`, `/ticker/24hr`), `api.bybit.com` (`/v5/market/tickers`, `/orderbook`, `/instruments-info`), `api.hyperliquid.xyz/info` (`metaAndAssetCtxs`, `meta`, `predictedFundings`, `l2Book`). WebSocket feeds (liquidations only): `wss://fstream.binance.com/market/ws` and `wss://stream.bybit.com/v5/public/linear`.

## License

MIT. Copyright (c) 2026 Trader Atlas. See [LICENSE](LICENSE).

Maintained by [Atlas-AT](https://github.com/Atlas-AT).
