/**
 * Bounded live smoke test for get_orderbook (Phase A, 0.2.1). Public, keyless, read-only endpoints only.
 *
 *   npx tsx scripts/smoke-orderbook.ts
 *
 * 15 order-book calls in total (BTC, ETH, SOL, PEPE x binance, bybit, hyperliquid at depth 10, plus one
 * depth-50 BTC call per venue), strictly sequential with 250 ms spacing. Then an optional ~20 s listen on
 * the Binance all-market forceOrder stream to record the raw key set of one event (no subscription frame
 * is sent; the stream is selected by URL). geo_blocked / rate_limited venues are reported as UNVERIFIED.
 *
 *   npx tsx scripts/smoke-orderbook.ts --analytics
 *
 * Phase B (0.3.0): 18 order-book calls, sequential, 300 ms apart: BTC, ETH, SOL, PEPE x 3 venues with
 * analytics, bands 5/10/25/50 and estimates (buy 100000 quote, sell 100000 quote, buy 1 base; PEPE buys
 * 1,000,000 instrument units = 1e9 PEPE), then BTC and PEPE x 3 venues at depth 50 with small orders whose
 * bands and walks are recomputed exactly (BigInt) from the tool's own listed levels.
 *
 *   npx tsx scripts/smoke-orderbook.ts --recheck
 *
 * 8 order-book calls, sequential, 300 ms apart: BTC on each venue and PEPE on Bybit, two calls each. The
 * first lists the asks; the second requests analytics with an estimate sized to exactly the listed size of
 * ask levels 1-2, checked for internal consistency and recomputed exactly from its own listed levels.
 *
 * Other flags: --quick (7 calls: BTC and PEPE x 3 venues at depth 10, plus Hyperliquid BTC depth 50),
 * --no-ws (skip the 20 s Binance forceOrder listen in the default mode), --ws-tally=N (no order-book calls;
 * listen N seconds on the Binance forceOrder stream and tally st/ps placement through the real parser).
 */
import WebSocket from "ws";
import { parseBinanceMessage, type BinanceOrderTracker } from "../src/liquidations/binance.js";
import { callTool } from "../src/tools.js";

const EXCHANGES = ["binance", "bybit", "hyperliquid"] as const;
const SYMBOLS = ["BTC", "ETH", "SOL", "PEPE"];
const TOLERATED = new Set(["geo_blocked", "rate_limited"]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Row {
  exchange: string;
  symbol: string;
  depth: number;
  status: string;
  problems: string[];
  d?: any;
}

const rows: Row[] = [];
const sig10 = (x: number) => Number(x.toPrecision(10));

function check(d: any, depth: number, exchange: string): string[] {
  const p: string[] = [];
  const text = JSON.stringify(d);
  if (/NaN|Infinity/.test(text)) p.push("NaN/Infinity in payload");
  const cov = d.coverage;
  if (cov.requestedLevels !== depth) p.push(`requestedLevels ${cov.requestedLevels}`);
  if (cov.effectiveRequestedLevels !== Math.min(depth, cov.exchangeMaxLevels)) p.push("effectiveRequestedLevels");
  if (cov.returnedLevels.bids > cov.effectiveRequestedLevels || cov.returnedLevels.asks > cov.effectiveRequestedLevels) p.push("returned > effective");
  if (cov.returnedLevels.bids !== d.bids.length || cov.returnedLevels.asks !== d.asks.length) p.push("returnedLevels != arrays");
  if (cov.fullBookKnown !== false) p.push("fullBookKnown");
  const expMax = exchange === "hyperliquid" ? 20 : 1000;
  if (cov.exchangeMaxLevels !== expMax) p.push(`exchangeMaxLevels ${cov.exchangeMaxLevels}`);
  if (d.integrity.status === "valid") {
    if (!(d.bestBid < d.bestAsk)) p.push("valid but bid >= ask");
    if (!(d.spread > 0)) p.push(`valid but spread ${d.spread}`);
    if (!(d.depthImbalance >= -1 && d.depthImbalance <= 1)) p.push("imbalance range");
    const want = Number(((d.bidDepth - d.askDepth) / (d.bidDepth + d.askDepth)).toPrecision(6));
    if (Math.abs(want - d.depthImbalance) > 1e-9) p.push(`depthImbalance ${d.depthImbalance} != ${want} from published depths`);
  }
  const bidQ = sig10(d.bids.reduce((a: number, l: any) => a + l.price * l.size, 0));
  const askQ = sig10(d.asks.reduce((a: number, l: any) => a + l.price * l.size, 0));
  if (Math.abs(bidQ - d.bidDepthQuote) > 1e-9 * Math.abs(bidQ)) p.push(`bidDepthQuote ${d.bidDepthQuote} != sum ${bidQ}`);
  if (Math.abs(askQ - d.askDepthQuote) > 1e-9 * Math.abs(askQ)) p.push(`askDepthQuote ${d.askDepthQuote} != sum ${askQ}`);
  if (d.bidDepthUsd !== d.bidDepthQuote || d.askDepthUsd !== d.askDepthQuote) p.push("legacy *Usd != *Quote");
  for (let i = 1; i < d.bids.length; i++) if (!(d.bids[i].price < d.bids[i - 1].price)) p.push("bids not strictly descending");
  for (let i = 1; i < d.asks.length; i++) if (!(d.asks[i].price > d.asks[i - 1].price)) p.push("asks not strictly ascending");
  const f = d.freshness;
  if (f.servedAt !== d.asOf) p.push("asOf != servedAt");
  if (f.exchangeTimestamp !== null && f.snapshotAgeMs !== null && Date.parse(f.servedAt) - f.exchangeTimestamp !== f.snapshotAgeMs) p.push("snapshotAgeMs != servedAt - exchangeTimestamp");
  if (exchange === "hyperliquid" && f.matchingEngineTimestamp !== null) p.push("HL matchingEngineTimestamp not null");
  const ins = d.instrument;
  if (d.normalized && ins.contractMultiplier) {
    const m = ins.contractMultiplier;
    if (Math.abs(d.normalized.mid - d.mid / m) > 1e-9 * Math.abs(d.mid / m)) p.push("normalized.mid != mid / m");
  }
  return [...new Set(p)];
}

async function one(symbol: string, exchange: string, depth: number): Promise<void> {
  let res;
  try {
    res = await callTool("get_orderbook", { symbol, exchange, depth });
  } catch (err) {
    rows.push({ exchange, symbol, depth, status: "THREW", problems: [String(err)] });
    return;
  }
  const d = JSON.parse(res.content[0]?.text ?? "null");
  if (res.isError) {
    const t = d?.error?.type ?? "unknown";
    rows.push({ exchange, symbol, depth, status: TOLERATED.has(t) ? `UNVERIFIED ${t}` : `ERROR ${t}`, problems: TOLERATED.has(t) ? [] : [String(d?.error?.message)] });
    return;
  }
  rows.push({ exchange, symbol, depth, status: "ok", problems: check(d, depth, exchange), d });
}

async function forceOrderKeys(ms: number): Promise<string> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (s: string) => {
      if (done) return;
      done = true;
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      resolve(s);
    };
    const ws = new WebSocket("wss://fstream.binance.com/market/ws/!forceOrder@arr");
    const timer = setTimeout(() => finish(`no forceOrder frame observed in ${ms / 1000}s`), ms);
    ws.on("message", (buf) => {
      try {
        const body = JSON.parse(buf.toString());
        const ev = Array.isArray(body) ? body[0] : body;
        if (ev && ev.e === "forceOrder") {
          clearTimeout(timer);
          finish(
            `event keys=${JSON.stringify(Object.keys(ev).sort())} o keys=${JSON.stringify(Object.keys(ev.o ?? {}).sort())} ` +
              `st@event=${"st" in ev ? JSON.stringify(ev.st) : "absent"} ps@event=${"ps" in ev ? JSON.stringify(ev.ps) : "absent"} ` +
              `st@o=${"st" in (ev.o ?? {}) ? "present" : "absent"} ps@o=${"ps" in (ev.o ?? {}) ? "present" : "absent"} sample=${JSON.stringify(ev).slice(0, 300)}`,
          );
        }
      } catch {
        /* ignore non-JSON */
      }
    });
    ws.on("error", (e) => {
      clearTimeout(timer);
      finish(`websocket error: ${String(e).slice(0, 120)}`);
    });
  });
}

/** A symbol that is not a USDS-M perp: COIN-M perps (BTCUSD_PERP) and delivery contracts (BTCUSD_261225, BTCUSDT_261225). */
const COIN_M_STYLE = /USD_PERP$|_\d{6}$/;

/**
 * Listen for `ms` and tally where `st` / `ps` appear and which `st` values are seen. Every frame is also fed to
 * the REAL parser (parseBinanceMessage with a per-window tracker, exactly as binanceFeed does) and its
 * events / ignored / malformed / merged counts are reported, plus any emitted event with a COIN-M style symbol.
 */
async function forceOrderTally(ms: number): Promise<string> {
  const tracker: BinanceOrderTracker = new Map();
  const parser = { events: 0, ignored: 0, malformed: 0, merged: 0, threw: 0, coinMStyleEmitted: [] as string[], rawCoinMStyleSeen: 0, rawNonUmSt: 0 };
  const tally = { frames: 0, events: 0, eventLevelSt: 0, eventLevelPs: 0, nestedSt: 0, nestedPs: 0, stValues: {} as Record<string, number>, psEqualsS: 0, samples: [] as string[], parser };
  return new Promise((resolve) => {
    const ws = new WebSocket("wss://fstream.binance.com/market/ws/!forceOrder@arr");
    const done = (why: string) => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      resolve(`${why}: ${JSON.stringify({ ...tally, samples: tally.samples.slice(0, 3) })}`);
    };
    const timer = setTimeout(() => done(`tally after ${ms / 1000}s`), ms);
    ws.on("message", (buf) => {
      tally.frames++;
      const text = buf.toString();
      try {
        const r = parseBinanceMessage(text, null, tracker);
        parser.events += r.events?.length ?? 0;
        parser.ignored += r.ignored ?? 0;
        parser.malformed += r.malformed ?? 0;
        parser.merged += r.merged ?? 0;
        for (const e of r.events ?? []) if (COIN_M_STYLE.test(e.exchangeSymbol)) parser.coinMStyleEmitted.push(e.exchangeSymbol);
      } catch {
        parser.threw++;
      }
      let body: any;
      try {
        body = JSON.parse(text);
      } catch {
        return;
      }
      for (const ev of Array.isArray(body) ? body : [body]) {
        if (ev?.e !== "forceOrder") continue;
        tally.events++;
        if (COIN_M_STYLE.test(String(ev.o?.s ?? ""))) parser.rawCoinMStyleSeen++;
        const rawSt = ev.o?.st ?? ev.st;
        if (rawSt !== undefined && rawSt !== 1 && rawSt !== "1") parser.rawNonUmSt++;
        if ("st" in ev) tally.eventLevelSt++;
        if ("ps" in ev) tally.eventLevelPs++;
        const o = ev.o ?? {};
        if ("st" in o) tally.nestedSt++;
        if ("ps" in o) tally.nestedPs++;
        const st = JSON.stringify(ev.st ?? o.st);
        tally.stValues[st] = (tally.stValues[st] ?? 0) + 1;
        if (o.ps === o.s) tally.psEqualsS++;
        if (st !== "1" || tally.samples.length < 1) tally.samples.push(JSON.stringify(ev).slice(0, 260));
      }
    });
    ws.on("error", (e) => {
      clearTimeout(timer);
      done(`websocket error ${String(e).slice(0, 100)}`);
    });
  });
}

// ---------------------------------------------------------------------------
// --analytics: Phase B (0.3.0) live check. 12 analytics calls (BTC, ETH, SOL, PEPE x 3 venues) plus
// 6 depth-50 recomputation calls (BTC and PEPE x 3 venues) = 18 order-book calls, sequential, >= 250 ms apart.
// ---------------------------------------------------------------------------

/** Base amount per symbol in exchange instrument units. PEPE: 1000PEPEUSDT / kPEPE units of 1000 PEPE each. */
const BASE_AMOUNT: Record<string, number> = { BTC: 1, ETH: 1, SOL: 1, PEPE: 1_000_000 };

function str(n: number): string {
  // shortest round-trip decimal; exponent form expanded for the exact reference
  const s = String(n);
  if (!/e/i.test(s)) return s;
  return n.toFixed(20).replace(/0+$/, "").replace(/\.$/, "");
}

function analyticsChecks(d: any): string[] {
  const p: string[] = [];
  const a = d.analytics;
  if (!a) return ["no analytics block"];
  if (/NaN|Infinity/.test(JSON.stringify(d))) p.push("NaN/Infinity");
  const valid = d.integrity.status === "valid";
  if (a.reliable !== (valid && d.freshness.status === "fresh")) p.push(`reliable=${a.reliable} inconsistent`);
  if (d.exchange === "hyperliquid" && (a.snapshotLevels.bids > 20 || a.snapshotLevels.asks > 20)) p.push("HL snapshotLevels > 20");
  if (d.exchange !== "hyperliquid" && d.coverage.upstreamLevelsRequested !== 1000) p.push(`upstream limit ${d.coverage.upstreamLevelsRequested}`);
  if (d.levelsReturned.bids !== d.bids.length) p.push("levelsReturned");
  const t = a.topOfBook;
  if (valid) {
    if (!(t.microprice >= d.bestBid && t.microprice <= d.bestAsk)) p.push(`microprice ${t.microprice} outside [${d.bestBid}, ${d.bestAsk}]`);
    if (Math.sign(t.micropriceDeviation) !== Math.sign(t.quantityImbalance)) p.push("deviation sign != imbalance sign");
    if (t.midprice !== d.mid && Math.abs(t.midprice - d.mid) > 1e-12 * d.mid) p.push(`midprice ${t.midprice} != mid ${d.mid}`);
  }
  let prev: any = null;
  for (const b of a.depthBands) {
    for (const side of ["bid", "ask"] as const) {
      const levels = b.observed[`${side}Levels`];
      const snap = a.snapshotLevels[`${side}s`];
      const cov = b.coverage[`${side}s`];
      if (levels === snap && cov === "complete") p.push(`${b.bps}bps ${side}s complete but every snapshot level is inside`);
      if (cov === "complete" && !(levels < snap)) p.push(`${b.bps}bps ${side}s complete without a level beyond`);
    }
    if (b.coverage.overall !== "complete" && (b.quantityImbalance !== null || b.notionalImbalance !== null)) p.push(`${b.bps}bps imbalance on non-complete band`);
    if (prev) {
      for (const k of ["bidQuantity", "askQuantity", "bidNotional", "askNotional", "bidLevels", "askLevels"]) {
        if (b.observed[k] < prev.observed[k]) p.push(`bands not monotonic in ${k} at ${b.bps}`);
      }
    }
    prev = b;
  }
  for (const e of a.executionEstimates ?? []) {
    const tag = `${e.side} ${e.requestedAmount} ${e.amountUnit}`;
    if (e.status === "complete" && (e.fillPct !== 100 || e.unfilledAmount !== 0)) p.push(`${tag} complete but fillPct ${e.fillPct}`);
    if (e.status === "partial" && !(e.fillPct < 100 && e.unfilledAmount > 0)) p.push(`${tag} partial inconsistent`);
    if (e.status === "complete" || e.status === "partial") {
      if (e.side === "buy" && !(e.vwap >= d.bestAsk)) p.push(`${tag} buy vwap ${e.vwap} < bestAsk ${d.bestAsk}`);
      if (e.side === "sell" && !(e.vwap <= d.bestBid)) p.push(`${tag} sell vwap ${e.vwap} > bestBid ${d.bestBid}`);
      if (!(e.slippageVsBestBps >= 0)) p.push(`${tag} slippageVsBest < 0`);
      const mid = t.midprice;
      const sm = ((e.side === "buy" ? e.vwap - mid : mid - e.vwap) / mid) * 1e4;
      if (Math.abs(sm - e.slippageVsMidBps) > 1e-5 * Math.max(1, Math.abs(sm))) p.push(`${tag} slippageVsMid ${e.slippageVsMidBps} != ${sm}`);
    }
  }
  return p;
}

interface Recompute {
  venue: string;
  symbol: string;
  status: string;
  lines: string[];
  problems: string[];
}

/** Recompute one band and two estimates exactly (BigInt) from the tool's own listed levels. */
async function recompute(symbol: string, exchange: string, ref: typeof import("../test/analytics-ref.js")): Promise<Recompute> {
  const out: Recompute = { venue: exchange, symbol, status: "ok", lines: [], problems: [] };
  const smallQuote = 1000;
  const smallBase = symbol === "PEPE" ? 10_000 : symbol === "BTC" ? 0.01 : 0.1;
  const bandBps = 0.5;
  const res = await callTool("get_orderbook", {
    symbol,
    exchange,
    depth: 50,
    bands_bps: [bandBps, 2],
    estimates: [
      { side: "buy", amount: smallQuote, amount_unit: "quote" },
      { side: "sell", amount: smallBase, amount_unit: "base" },
    ],
  });
  const d = JSON.parse(res.content[0]?.text ?? "null");
  if (res.isError) {
    const t = d?.error?.type ?? "unknown";
    out.status = TOLERATED.has(t) ? `UNVERIFIED ${t}` : `ERROR ${t}`;
    if (!TOLERATED.has(t)) out.problems.push(String(d?.error?.message));
    return out;
  }
  out.problems.push(...analyticsChecks(d));
  verifyFromListed(d, ref, out);
  return out;
}

/** Recompute every checkable band and estimate of a response exactly (BigInt) from its own listed levels. */
function verifyFromListed(d: any, ref: typeof import("../test/analytics-ref.js"), out: Recompute): void {
  const book = {
    bids: d.bids.map((l: any) => [str(l.price), str(l.size)] as [string, string]),
    asks: d.asks.map((l: any) => [str(l.price), str(l.size)] as [string, string]),
  };
  // bands: only checkable when the listed levels themselves extend beyond the boundary on both sides
  for (const band of d.analytics.depthBands) {
    const r = ref.refBand(book, String(band.bps));
    const checkable = r.bidCoverage === "complete" && r.askCoverage === "complete";
    if (!checkable) {
      out.lines.push(`band ${band.bps}bps: listed ${d.bids.length}x${d.asks.length} levels do not reach the boundary -> not recomputable from listed levels`);
      continue;
    }
    const want = {
      bidLevels: r.bidLevels,
      askLevels: r.askLevels,
      bidQuantity: ref.sig(ref.num(r.bidQty), 12),
      askQuantity: ref.sig(ref.num(r.askQty), 12),
      bidNotional: ref.sig(ref.num(r.bidNotional), 10),
      askNotional: ref.sig(ref.num(r.askNotional), 10),
    };
    const got = band.observed;
    const agree =
      got.bidLevels === want.bidLevels &&
      got.askLevels === want.askLevels &&
      ref.close(got.bidQuantity, want.bidQuantity, 1e-11) &&
      ref.close(got.askQuantity, want.askQuantity, 1e-11) &&
      ref.close(got.bidNotional, want.bidNotional, 1e-9) &&
      ref.close(got.askNotional, want.askNotional, 1e-9) &&
      band.coverage.overall === "complete";
    out.lines.push(`band ${band.bps}bps: tool ${JSON.stringify(got)} cov=${band.coverage.overall} | exact ${JSON.stringify(want)} -> ${agree ? "AGREE" : "DISAGREE"}`);
    if (!agree) out.problems.push(`band ${band.bps} disagrees`);
  }
  for (const e of d.analytics.executionEstimates) {
    const levels = e.side === "buy" ? book.asks : book.bids;
    const r = ref.refExec(book, e.side, String(e.requestedAmount), e.amountUnit);
    if (!r.complete || r.levelsConsumed >= levels.length) {
      out.lines.push(`estimate ${e.side} ${e.requestedAmount} ${e.amountUnit}: walk leaves the listed levels -> not recomputable`);
      continue;
    }
    const mid = ref.div(ref.add(ref.qs(book.bids[0][0]), ref.qs(book.asks[0][0])), ref.q(2n));
    const want = {
      status: "complete",
      levelsConsumed: r.levelsConsumed,
      worstPrice: Number(r.worstPrice),
      // The tool reports filledQuantity / filledQuoteNotional with 15 significant digits (PRICE_DIGITS).
      filledQuantity: ref.sig(ref.num(r.filledQty), 15),
      filledQuoteNotional: ref.sig(ref.num(r.filledNotional), 15),
      vwap: ref.sig(ref.num(r.vwap!), 15),
      slippageVsMidBps: ref.sig(ref.num(ref.refSlippage(e.side, r.vwap!, mid)), 6),
      slippageVsBestBps: ref.sig(ref.num(ref.refSlippage(e.side, r.vwap!, ref.qs(levels[0]![0]))), 6),
    };
    const agree =
      e.status === want.status &&
      e.levelsConsumed === want.levelsConsumed &&
      e.worstPrice === want.worstPrice &&
      ref.close(e.filledQuantity, want.filledQuantity, 1e-11) &&
      ref.close(e.filledQuoteNotional, want.filledQuoteNotional, 1e-9) &&
      ref.close(e.vwap, want.vwap, 1e-13) &&
      Math.abs(e.slippageVsMidBps - want.slippageVsMidBps) <= 1e-5 * Math.max(1, Math.abs(want.slippageVsMidBps)) &&
      Math.abs(e.slippageVsBestBps - want.slippageVsBestBps) <= 1e-5 * Math.max(1e-3, Math.abs(want.slippageVsBestBps));
    out.lines.push(
      `estimate ${e.side} ${e.requestedAmount} ${e.amountUnit}: tool vwap=${e.vwap} lv=${e.levelsConsumed} worst=${e.worstPrice} slipMid=${e.slippageVsMidBps} slipBest=${e.slippageVsBestBps} | exact vwap=${want.vwap} lv=${want.levelsConsumed} worst=${want.worstPrice} slipMid=${want.slippageVsMidBps} slipBest=${want.slippageVsBestBps} -> ${agree ? "AGREE" : "DISAGREE"}`,
    );
    if (!agree) out.problems.push(`estimate ${e.side} disagrees`);
  }
}

// ---------------------------------------------------------------------------
// --recheck: short post-fix live check (QA round 2). BTC on the 3 venues plus PEPE on Bybit, 2 calls each
// = 8 order-book calls, sequential, 300 ms apart. Call 1 lists the asks; call 2 asks for analytics with an
// estimate sized to EXACTLY the listed size of ask levels 1-2 (base units, exact decimal sum). The book moves
// between the calls, so call 2 is checked for internal consistency only, then recomputed (BigInt) from its
// own listed levels.
// ---------------------------------------------------------------------------

async function recheckMain(): Promise<void> {
  const ref = await import("../test/analytics-ref.js");
  const t0 = Date.now();
  let calls = 0;
  const targets: [string, string][] = [["BTC", "binance"], ["BTC", "bybit"], ["BTC", "hyperliquid"], ["PEPE", "bybit"]];
  const problemsAll: string[] = [];
  const summary: string[] = [];
  for (const [symbol, exchange] of targets) {
    const tag = `${exchange} ${symbol}`;
    if (calls++ > 0) await sleep(300);
    const first = await callTool("get_orderbook", { symbol, exchange, depth: 5 });
    const d1 = JSON.parse(first.content[0]?.text ?? "null");
    if (first.isError) {
      const t = d1?.error?.type ?? "unknown";
      summary.push(`${tag.padEnd(16)} ${TOLERATED.has(t) ? "UNVERIFIED" : "ERROR"} ${t} (first call)`);
      if (!TOLERATED.has(t)) problemsAll.push(`${tag}: ${t}`);
      continue;
    }
    const asks = d1.asks.slice(0, 2);
    if (asks.length < 2) {
      summary.push(`${tag.padEnd(16)} UNVERIFIED fewer than 2 listed asks`);
      continue;
    }
    const exact2 = ref.decimal(ref.add(ref.qs(str(asks[0].size)), ref.qs(str(asks[1].size))));
    const amount2 = Number(exact2);
    const quote = symbol === "PEPE" ? 10_000 : 100_000;
    const estimates = [
      { side: "buy", amount: amount2, amount_unit: "base" },
      { side: "buy", amount: quote, amount_unit: "quote" },
      { side: "sell", amount: quote, amount_unit: "quote" },
      { side: "sell", amount: amount2, amount_unit: "base" },
    ];
    await sleep(300);
    calls++;
    const second = await callTool("get_orderbook", { symbol, exchange, depth: 50, analytics: true, bands_bps: [1, 5, 10, 25, 50], estimates });
    const d = JSON.parse(second.content[0]?.text ?? "null");
    if (second.isError) {
      const t = d?.error?.type ?? "unknown";
      summary.push(`${tag.padEnd(16)} ${TOLERATED.has(t) ? "UNVERIFIED" : "ERROR"} ${t} (second call)`);
      if (!TOLERATED.has(t)) problemsAll.push(`${tag}: ${t}`);
      continue;
    }
    const out: Recompute = { venue: exchange, symbol, status: "ok", lines: [], problems: [] };
    out.problems.push(...analyticsChecks(d));
    const a = d.analytics;
    const t = a.topOfBook;
    const inside = t.microprice >= d.bestBid && t.microprice <= d.bestAsk;
    if (!inside) out.problems.push("microprice outside the spread");
    // internal consistency of the exact-depth estimate on the moved book
    const e0 = a.executionEstimates[0];
    const lo = Math.min(e0.bestPrice, e0.worstPrice);
    const hi = Math.max(e0.bestPrice, e0.worstPrice);
    const c0 = [
      ["status", e0.status === "complete" || e0.status === "partial"],
      ["levels>=1", e0.levelsConsumed >= 1],
      ["vwap in [best,worst]", e0.vwap >= lo && e0.vwap <= hi],
      ["filled<=requested", e0.filledQuantity <= e0.requestedAmount],
      ["complete=>filled==requested", e0.status !== "complete" || e0.filledQuantity === e0.requestedAmount],
      ["best==bestAsk", e0.bestPrice === d.bestAsk],
    ] as const;
    for (const [name, ok] of c0) if (!ok) out.problems.push(`exact-depth estimate: ${name} failed`);
    // where call 2's own first two asks still sum to the amount, the walk must stop at exactly level 2
    const now2 = ref.decimal(ref.add(ref.qs(str(d.asks[0].size)), ref.qs(str(d.asks[1].size))));
    const sameTop2 = now2 === exact2;
    if (sameTop2 && (e0.status !== "complete" || e0.levelsConsumed !== 2 || e0.worstPrice !== d.asks[1].price)) out.problems.push("unchanged top-2 asks but the exact-depth walk did not stop at level 2");
    verifyFromListed(d, ref, out);
    if (out.problems.length) problemsAll.push(`${tag}: ${out.problems.join("; ")}`);
    const agree = out.lines.filter((l) => l.endsWith("-> AGREE")).length;
    const disagree = out.lines.filter((l) => l.endsWith("DISAGREE")).length;
    const notRecomputable = out.lines.length - agree - disagree;
    const bands = a.depthBands.map((b: any) => `${b.bps}:${b.coverage.overall}`).join(" ");
    const ests = a.executionEstimates.map((e: any) => `${e.side}/${e.amountUnit}/${e.requestedAmount}=${e.status}(lv ${e.levelsConsumed})`).join(" ");
    summary.push(
      `${tag.padEnd(16)} integrity=${d.integrity.status}${d.integrity.warnings.length ? `(${d.integrity.warnings.map((w: any) => w.code).join(",")})` : ""} fresh=${d.freshness.status} age=${d.freshness.snapshotAgeMs}ms reliable=${a.reliable} snapshot=${a.snapshotLevels.bids}x${a.snapshotLevels.asks}` +
        ` | bands ${bands} | microInside=${inside} micro=${t.microprice} [${d.bestBid}, ${d.bestAsk}] devBps=${t.micropriceDeviationBps}` +
        ` | top2 asks call1=${exact2} call2=${now2}${sameTop2 ? " (unchanged)" : " (moved)"} | ${ests}` +
        ` | recompute from listed levels: ${agree} agree, ${disagree} disagree, ${notRecomputable} not recomputable` +
        `${out.problems.length ? ` | !! ${out.problems.join("; ")}` : ""}`,
    );
    for (const l of out.lines) summary.push(`    ${l}`);
  }
  for (const l of summary) console.log(l);
  console.log(`order-book calls: ${calls}, ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log(problemsAll.length ? `UNEXPECTED:\n  ${problemsAll.join("\n  ")}` : "recheck: PASS");
  if (problemsAll.length) process.exitCode = 1;
}

async function analyticsMain(): Promise<void> {
  const ref = await import("../test/analytics-ref.js");
  const t0 = Date.now();
  let calls = 0;
  const lines: string[] = [];
  const problemsAll: string[] = [];
  const venueOk: Record<string, { ok: number; unverified: number; problems: number }> = {};
  for (const symbol of SYMBOLS) {
    for (const exchange of EXCHANGES) {
      if (calls++ > 0) await sleep(300);
      const v = (venueOk[exchange] ??= { ok: 0, unverified: 0, problems: 0 });
      const started = Date.now();
      const res = await callTool("get_orderbook", {
        symbol,
        exchange,
        analytics: true,
        bands_bps: [5, 10, 25, 50],
        estimates: [
          { side: "buy", amount: 100000, amount_unit: "quote" },
          { side: "sell", amount: 100000, amount_unit: "quote" },
          { side: "buy", amount: BASE_AMOUNT[symbol], amount_unit: "base" },
        ],
      });
      const ms = Date.now() - started;
      const d = JSON.parse(res.content[0]?.text ?? "null");
      if (res.isError) {
        const t = d?.error?.type ?? "unknown";
        lines.push(`${exchange.padEnd(11)} ${symbol.padEnd(4)} ${TOLERATED.has(t) ? "UNVERIFIED" : "ERROR"} ${t}: ${String(d?.error?.message).slice(0, 160)}`);
        if (TOLERATED.has(t)) v.unverified++;
        else {
          v.problems++;
          problemsAll.push(`${exchange} ${symbol} ${t}`);
        }
        continue;
      }
      const a = d.analytics;
      const t = a.topOfBook;
      const p = analyticsChecks(d);
      if (p.length) {
        v.problems++;
        problemsAll.push(`${exchange} ${symbol}: ${p.join("; ")}`);
      } else v.ok++;
      const bytes = Buffer.byteLength(res.content[0]!.text, "utf8");
      lines.push(
        `${exchange.padEnd(11)} ${symbol.padEnd(4)} ok ${ms}ms ${bytes}B inst=${d.instrument.exchangeSymbol} m=${d.instrument.contractMultiplier} q/s=${d.instrument.quoteAsset}/${d.instrument.settleAsset} nmid=${d.normalized?.mid} integrity=${d.integrity.status}` +
          ` fresh=${d.freshness.status} age=${d.freshness.snapshotAgeMs}ms reliable=${a.reliable} snapshot=${a.snapshotLevels.bids}x${a.snapshotLevels.asks}` +
          ` bid=${d.bestBid} ask=${d.bestAsk} micro=${t.microprice} inside=${t.microprice >= d.bestBid && t.microprice <= d.bestAsk} devBps=${t.micropriceDeviationBps} topImb=${t.quantityImbalance}` +
          ` notionalImb(top${d.levelsReturned.bids})=${d.notionalImbalance} depthImb=${d.depthImbalance}`,
      );
      for (const b of a.depthBands) {
        lines.push(
          `    band ${String(b.bps).padStart(2)}bps cov=${b.coverage.bids}/${b.coverage.asks}/${b.coverage.overall} lv=${b.observed.bidLevels}x${b.observed.askLevels}` +
            ` bidN=${b.observed.bidNotional} askN=${b.observed.askNotional} qImb=${b.quantityImbalance} nImb=${b.notionalImbalance}`,
        );
      }
      for (const e of a.executionEstimates) {
        lines.push(
          `    est ${e.side.padEnd(4)} ${String(e.requestedAmount).padEnd(7)} ${e.amountUnit.padEnd(5)} ${e.status}${e.reason ? `(${e.reason})` : ""} vwap=${e.vwap}` +
            ` slipMid=${e.slippageVsMidBps} slipBest=${e.slippageVsBestBps} fill=${e.fillPct}% lv=${e.levelsConsumed} qty=${e.filledQuantity} quote=${e.filledQuoteNotional}`,
        );
      }
      if (p.length) lines.push(`    !! ${p.join("; ")}`);
    }
  }
  lines.push("--- independent recomputation from the tool's own listed levels (depth 50, small orders) ---");
  const rec: Recompute[] = [];
  for (const symbol of ["BTC", "PEPE"]) {
    for (const exchange of EXCHANGES) {
      await sleep(300);
      calls++;
      const r = await recompute(symbol, exchange, ref);
      rec.push(r);
      lines.push(`${exchange.padEnd(11)} ${symbol.padEnd(4)} ${r.status}`);
      for (const l of r.lines) lines.push(`    ${l}`);
      if (r.problems.length) {
        lines.push(`    !! ${r.problems.join("; ")}`);
        problemsAll.push(`${exchange} ${symbol} recompute: ${r.problems.join("; ")}`);
      }
    }
  }
  for (const l of lines) console.log(l);
  for (const [venue, v] of Object.entries(venueOk)) {
    const rc = rec.filter((r) => r.venue === venue);
    const agreed = rc.filter((r) => r.status === "ok" && r.problems.length === 0 && r.lines.some((l) => l.endsWith("AGREE"))).length;
    const verdict = v.ok + v.problems === 0 ? "UNVERIFIED" : v.problems === 0 && agreed > 0 ? "VERIFIED" : "PROBLEMS";
    console.log(`verdict ${venue}: ${verdict} (analytics calls ok=${v.ok} problems=${v.problems} unverified=${v.unverified}; recompute calls agreeing=${agreed}/${rc.length})`);
  }
  console.log(`order-book calls: ${calls}, ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log(problemsAll.length ? `UNEXPECTED:\n  ${problemsAll.join("\n  ")}` : "analytics smoke: PASS");
  if (problemsAll.length) process.exitCode = 1;
}

async function main(): Promise<void> {
  if (process.argv.includes("--recheck")) {
    await recheckMain();
    return;
  }
  if (process.argv.includes("--analytics")) {
    await analyticsMain();
    return;
  }
  const tallyArg = process.argv.find((a) => a.startsWith("--ws-tally="));
  if (tallyArg) {
    console.log(`binance forceOrder ${await forceOrderTally(Number(tallyArg.split("=")[1]) * 1000)}`);
    return;
  }
  const t0 = Date.now();
  let calls = 0;
  // --quick: 7 order-book calls (BTC and PEPE on every venue at depth 10, plus BTC depth 50 on Hyperliquid for the cap).
  const quick = process.argv.includes("--quick");
  for (const symbol of quick ? ["BTC", "PEPE"] : SYMBOLS) {
    for (const exchange of EXCHANGES) {
      if (calls++ > 0) await sleep(250);
      await one(symbol, exchange, 10);
    }
  }
  for (const exchange of quick ? (["hyperliquid"] as const) : EXCHANGES) {
    await sleep(250);
    calls++;
    await one("BTC", exchange, 50);
  }

  for (const r of rows) {
    const d = r.d;
    if (!d) {
      console.log(`${r.exchange.padEnd(11)} ${r.symbol.padEnd(4)} d=${String(r.depth).padEnd(2)} ${r.status} ${r.problems.join("; ")}`);
      continue;
    }
    const f = d.freshness;
    const c = d.coverage;
    const i = d.instrument;
    console.log(
      `${r.exchange.padEnd(11)} ${r.symbol.padEnd(4)} d=${String(r.depth).padEnd(2)} ok integrity=${d.integrity.status}` +
        `${d.integrity.warnings.length ? `(${d.integrity.warnings.map((w: any) => w.code).join(",")})` : ""}` +
        ` fresh=${f.status}${f.statusReason ? `(${f.statusReason})` : ""} age=${f.snapshotAgeMs}ms exTs=${f.exchangeTimestamp} meTs=${f.matchingEngineTimestamp}` +
        ` exTs-meTs=${f.exchangeTimestamp !== null && f.matchingEngineTimestamp !== null ? f.exchangeTimestamp - f.matchingEngineTimestamp : "n/a"}` +
        ` cov=${c.requestedLevels}/${c.effectiveRequestedLevels}/${c.exchangeMaxLevels}/ret ${c.returnedLevels.bids}x${c.returnedLevels.asks}/up ${c.upstreamLevelsRequested} capped=${c.exchangeCapped}` +
        ` inst=${i.exchangeSymbol} base=${i.baseAsset} m=${i.contractMultiplier} ${i.quoteAsset}/${i.settleAsset}` +
        ` mid=${d.mid} nmid=${d.normalized?.mid} spr=${d.spread} bps=${d.spreadBps} imb=${d.depthImbalance} bidQ=${d.bidDepthQuote}` +
        ` ${r.problems.length ? `!! ${r.problems.join("; ")}` : "checks OK"}`,
    );
  }

  const pepe = rows.filter((r) => r.symbol === "PEPE" && r.d?.normalized?.mid);
  if (pepe.length >= 2) {
    const mids = pepe.map((r) => r.d.normalized.mid as number);
    const lo = Math.min(...mids);
    const hi = Math.max(...mids);
    const spreadPct = ((hi - lo) / lo) * 100;
    console.log(`PEPE normalized.mid: ${pepe.map((r) => `${r.exchange}=${r.d.normalized.mid} (${r.d.instrument.exchangeSymbol} mid=${r.d.mid})`).join(", ")} max dev=${spreadPct.toFixed(4)}% ${spreadPct <= 1 ? "AGREE" : "!! DISAGREE"}`);
  } else {
    console.log(`PEPE normalized.mid: fewer than 2 venues reachable (UNVERIFIED)`);
  }

  console.log(`order-book calls: ${calls}, ${rows.filter((r) => r.status === "ok").length} ok, ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  const bad = rows.filter((r) => r.problems.length > 0 || r.status.startsWith("ERROR") || r.status === "THREW");
  console.log(bad.length ? `UNEXPECTED: ${bad.length} rows` : "order-book smoke: PASS");

  if (!process.argv.includes("--no-ws")) console.log(`binance forceOrder: ${await forceOrderKeys(20_000)}`);
  if (bad.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error("smoke-orderbook crashed:", err);
  process.exit(1);
});
