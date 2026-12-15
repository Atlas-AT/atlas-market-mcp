# atlas-market-mcp

Keyless crypto perp market data for AI agents. An [MCP](https://modelcontextprotocol.io) server that gives Claude, Codex, Cursor and any other MCP client live funding rates, open interest, order books, tickers and basis from **Binance USDS-M futures**, **Bybit linear** and **Hyperliquid**, plus liquidations observed live on Binance and Bybit.

- **No API keys, no accounts, no wallets.** Public REST endpoints and public WebSocket market feeds only.
- **Read-only.** There is no order placement and no private endpoint anywhere in the code.
- **Honest by design.** If an exchange does not expose something publicly, the tool says so instead of inventing data.

> Public data only, not financial advice.

## Install

Requires Node.js 20 or newer and git. The server speaks MCP over stdio.

This package is **not published to npm**. Install it straight from GitHub: `npx` clones the repo, installs its dependencies (including TypeScript) and runs the `prepare` script, which builds `dist/`. Alternatively, clone it and build locally.

### From GitHub with npx

**Claude Code**

```bash
claude mcp add atlas-market -- npx -y github:Atlas-AT/atlas-market-mcp
```

**Claude Desktop** (`claude_desktop_config.json`)

```json
{ "mcpServers": { "atlas-market": { "command": "npx", "args": ["-y", "github:Atlas-AT/atlas-market-mcp"] } } }
```

**Codex** (`~/.codex/config.toml`)

```toml
[mcp_servers.atlas-market]
command = "npx"
args = ["-y", "github:Atlas-AT/atlas-market-mcp"]
```

**Cursor** (`.cursor/mcp.json` or `~/.cursor/mcp.json`)

```json
{ "mcpServers": { "atlas-market": { "command": "npx", "args": ["-y", "github:Atlas-AT/atlas-market-mcp"] } } }
```

### From a local clone

```bash
git clone https://github.com/Atlas-AT/atlas-market-mcp.git
cd atlas-market-mcp
npm install && npm run build
```

Then point each client at the built file, using the absolute path to the clone:

**Claude Code**

```bash
claude mcp add atlas-market -- node /path/to/atlas-market-mcp/dist/index.js
```

**Claude Desktop** (`claude_desktop_config.json`)

```json
{ "mcpServers": { "atlas-market": { "command": "node", "args": ["/path/to/atlas-market-mcp/dist/index.js"] } } }
```

**Codex** (`~/.codex/config.toml`)

```toml
[mcp_servers.atlas-market]
command = "node"
args = ["/path/to/atlas-market-mcp/dist/index.js"]
```

**Cursor** (`.cursor/mcp.json` or `~/.cursor/mcp.json`)

```json
{ "mcpServers": { "atlas-market": { "command": "node", "args": ["/path/to/atlas-market-mcp/dist/index.js"] } } }
```

## Example prompts

- "What's getting liquidated right now?" (listens to Binance and Bybit for a few seconds; see [Liquidations](#liquidations))
- "Watch SOL liquidations for 30 seconds. Are longs or shorts getting hit?"
- "Where is BTC funding most negative?"
- "Compare funding for BTC, ETH, SOL and HYPE across exchanges and rank the spreads."
- "How much open interest is in SOL on each exchange?"
- "Show me the top 20 levels of the ETH book on Hyperliquid. Is it bid or ask heavy?"
- "Which of these perps trades at the biggest premium to index: BTC, ETH, DOGE, kPEPE?"

## Tools

| Tool | Input | Returns |
| --- | --- | --- |
| `get_funding` | `symbols[]`, `exchanges?` | Funding rate per interval, interval hours, annualized %, next funding time, mark price. Hyperliquid also returns `predictedFundingRate`. |
| `get_open_interest` | `symbols[]`, `exchanges?` | Open interest in base units and USD. |
| `get_orderbook` | `symbol`, `exchange`, `depth=10` | Top N bids/asks, best bid/ask, mid, spread (absolute and bps), bid/ask depth and depth imbalance. |
| `get_recent_liquidations` | `symbol?`, `exchange?`, `window_seconds=10` | Liquidations **observed live** on Binance and Bybit public WebSocket feeds during a short window (1-30 s): one row per event plus count and notional by side, per exchange and overall. Not historical. Hyperliquid returns `not_supported` (see below). Never fabricated data. |
| `get_ticker` | `symbols[]`, `exchanges?` | Price, 24h change %, 24h volume (base and USD). |
| `compare_funding` | `symbols[]`, `annualize=true`, `exchanges?` | Symbols ranked by cross-exchange funding spread (highest minus lowest), with per-exchange rates. |
| `get_basis` | `symbols[]`, `exchanges?` | Mark vs index price: basis in absolute terms, bps and %. |

`exchanges` defaults to all three: `binance`, `bybit`, `hyperliquid`. Every tool returns JSON as text.

## Support matrix

| Capability | Binance USDS-M | Bybit linear | Hyperliquid |
| --- | --- | --- | --- |
| Funding rate + next funding time | Yes | Yes | Yes (hourly) |
| Predicted funding | The published rate is already the live estimate for the next settlement | Same as Binance | Yes, separate `predictedFundingRate` |
| Open interest | Yes | Yes | Yes |
| Order book | Yes | Yes | Yes (max 20 levels per side) |
| Ticker | Yes | Yes | Yes (`lastPrice` is the book mid) |
| Basis (mark vs index) | Yes | Yes | Yes (index = oracle price) |
| **Liquidations (live window)** | **Yes** (WebSocket; max one per symbol per second) | **Yes** (WebSocket; whole-market view covers the 500 most-traded USDT perps) | **No** (no public feed) |

### Liquidations

No exchange here publishes liquidations over keyless public REST, so `get_recent_liquidations` watches the **public WebSocket feeds** instead. Each call opens a read-only socket per exchange, listens for `window_seconds` (default 10, 1-30), closes the sockets and returns what it saw. The call therefore takes the window plus one to three seconds of setup (symbol lookup and connecting), so allow for that in client timeouts.

What this is and is not:

- **A live window, not history.** You get the liquidations that happened while the tool was listening. Anything before the window opened is not included, and there is no backfill. Every result states its exact span (`window.from` / `window.to`).
- **A quiet market can return an empty window.** Zero events with `ok: true` means the feed was healthy and nothing was liquidated in those seconds. Use a longer window or omit `symbol` to watch the whole market.
- **No background connection.** The server keeps no socket open between calls and no rolling buffer; this was chosen over a background feed so that an idle server holds no connections and always exits cleanly. A later call starts a fresh window.

Per exchange:

| Exchange | Feed | Notes |
| --- | --- | --- |
| **Binance USDS-M** | `wss://fstream.binance.com/market/ws/<symbol>@forceOrder`, or `!forceOrder@arr` for the whole market | **Snapshot limitation:** Binance pushes at most one liquidation per symbol per 1000 ms (the largest in that interval), so smaller liquidations in a burst are missing and totals are a lower bound. `price` is the average fill price, `qty` the order quantity. The whole-market stream also carries USDC-margined contracts (`ETHUSDC`), which share `symbol: "ETH"` with `ETHUSDT`; use `exchangeSymbol` to tell them apart. |
| **Bybit linear** | `wss://stream.bybit.com/v5/public/linear`, topic `allLiquidation.<symbol>` | Pushes every liquidation (500 ms batches). There is **no all-market topic**: without a `symbol`, the tool subscribes to the 500 most-traded USDT perps by 24h turnover (smaller markets are not covered; if that list cannot be fetched it falls back to BTC, ETH and SOL and says so). `price` is the bankruptcy price of the liquidated position. |
| **Hyperliquid** | none | **Not supported.** The public WebSocket has no liquidation subscription (it rejects one as an invalid request), the public `trades` feed carries no liquidation flag, and liquidations only appear in per-address streams (`userEvents`, `userFills`), which this server does not use. The tool returns `not_supported` for Hyperliquid rather than inferring anything. |

Each event is normalised to:

```json
{ "exchange": "binance", "symbol": "BTC", "exchangeSymbol": "BTCUSDT", "side": "long_liquidated",
  "price": 45210.5, "qty": 0.25, "notional_usd": 11302.63, "time": "2026-12-15T15:53:21.138Z", "time_ms": 1797350001138 }
```

`side` says whose position was closed out: `long_liquidated` or `short_liquidated`. On Binance the feed gives the side of the liquidation *order* (`SELL` closes a long, so a long was liquidated). On Bybit the feed gives the *position* side (per Bybit's docs, `Buy` means a long position was liquidated). Both are mapped to the same two values.

The result also carries `summary.overall` and `summary.byExchange` (count and `notional_usd` in total and by side), per-exchange `stats` (messages received, malformed messages skipped, reconnects) and `notes`. Every `notional_usd` is rounded to cents per event and the totals are the exact sum of those rounded values, so the summary always adds up to the rows. If more than 200 events are seen on one exchange, the 200 largest are listed and the summary still covers all of them. A dropped connection is re-established once within the window; if that fails the row is marked `status: "partial"` with the events collected so far and the error. Exchanges fail independently: a geo-blocked Binance still leaves the Bybit rows intact.

## Symbols

Any common spelling is accepted and mapped per exchange:

| Input | Binance / Bybit | Hyperliquid |
| --- | --- | --- |
| `BTC`, `btc`, `BTCUSDT`, `BTC-USDT`, `BTC/USDT`, `BTC_USDT`, `BTC/USDT:USDT`, `BTC-PERP` | `BTCUSDT` | `BTC` |
| `kPEPE`, `1000PEPE`, `1000PEPEUSDT` | `1000PEPEUSDT` | `kPEPE` |
| `PEPE` | `1000PEPEUSDT` (automatic fallback) | `kPEPE` (automatic fallback) |
| `SHIB`, `kSHIB`, `1000SHIB` | Binance `1000SHIBUSDT`, Bybit `SHIB1000USDT` | `kSHIB` |

Notes:

- Binance and Bybit are always queried on the **USDT-margined** perp, whatever quote you type.
- Hyperliquid lists some low-priced coins in units of 1000 with a `k` prefix (`kPEPE`, `kSHIB`, `kBONK`, ...) where Binance and Bybit use a `1000` prefix. Both are the same contract size, so prices are comparable. When a plain name such as `PEPE` is resolved to a 1000x contract, the result carries a `note` saying so, and `exchangeSymbol` always shows the symbol that was actually queried.
- Bybit names some 1000x contracts with a suffix instead (`SHIB1000USDT`); the fallback tries `<BASE>USDT`, `1000<BASE>USDT`, then `<BASE>1000USDT`.
- The `k` prefix is case-sensitive (`kPEPE`, not `KPEPE` or `kpepe`), because coins such as `KAS` legitimately start with K. `KPEPE` is reported as `unknown_symbol` on every exchange rather than silently mapped to a 1000x contract.
- Un-separated `...USD` (for example `BTCUSD`) is not stripped, to avoid mangling tickers that end in USD. Use `BTC`, `BTCUSDT` or `BTC-USD`.
- Only Hyperliquid's main perp universe is covered (no spot, no builder-deployed markets).

Input limits: symbols are 1-24 characters of letters and digits with an optional quote suffix, at most 20 symbols per call, order-book depth 1-50, liquidation window 1-30 whole seconds.

## Errors and partial results

Multi-exchange tools return one row per symbol and exchange. A failing exchange only affects its own rows:

```json
{
  "summary": { "ok": 2, "failed": 1 },
  "results": [
    { "symbol": "BTC", "exchange": "binance", "ok": false,
      "error": { "type": "geo_blocked", "status": 451, "exchange": "binance", "message": "..." } },
    { "symbol": "BTC", "exchange": "bybit", "ok": true, "fundingRate": 0.0001, "...": "..." },
    { "symbol": "BTC", "exchange": "hyperliquid", "ok": true, "fundingRate": 0.0000125, "...": "..." }
  ]
}
```

The MCP result is flagged `isError` only when nothing succeeded (or the input was invalid). Every error, including argument validation and unknown tool names, comes back as a tool result containing `{"error": {"type": "...", "message": "..."}}`, never as a protocol-level failure. Unknown argument keys are rejected.

| Error type | Meaning |
| --- | --- |
| `invalid_input` | Arguments failed validation. |
| `unknown_symbol` | The exchange does not list that perp. |
| `geo_blocked` | HTTP 451 or 403, on a REST request or on the WebSocket upgrade. Binance blocks US IPs (451); Bybit blocks several regions (403). Note that Bybit also answers 403 for an IP-level rate-limit ban, which cannot be told apart from a geo-block. |
| `rate_limited` | HTTP 429 or 418, or an exchange rate-limit code. |
| `timeout` | No response within the timeout (default 8 s), or a WebSocket that did not connect within 5 s. |
| `network_error` | DNS, TLS or connection failure, or a WebSocket that dropped and could not be re-established. |
| `upstream_error` | Any other exchange error or unexpected payload. |
| `not_supported` | The exchange has no public feed for this (liquidations on Hyperliquid). |

## Behaviour and configuration

- 8 s timeout per request, a 3 s response cache with in-flight de-duplication, and at most 4 concurrent requests per exchange.
- Slow-changing metadata (Binance funding intervals, Hyperliquid universe) is cached for a few minutes.
- Liquidation windows use the [`ws`](https://github.com/websockets/ws) package (the only dependency besides the MCP SDK and zod). It was preferred over Node's built-in `WebSocket` because it runs on Node 20 and reports the HTTP status of a refused connection, which is how a geo-block (451) is told apart from a network failure. Sockets are opened per call, closed when the window ends and torn down on shutdown.
- Nothing is ever written to stdout except the MCP protocol. Diagnostics go to stderr.

Optional environment variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `ATLAS_MARKET_TIMEOUT_MS` | `8000` | Per-request timeout. |
| `ATLAS_MARKET_CACHE_TTL_MS` | `3000` | Response cache TTL (`0` disables). |
| `ATLAS_MARKET_CONCURRENCY` | `4` | Max concurrent requests per exchange. |

Data conventions: `fundingRate` is a fraction per funding interval (0.0001 = 0.01%) and is the rate currently expected at the next settlement. `annualizedPct` is simple annualization (rate x settlements per year, no compounding). Positive funding means longs pay shorts.

## Development

```bash
npm install
npm run build   # compile TypeScript to dist/
npm test        # unit tests with mocked HTTP and a mocked WebSocket
npm run smoke   # live check of every tool against the real public endpoints and feeds
```

Endpoints used: `fapi.binance.com` (`/fapi/v1/premiumIndex`, `/fundingInfo`, `/openInterest`, `/depth`, `/ticker/24hr`), `api.bybit.com` (`/v5/market/tickers`, `/orderbook`, `/instruments-info`), `api.hyperliquid.xyz/info` (`metaAndAssetCtxs`, `meta`, `predictedFundings`, `l2Book`). WebSocket feeds (liquidations only): `wss://fstream.binance.com/market/ws` (`<symbol>@forceOrder`, `!forceOrder@arr`), `wss://stream.bybit.com/v5/public/linear` (`allLiquidation.<symbol>`).

## License

MIT. Copyright (c) 2026 Trader Atlas. See [LICENSE](LICENSE).

Maintained by [Atlas-AT](https://github.com/Atlas-AT).
