# atlas-market-mcp

Keyless crypto perp market data for AI agents. An [MCP](https://modelcontextprotocol.io) server that gives Claude, Codex, Cursor and any other MCP client live funding rates, open interest, order books, tickers and basis from **Binance USDS-M futures**, **Bybit linear** and **Hyperliquid**.

- **No API keys, no accounts, no wallets.** Public REST endpoints only.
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
| `get_recent_liquidations` | `symbol?`, `exchange?` | **Not supported** on Binance, Bybit or Hyperliquid, because their public REST does not expose liquidations. Always returns a `not_supported` error per exchange (see below). Never fabricated data. |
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
| **Recent liquidations** | **No** | **No** | **No** |

### Liquidations

No supported exchange currently publishes market-wide liquidations over keyless public REST:

- **Binance** retired the public REST feed (`GET /fapi/v1/allForceOrders`). Liquidations are only on the WebSocket stream `<symbol>@forceOrder` / `!forceOrder@arr`.
- **Bybit** v5 has no public REST liquidation endpoint. They are only on the WebSocket topic `allLiquidation.<symbol>`.
- **Hyperliquid** has no market-wide liquidation feed in its info API (liquidations only show up in per-address fills).

`get_recent_liquidations` is therefore **not supported** on Binance, Bybit or Hyperliquid: it returns a clear `not supported by <exchange> public REST` error for each exchange, as an MCP tool error. It never returns liquidation data and never makes any up. The tool only exists so that an agent asked about liquidations gets a truthful "not supported" answer and a pointer to related reads (open interest, funding and price moves).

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

Input limits: symbols are 1-24 characters of letters and digits with an optional quote suffix, at most 20 symbols per call, order-book depth 1-50.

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
| `geo_blocked` | HTTP 451 or 403. Binance blocks US IPs (451); Bybit blocks several regions (403). Note that Bybit also answers 403 for an IP-level rate-limit ban, which cannot be told apart from a geo-block. |
| `rate_limited` | HTTP 429 or 418, or an exchange rate-limit code. |
| `timeout` | No response within the timeout (default 8 s). |
| `network_error` | DNS, TLS or connection failure. |
| `upstream_error` | Any other exchange error or unexpected payload. |
| `not_supported` | The exchange does not expose this over public REST. |

## Behaviour and configuration

- 8 s timeout per request, a 3 s response cache with in-flight de-duplication, and at most 4 concurrent requests per exchange.
- Slow-changing metadata (Binance funding intervals, Hyperliquid universe) is cached for a few minutes.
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
npm test        # unit tests with mocked HTTP
npm run smoke   # live check of every tool against the real public endpoints
```

Endpoints used: `fapi.binance.com` (`/fapi/v1/premiumIndex`, `/fundingInfo`, `/openInterest`, `/depth`, `/ticker/24hr`), `api.bybit.com` (`/v5/market/tickers`, `/orderbook`, `/instruments-info`), `api.hyperliquid.xyz/info` (`metaAndAssetCtxs`, `meta`, `predictedFundings`, `l2Book`).

## License

MIT. Copyright (c) 2026 Trader Atlas. See [LICENSE](LICENSE).

Maintained by [Atlas-AT](https://github.com/Atlas-AT).
