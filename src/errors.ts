export type ErrorType =
  | "invalid_input"
  | "unknown_symbol"
  | "geo_blocked"
  | "rate_limited"
  | "timeout"
  | "network_error"
  | "upstream_error"
  | "not_supported";

export interface ErrorPayload {
  type: ErrorType;
  message: string;
  exchange?: string;
  status?: number;
}

/** Typed error carried through every layer and serialised into tool results. */
export class MarketError extends Error {
  readonly type: ErrorType;
  readonly exchange?: string;
  readonly status?: number;

  constructor(type: ErrorType, message: string, opts: { exchange?: string; status?: number } = {}) {
    super(message);
    this.name = "MarketError";
    this.type = type;
    this.exchange = opts.exchange;
    this.status = opts.status;
  }

  toJSON(): ErrorPayload {
    const out: ErrorPayload = { type: this.type, message: this.message };
    if (this.exchange !== undefined) out.exchange = this.exchange;
    if (this.status !== undefined) out.status = this.status;
    return out;
  }
}

export function toMarketError(err: unknown, exchange?: string): MarketError {
  if (err instanceof MarketError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new MarketError("upstream_error", message, { exchange });
}
