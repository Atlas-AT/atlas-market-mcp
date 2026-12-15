import WebSocket from "ws";

/** Callbacks a transport invokes for one connection. */
export interface WsHandlers {
  open(): void;
  /** One text frame (binary frames are decoded as UTF-8). */
  message(text: string): void;
  /** The HTTP upgrade was refused with this status (e.g. 451 for a geo-block). */
  httpStatus(status: number): void;
  error(err: Error): void;
  close(code: number, reason: string): void;
}

export interface WsHandle {
  send(text: string): void;
  /** Start a clean closing handshake (code 1000). */
  close(): void;
  /** Destroy the socket immediately. Safe to call in any state, any number of times. */
  terminate(): void;
}

export interface WsOptions {
  handshakeTimeoutMs: number;
}

/** Opens one read-only public WebSocket. Swappable so tests never touch the network. */
export type WsFactory = (url: string, handlers: WsHandlers, opts: WsOptions) => WsHandle;

const MAX_PAYLOAD_BYTES = 1024 * 1024;

/** Real transport, backed by the `ws` package (works on Node 20+, exposes handshake HTTP status). */
export const defaultWsFactory: WsFactory = (url, handlers, opts) => {
  const ws = new WebSocket(url, {
    handshakeTimeout: opts.handshakeTimeoutMs,
    maxPayload: MAX_PAYLOAD_BYTES,
    perMessageDeflate: false,
    headers: { "user-agent": "atlas-market-mcp" },
  });

  ws.on("open", () => handlers.open());
  ws.on("message", (data) => handlers.message(data.toString()));
  ws.on("unexpected-response", (_req, res) => {
    handlers.httpStatus(res.statusCode ?? 0);
    res.resume();
    // With a listener attached, ws leaves aborting the handshake to us.
    try {
      ws.terminate();
    } catch {
      // already gone
    }
  });
  ws.on("error", (err) => handlers.error(err));
  ws.on("close", (code, reason) => handlers.close(code, reason.toString()));
  // Server ping frames (Binance sends one every 3 minutes) are answered by ws automatically.

  return {
    send(text) {
      if (ws.readyState === WebSocket.OPEN) ws.send(text);
    },
    close() {
      try {
        if (ws.readyState === WebSocket.OPEN) ws.close(1000);
        else if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
      } catch {
        // already closing
      }
    },
    terminate() {
      try {
        ws.terminate();
      } catch {
        // already gone
      }
    },
  };
};

let factory: WsFactory = defaultWsFactory;

export function getWsFactory(): WsFactory {
  return factory;
}

/** Replace the WebSocket transport (tests). Pass nothing to restore the real one. */
export function setWsFactory(next?: WsFactory): void {
  factory = next ?? defaultWsFactory;
}
