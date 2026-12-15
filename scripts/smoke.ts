/**
 * Live smoke test: calls every tool through the real code path (callTool) against the real
 * public, keyless, read-only endpoints of Binance USDS-M, Bybit linear and Hyperliquid.
 *
 *   npm run smoke
 *
 * Expected outcomes: ok, geo_blocked (HTTP 451/403 from restricted regions), rate_limited, and
 * not_supported for get_recent_liquidations on Hyperliquid. get_recent_liquidations listens to the
 * live public WebSocket feeds of Binance and Bybit; an empty window on a healthy connection is ok.
 * Anything else (a tool throwing, timeouts, network/handshake errors, upstream errors, unknown
 * symbols for listed coins, inconsistent liquidation rows) is an unexpected failure (exit 1).
 */
import { callTool } from "../src/tools.js";

const EXCHANGES = ["binance", "bybit", "hyperliquid"] as const;
const SYMBOLS = ["BTC", "ETH", "PEPE"]; // PEPE exercises the 1000PEPEUSDT / kPEPE fallback
const TOLERATED = new Set(["geo_blocked", "rate_limited"]);

interface Line {
  tool: string;
  symbol: string;
  exchange: string;
  status: string;
  sample: string;
  expected: boolean;
}

const lines: Line[] = [];
const blocked = new Map<string, Set<string>>();

function fmt(n: unknown, digits = 6): string {
  if (typeof n !== "number" || !Number.isFinite(n)) return String(n);
  if (Math.abs(n) >= 1e9) return `${(n / 1e9).toFixed(3)}B`;
  if (Math.abs(n) >= 1e6) return `${(n / 1e6).toFixed(3)}M`;
  return Number(n.toPrecision(digits)).toString();
}

function errStatus(e: any): string {
  return `${e.type}${e.status !== undefined ? `(${e.status})` : ""}`;
}

function record(tool: string, symbol: string, exchange: string, r: any, sample: (r: any) => string, expectNotSupported = false) {
  if (r.ok) {
    lines.push({ tool, symbol, exchange, status: "ok", sample: sample(r), expected: !expectNotSupported });
    return;
  }
  const e = r.error ?? {};
  if (TOLERATED.has(e.type)) {
    if (!blocked.has(exchange)) blocked.set(exchange, new Set());
    blocked.get(exchange)!.add(errStatus(e));
  }
  const expected = expectNotSupported ? e.type === "not_supported" : TOLERATED.has(e.type);
  lines.push({ tool, symbol, exchange, status: errStatus(e), sample: String(e.message ?? "").slice(0, 70), expected });
}

async function call(name: string, args: unknown): Promise<{ data: any; isError: boolean } | null> {
  try {
    const res = await callTool(name, args);
    return { data: JSON.parse(res.content[0]?.text ?? "null"), isError: res.isError === true };
  } catch (err) {
    lines.push({ tool: name, symbol: "-", exchange: "-", status: "THREW", sample: String(err).slice(0, 70), expected: false });
    return null;
  }
}

const samplers: Record<string, (r: any) => string> = {
  get_funding: (r) =>
    `${r.exchangeSymbol} rate=${fmt(r.fundingRate)} /${r.fundingIntervalHours}h ann=${fmt(r.annualizedPct, 4)}%` +
    (r.predictedFundingRate !== undefined ? ` pred=${fmt(r.predictedFundingRate)}` : ""),
  get_open_interest: (r) => `${r.exchangeSymbol} OI=${fmt(r.openInterest)} OI$=${fmt(r.openInterestUsd)}`,
  get_ticker: (r) => `${r.exchangeSymbol} last=${fmt(r.lastPrice)} 24h=${fmt(r.change24hPct, 4)}% vol$=${fmt(r.volume24hUsd)}`,
  get_basis: (r) => `${r.exchangeSymbol} mark=${fmt(r.markPrice)} idx=${fmt(r.indexPrice)} basis=${fmt(r.basisBps, 4)}bps`,
};

// ---- get_recent_liquidations (live WebSocket) ----------------------------------------------
const LIQ_MIN_ROWS = 3;
const LIQ_MAX_ATTEMPTS = 4;

function liqLine(tool: string, symbol: string, exchange: string, status: string, sample: string, expected: boolean) {
  lines.push({ tool, symbol, exchange, status, sample, expected });
}

/** Internal consistency of one ok liquidation row; returns problems (empty = fine). */
function checkLiqRow(r: any): string[] {
  const probs: string[] = [];
  const from = Date.parse(r.window?.from);
  const to = Date.parse(r.window?.to);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) probs.push(`bad window ${r.window?.from}..${r.window?.to}`);
  let longs = 0;
  let shorts = 0;
  let ln = 0;
  let sn = 0;
  const events: any[] = r.events ?? [];
  for (const e of events) {
    if (e.exchange !== r.exchange) probs.push(`event exchange ${e.exchange}`);
    if (e.side !== "long_liquidated" && e.side !== "short_liquidated") probs.push(`side ${e.side}`);
    if (!(e.price > 0) || !(e.qty > 0)) probs.push(`price/qty ${e.price}/${e.qty}`);
    if (Math.abs(e.price * e.qty - e.notional_usd) > Math.max(0.011, 1e-6 * e.notional_usd)) probs.push(`notional ${e.notional_usd} != ${e.price}*${e.qty}`);
    if (Date.parse(e.time) !== e.time_ms) probs.push(`time ${e.time} != time_ms ${e.time_ms}`);
    if (e.time_ms < from - 5000 || e.time_ms > to + 5000) probs.push(`time ${e.time} outside window ${r.window.from}..${r.window.to}`);
    if (e.side === "long_liquidated") {
      longs++;
      ln += e.notional_usd;
    } else {
      shorts++;
      sn += e.notional_usd;
    }
  }
  const s = r.summary;
  if (r.eventsReturned !== events.length) probs.push(`eventsReturned ${r.eventsReturned} != ${events.length}`);
  if (s && s.count === events.length) {
    if (s.long_liquidated.count !== longs || s.short_liquidated.count !== shorts) probs.push("summary side counts mismatch events");
    if (Math.abs(s.long_liquidated.notional_usd - ln) > 0.02 || Math.abs(s.short_liquidated.notional_usd - sn) > 0.02) probs.push("summary notional mismatch events");
  }
  return [...new Set(probs)];
}

function liqSummaryLine(r: any): string {
  if (!r.ok) return `${r.exchange}: ok=false supported=${r.supported} ${errStatus(r.error ?? {})} ${String(r.error?.message ?? "").slice(0, 100)}`;
  const s = r.summary;
  return (
    `${r.exchange}: status=${r.status} stream=${String(r.stream).slice(0, 60)} listened=${r.window?.listenedSeconds}s count=${s.count} $${fmt(s.notional_usd)} ` +
    `long=${s.long_liquidated.count}/$${fmt(s.long_liquidated.notional_usd)} short=${s.short_liquidated.count}/$${fmt(s.short_liquidated.notional_usd)} ` +
    `stats=${JSON.stringify(r.stats)} returned=${r.eventsReturned} notes=${(r.notes ?? []).length}`
  );
}

function evLine(e: any): string {
  return `  ${e.exchange.padEnd(8)} ${String(e.exchangeSymbol).padEnd(16)} ${e.side.padEnd(16)} price=${e.price} qty=${e.qty} notional_usd=${e.notional_usd} time=${e.time}`;
}

/** Verifies one liquidation call's rows, adds table lines and output text; returns ok rows. */
function recordLiq(label: string, res: { data: any; isError: boolean }, out: string[]): any[] {
  const okRows: any[] = [];
  const d = res.data;
  out.push(`[${label}] isError=${res.isError} summary.exchanges=${JSON.stringify(d.summary?.exchanges)} overall=${JSON.stringify(d.summary?.overall)}`);
  for (const r of d.results ?? []) {
    out.push(`  ${liqSummaryLine(r)}`);
    if (r.ok) {
      const probs = checkLiqRow(r);
      const sample = probs.length
        ? probs.slice(0, 2).join("; ").slice(0, 90)
        : `n=${r.summary.count} $${fmt(r.summary.notional_usd)} msgs=${r.stats?.messages} reconn=${r.stats?.reconnects}`;
      liqLine(`liquidations ${label}`, "-", r.exchange, probs.length ? "INCONSISTENT" : `ok ${r.status}`, sample, probs.length === 0);
      for (const p of probs) out.push(`    !! ${p}`);
      okRows.push(r);
    } else {
      const t = r.error?.type;
      const expected = r.exchange === "hyperliquid" ? t === "not_supported" : TOLERATED.has(t);
      if (TOLERATED.has(t)) {
        if (!blocked.has(r.exchange)) blocked.set(r.exchange, new Set());
        blocked.get(r.exchange)!.add(errStatus(r.error));
      }
      liqLine(`liquidations ${label}`, "-", r.exchange, errStatus(r.error ?? {}), String(r.error?.message ?? "").slice(0, 70), expected);
    }
  }
  return okRows;
}

async function liquidationChecks(): Promise<string[]> {
  const out: string[] = ["==== get_recent_liquidations (live WebSocket) ===="];
  const collected = new Map<string, any[]>([
    ["binance", []],
    ["bybit", []],
  ]);
  const blockedEx = new Set<string>();

  // (a) whole market, 30s, all exchanges; repeat until Binance and Bybit each gave >= 3 rows.
  let attempts = 0;
  while (attempts < LIQ_MAX_ATTEMPTS) {
    attempts++;
    const t = Date.now();
    const res = await call("get_recent_liquidations", { window_seconds: 30 });
    if (!res) break;
    out.push(`(a) attempt ${attempts} took ${((Date.now() - t) / 1000).toFixed(1)}s`);
    for (const r of res.data.results ?? []) if (!r.ok && TOLERATED.has(r.error?.type)) blockedEx.add(r.exchange);
    const hl = (res.data.results ?? []).find((r: any) => r.exchange === "hyperliquid");
    if (!hl || hl.ok || hl.error?.type !== "not_supported") liqLine("liquidations (a)", "-", "hyperliquid", "MISSING not_supported", JSON.stringify(hl).slice(0, 70), false);
    for (const r of recordLiq(`(a)#${attempts}`, res, out)) collected.get(r.exchange)?.push(...(r.events ?? []));
    if ([...collected].every(([ex, evs]) => blockedEx.has(ex) || evs.length >= LIQ_MIN_ROWS)) break;
  }
  out.push(`(a) attempts used: ${attempts}`);
  for (const [ex, evs] of collected) {
    if (blockedEx.has(ex)) out.push(`(a) ${ex}: geo-blocked/rate-limited, no rows`);
    else if (evs.length === 0) out.push(`(a) ${ex}: NEVER produced a liquidation row in ${attempts} x 30s windows`);
    else out.push(`(a) ${ex}: ${evs.length} rows accumulated${evs.length < LIQ_MIN_ROWS ? ` (fewer than ${LIQ_MIN_ROWS})` : ""}; samples:`);
    for (const e of evs.slice(0, 8)) out.push(evLine(e));
  }

  // Price sanity: event price vs get_ticker lastPrice on the same exchange (first 3 rows each).
  for (const [ex, evs] of collected) {
    for (const e of evs.slice(0, 3)) {
      const tk = await call("get_ticker", { symbols: [e.symbol], exchanges: [ex] });
      const row = (tk?.data.results ?? []).find((r: any) => r.exchange === ex);
      if (!row?.ok) {
        out.push(`  price check ${ex} ${e.exchangeSymbol}: ticker ${row ? errStatus(row.error) : "missing"}`);
        continue;
      }
      const dev = ((e.price - row.lastPrice) / row.lastPrice) * 100;
      const okDev = Math.abs(dev) <= 3;
      out.push(`  price check ${ex} ${e.exchangeSymbol}: event=${e.price} ticker(${row.exchangeSymbol})=${row.lastPrice} dev=${dev.toFixed(3)}% ${okDev ? "OK" : "!! >3%"}`);
      liqLine("liquidations price-check", e.symbol, ex, okDev ? "ok" : "PRICE OFF", `event=${e.price} last=${row.lastPrice} dev=${dev.toFixed(2)}%`, okDev);
    }
  }

  // (b) single symbol BTC, 5s; an empty window with ok:true is acceptable.
  {
    const res = await call("get_recent_liquidations", { symbol: "BTC", window_seconds: 5 });
    if (res) {
      for (const r of recordLiq("(b) BTC 5s", res, out)) {
        for (const e of (r.events ?? []).slice(0, 3)) out.push(evLine(e));
        const bad = (r.events ?? []).filter((e: any) => e.symbol !== "BTC");
        if (bad.length) liqLine("liquidations (b)", "BTC", r.exchange, "WRONG SYMBOL", bad[0].exchangeSymbol, false);
      }
    }
  }

  // (c) hyperliquid only -> not_supported, isError.
  {
    const res = await call("get_recent_liquidations", { exchange: "hyperliquid" });
    if (res) {
      recordLiq("(c) hyperliquid", res, out);
      out.push(`  (c) raw row: ${JSON.stringify(res.data.results?.[0])}`);
      if (!res.isError) liqLine("liquidations (c)", "-", "hyperliquid", "NOT isError", "", false);
    }
  }
  return out;
}

async function main(): Promise<void> {
  const t0 = Date.now();

  for (const tool of ["get_funding", "get_open_interest", "get_ticker", "get_basis"]) {
    const res = await call(tool, { symbols: SYMBOLS });
    if (!res) continue;
    for (const r of res.data.results ?? []) record(tool, r.symbol, r.exchange, r, samplers[tool]!);
  }

  for (const symbol of SYMBOLS) {
    for (const exchange of EXCHANGES) {
      const res = await call("get_orderbook", { symbol, exchange, depth: 10 });
      if (!res) continue;
      const d = res.data;
      const r = res.isError ? { ok: false, error: d.error } : { ok: true, ...d };
      record("get_orderbook", symbol, exchange, r, (b) =>
        `${b.exchangeSymbol} bid=${fmt(b.bestBid)} ask=${fmt(b.bestAsk)} spr=${fmt(b.spreadBps, 3)}bps imb=${fmt(b.depthImbalance, 3)} lv=${b.levelsReturned.bids}/${b.levelsReturned.asks}`,
      );
    }
  }

  // Kilo-contract naming: Binance 1000SHIBUSDT, Bybit SHIB1000USDT, Hyperliquid kSHIB.
  // Each spelling in its own call (kSHIB and 1000SHIB normalise to the same base).
  for (const sym of ["SHIB", "kSHIB", "1000SHIB"]) {
    const res = await call("get_ticker", { symbols: [sym] });
    if (!res) continue;
    for (const r of res.data.results ?? []) {
      record(`get_ticker[${sym}]`, sym, r.exchange, r, (x) => `${x.exchangeSymbol} last=${fmt(x.lastPrice)}${x.note?.includes("per 1000") ? " (1000x note)" : ""}`);
    }
  }
  // Case-sensitivity of the k prefix: KPEPE must be unknown everywhere (no silent 1000x contract).
  {
    const res = await call("get_ticker", { symbols: ["KPEPE"] });
    for (const r of res?.data.results ?? []) {
      const ok = !r.ok && r.error?.type === "unknown_symbol";
      lines.push({ tool: "get_ticker[KPEPE]", symbol: "KPEPE", exchange: r.exchange, status: r.ok ? `ok ${r.exchangeSymbol}` : errStatus(r.error), sample: "expect unknown_symbol", expected: ok || TOLERATED.has(r.error?.type) });
    }
  }

  const cmp = await call("compare_funding", { symbols: SYMBOLS });
  if (cmp) {
    for (const c of cmp.data.comparisons ?? []) {
      for (const rate of c.rates) {
        record("compare_funding", c.symbol, rate.exchange, { ok: true, ...rate }, (x) => {
          const spread = c.spread ? ` | spread=${fmt(c.spread.value, 4)}% (${c.spread.highest.exchange}>${c.spread.lowest.exchange})` : " | spread=n/a";
          return `ann=${fmt(x.annualizedPct, 4)}% 8h=${fmt(x.rate8hPct, 4)}%${spread}`;
        });
      }
      for (const e of c.errors ?? []) record("compare_funding", c.symbol, e.exchange, { ok: false, error: e.error }, () => "");
    }
  }

  const liqOut = await liquidationChecks();

  // ---- print -------------------------------------------------------------------------------
  const head = ["tool", "symbol", "exchange", "result", "sample / error"];
  const rows = lines.map((l) => [l.tool, l.symbol, l.exchange, l.expected ? l.status : `!! ${l.status}`, l.sample]);
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const fmtRow = (r: string[]) => r.map((c, i) => c.padEnd(widths[i]!)).join(" | ");
  console.log(fmtRow(head));
  console.log(widths.map((w) => "-".repeat(w)).join("-+-"));
  for (const r of rows) console.log(fmtRow(r));

  const unexpected = lines.filter((l) => !l.expected);
  console.log("");
  for (const l of liqOut) console.log(l);
  console.log("");
  console.log(`calls: ${lines.length} rows, ${lines.filter((l) => l.status === "ok").length} ok, ${unexpected.length} unexpected, ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  if (blocked.size === 0) console.log("geo-blocked / rate-limited exchanges: none");
  for (const [ex, statuses] of blocked) console.log(`geo-blocked / rate-limited: ${ex} -> ${[...statuses].join(", ")}`);
  if (unexpected.length > 0) {
    console.log("UNEXPECTED:");
    for (const u of unexpected) console.log(`  ${u.tool} ${u.symbol} ${u.exchange}: ${u.status} ${u.sample}`);
    process.exitCode = 1;
  } else {
    console.log("smoke: PASS (all outcomes expected)");
  }
}

main().catch((err) => {
  console.error("smoke crashed:", err);
  process.exit(1);
});
