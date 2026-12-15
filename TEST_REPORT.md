# Test report: atlas-market-mcp 0.1.0

Date: 2026-12-15

## Who tested

All test work (writing the unit tests, writing the live smoke script, running both) was delegated to the `tester` subagent. The lead engineer wrote the implementation and did not write or run any tests.

- **Tester model:** Opus 5.5 (`claude-opus-5-5`), as self-reported by the tester in both rounds.
- **Lead / implementation model:** Claude Fable 5.2 (`claude-fable-5-2`).
- Two rounds: round 1 found bugs, the lead fixed them, round 2 re-ran everything.

## Unit tests (`npm test`, vitest, mocked `fetch`, no network)

| Round | Test files | Tests | Passed | Failed | Skipped |
| --- | --- | --- | --- | --- | --- |
| 1 (initial implementation) | 8 | 292 | 289 | 3 | 0 |
| 2 (after fixes) | 9 | 333 | **333** | **0** | 0 |

Final vitest summary, verbatim:

```
 Test Files  9 passed (9)
      Tests  333 passed (333)
   Start at  11:57:24
   Duration  1.09s (tests 69%, import 21%, transform 9%, worker 1%)
```

The 3 round-1 failures were all caused by implementation bugs (A and B below) and were left failing by the tester until the lead fixed them.

Coverage areas (`test/`): symbol normalization (`symbols.test.ts`), per-exchange request and field mapping for every tool (`exchanges.test.ts`), 1000x symbol fallback (`alias.test.ts`), `compare_funding` ranking (`compare.test.ts`), error classification and partial results (`errors.test.ts`), input validation (`validation.test.ts`), cache / de-duplication / concurrency (`cache.test.ts`), edge cases such as empty and crossed books (`edge.test.ts`), and the MCP layer through an in-memory client plus the built `dist/index.js` over real stdio (`mcp.test.ts`).

Also verified by tests: `node dist/index.js` answers `initialize` and `tools/list` (7 tools), survives invalid calls and garbage input, writes only JSON-RPC to stdout, and there is no `console.log` / `process.stdout` use in `src/`.

## Live smoke (`npm run smoke`, real public endpoints)

Round 2 result: **exit code 0, 69 rows, 63 ok, 0 unexpected, 13.4 s.** The 6 non-ok rows are expected outcomes: 3 x `not_supported` for liquidations and 3 x `unknown_symbol` for the deliberate `KPEPE` negative check. (Round 1: 57 rows, 54 ok, 0 unexpected, exit code 0.)

```
tool                    | symbol   | exchange    | result              | sample / error
------------------------+----------+-------------+---------------------+--------------------------------------------------------------------------
get_funding             | BTC      | binance     | ok                  | BTCUSDT rate=0.0000596 /8h ann=6.526%
get_funding             | BTC      | bybit       | ok                  | BTCUSDT rate=0.0000024 /8h ann=0.2628%
get_funding             | BTC      | hyperliquid | ok                  | BTC rate=0.0000125 /1h ann=10.95% pred=0.0000125
get_funding             | ETH      | binance     | ok                  | ETHUSDT rate=-0.00004328 /8h ann=-4.739%
get_funding             | ETH      | bybit       | ok                  | ETHUSDT rate=-0.00001309 /8h ann=-1.433%
get_funding             | ETH      | hyperliquid | ok                  | ETH rate=0.0000060462 /1h ann=5.296% pred=0.0000059622
get_funding             | PEPE     | binance     | ok                  | 1000PEPEUSDT rate=-0.00007608 /8h ann=-8.331%
get_funding             | PEPE     | bybit       | ok                  | 1000PEPEUSDT rate=0.00008321 /8h ann=9.111%
get_funding             | PEPE     | hyperliquid | ok                  | kPEPE rate=-0.0000255212 /1h ann=-22.36% pred=-0.0000255445
get_open_interest       | BTC      | binance     | ok                  | BTCUSDT OI=108485 OI$=4.880B
get_open_interest       | BTC      | bybit       | ok                  | BTCUSDT OI=72279.9 OI$=3.251B
get_open_interest       | BTC      | hyperliquid | ok                  | BTC OI=45838.2 OI$=2.061B
get_open_interest       | ETH      | binance     | ok                  | ETHUSDT OI=2.710M OI$=3.764B
get_open_interest       | ETH      | bybit       | ok                  | ETHUSDT OI=754887 OI$=1.048B
get_open_interest       | ETH      | hyperliquid | ok                  | ETH OI=762351 OI$=1.058B
get_open_interest       | PEPE     | binance     | ok                  | 1000PEPEUSDT OI=18.374B OI$=64.820M
get_open_interest       | PEPE     | bybit       | ok                  | 1000PEPEUSDT OI=10.151B OI$=35.804M
get_open_interest       | PEPE     | hyperliquid | ok                  | kPEPE OI=3.792B OI$=13.364M
get_ticker              | BTC      | binance     | ok                  | BTCUSDT last=44981.2 24h=-3.695% vol$=17.768B
get_ticker              | BTC      | bybit       | ok                  | BTCUSDT last=44963.7 24h=-3.848% vol$=6.938B
get_ticker              | BTC      | hyperliquid | ok                  | BTC last=44980.5 24h=-3.56% vol$=4.685B
get_ticker              | ETH      | binance     | ok                  | ETHUSDT last=1388.57 24h=-4.541% vol$=8.371B
get_ticker              | ETH      | bybit       | ok                  | ETHUSDT last=1388.61 24h=-4.586% vol$=2.091B
get_ticker              | ETH      | hyperliquid | ok                  | ETH last=1388.45 24h=-4.423% vol$=1.180B
get_ticker              | PEPE     | binance     | ok                  | 1000PEPEUSDT last=0.0035266 24h=-1.21% vol$=212.568M
get_ticker              | PEPE     | bybit       | ok                  | 1000PEPEUSDT last=0.003527 24h=-1.149% vol$=54.220M
get_ticker              | PEPE     | hyperliquid | ok                  | kPEPE last=0.003525 24h=-1.426% vol$=8.498M
get_basis               | BTC      | binance     | ok                  | BTCUSDT mark=44982.6 idx=44982 basis=0.1303bps
get_basis               | BTC      | bybit       | ok                  | BTCUSDT mark=44975.4 idx=45000.2 basis=-5.502bps
get_basis               | BTC      | hyperliquid | ok                  | BTC mark=44954.9 idx=44970.9 basis=-3.558bps
get_basis               | ETH      | binance     | ok                  | ETHUSDT mark=1388.94 idx=1388.93 basis=0.05187bps
get_basis               | ETH      | bybit       | ok                  | ETHUSDT mark=1388.65 idx=1389.2 basis=-3.959bps
get_basis               | ETH      | hyperliquid | ok                  | ETH mark=1387.8 idx=1388.4 basis=-4.322bps
get_basis               | PEPE     | binance     | ok                  | 1000PEPEUSDT mark=0.0035278 idx=0.00352888 basis=-3.06bps
get_basis               | PEPE     | bybit       | ok                  | 1000PEPEUSDT mark=0.003527 idx=0.0035287 basis=-4.818bps
get_basis               | PEPE     | hyperliquid | ok                  | kPEPE mark=0.003524 idx=0.003527 basis=-8.506bps
get_orderbook           | BTC      | binance     | ok                  | BTCUSDT bid=44976.8 ask=44976.9 spr=0.0222bps imb=0.291 lv=10/10
get_orderbook           | BTC      | bybit       | ok                  | BTCUSDT bid=44963.9 ask=44964 spr=0.0222bps imb=0.277 lv=10/10
get_orderbook           | BTC      | hyperliquid | ok                  | BTC bid=44976 ask=44977 spr=0.222bps imb=0.562 lv=10/10
get_orderbook           | ETH      | binance     | ok                  | ETHUSDT bid=1388.83 ask=1388.84 spr=0.072bps imb=-0.912 lv=10/10
get_orderbook           | ETH      | bybit       | ok                  | ETHUSDT bid=1388.7 ask=1388.71 spr=0.072bps imb=-0.49 lv=10/10
get_orderbook           | ETH      | hyperliquid | ok                  | ETH bid=1388.5 ask=1388.6 spr=0.72bps imb=0.263 lv=10/10
get_orderbook           | PEPE     | binance     | ok                  | 1000PEPEUSDT bid=0.0035248 ask=0.0035249 spr=0.284bps imb=-0.097 lv=10/10
get_orderbook           | PEPE     | bybit       | ok                  | 1000PEPEUSDT bid=0.003524 ask=0.003525 spr=2.84bps imb=-0.00805 lv=10/10
get_orderbook           | PEPE     | hyperliquid | ok                  | kPEPE bid=0.003524 ask=0.003525 spr=2.84bps imb=0.0705 lv=10/10
get_ticker[SHIB]        | SHIB     | binance     | ok                  | 1000SHIBUSDT last=0.003157 (1000x note)
get_ticker[SHIB]        | SHIB     | bybit       | ok                  | SHIB1000USDT last=0.003155 (1000x note)
get_ticker[SHIB]        | SHIB     | hyperliquid | ok                  | kSHIB last=0.003155 (1000x note)
get_ticker[kSHIB]       | kSHIB    | binance     | ok                  | 1000SHIBUSDT last=0.003157
get_ticker[kSHIB]       | kSHIB    | bybit       | ok                  | SHIB1000USDT last=0.003155
get_ticker[kSHIB]       | kSHIB    | hyperliquid | ok                  | kSHIB last=0.003155 (1000x note)
get_ticker[1000SHIB]    | 1000SHIB | binance     | ok                  | 1000SHIBUSDT last=0.003157
get_ticker[1000SHIB]    | 1000SHIB | bybit       | ok                  | SHIB1000USDT last=0.003155
get_ticker[1000SHIB]    | 1000SHIB | hyperliquid | ok                  | kSHIB last=0.003155 (1000x note)
get_ticker[KPEPE]       | KPEPE    | binance     | unknown_symbol(400) | expect unknown_symbol
get_ticker[KPEPE]       | KPEPE    | bybit       | unknown_symbol      | expect unknown_symbol
get_ticker[KPEPE]       | KPEPE    | hyperliquid | unknown_symbol      | expect unknown_symbol
compare_funding         | PEPE     | bybit       | ok                  | ann=9.111% 8h=0.008321% | spread=31.42% (bybit>hyperliquid)
compare_funding         | PEPE     | binance     | ok                  | ann=-8.331% 8h=-0.007608% | spread=31.42% (bybit>hyperliquid)
compare_funding         | PEPE     | hyperliquid | ok                  | ann=-22.31% 8h=-0.02038% | spread=31.42% (bybit>hyperliquid)
compare_funding         | BTC      | hyperliquid | ok                  | ann=10.95% 8h=0.01% | spread=10.69% (hyperliquid>bybit)
compare_funding         | BTC      | binance     | ok                  | ann=6.526% 8h=0.00596% | spread=10.69% (hyperliquid>bybit)
compare_funding         | BTC      | bybit       | ok                  | ann=0.2628% 8h=0.00024% | spread=10.69% (hyperliquid>bybit)
compare_funding         | ETH      | hyperliquid | ok                  | ann=5.257% 8h=0.004801% | spread=9.996% (hyperliquid>binance)
compare_funding         | ETH      | bybit       | ok                  | ann=-1.433% 8h=-0.001309% | spread=9.996% (hyperliquid>binance)
compare_funding         | ETH      | binance     | ok                  | ann=-4.739% 8h=-0.004328% | spread=9.996% (hyperliquid>binance)
get_recent_liquidations | BTC      | binance     | not_supported       | recent liquidations are not supported by binance public REST. Binance
get_recent_liquidations | BTC      | bybit       | not_supported       | recent liquidations are not supported by bybit public REST. Bybit v5 h
get_recent_liquidations | BTC      | hyperliquid | not_supported       | recent liquidations are not supported by hyperliquid public REST. Hype

calls: 69 rows, 63 ok, 0 unexpected, 13.4s
geo-blocked / rate-limited exchanges: none
smoke: PASS (all outcomes expected)
```

## Geo-block notes

- **Nothing was geo-blocked or rate-limited from the test machine.** Every data request returned HTTP 200 on all three exchanges in both rounds. The only non-200 seen live was Binance's expected HTTP 400 (code -1121) for the deliberately invalid `KPEPEUSDT`.
- Consequently the `geo_blocked` (HTTP 451 / 403) and `rate_limited` (HTTP 429 / 418) paths are **proven against mocks only, not live**. Unit tests confirm that a blocked exchange produces a per-row typed error while the other exchanges' rows stay ok and the result is not flagged `isError`.
- Expected in the field: Binance returns 451 from US IPs; Bybit returns 403 from restricted regions. The smoke script reports these as `geo_blocked(<status>)` and still exits 0.
- Bybit also uses HTTP 403 for IP-level rate-limit bans, which cannot be distinguished from a geo-block; both surface as `geo_blocked` (documented in the README).

## Liquidation support

`get_recent_liquidations` returns `not_supported` for all three exchanges, live and in unit tests, with no network call and no fabricated data. No supported exchange publishes market-wide liquidations over keyless public REST (Binance and Bybit: WebSocket only; Hyperliquid: per-address fills only).

## Bugs found by the tester and how they were fixed

| # | Severity | Bug | Fix |
| --- | --- | --- | --- |
| A | Medium | MCP-level validation bypassed the server's own validation: the SDK validated first, so invalid arguments came back as plain-text SDK errors instead of typed JSON, and unknown extra argument keys were silently dropped. (2 failing tests) | `src/server.ts` now uses the low-level SDK `Server` with explicit `tools/list` and `tools/call` handlers. All validation goes through `callTool` (strict object, unknown keys rejected); every failure, including unknown tool names, is an `isError` result with `{"error":{"type":"invalid_input",...}}`. Schemas are advertised via `inputJsonSchema()` with `additionalProperties: false`. |
| B | Medium | Uppercase `KPEPE` silently resolved to Hyperliquid `kPEPE` (a 1000x contract) with no note, while Binance and Bybit returned `unknown_symbol`. (1 failing test, confirmed live) | `resolveHyperliquidCoin` no longer matches kilo names case-insensitively. `KPEPE` / `kpepe` are `unknown_symbol` on all three exchanges; `kPEPE`, `1000PEPE` and `PEPE` still resolve. Verified live. |
| C | Medium | `SHIB` / `kSHIB` were unknown on Bybit, which lists the contract as `SHIB1000USDT`. (confirmed live) | Fallback logic consolidated in `src/exchanges/alias.ts`. Bybit now tries `<BASE>USDT`, `1000<BASE>USDT`, then `<BASE>1000USDT`. Verified live for `SHIB`, `kSHIB`, `1000SHIB`. |
| F | Nit | `openInterestUsd` was rounded to 10 significant digits, dropping cents from Bybit's exact value. | Rounded to 14 significant digits. |
| G | Nit | A crossed book was returned with a negative spread and no flag. | A `note` ("book is crossed...") is added. |
| I | Nit | Bad-suffix error message omitted `SWAP`; an out-of-range `nextFundingTime` made the row fail with "Invalid time value". | Message lists `SWAP`; `nextFundingTimeIso` becomes `null` and the row stays ok. |

Reported and intentionally left as is:

- **D** (Low): Bybit HTTP 403 is always classified `geo_blocked`, although Bybit also uses 403 for IP rate-limit bans. Documented in the README.
- **E** (Nit): the 3-item cap on `exchanges` is checked before de-duplication, so four entries with duplicates are rejected. Kept strict on purpose.
- **H** (Nit, latent): cache hits return a shared object reference. No caller mutates results (tested).

Open nits from round 2 (not fixed, no failing tests):

- For 1000-prefixed input (`kSHIB`, `1000SHIB`) Hyperliquid rows carry the per-1000 `note` while Binance and Bybit rows do not.
- The advertised JSON Schema applies the symbol pattern before trimming, whereas the server trims first, so `" BTC "` is accepted by the server but violates the advertised schema.
- `makeSymbolResolver` would throw `undefined` for an empty candidate list (unreachable: every candidate function returns at least one symbol).

## Round 3: keyless liquidations over public WebSockets (0.2.0)

Date: 2026-12-15. The sections above describe rounds 1 and 2 (0.1.0); where they say liquidations are `not_supported` everywhere, this section supersedes them.

### Models

- **Lead / implementation and docs:** Claude Fable 5.2 (`claude-fable-5-2`).
- **Tester (all test writing and all test runs):** Opus 5.5 (`claude-opus-5-5`), self-reported. The lead wrote and ran no tests. A first tester run was cut off by the CLI before it reported; its partial test files were finished and verified by the following tester runs.

### Unit tests (`npm test`, mocked `fetch` and mocked WebSocket, fake timers, no network)

| Stage | Test files | Tests | Passed | Failed | Skipped |
| --- | --- | --- | --- | --- | --- |
| End of round 2 | 9 | 333 | 333 | 0 | 0 |
| Round 3, first full run | 12 | 427 | 427 | 0 | 0 |
| Round 3, after the fix below | 12 | 427 | **427** | **0** | 0 |

```
 Test Files  12 passed (12)
      Tests  427 passed (427)
   Duration  1.37s
```

94 new tests (`test/liq-parse.test.ts`, `test/liq-stream.test.ts`, `test/liq-tool.test.ts`, fake socket in `test/wsfake.ts`): Binance and Bybit parsing with real captured payloads, all four side mappings, price/qty/notional/time mapping, stream and topic selection, Bybit batching (500 symbols in 10 frames) and 20 s ping, exact window timing, socket cleanup (close at window end, terminate after the grace period, no timers or sockets left), shutdown abort, malformed and out-of-scope messages, reconnect and partial results, connect timeout, HTTP 451 / 403 / 429 on the upgrade, per-exchange partial results, subscription rejection, the Bybit whole-market list and its fallback, summary math, truncation at 200 events, empty windows, input validation and the MCP layer.

Six round 1-2 tests were updated because the intended behaviour changed (liquidations are no longer `not_supported` on Binance and Bybit, the schema gained `window_seconds`, the version is 0.2.0). The other 327 pass untouched.

### Live smoke (`npm run smoke`, real endpoints and real feeds)

**Exit code 0, 79 rows, 69 ok, 0 unexpected, 54.4 s, no geo-blocks or rate limits.** All 66 earlier REST rows are unchanged and ok. The whole-market liquidation check needed 1 attempt.

Whole market, 30 s window, all exchanges (`isError: false`):

| Exchange | Stream | Listened | Events / notional | Longs liquidated | Shorts liquidated | Stats |
| --- | --- | --- | --- | --- | --- | --- |
| Binance | `!forceOrder@arr` | 30 s | 26 / $117,227 | 5 / $8,966.01 | 21 / $108,261 | 26 messages, 0 malformed, 0 reconnects |
| Bybit | `allLiquidation.<symbol>` x 500 | 30 s | 4 / $5,497.14 | 1 / $1,649.38 | 3 / $3,847.77 | 15 messages, 0 malformed, 0 reconnects |
| Hyperliquid | none | - | `not_supported` | - | - | no network call |

Live rows, verbatim from the smoke output (8 of Binance's 26; all 4 of Bybit's):

```
binance  ARKUSDT   short_liquidated price=0.1400073 qty=47545 notional_usd=6656.65 time=2026-12-15T16:22:20.090Z
binance  ETHUSDT   short_liquidated price=1391.77 qty=0.7 notional_usd=974.24 time=2026-12-15T16:22:20.105Z
binance  ETHUSDC   short_liquidated price=1390.47 qty=0.054 notional_usd=75.09 time=2026-12-15T16:22:20.152Z
binance  ETHUSDT   short_liquidated price=1392.15 qty=3.809 notional_usd=5302.7 time=2026-12-15T16:22:21.068Z
binance  BTCUSDT   short_liquidated price=45144.5 qty=0.003 notional_usd=135.43 time=2026-12-15T16:22:22.171Z
binance  ETHUSDT   short_liquidated price=1391.88 qty=57.282 notional_usd=79729.67 time=2026-12-15T16:22:22.197Z
binance  ETHUSDC   short_liquidated price=1390.59 qty=0.01 notional_usd=13.91 time=2026-12-15T16:22:22.220Z
binance  ARKUSDT   short_liquidated price=0.1400845 qty=21658 notional_usd=3033.95 time=2026-12-15T16:22:25.115Z
bybit    ETHUSDT   short_liquidated price=1396.55 qty=0.13 notional_usd=181.55 time=2026-12-15T16:22:21.780Z
bybit    ORDIUSDT  short_liquidated price=2.001 qty=1763.15 notional_usd=3528.06 time=2026-12-15T16:22:21.799Z
bybit    BZUSDT    long_liquidated  price=81.25 qty=20.3 notional_usd=1649.38 time=2026-12-15T16:22:35.859Z
bybit    HYPEUSDT  short_liquidated price=61.953 qty=2.23 notional_usd=138.16 time=2026-12-15T16:22:42.048Z
```

Bybit emitted only 4 liquidations in that window; the tester asked for 5 and reports the 4 honestly.

- **BTC, 5 s window:** both feeds connected (`btcusdt@forceOrder`, `allLiquidation.BTCUSDT`) and returned `ok: true` with an empty window, which is the expected quiet-market outcome.
- **Sanity checks on the live rows (all passed):** event prices within 3% of `get_ticker` on the same exchange (six rows checked, largest gap 1.47%), `notional_usd` equals price x qty, every event time inside the reported window, summaries match the listed events, side mapping matches each exchange's documented convention.
- **Real stdio (`node dist/index.js`):** a 3 s liquidation call returned a valid result (Binance 5 events, Bybit 0) with only JSON-RPC on stdout. The process exited 0.03 s after stdin closed following a call, and 0.02 s after stdin closed in the middle of a 20 s window (flushing a `partial` result first).

### Hyperliquid verdict: not supported

There is no public liquidation feed, so the tool returns `not_supported` for Hyperliquid and never infers data. Evidence:

- **Docs** (<https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/websocket/subscriptions>): liquidations appear only in `userEvents`, `userFills` and `userNonFundingLedgerUpdates`, all of which require a user address. The public `WsTrade` type has no liquidation field. No info-endpoint request returns market-wide liquidations.
- **Live probe of `wss://api.hyperliquid.xyz/ws`** (lead, 2026-12-15): subscribing to `{"type":"liquidations"}` or `{"type":"liquidation","coin":"BTC"}` is answered with `{"channel":"error","data":"Error parsing JSON into valid websocket request: ..."}`; public `trades` rows carry only `coin, side, px, sz, time, hash, tid, users`.

### Other findings from research and probes

- **Binance** moved liquidation streams to the `/market` route; the legacy `wss://fstream.binance.com/ws/...` URL still connects but pushed nothing in a live probe. Binance's docs now say the *largest* (not latest) liquidation per symbol per 1000 ms is pushed.
- **Bybit**: the older `liquidation.<symbol>` topic is rejected (`handler not found`); `allLiquidation.<symbol>` works. There is no all-market topic, and subscribing all ~850 USDT perps exceeds the connection's args limit (socket closed with 1009), so the whole-market view uses the top 500 by turnover in batches of 50 (verified live).
- Bybit's changelog has a 2026-12-10 entry, "primary-ws host stops "/v5/public/*" connection", with no detail. `wss://stream.bybit.com/v5/public/linear` is still the documented URL and worked in every run here; it is listed under open issues.

### Bugs found by the tester in round 3 and how they were fixed

| # | Severity | Finding | Resolution |
| --- | --- | --- | --- |
| R3-1 | High (test hygiene) | Four round 1-2 tests called `get_recent_liquidations` with no fake socket and so opened real WebSockets, timing out at 5 s each. | Fixed by the tester in the tests (explicit socket guards). No implementation change. |
| R3-2 | Medium | When Bybit rejected the subscription itself, the row was `ok: true, status: "partial"` with an empty summary, so a Bybit-only call was not flagged `isError`. | Fixed in `src/liquidations/stream.ts` and `src/liquidations/index.ts`: a rejected subscription is now an `ok: false` row with the typed error (`unknown_symbol`). Test updated, suite re-run: 427 / 427. |
| R3-3 | Low | A connection that drops with 250 ms or less left in the window is not retried and ends as `partial`. | Left as is (a reconnect could not complete in time). Covered by a test. |
| R3-4 | Nit | Each event's `notional_usd` is rounded to cents while the summary rounds the exact total, so the two can differ by a few cents. | Initially left as is; **fixed in the follow-up below** after a live smoke run flagged it. |
| R3-5 | Nit | Binance's whole-market stream includes USDC-margined contracts (`ETHUSDC`) that share `symbol: "ETH"` with `ETHUSDT`. | Documented in the README (`exchangeSymbol` distinguishes them). |
| R3-6 | Nit | A call takes the window plus 1-3 s of setup (30 s window: 32.1 s). | Documented in the README. |

### Not verified live

- Geo-block (451 / 403), rate-limit and reconnect paths: mocks only; no block or drop occurred live.
- The real `ws` adapter in `src/ws.ts` (mapping a refused upgrade to an HTTP status) has no unit test; it was exercised only by the successful live runs.
- The Bybit subscription-rejection path (R3-2): mocked test only.

## Round 3 follow-up: summary totals did not add up

Date: 2026-12-15. Lead: Claude Fable 5.2 (fixed the implementation). Tester: Opus 5.5 (`claude-opus-5-5`, self-reported; wrote and ran every test and smoke run). This supersedes finding R3-4 above, which had been left as a nit.

### The bug

A live smoke re-run flagged `liquidations (a)#2 | binance | !! INCONSISTENT | summary notional mismatch events`. Each listed event's `notional_usd` was rounded to cents on its own, while `summarize()` in `src/liquidations/index.ts` added up the raw values and rounded the total once. On a busy window the totals therefore did not equal the sum of the per-event values shown. Smallest case: three events of raw 0.333 were listed as 0.33 each (0.99 together) while the summary said 1.00.

### The fix

`summarize()` now rounds each event to whole cents first, exactly as it is listed, sums the integer cents and converts once. Per side, per exchange and overall, every total is exactly the sum of the listed per-event `notional_usd` values, with no float drift. (When a row is truncated at 200 events, the summary still covers every observed event, as before.)

### Unit tests

```
 Test Files  13 passed (13)
      Tests  432 passed (432)
```

432 passed, 0 failed, 0 skipped (427 before; 5 new in `test/liq-rounding.test.ts`).

- New tests: the 3 x 0.333 case; 150 long + 150 short fractional events through `summarize`; 500 large notionals (no drift); 180 events per exchange through the real tool path with the fake socket, checking per-side, per-exchange and overall totals in integer cents and with epsilon 1e-6; a truncated case (260 events, 200 listed).
- Each dataset also asserts that the old formula (round the raw sum) differs from the sum of rounded events by at least a cent, so the data demonstrably triggers the old bug.
- Two existing tests had pinned the old rounding and failed against the fix; the tester updated them (`test/liq-tool.test.ts` 3 x 0.333 now expects 0.99; `test/liq-parse.test.ts` long side now expects 100, not 100.01).
- Not done: the new tests were not executed against the pre-fix source itself; the evidence is the in-test old-formula assertions and the two old tests failing on the fix.

### Smoke check tightened

`scripts/smoke.ts` now requires the summary to equal the listed events within 1e-6 (was 0.02), per side and in total, for every row that is not truncated; it also checks that `byExchange` matches the rows and that `overall` equals the sum over exchanges, and prints the arithmetic per row.

### Live smoke runs

Five runs were made after the fix. **No run showed an INCONSISTENT flag or any summary mismatch.**

| Run | Exit code | Totals | Verdict |
| --- | --- | --- | --- |
| 1 | 1 | 81 rows, 70 ok, 1 unexpected, 56.6 s | FAIL: Bybit ARK price check (6.46% off last price) |
| 2 | 1 (inferred from the script's rule) | 81 rows, 68 ok, 3 unexpected, 53.9 s | FAIL: 3 x Bybit ARK price check (15.0-15.6%) |
| 3 | 0 (inferred) | 81 rows, 71 ok, 0 unexpected, 55.5 s | PASS |
| 4 (after the smoke-check correction below) | 0 | 85 rows, 72 ok, 0 unexpected, 96.9 s | **PASS** |
| 5 | 0 | 85 rows, 72 ok, 0 unexpected, 92.9 s | **PASS** |

Runs 1 and 2 failed on a flaw in the smoke script, not in the implementation: it compared Bybit's liquidation price (a bankruptcy price, triggered off the mark price) with the last traded price at a 3% limit, and on ARKUSDT mark (about 0.1787) and last (0.1516) had diverged, so real events at 0.158-0.175 were flagged. The tester corrected the check (Bybit: within 10% of mark or last; Binance: within 3% of last or mark) and left every other check unchanged. Runs 4 and 5 are the two full runs on the final script. Exit codes for runs 4 and 5 come from the command returning without error rather than a printed `$?`.

Arithmetic on the busiest rows of runs 4 and 5 (sum of listed events vs summary):

```
binance: listed=9  | long 14434.600000 = 14434.6 | short 652.560000 = 652.56     | total 15087.160000 = 15087.16
bybit:   listed=10 | long 126.380000 = 126.38    | short 23927.760000 = 23927.76 | total 24054.140000 = 24054.14
```

Not verified live: no live row was truncated or carried more than 22 events, so the many-event case is covered by the unit tests only; the corrected price check did not meet another market with a wide mark/last gap.

## How to reproduce

```bash
npm install
npm run build
npm test
npm run smoke
```
