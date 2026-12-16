/**
 * Bounded live smoke test for get_orderbook (Phase A, 0.2.1). Public, keyless, read-only endpoints only.
 *
 *   npx tsx scripts/smoke-orderbook.ts
 *
 * 15 order-book calls in total (BTC, ETH, SOL, PEPE x binance, bybit, hyperliquid at depth 10, plus one
 * depth-50 BTC call per venue), strictly sequential with 250 ms spacing. Then an optional ~20 s listen on
 * the Binance all-market forceOrder stream to record the raw key set of one event (no subscription frame
 * is sent; the stream is selected by URL). geo_blocked / rate_limited venues are reported as UNVERIFIED.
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

async function main(): Promise<void> {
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
