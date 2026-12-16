import { MarketError } from "../errors.js";
import { statusError } from "../http.js";
import { parseExchangeTimestamp } from "../orderbook/freshness.js";
import type { Exchange } from "../symbols.js";
import { getWsFactory, type WsHandle } from "../ws.js";

export type LiquidationSide = "long_liquidated" | "short_liquidated";

export interface LiquidationEvent {
  exchange: Exchange;
  /** Canonical base asset (BTC, 1000PEPE, ...). */
  symbol: string;
  /** Symbol exactly as the exchange reported it. */
  exchangeSymbol: string;
  side: LiquidationSide;
  price: number;
  /**
   * Liquidated size in base units of the exchange contract: the quantity that
   * actually executed (see `qty_basis`). `notional_usd` is always price x qty.
   */
  qty: number;
  /** price x qty in the contract's quote currency (USDT or USDC), labelled usd for compatibility. */
  notional_usd: number;
  /**
   * What `qty` measures. Binance: "cumulative_filled" (accumulated filled
   * quantity `z` of the liquidation order), or "original_order" when the
   * exchange sent no filled quantity. Bybit: "executed" (executed size `v`).
   */
  qty_basis?: "cumulative_filled" | "original_order" | "executed";
  /** Binance only: original quantity of the liquidation order (`q`); may exceed `qty`. */
  order_qty?: number;
  /** Binance only: quantity of the order's most recent fill (`l`). */
  last_filled_qty?: number;
  /** ISO 8601 time of the liquidation as reported by the exchange. */
  time: string;
  time_ms: number;
}

/**
 * Largest notional accepted for one liquidation, in quote currency. Far above
 * any real liquidation; anything larger is a malformed entry, not a market
 * event. Totals are summed in integer cents and stay exact while one side's
 * total is below 2^53 cents (about 9e13 in quote currency).
 */
export const MAX_EVENT_NOTIONAL = 1e12;

/** price x qty when it is a finite, positive, plausible amount; null otherwise. */
export function eventNotional(price: number, qty: number): number | null {
  const notional = price * qty;
  return Number.isFinite(notional) && notional > 0 && notional <= MAX_EVENT_NOTIONAL ? notional : null;
}

/** First candidate that is a plausible epoch-millisecond timestamp; null when none is. */
export function eventTime(...candidates: unknown[]): number | null {
  for (const candidate of candidates) {
    const parsed = parseExchangeTimestamp(candidate);
    if (parsed.state === "ok") return parsed.value;
  }
  return null;
}

/** What a feed's parser made of one text frame. */
export interface ParsedMessage {
  events?: LiquidationEvent[];
  /** Entries (or whole frames) that could not be understood and were skipped. */
  malformed?: number;
  /** Well-formed entries that are out of scope (e.g. a different contract family). */
  ignored?: number;
  /** Repeated updates of an order already reported, folded into the earlier event instead of added. */
  merged?: number;
  warning?: string;
  /** The feed cannot deliver what was asked (e.g. every subscription was rejected). */
  fatal?: MarketError;
}

export interface FeedSpec {
  exchange: Exchange;
  url: string;
  /** Text frames sent right after every (re)connect. */
  subscribe: string[];
  /**
   * Called on every successful (re)connect, before the subscribe frames are
   * sent. A feed must reset any state that belongs to one connection here
   * (e.g. which subscriptions the previous connection rejected).
   */
  onConnect?(): void;
  /** Application-level keepalive, where the exchange asks for one. */
  heartbeat?: { intervalMs: number; frame: string };
  parse(text: string): ParsedMessage;
}

export interface FeedStats {
  /** Text frames received. */
  messages: number;
  malformed: number;
  ignored: number;
  /** Repeated cumulative updates folded into an event already reported. */
  merged: number;
  reconnects: number;
}

export interface FeedResult {
  events: LiquidationEvent[];
  /** Epoch ms of the first successful open; null when the feed never connected. */
  startedAt: number | null;
  endedAt: number;
  /** Time actually spent connected (excludes reconnect gaps). */
  listenedMs: number;
  stats: FeedStats;
  warnings: string[];
  /** Set when the feed never connected, or was cut short before the window ended. */
  error?: MarketError;
  /** True when the exchange refused the request itself (e.g. the subscription), so no window was observed. */
  rejected?: boolean;
}

export interface StreamConfig {
  /** Max time for one connection attempt (TCP + TLS + upgrade). */
  connectTimeoutMs: number;
  /** How long to wait for the closing handshake before destroying the socket. */
  closeGraceMs: number;
  /** Pause before the single reconnect attempt. */
  reconnectDelayMs: number;
  /** Reconnect attempts per call. */
  maxReconnects: number;
}

const config: StreamConfig = {
  connectTimeoutMs: 5000,
  closeGraceMs: 1000,
  reconnectDelayMs: 250,
  maxReconnects: 1,
};

export function getStreamConfig(): Readonly<StreamConfig> {
  return { ...config };
}

/** Override stream settings at runtime (used by tests and embedders). */
export function setStreamConfig(patch: Partial<StreamConfig>): void {
  Object.assign(config, patch);
}

/** Abort functions of every window that is still collecting. */
const activeFeeds = new Set<() => void>();
/** Sockets whose closing handshake has not completed yet. */
const closingSockets = new Set<() => void>();

/**
 * Stop every in-flight liquidation window and destroy every socket right away.
 * Called on server shutdown so nothing keeps the process alive.
 */
export function closeAllLiquidationFeeds(): void {
  for (const abort of [...activeFeeds]) abort();
  for (const kill of [...closingSockets]) kill();
}

/** Number of windows still collecting plus sockets still closing (diagnostics and tests). */
export function openLiquidationSocketCount(): number {
  return activeFeeds.size + closingSockets.size;
}

interface Attempt {
  handle: WsHandle | null;
  settled: boolean;
  open: boolean;
  /** Clears the terminate guard once the peer completes the closing handshake. */
  onClosed?: () => void;
}

/**
 * Open one public WebSocket, subscribe, collect liquidation events for
 * `windowMs` after the connection opens, then close the socket and resolve.
 *
 * Never rejects. A connection that drops is re-established once (the window
 * deadline does not move); if that fails too, whatever was collected is
 * returned together with a typed `error`.
 */
export function collectFeed(spec: FeedSpec, windowMs: number): Promise<FeedResult> {
  const cfg = getStreamConfig();
  const factory = getWsFactory();
  const { exchange } = spec;

  return new Promise<FeedResult>((resolve) => {
    const events: LiquidationEvent[] = [];
    const warnings: string[] = [];
    const stats: FeedStats = { messages: 0, malformed: 0, ignored: 0, merged: 0, reconnects: 0 };

    let finished = false;
    let rejected = false;
    let startedAt: number | null = null;
    let deadlineAt = 0;
    let listenedMs = 0;
    let connectedSince: number | null = null;
    let droppedAt: number | null = null;
    let lastDrop: MarketError | undefined;
    let current: Attempt | null = null;

    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;

    const warn = (message: string): void => {
      if (!warnings.includes(message)) warnings.push(message);
    };

    const stopAttemptTimers = (): void => {
      if (connectTimer !== undefined) clearTimeout(connectTimer);
      if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer);
      connectTimer = undefined;
      heartbeatTimer = undefined;
    };

    const accountListening = (): void => {
      if (connectedSince !== null) {
        listenedMs += Date.now() - connectedSince;
        connectedSince = null;
      }
    };

    /** Close an attempt's socket: clean handshake if it is open, destroy otherwise. */
    const release = (attempt: Attempt, graceful: boolean): void => {
      const handle = attempt.handle;
      if (!handle) return;
      if (!graceful || !attempt.open) {
        handle.terminate();
        return;
      }
      let guard: ReturnType<typeof setTimeout> | undefined;
      const kill = (): void => {
        if (guard !== undefined) clearTimeout(guard);
        guard = undefined;
        closingSockets.delete(kill);
        handle.terminate();
      };
      attempt.onClosed = (): void => {
        if (guard !== undefined) clearTimeout(guard);
        guard = undefined;
        closingSockets.delete(kill);
      };
      closingSockets.add(kill);
      guard = setTimeout(kill, cfg.closeGraceMs);
      guard.unref?.();
      try {
        handle.close();
      } catch {
        kill();
      }
    };

    const finish = (error?: MarketError, graceful = true): void => {
      if (finished) return;
      finished = true;
      activeFeeds.delete(abort);
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
      stopAttemptTimers();
      accountListening();
      if (current && !current.settled) {
        current.settled = true;
        release(current, graceful);
      }
      const result: FeedResult = {
        events,
        startedAt,
        endedAt: Date.now(),
        listenedMs,
        stats,
        warnings,
      };
      if (error) result.error = error;
      if (rejected) result.rejected = true;
      resolve(result);
    };

    const abort = (): void => {
      finish(
        new MarketError("upstream_error", `${exchange} liquidation window aborted: server is shutting down`, {
          exchange,
        }),
        false,
      );
    };

    /** The current connection is gone (or never came up). Reconnect once, else give up. */
    const drop = (attempt: Attempt, error: MarketError, retryable: boolean): void => {
      if (finished || attempt.settled || attempt !== current) return;
      attempt.settled = true;
      stopAttemptTimers();
      accountListening();
      release(attempt, false);
      lastDrop = error;
      if (droppedAt === null) droppedAt = Date.now();

      const timeLeft = startedAt === null ? Infinity : deadlineAt - Date.now();
      if (retryable && stats.reconnects < cfg.maxReconnects && timeLeft > cfg.reconnectDelayMs) {
        stats.reconnects++;
        reconnectTimer = setTimeout(() => {
          reconnectTimer = undefined;
          connect();
        }, cfg.reconnectDelayMs);
        return;
      }
      finish(error);
    };

    const onMessage = (text: string): void => {
      stats.messages++;
      let parsed: ParsedMessage;
      try {
        parsed = spec.parse(text);
      } catch {
        stats.malformed++;
        return;
      }
      if (parsed.malformed) stats.malformed += parsed.malformed;
      if (parsed.ignored) stats.ignored += parsed.ignored;
      if (parsed.merged) stats.merged += parsed.merged;
      if (parsed.warning) warn(parsed.warning);
      if (parsed.events) for (const e of parsed.events) events.push(e);
      if (parsed.fatal && current) {
        rejected = true;
        drop(current, parsed.fatal, false);
      }
    };

    function connect(): void {
      if (finished) return;
      const attempt: Attempt = { handle: null, settled: false, open: false };
      current = attempt;

      connectTimer = setTimeout(() => {
        drop(
          attempt,
          new MarketError(
            "timeout",
            `${exchange} WebSocket did not connect within ${cfg.connectTimeoutMs}ms`,
            { exchange },
          ),
          false,
        );
      }, cfg.connectTimeoutMs);

      try {
        attempt.handle = factory(
          spec.url,
          {
            open: () => {
              if (finished || attempt.settled || attempt.open) return;
              attempt.open = true;
              if (connectTimer !== undefined) clearTimeout(connectTimer);
              connectTimer = undefined;
              const now = Date.now();
              connectedSince = now;
              if (startedAt === null) {
                startedAt = now;
                deadlineAt = now + windowMs;
                // If the window ends while disconnected (mid-reconnect), report the drop.
                deadlineTimer = setTimeout(
                  () => finish(connectedSince === null ? lastDrop : undefined),
                  windowMs,
                );
              } else if (droppedAt !== null) {
                warn(
                  `${exchange} connection dropped and was re-established after ${now - droppedAt}ms; liquidations during that gap were not observed`,
                );
              }
              droppedAt = null;
              lastDrop = undefined;
              try {
                spec.onConnect?.();
                for (const frame of spec.subscribe) attempt.handle?.send(frame);
              } catch (err) {
                drop(attempt, networkError(exchange, err), true);
                return;
              }
              const hb = spec.heartbeat;
              if (hb) {
                heartbeatTimer = setInterval(() => {
                  try {
                    attempt.handle?.send(hb.frame);
                  } catch {
                    // a dead socket surfaces through close/error
                  }
                }, hb.intervalMs);
              }
            },
            message: (text) => {
              if (finished || attempt.settled) return;
              onMessage(text);
            },
            httpStatus: (status) => {
              drop(attempt, handshakeError(exchange, status), false);
            },
            error: (err) => {
              drop(attempt, networkError(exchange, err), true);
            },
            close: (code, reason) => {
              if (attempt.settled) {
                attempt.onClosed?.();
                return;
              }
              const detail = reason ? `${code} ${reason.slice(0, 120)}` : String(code);
              drop(
                attempt,
                new MarketError(
                  "network_error",
                  `${exchange} WebSocket closed ${attempt.open ? "during the window" : "before it opened"} (code ${detail})`,
                  { exchange },
                ),
                true,
              );
            },
          },
          { handshakeTimeoutMs: cfg.connectTimeoutMs },
        );
      } catch (err) {
        drop(attempt, networkError(exchange, err), true);
        return;
      }
      // The attempt may have been settled synchronously, before the handle was stored.
      if (attempt.settled && !attempt.onClosed) attempt.handle?.terminate();
    }

    activeFeeds.add(abort);
    connect();
  });
}

function networkError(exchange: string, err: unknown): MarketError {
  if (err instanceof MarketError) return err;
  const message = err instanceof Error ? err.message : String(err);
  if (/timed? ?out|timeout/i.test(message)) {
    return new MarketError("timeout", `${exchange} WebSocket connection timed out: ${message}`, { exchange });
  }
  return new MarketError("network_error", `${exchange} WebSocket connection failed: ${message}`, { exchange });
}

function handshakeError(exchange: string, status: number): MarketError {
  const base = statusError(exchange, status);
  return new MarketError(base.type, `${base.message} (WebSocket upgrade refused)`, {
    exchange,
    status: base.status,
  });
}
