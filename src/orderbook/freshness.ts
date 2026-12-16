/**
 * Snapshot freshness and cache provenance for order-book responses. Pure:
 * every clock reading is passed in.
 *
 * Three different times are kept apart:
 *   exchangeTimestamp  when the exchange says it produced the snapshot
 *   fetchedAt          when this server received the HTTP response
 *   servedAt           when this tool response was built (equals `asOf`)
 *
 * The local retrieval time is never substituted for a missing exchange
 * timestamp: without one the snapshot age is null and the status is "unknown".
 */

export const DEFAULT_STALE_AFTER_MS = 5000;
/** How far ahead of the local clock an exchange timestamp may be before it is distrusted. */
export const MAX_FUTURE_SKEW_MS = 1000;

/** Plausible epoch-millisecond range: 2001-09-09 to 2100-01-01. Rejects seconds, microseconds and garbage. */
const MIN_EPOCH_MS = 1_000_000_000_000;
const MAX_EPOCH_MS = 4_102_444_800_000;

export type TimestampState = "ok" | "missing" | "invalid";

export interface ExchangeTime {
  /** Epoch ms as reported by the exchange; null unless `state` is "ok". */
  value: number | null;
  state: TimestampState;
}

/** Parse an exchange timestamp field (epoch ms as an integer number or digit string). */
export function parseExchangeTimestamp(raw: unknown): ExchangeTime {
  if (raw === undefined || raw === null || raw === "") return { value: null, state: "missing" };
  const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n) || n < MIN_EPOCH_MS || n > MAX_EPOCH_MS) return { value: null, state: "invalid" };
  return { value: n, state: "ok" };
}

/** First usable timestamp of several candidates; "invalid" beats "missing" when none is usable. */
export function firstExchangeTime(...candidates: ExchangeTime[]): ExchangeTime {
  for (const c of candidates) if (c.state === "ok") return c;
  return { value: null, state: candidates.some((c) => c.state === "invalid") ? "invalid" : "missing" };
}

export type FreshnessStatus = "fresh" | "stale" | "unknown";

export type FreshnessReason =
  | "missing_exchange_timestamp"
  | "invalid_exchange_timestamp"
  | "future_exchange_timestamp"
  | "snapshot_age_exceeds_threshold"
  | "retrieval_age_exceeds_threshold";

export interface Freshness {
  /** Epoch ms at which the exchange produced the snapshot; null when missing, malformed or implausible. */
  exchangeTimestamp: number | null;
  /** Epoch ms of the matching-engine state behind the snapshot, where the venue publishes one. */
  matchingEngineTimestamp: number | null;
  /** When this server received the upstream response (ISO 8601). Preserved on cache hits. */
  fetchedAt: string;
  /** When this tool response was built (ISO 8601). */
  servedAt: string;
  /** servedAt - exchangeTimestamp in ms; null when the exchange timestamp is unusable. */
  snapshotAgeMs: number | null;
  /** servedAt - fetchedAt in ms: time the snapshot spent in this server (cache or coalescing wait). */
  retrievalAgeMs: number;
  /** True when a completed response was served from the cache. */
  cacheHit: boolean;
  /** True when this call joined an identical request that was already in flight. */
  requestCoalesced: boolean;
  status: FreshnessStatus;
  /** Why the status is not "fresh"; null when it is. */
  statusReason: FreshnessReason | null;
  /** Threshold in ms above which the snapshot is reported stale. */
  staleAfterMs: number;
}

export interface FreshnessInput {
  exchangeTime: ExchangeTime;
  matchingEngineTime?: number | null;
  fetchedAtMs: number;
  servedAtMs: number;
  cacheHit: boolean;
  requestCoalesced: boolean;
  staleAfterMs?: number;
  maxFutureSkewMs?: number;
}

export function assessFreshness(input: FreshnessInput): Freshness {
  const staleAfterMs = input.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  const maxFutureSkewMs = input.maxFutureSkewMs ?? MAX_FUTURE_SKEW_MS;
  const { exchangeTime, fetchedAtMs, servedAtMs } = input;
  const retrievalAgeMs = servedAtMs - fetchedAtMs;

  const exchangeTimestamp = exchangeTime.state === "ok" ? exchangeTime.value : null;
  let snapshotAgeMs: number | null = null;
  let status: FreshnessStatus;
  let statusReason: FreshnessReason | null = null;

  if (exchangeTimestamp === null) {
    status = "unknown";
    statusReason = exchangeTime.state === "invalid" ? "invalid_exchange_timestamp" : "missing_exchange_timestamp";
  } else if (exchangeTimestamp - fetchedAtMs > maxFutureSkewMs) {
    // The exchange stamped the snapshot later than this server received it: one of the clocks is wrong, so no
    // age can be established. Judged against the retrieval time, so a cache hit served later cannot hide it.
    status = "unknown";
    statusReason = "future_exchange_timestamp";
  } else {
    snapshotAgeMs = servedAtMs - exchangeTimestamp;
    if (snapshotAgeMs > staleAfterMs) {
      status = "stale";
      statusReason = "snapshot_age_exceeds_threshold";
    } else {
      status = "fresh";
    }
  }

  // Time spent inside this server is known from the local clock alone, so it can prove staleness on its own.
  if (status !== "stale" && retrievalAgeMs > staleAfterMs) {
    status = "stale";
    statusReason = "retrieval_age_exceeds_threshold";
  }

  return {
    exchangeTimestamp,
    matchingEngineTimestamp: input.matchingEngineTime ?? null,
    fetchedAt: new Date(fetchedAtMs).toISOString(),
    servedAt: new Date(servedAtMs).toISOString(),
    snapshotAgeMs,
    retrievalAgeMs,
    cacheHit: input.cacheHit,
    requestCoalesced: input.requestCoalesced,
    status,
    statusReason,
    staleAfterMs,
  };
}
