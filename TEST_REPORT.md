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

## How to reproduce

```bash
npm install
npm run build
npm test
npm run smoke
```
