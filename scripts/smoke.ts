/**
 * Live smoke test: calls every tool through the real code path (callTool) against the real
 * public, keyless, read-only endpoints of Binance USDS-M, Bybit linear and Hyperliquid.
 *
 *   npm run smoke
 *
 * Expected outcomes: ok, geo_blocked (HTTP 451/403 from restricted regions), rate_limited, and
 * not_supported for get_recent_liquidations. Anything else (a tool throwing, timeouts, network
 * errors, upstream errors, unknown symbols for listed coins, liquidations returning data) is an
 * unexpected failure and makes the script exit 1.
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

  const liq = await call("get_recent_liquidations", { symbol: "BTC" });
  if (liq) {
    if (!liq.isError) lines.push({ tool: "get_recent_liquidations", symbol: "BTC", exchange: "-", status: "NOT isError", sample: "", expected: false });
    for (const r of liq.data.results ?? []) record("get_recent_liquidations", "BTC", r.exchange, r, () => "DATA RETURNED?!", true);
  }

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
