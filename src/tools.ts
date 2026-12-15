import { z } from "zod";
import { toCsv, type CsvRow } from "./csv.js";
import { MarketError, toMarketError, type ErrorPayload } from "./errors.js";
import { adapters } from "./exchanges/index.js";
import type { ExchangeAdapter, Level } from "./exchanges/types.js";
import {
  DEFAULT_WINDOW_SECONDS,
  MAX_WINDOW_SECONDS,
  MIN_WINDOW_SECONDS,
  collectLiquidations,
} from "./liquidations/index.js";
import {
  EXCHANGES,
  MAX_SYMBOL_INPUT_LENGTH,
  SYMBOL_INPUT_PATTERN,
  normalizeSymbol,
  type Exchange,
} from "./symbols.js";

export const MAX_SYMBOLS = 20;
export const MAX_ORDERBOOK_DEPTH = 50;
export const DEFAULT_ORDERBOOK_DEPTH = 10;

// ---------------------------------------------------------------------------
// Input schemas
// ---------------------------------------------------------------------------

const symbolSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_SYMBOL_INPUT_LENGTH)
  .regex(SYMBOL_INPUT_PATTERN, "letters/digits with an optional quote suffix, e.g. BTC, BTCUSDT, BTC-USDT, BTC/USDT")
  .describe("Perp symbol in any common form: BTC, btc, BTCUSDT, BTC-USDT, BTC/USDT");

const symbolsSchema = z
  .array(symbolSchema)
  .min(1)
  .max(MAX_SYMBOLS)
  .describe(`1-${MAX_SYMBOLS} symbols, e.g. ["BTC","ETH","SOL"]`);

const exchangeSchema = z.enum(EXCHANGES);

const formatSchema = z
  .enum(["json", "csv"])
  .default("json")
  .describe('Output format: "json" (default) or "csv" for tabular export');

const exchangesSchema = z
  .array(exchangeSchema)
  .min(1)
  .max(EXCHANGES.length)
  .optional()
  .describe("Exchanges to query (default: all of binance, bybit, hyperliquid)");

const shapes = {
  get_funding: { symbols: symbolsSchema, exchanges: exchangesSchema, format: formatSchema },
  get_open_interest: { symbols: symbolsSchema, exchanges: exchangesSchema, format: formatSchema },
  get_ticker: { symbols: symbolsSchema, exchanges: exchangesSchema, format: formatSchema },
  get_basis: { symbols: symbolsSchema, exchanges: exchangesSchema },
  get_orderbook: {
    symbol: symbolSchema,
    exchange: exchangeSchema.describe("Exchange to query"),
    depth: z
      .number()
      .int()
      .min(1)
      .max(MAX_ORDERBOOK_DEPTH)
      .default(DEFAULT_ORDERBOOK_DEPTH)
      .describe(`Levels per side, 1-${MAX_ORDERBOOK_DEPTH} (default ${DEFAULT_ORDERBOOK_DEPTH}; Hyperliquid returns at most 20)`),
  },
  get_recent_liquidations: {
    symbol: symbolSchema
      .optional()
      .describe(
        "Perp symbol in any common form (BTC, BTCUSDT, BTC-USDT). Omit for the whole market: every symbol on Binance, the most-traded USDT perps on Bybit",
      ),
    exchange: exchangeSchema
      .optional()
      .describe("Exchange to watch (default: all; hyperliquid has no public liquidation feed)"),
    window_seconds: z
      .number()
      .int()
      .min(MIN_WINDOW_SECONDS)
      .max(MAX_WINDOW_SECONDS)
      .default(DEFAULT_WINDOW_SECONDS)
      .describe(
        `Seconds to listen to the live feeds before answering, ${MIN_WINDOW_SECONDS}-${MAX_WINDOW_SECONDS} (default ${DEFAULT_WINDOW_SECONDS}). The call takes about this long`,
      ),
    format: formatSchema,
  },
  compare_funding: {
    symbols: symbolsSchema,
    annualize: z
      .boolean()
      .default(true)
      .describe("Rank by annualized % (default true); false ranks by 8h-equivalent %"),
    exchanges: exchangesSchema,
    format: formatSchema,
  },
} as const;

export type ToolName = keyof typeof shapes;

// ---------------------------------------------------------------------------
// Result helpers
// ---------------------------------------------------------------------------

export interface ToolResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

function ok(payload: unknown, isError = false): ToolResult {
  const result: ToolResult = { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
  if (isError) result.isError = true;
  return result;
}

function fail(err: unknown): ToolResult {
  return ok({ error: toMarketError(err).toJSON() }, true);
}

/** Round to a sensible number of significant digits for derived values. */
function round(value: number, digits = 8): number {
  if (!Number.isFinite(value) || value === 0) return value;
  return Number(value.toPrecision(digits));
}

function iso(ms: number | null): string | null {
  if (ms === null) return null;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function annualizedPct(rate: number, intervalHours: number): number {
  return round(rate * (24 / intervalHours) * 365 * 100, 6);
}

function rate8hPct(rate: number, intervalHours: number): number {
  return round(rate * (8 / intervalHours) * 100, 6);
}

function uniqueBases(symbols: string[]): string[] {
  return [...new Set(symbols.map(normalizeSymbol))];
}

function pickExchanges(exchanges?: Exchange[]): Exchange[] {
  return exchanges && exchanges.length > 0 ? [...new Set(exchanges)] : [...EXCHANGES];
}

type Row<T> =
  | ({ symbol: string; exchange: Exchange; ok: true } & T)
  | { symbol: string; exchange: Exchange; ok: false; error: ErrorPayload };

/** Run `fn` for every symbol x exchange pair; a failure only affects its own row. */
async function fanOut<T extends object>(
  bases: string[],
  exchanges: Exchange[],
  fn: (adapter: ExchangeAdapter, base: string) => Promise<T>,
): Promise<Row<T>[]> {
  const jobs: Promise<Row<T>>[] = [];
  for (const symbol of bases) {
    for (const exchange of exchanges) {
      jobs.push(
        fn(adapters[exchange], symbol).then(
          (data): Row<T> => ({ symbol, exchange, ok: true, ...data }),
          (err): Row<T> => ({ symbol, exchange, ok: false, error: toMarketError(err, exchange).toJSON() }),
        ),
      );
    }
  }
  return Promise.all(jobs);
}

function csvResult(text: string, isError = false): ToolResult {
  const result: ToolResult = { content: [{ type: "text", text }] };
  if (isError) result.isError = true;
  return result;
}

function flatRow(row: Record<string, unknown>): CsvRow {
  const out: CsvRow = {};
  for (const [key, value] of Object.entries(row)) {
    if (key === "error" && value && typeof value === "object") {
      const e = value as ErrorPayload;
      out.error = `${e.type}: ${e.message}`;
    } else if (value === null || ["string", "number", "boolean"].includes(typeof value)) {
      out[key] = value as CsvRow[string];
    }
  }
  return out;
}

function envelope<T>(rows: Row<T>[], format: "json" | "csv" = "json", columns: readonly string[] = []): ToolResult {
  const okCount = rows.filter((r) => r.ok).length;
  if (format === "csv") {
    return csvResult(toCsv(columns, rows.map((r) => flatRow(r as Record<string, unknown>))), okCount === 0);
  }
  return ok(
    {
      asOf: new Date().toISOString(),
      summary: { ok: okCount, failed: rows.length - okCount },
      results: rows,
    },
    okCount === 0,
  );
}

// ---------------------------------------------------------------------------
// Tool implementations
// ---------------------------------------------------------------------------

type Args<N extends ToolName> = z.infer<z.ZodObject<(typeof shapes)[N]>>;

async function fundingRows(bases: string[], exchanges: Exchange[]) {
  return fanOut(bases, exchanges, async (adapter, base) => {
    const f = await adapter.getFunding(base);
    return {
      exchangeSymbol: f.exchangeSymbol,
      fundingRate: f.fundingRate,
      fundingRatePct: round(f.fundingRate * 100, 6),
      fundingIntervalHours: f.fundingIntervalHours,
      annualizedPct: annualizedPct(f.fundingRate, f.fundingIntervalHours),
      nextFundingTime: f.nextFundingTime,
      nextFundingTimeIso: iso(f.nextFundingTime),
      ...(f.predictedFundingRate !== undefined ? { predictedFundingRate: f.predictedFundingRate } : {}),
      markPrice: f.markPrice,
      ...(f.note ? { note: f.note } : {}),
    };
  });
}

async function getFunding(args: Args<"get_funding">): Promise<ToolResult> {
  return envelope(await fundingRows(uniqueBases(args.symbols), pickExchanges(args.exchanges)), args.format, ["symbol","exchange","ok","exchangeSymbol","fundingRate","fundingRatePct","fundingIntervalHours","annualizedPct","nextFundingTime","nextFundingTimeIso","predictedFundingRate","markPrice","note","error"]);
}

async function getOpenInterest(args: Args<"get_open_interest">): Promise<ToolResult> {
  const rows = await fanOut(uniqueBases(args.symbols), pickExchanges(args.exchanges), async (adapter, base) => {
    const o = await adapter.getOpenInterest(base);
    return {
      exchangeSymbol: o.exchangeSymbol,
      openInterest: o.openInterest,
      openInterestUsd: o.openInterestUsd !== null ? round(o.openInterestUsd, 14) : null,
      price: o.price,
      ...(o.note ? { note: o.note } : {}),
    };
  });
  return envelope(rows, args.format, ["symbol","exchange","ok","exchangeSymbol","openInterest","openInterestUsd","price","note","error"]);
}

async function getTicker(args: Args<"get_ticker">): Promise<ToolResult> {
  const rows = await fanOut(uniqueBases(args.symbols), pickExchanges(args.exchanges), async (adapter, base) => {
    const t = await adapter.getTicker(base);
    return {
      exchangeSymbol: t.exchangeSymbol,
      lastPrice: t.lastPrice,
      ...(t.markPrice !== null ? { markPrice: t.markPrice } : {}),
      change24hPct: t.change24hPct !== null ? round(t.change24hPct, 6) : null,
      volume24hBase: t.volume24hBase,
      volume24hUsd: t.volume24hUsd,
      ...(t.note ? { note: t.note } : {}),
    };
  });
  return envelope(rows, args.format, ["symbol","exchange","ok","exchangeSymbol","lastPrice","markPrice","change24hPct","volume24hBase","volume24hUsd","note","error"]);
}

async function getBasis(args: Args<"get_basis">): Promise<ToolResult> {
  const rows = await fanOut(uniqueBases(args.symbols), pickExchanges(args.exchanges), async (adapter, base) => {
    const b = await adapter.getBasis(base);
    if (!(b.indexPrice > 0)) {
      throw new MarketError("upstream_error", `${adapter.name} returned a non-positive index price`, {
        exchange: adapter.name,
      });
    }
    const basis = b.markPrice - b.indexPrice;
    return {
      exchangeSymbol: b.exchangeSymbol,
      markPrice: b.markPrice,
      indexPrice: b.indexPrice,
      basis: round(basis),
      basisBps: round((basis / b.indexPrice) * 10_000, 6),
      basisPct: round((basis / b.indexPrice) * 100, 6),
      ...(b.note ? { note: b.note } : {}),
    };
  });
  return envelope(rows);
}

function sum(levels: Level[], f: (l: Level) => number): number {
  return levels.reduce((acc, l) => acc + f(l), 0);
}

async function getOrderbook(args: Args<"get_orderbook">): Promise<ToolResult> {
  const base = normalizeSymbol(args.symbol);
  const adapter = adapters[args.exchange];
  const depth = args.depth;
  const book = await adapter.getOrderbook(base, depth);

  const bids = [...book.bids].sort((a, b) => b[0] - a[0]).slice(0, depth);
  const asks = [...book.asks].sort((a, b) => a[0] - b[0]).slice(0, depth);
  const bestBid = bids[0]?.[0] ?? null;
  const bestAsk = asks[0]?.[0] ?? null;
  const mid = bestBid !== null && bestAsk !== null ? (bestBid + bestAsk) / 2 : null;
  const spread = bestBid !== null && bestAsk !== null ? bestAsk - bestBid : null;
  const bidSize = sum(bids, (l) => l[1]);
  const askSize = sum(asks, (l) => l[1]);
  const total = bidSize + askSize;

  const notes: string[] = [];
  if (book.note) notes.push(book.note);
  if (spread !== null && spread < 0) {
    notes.push("book is crossed (best bid above best ask); the snapshot may be inconsistent");
  }
  if (depth > adapter.maxDepth) {
    notes.push(`${adapter.name} public REST returns at most ${adapter.maxDepth} levels per side`);
  }

  return ok({
    asOf: new Date().toISOString(),
    symbol: base,
    exchange: adapter.name,
    exchangeSymbol: book.exchangeSymbol,
    timestamp: book.timestamp,
    depthRequested: depth,
    levelsReturned: { bids: bids.length, asks: asks.length },
    bestBid,
    bestAsk,
    mid: mid !== null ? round(mid, 12) : null,
    spread: spread !== null ? round(spread) : null,
    spreadBps: spread !== null && mid !== null && mid > 0 ? round((spread / mid) * 10_000, 6) : null,
    bidDepth: round(bidSize, 12),
    askDepth: round(askSize, 12),
    bidDepthUsd: round(sum(bids, (l) => l[0] * l[1]), 10),
    askDepthUsd: round(sum(asks, (l) => l[0] * l[1]), 10),
    // (bid - ask) / (bid + ask) over the returned levels: +1 all bids, -1 all asks.
    depthImbalance: total > 0 ? round((bidSize - askSize) / total, 6) : null,
    bids: bids.map(([price, size]) => ({ price, size })),
    asks: asks.map(([price, size]) => ({ price, size })),
    ...(notes.length > 0 ? { note: notes.join("; ") } : {}),
  });
}

async function getRecentLiquidations(args: Args<"get_recent_liquidations">): Promise<ToolResult> {
  // Liquidations are observed live over public WebSocket feeds for a short
  // window; nothing is historical and nothing is ever synthesised.
  const report = await collectLiquidations({
    base: args.symbol !== undefined ? normalizeSymbol(args.symbol) : null,
    exchanges: args.exchange ? [args.exchange] : [...EXCHANGES],
    windowSeconds: args.window_seconds,
  });
  if (args.format === "csv") {
    const payload = report.payload as {
      window: { description: string };
      summary: { overall: { count: number; notional_usd: number } };
      results: Array<Record<string, any>>;
    };
    const rows: CsvRow[] = [];
    for (const r of payload.results) {
      if (!r.ok) {
        rows.push({ exchange: r.exchange, ok: false, error: `${r.error.type}: ${r.error.message}` });
        continue;
      }
      if (r.events.length === 0) rows.push({ exchange: r.exchange, ok: true, note: (r.notes ?? []).join("; ") });
      for (const e of r.events) rows.push({ exchange: r.exchange, ok: true, ...e });
      if (r.error) rows.push({ exchange: r.exchange, ok: false, error: `${r.error.type}: ${r.error.message}` });
    }
    const header = `# window: ${payload.window.description}\n# totals: count=${payload.summary.overall.count} notional_usd=${payload.summary.overall.notional_usd} (sum of listed rows when not truncated; see JSON for per-exchange summary)`;
    return csvResult(`${header}\n${toCsv(["exchange","ok","symbol","exchangeSymbol","side","price","qty","notional_usd","time","time_ms","note","error"], rows)}`, report.isError);
  }
  return ok(report.payload, report.isError);
}

async function compareFunding(args: Args<"compare_funding">): Promise<ToolResult> {
  const bases = uniqueBases(args.symbols);
  const exchanges = pickExchanges(args.exchanges);
  const annualize = args.annualize;
  const rows = await fundingRows(bases, exchanges);
  const metric = annualize ? "annualizedPct" : "rate8hPct";

  const comparisons = bases.map((symbol) => {
    const mine = rows.filter((r) => r.symbol === symbol);
    const rates = mine
      .filter((r): r is Extract<typeof r, { ok: true }> => r.ok)
      .map((r) => ({
        exchange: r.exchange,
        exchangeSymbol: r.exchangeSymbol,
        fundingRate: r.fundingRate,
        fundingIntervalHours: r.fundingIntervalHours,
        rate8hPct: rate8hPct(r.fundingRate, r.fundingIntervalHours),
        annualizedPct: r.annualizedPct,
        nextFundingTimeIso: r.nextFundingTimeIso,
      }))
      .sort((a, b) => b[metric] - a[metric]);
    const errors = mine
      .filter((r): r is Extract<typeof r, { ok: false }> => !r.ok)
      .map((r) => ({ exchange: r.exchange, error: r.error }));

    const max = rates[0];
    const min = rates[rates.length - 1];
    const spread =
      max && min && rates.length >= 2
        ? {
            value: round(max[metric] - min[metric], 6),
            highest: { exchange: max.exchange, value: max[metric] },
            lowest: { exchange: min.exchange, value: min[metric] },
          }
        : null;

    return { symbol, spread, rates, ...(errors.length > 0 ? { errors } : {}) };
  });

  // Widest spread first; symbols without a computable spread last.
  comparisons.sort((a, b) => (b.spread?.value ?? -Infinity) - (a.spread?.value ?? -Infinity));

  const anyOk = comparisons.some((c) => c.rates.length > 0);
  if (args.format === "csv") {
    const rows: CsvRow[] = [];
    for (const c of comparisons) {
      for (const r of c.rates) rows.push({ symbol: c.symbol, ok: true, spread: c.spread?.value ?? null, metric, ...r });
      for (const e of c.errors ?? []) rows.push({ symbol: c.symbol, ok: false, exchange: e.exchange, metric, error: `${e.error.type}: ${e.error.message}` });
    }
    return csvResult(toCsv(["symbol","ok","exchange","exchangeSymbol","fundingRate","fundingIntervalHours","rate8hPct","annualizedPct","nextFundingTimeIso","spread","metric","error"], rows), !anyOk);
  }
  return ok(
    {
      asOf: new Date().toISOString(),
      metric,
      metricDescription: annualize
        ? "simple annualized funding in % (rate x settlements per year, no compounding)"
        : "funding normalised to an 8h-equivalent rate in %",
      note: "spread = highest - lowest across exchanges; positive funding means longs pay shorts",
      comparisons,
    },
    !anyOk,
  );
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

export interface ToolDef<N extends ToolName = ToolName> {
  name: N;
  title: string;
  description: string;
  inputSchema: (typeof shapes)[N];
  run: (args: Args<N>) => Promise<ToolResult>;
}

function def<N extends ToolName>(
  name: N,
  title: string,
  description: string,
  run: (args: Args<N>) => Promise<ToolResult>,
): ToolDef<N> {
  return { name, title, description, inputSchema: shapes[name], run };
}

export const tools = [
  def(
    "get_funding",
    "Funding rates",
    "Current perp funding rate and next funding time per symbol and exchange (Binance USDS-M, Bybit linear, Hyperliquid). Rates are per funding interval; annualizedPct makes them comparable. Includes Hyperliquid's predicted rate.",
    getFunding,
  ),
  def(
    "get_open_interest",
    "Open interest",
    "Current perp open interest per symbol and exchange, in base units and USD.",
    getOpenInterest,
  ),
  def(
    "get_orderbook",
    "Order book",
    "Top N order-book levels for one symbol on one exchange, with spread (absolute and bps) and bid/ask depth imbalance.",
    getOrderbook,
  ),
  def(
    "get_recent_liquidations",
    "Live liquidations",
    "Liquidations observed live on public WebSocket feeds (Binance USDS-M forceOrder, Bybit linear allLiquidation) during a short window: listens for window_seconds (default 10, max 30), then returns each event (side long_liquidated/short_liquidated, price, qty, notional_usd, time) plus count and notional totals by side. Not historical; a quiet market can return an empty window. Binance pushes at most one liquidation per symbol per second. Hyperliquid has no public liquidation feed (not_supported).",
    getRecentLiquidations,
  ),
  def(
    "get_ticker",
    "Tickers",
    "Perp price, 24h change % and 24h volume per symbol and exchange.",
    getTicker,
  ),
  def(
    "compare_funding",
    "Compare funding across exchanges",
    "Rank symbols by cross-exchange funding spread (highest minus lowest), annualized by default. Shows which exchange has the highest and lowest funding for each symbol.",
    compareFunding,
  ),
  def(
    "get_basis",
    "Perp basis",
    "Perp premium/discount per symbol and exchange: mark price vs index (oracle) price, in absolute terms, bps and %.",
    getBasis,
  ),
] as const;

const toolMap = new Map<string, ToolDef>(tools.map((t) => [t.name, t as unknown as ToolDef]));

/** JSON Schema advertised to MCP clients: strict (no extra keys), defaults optional. */
export function inputJsonSchema(tool: { inputSchema: z.ZodRawShape }): Record<string, unknown> {
  const { $schema: _omit, ...schema } = z.toJSONSchema(z.strictObject(tool.inputSchema), {
    io: "input",
  }) as Record<string, unknown>;
  return schema;
}

/**
 * Validate raw arguments and run a tool. Never throws: validation problems and
 * upstream failures come back as `isError` results with a typed error payload.
 */
export async function callTool(name: string, rawArgs: unknown): Promise<ToolResult> {
  const tool = toolMap.get(name);
  if (!tool) return fail(new MarketError("invalid_input", `unknown tool: ${name}`));

  const parsed = z.strictObject(tool.inputSchema).safeParse(rawArgs ?? {});
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((i) => `${i.path.length > 0 ? i.path.join(".") : "(root)"}: ${i.message}`)
      .join("; ");
    return fail(new MarketError("invalid_input", `invalid arguments for ${name}: ${detail}`));
  }

  try {
    return await tool.run(parsed.data as never);
  } catch (err) {
    return fail(err);
  }
}
