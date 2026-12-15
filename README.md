<p align="center">
  <img src="assets/hero.png" alt="atlas-market-mcp: keyless crypto market data for your AI agent" width="100%">
</p>

<p align="center"><img src="assets/works-with.png" alt="Works with Claude Code, Claude Desktop, Cursor and Codex" width="100%"></p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green" alt="License: MIT"></a>
  <a href="https://modelcontextprotocol.io"><img src="https://img.shields.io/badge/MCP-server-6f42c1" alt="MCP server"></a>
  <img src="https://img.shields.io/badge/language-TypeScript-3178c6?logo=typescript&logoColor=white" alt="TypeScript">
  <img src="https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js&logoColor=white" alt="Node >=20">
  <img src="https://img.shields.io/badge/tests-432%20passing-brightgreen" alt="Tests: 432 passing">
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
| `get_funding` | `symbols[]`, `exchanges?`, `format=json|csv` | Funding rate per interval, interval hours, annualized %, next funding time, mark price. Hyperliquid also returns `predictedFundingRate`. |
| `get_open_interest` | `symbols[]`, `exchanges?`, `format=json|csv` | Open interest in base units and USD. |
| `get_orderbook` | `symbol`, `exchange`, `depth=10` | Top N bids/asks, best bid/ask, mid, spread (absolute and bps), bid/ask depth and depth imbalance. |
| `get_recent_liquidations` | `symbol?`, `exchange?`, `window_seconds=10`, `format=json|csv` | Liquidations **observed live** on Binance and Bybit public WebSocket feeds during a short window (1-30 s): one row per event plus count and notional by side, per exchange and overall. Not historical. Hyperliquid returns `not_supported`. |
| `get_ticker` | `symbols[]`, `exchanges?`, `format=json|csv` | Price, 24h change %, 24h volume (base and USD). |
| `compare_funding` | `symbols[]`, `annualize=true`, `exchanges?`, `format=json|csv` | Symbols ranked by cross-exchange funding spread (highest minus lowest), with per-exchange rates. |
| `get_basis` | `symbols[]`, `exchanges?` | Mark vs index price: basis in absolute terms, bps and %. |

Parameter notes:

- `symbols` takes 1-20 symbols; `exchanges` is any of `binance`, `bybit`, `hyperliquid` and defaults to all three.
- `depth` is 1-50 levels per side (default 10). Hyperliquid returns at most 20.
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

Data conventions: `fundingRate` is a fraction per funding interval (0.0001 = 0.01%) and is the rate currently expected at the next settlement. `annualizedPct` is simple annualization (rate x settlements per year, no compounding). Positive funding means longs pay shorts. `depthImbalance` is (bid depth - ask depth) / (bid depth + ask depth), so positive means bid heavy. The liquidation sample above was a quiet 30 seconds, which is why it shows only four small events.

## Example prompts

- "What's getting liquidated right now?" (listens to Binance and Bybit for a few seconds; see [Liquidations](#liquidations))
- "Watch SOL liquidations for 30 seconds. Are longs or shorts getting hit?"
- "Where is BTC funding most negative?"
- "Compare funding for BTC, ETH, SOL and HYPE across exchanges and rank the spreads."
- "How much open interest is in SOL on each exchange?"
- "Show me the top 20 levels of the ETH book on Hyperliquid. Is it bid or ask heavy?"
- "Which of these perps trades at the biggest premium to index: BTC, ETH, DOGE, kPEPE?"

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
  "price": 45210.5, "qty": 0.25, "notional_usd": 11302.63, "time": "2026-12-15T15:53:21.138Z", "time_ms": 1797350001138 }
```

`side` says whose position was closed out: `long_liquidated` or `short_liquidated`.

## Limits

<p align="center">
  <img src="assets/limits.png" alt="Honest limits: Hyperliquid liquidations unsupported, liquidations are a live 1-30 second window with no history buffer, public rate limits apply" width="100%">
</p>

- **Hyperliquid liquidations are unsupported.** Its public API has no all-market liquidation feed, so the tool returns `not_supported` for it rather than inferring anything.
- **Liquidations are a live window, not history.** You get what happened while the tool was listening (1-30 s, default 10 s). There is no backfill and no rolling buffer, and a quiet market can return an empty window.
- **Public rate limits apply.** The server uses an 8 s timeout per request, a 3 s response cache, and at most 4 concurrent requests per exchange. Heavy polling can still hit an exchange's public limits (`rate_limited`).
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
| `ATLAS_MARKET_CACHE_TTL_MS` | `3000` | Response cache TTL (`0` disables). |
| `ATLAS_MARKET_CONCURRENCY` | `4` | Max concurrent requests per exchange. |

## Development

```bash
npm install
npm run build
npm test
npm run smoke
```

- `npm run build` compiles TypeScript to `dist/`.
- `npm test` runs the unit tests with mocked HTTP and a mocked WebSocket: **432 tests across 13 files, all passing** (see TEST_REPORT.md).
- `npm run smoke` is a live check of every tool against the real public endpoints and feeds.

Endpoints used: `fapi.binance.com` (`/fapi/v1/premiumIndex`, `/fundingInfo`, `/openInterest`, `/depth`, `/ticker/24hr`), `api.bybit.com` (`/v5/market/tickers`, `/orderbook`, `/instruments-info`), `api.hyperliquid.xyz/info` (`metaAndAssetCtxs`, `meta`, `predictedFundings`, `l2Book`). WebSocket feeds (liquidations only): `wss://fstream.binance.com/market/ws` and `wss://stream.bybit.com/v5/public/linear`.

## License

MIT. Copyright (c) 2026 Trader Atlas. See [LICENSE](LICENSE).

Maintained by [Atlas-AT](https://github.com/Atlas-AT).


### CSV export

`get_funding`, `get_open_interest`, `get_ticker`, `compare_funding` and `get_recent_liquidations` accept `format: "csv"` (default `"json"`, unchanged). CSV has a stable header row, proper quoting/escaping, and per-exchange failures appear as rows with an `error` column instead of being dropped. Liquidation CSV keeps one row per event, with window/totals notes as `#` comment lines above the header.
