/**
 * Controllable in-memory WebSocket transport for unit tests (injected via setWsFactory).
 * Unit tests must never open real sockets: `guardRealSockets()` installs a factory that
 * throws loudly, and `installFakeWs()` replaces it with the fake below.
 */
import { vi } from "vitest";
import { setWsFactory, type WsFactory, type WsHandle, type WsHandlers, type WsOptions } from "../src/ws.js";
import { closeAllLiquidationFeeds, setStreamConfig } from "../src/liquidations/index.js";

export const DEFAULT_STREAM = { connectTimeoutMs: 5000, closeGraceMs: 1000, reconnectDelayMs: 250, maxReconnects: 1 };

export interface FakeWsOptions {
  /** "manual" (default): the test calls socket.open(). "auto": opens on a microtask after creation. */
  open?: "manual" | "auto";
  /** Peer answers handle.close() with a close callback (default true). */
  ackClose?: boolean;
  /** Called for every new socket right after creation (e.g. to script a failure). */
  onCreate?: (s: FakeSocket) => void;
}

export class FakeSocket {
  readonly sent: string[] = [];
  closeCalls = 0;
  terminateCalls = 0;
  /** A close callback was already delivered to the handlers. */
  closed = false;
  readonly handle: WsHandle;

  constructor(
    readonly url: string,
    readonly handlers: WsHandlers,
    readonly opts: WsOptions,
    private readonly cfg: Required<Pick<FakeWsOptions, "ackClose">>,
  ) {
    this.handle = {
      send: (text) => {
        this.sent.push(text);
      },
      close: () => {
        this.closeCalls++;
        if (this.cfg.ackClose) queueMicrotask(() => this.emitClose(1000, ""));
      },
      terminate: () => {
        this.terminateCalls++;
        // ws emits 'close' (1006) after terminate(); mimic it.
        queueMicrotask(() => this.emitClose(1006, ""));
      },
    };
  }

  get sentJson(): any[] {
    return this.sent.map((s) => JSON.parse(s));
  }

  open(): void {
    this.handlers.open();
  }

  receive(payload: unknown): void {
    this.handlers.message(typeof payload === "string" ? payload : JSON.stringify(payload));
  }

  /** Refused HTTP upgrade (e.g. 451 geo-block); ws then terminates and closes. */
  refuse(status: number): void {
    this.handlers.httpStatus(status);
    this.emitClose(1006, "");
  }

  /** Network failure: error then close, like ws. */
  fail(message = "connect ECONNREFUSED"): void {
    this.handlers.error(new Error(message));
    this.emitClose(1006, "");
  }

  /** Peer drops the connection. */
  drop(code = 1006, reason = ""): void {
    this.emitClose(code, reason);
  }

  emitClose(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.handlers.close(code, reason);
  }
}

export interface FakeWs {
  sockets: FakeSocket[];
  readonly last: FakeSocket;
  byUrl(fragment: string): FakeSocket[];
}

export function installFakeWs(options: FakeWsOptions = {}): FakeWs {
  const sockets: FakeSocket[] = [];
  const factory: WsFactory = (url, handlers, opts) => {
    const s = new FakeSocket(url, handlers, opts, { ackClose: options.ackClose ?? true });
    sockets.push(s);
    if (options.open === "auto") queueMicrotask(() => s.open());
    options.onCreate?.(s);
    return s.handle;
  };
  setWsFactory(factory);
  return {
    sockets,
    get last() {
      const s = sockets[sockets.length - 1];
      if (!s) throw new Error("no fake socket was created");
      return s;
    },
    byUrl: (fragment) => sockets.filter((s) => s.url.includes(fragment)),
  };
}

/** Any attempt to open a real socket from a unit test fails the test loudly. */
export function guardRealSockets(): { attempts: string[] } {
  const attempts: string[] = [];
  setWsFactory((url) => {
    attempts.push(url);
    throw new Error(`unit test tried to open a REAL WebSocket: ${url}`);
  });
  return { attempts };
}

export function resetLiquidationState(): void {
  closeAllLiquidationFeeds();
  setStreamConfig({ ...DEFAULT_STREAM });
  setWsFactory();
  vi.useRealTimers();
}

/** Flush microtasks / zero-delay timers under fake timers until `pred` holds. */
export async function until(pred: () => boolean, label = "condition", max = 200): Promise<void> {
  for (let i = 0; i < max; i++) {
    if (pred()) return;
    await vi.advanceTimersByTimeAsync(0);
  }
  throw new Error(`until(): ${label} never became true`);
}

// ---------------------------------------------------------------------------
// Real upstream samples (from the spec) and builders
// ---------------------------------------------------------------------------

export const BINANCE_SAMPLE = {
  e: "forceOrder",
  E: 1797350002141,
  o: {
    s: "SAPIENUSDT",
    S: "SELL",
    o: "LIMIT",
    f: "IOC",
    q: "239",
    p: "0.0401300",
    ap: "0.0409200",
    X: "FILLED",
    l: "239",
    z: "239",
    T: 1797350001138,
    // LIVE shape (verified on the public !forceOrder@arr stream, 2026-12-15): ps and st are INSIDE o
    // (st 1 = UM, 2 = CM). Binance's documentation shows them at event level instead; see
    // BINANCE_SAMPLE_EVENT_LEVEL and binanceEvent(..., placement = "event").
    ps: "SAPIENUSDT",
    st: 1,
  },
};

/** The same sample in the DOCUMENTED shape: ps and st as event-level siblings of o. */
export const BINANCE_SAMPLE_EVENT_LEVEL = (() => {
  const { ps, st, ...o } = BINANCE_SAMPLE.o;
  return { e: BINANCE_SAMPLE.e, E: BINANCE_SAMPLE.E, o, ps, st };
})();

/** Where binanceEvent() puts ps / st: inside o (live, default), at event level (documented), or nowhere. */
export type BinanceStPlacement = "order" | "event" | "none";

export const BYBIT_SAMPLE = {
  topic: "allLiquidation.STRKUSDT",
  type: "snapshot",
  ts: 1797350186300,
  data: [
    { T: 1797350185962, s: "STRKUSDT", S: "Buy", v: "15000.0", p: "0.04295" },
    { T: 1797350186228, s: "STRKUSDT", S: "Buy", v: "704.5", p: "0.04292" },
  ],
};

export const BYBIT_ACK = { success: true, ret_msg: "", conn_id: "x", req_id: "liq-0", op: "subscribe" };
export const BYBIT_REJECT = {
  success: false,
  ret_msg: "error:handler not found,topic:allLiquidation.NOTREALXYZUSDT",
  conn_id: "x",
  req_id: "liq-0",
  op: "subscribe",
};
export const BYBIT_PONG = { success: true, ret_msg: "pong", conn_id: "x", req_id: "hb", op: "ping" };

export function binanceEvent(
  s: string,
  S: "BUY" | "SELL",
  price: number | string,
  qty: number | string,
  T: number,
  extra: Record<string, unknown> = {},
  eventExtra: Record<string, unknown> = {},
  placement: BinanceStPlacement = "order",
): Record<string, unknown> {
  // `extra` patches the order object `o`; `eventExtra` patches the event level. `placement` decides
  // where the default ps / st: 1 go: inside o as on the live stream (default), at event level as in
  // Binance's documentation, or nowhere (per-symbol stream shape).
  const tag = { ps: s, st: 1 };
  return {
    e: "forceOrder",
    E: T + 5,
    o: {
      s, S, o: "LIMIT", f: "IOC", q: String(qty), p: String(price), ap: String(price), X: "FILLED", l: String(qty), z: String(qty), T,
      ...(placement === "order" ? tag : {}),
      ...extra,
    },
    ...(placement === "event" ? tag : {}),
    ...eventExtra,
  };
}

export function bybitFrame(entries: Array<Record<string, unknown>>, ts = 1797350186300): Record<string, unknown> {
  const s = (entries[0]?.s as string) ?? "BTCUSDT";
  return { topic: `allLiquidation.${s}`, type: "snapshot", ts, data: entries };
}

export function bybitEntry(s: string, S: "Buy" | "Sell", p: number | string, v: number | string, T: number): Record<string, unknown> {
  return { T, s, S, v: String(v), p: String(p) };
}
