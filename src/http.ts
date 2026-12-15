import { MarketError } from "./errors.js";

export interface HttpConfig {
  /** Per-request timeout in ms. */
  timeoutMs: number;
  /** Default TTL of the response cache in ms (0 disables caching). */
  cacheTtlMs: number;
  /** Max concurrent in-flight requests per exchange. */
  concurrency: number;
  /**
   * TTL in ms of the completed-response cache for order-book snapshots.
   * 0 (the default) disables it: every get_orderbook call fetches a new
   * snapshot, while identical calls already in flight still share one request.
   */
  orderbookCacheTtlMs: number;
  /** Age in ms above which an order-book snapshot is reported as stale. */
  orderbookStaleMs: number;
}

function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

const config: HttpConfig = {
  timeoutMs: envInt("ATLAS_MARKET_TIMEOUT_MS", 8000, 500, 60000),
  cacheTtlMs: envInt("ATLAS_MARKET_CACHE_TTL_MS", 3000, 0, 60000),
  concurrency: envInt("ATLAS_MARKET_CONCURRENCY", 4, 1, 16),
  orderbookCacheTtlMs: envInt("ATLAS_MARKET_ORDERBOOK_CACHE_TTL_MS", 0, 0, 60000),
  orderbookStaleMs: envInt("ATLAS_MARKET_ORDERBOOK_STALE_MS", 5000, 100, 600000),
};

export function getHttpConfig(): Readonly<HttpConfig> {
  return { ...config };
}

/** Override HTTP settings at runtime (used by tests and embedders). */
export function setHttpConfig(patch: Partial<HttpConfig>): void {
  Object.assign(config, patch);
}

const MAX_CACHE_ENTRIES = 500;
/** A fetched body together with the local time its response was received. */
interface Fetched {
  value: unknown;
  fetchedAt: number;
}
const cache = new Map<string, Fetched & { expires: number }>();
const inflight = new Map<string, Promise<Fetched>>();

export function clearCache(): void {
  cache.clear();
  inflight.clear();
}

class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  async run<T>(limit: number, fn: () => Promise<T>): Promise<T> {
    while (this.active >= limit) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.waiters.shift()?.();
    }
  }
}

const semaphores = new Map<string, Semaphore>();
function semaphoreFor(exchange: string): Semaphore {
  let s = semaphores.get(exchange);
  if (!s) {
    s = new Semaphore();
    semaphores.set(exchange, s);
  }
  return s;
}

export interface RequestOptions {
  exchange: string;
  url: string;
  method?: "GET" | "POST";
  /** JSON body for POST requests. */
  body?: unknown;
  /** Cache TTL override in ms; defaults to config.cacheTtlMs. */
  ttlMs?: number;
  /**
   * Exchange-specific classification of a non-2xx response. Return a
   * MarketError to override the generic status mapping.
   */
  classify?: (status: number, body: unknown) => MarketError | undefined;
}

function parseMaybeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function upstreamMessage(body: unknown): string | undefined {
  if (body && typeof body === "object") {
    const b = body as Record<string, unknown>;
    for (const key of ["msg", "retMsg", "message", "error"]) {
      const v = b[key];
      if (typeof v === "string" && v.length > 0) return v.slice(0, 200);
    }
  }
  return undefined;
}

/** Map a non-2xx HTTP status (REST response or refused WebSocket upgrade) to a typed error. */
export function statusError(exchange: string, status: number, body?: unknown): MarketError {
  const detail = upstreamMessage(body);
  const suffix = detail ? `: ${detail}` : "";
  if (status === 451) {
    return new MarketError(
      "geo_blocked",
      `${exchange} refused the request from this location (HTTP 451, geo-restricted)${suffix}`,
      { exchange, status },
    );
  }
  if (status === 403) {
    return new MarketError(
      "geo_blocked",
      `${exchange} denied access (HTTP 403, usually a geo-restriction or an IP ban)${suffix}`,
      { exchange, status },
    );
  }
  if (status === 429 || status === 418) {
    return new MarketError(
      "rate_limited",
      `${exchange} rate limit hit (HTTP ${status}); retry later${suffix}`,
      { exchange, status },
    );
  }
  return new MarketError("upstream_error", `${exchange} returned HTTP ${status}${suffix}`, {
    exchange,
    status,
  });
}

async function doFetch(opts: RequestOptions): Promise<unknown> {
  const { exchange, url } = opts;
  const method = opts.method ?? "GET";
  const controller = new AbortController();
  const timeoutMs = config.timeoutMs;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const init: RequestInit = {
      method,
      signal: controller.signal,
      headers: {
        accept: "application/json",
        "user-agent": "atlas-market-mcp",
        ...(method === "POST" ? { "content-type": "application/json" } : {}),
      },
    };
    if (method === "POST") init.body = JSON.stringify(opts.body ?? {});

    const res = await globalThis.fetch(url, init);
    const text = await res.text();
    const body = parseMaybeJson(text);

    if (!res.ok) {
      throw opts.classify?.(res.status, body) ?? statusError(exchange, res.status, body);
    }
    if (body === undefined) {
      throw new MarketError("upstream_error", `${exchange} returned a non-JSON response`, {
        exchange,
        status: res.status,
      });
    }
    return body;
  } catch (err) {
    if (err instanceof MarketError) throw err;
    const name = err instanceof Error ? err.name : "";
    if (controller.signal.aborted || name === "AbortError" || name === "TimeoutError") {
      throw new MarketError("timeout", `${exchange} request timed out after ${timeoutMs}ms`, {
        exchange,
      });
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new MarketError("network_error", `${exchange} request failed: ${message}`, { exchange });
  } finally {
    clearTimeout(timer);
  }
}

/** Where a response came from. */
export interface ResponseMeta {
  /** Epoch ms at which the upstream response was received. Unchanged on cache hits. */
  fetchedAt: number;
  /** True when a completed response was served from the TTL cache. */
  cacheHit: boolean;
  /** True when this call joined an identical request that was already in flight. */
  coalesced: boolean;
}

/**
 * Fetch JSON with timeout, short TTL cache, in-flight de-duplication and a
 * per-exchange concurrency limit, and report where the response came from.
 * Only successful responses are cached; a failed request never falls back to
 * an older cached body.
 */
export async function requestJsonWithMeta(opts: RequestOptions): Promise<{ value: unknown; meta: ResponseMeta }> {
  const method = opts.method ?? "GET";
  const key = `${method} ${opts.url} ${method === "POST" ? JSON.stringify(opts.body ?? {}) : ""}`;
  const ttl = opts.ttlMs ?? config.cacheTtlMs;
  const now = Date.now();

  if (ttl > 0) {
    const hit = cache.get(key);
    if (hit && hit.expires > now) {
      return { value: hit.value, meta: { fetchedAt: hit.fetchedAt, cacheHit: true, coalesced: false } };
    }
    if (hit) cache.delete(key);
  }

  const pending = inflight.get(key);
  if (pending) {
    const shared = await pending;
    return { value: shared.value, meta: { fetchedAt: shared.fetchedAt, cacheHit: false, coalesced: true } };
  }

  const promise = semaphoreFor(opts.exchange)
    .run(config.concurrency, () => doFetch(opts))
    .then((value): Fetched => {
      const fetchedAt = Date.now();
      if (ttl > 0) {
        if (cache.size >= MAX_CACHE_ENTRIES) {
          for (const [k, v] of cache) if (v.expires <= fetchedAt) cache.delete(k);
          if (cache.size >= MAX_CACHE_ENTRIES) cache.clear();
        }
        cache.set(key, { expires: fetchedAt + ttl, value, fetchedAt });
      }
      return { value, fetchedAt };
    })
    .finally(() => {
      inflight.delete(key);
    });

  inflight.set(key, promise);
  const own = await promise;
  return { value: own.value, meta: { fetchedAt: own.fetchedAt, cacheHit: false, coalesced: false } };
}

/**
 * Fetch JSON with timeout, short TTL cache, in-flight de-duplication and a
 * per-exchange concurrency limit. Only successful responses are cached.
 */
export async function requestJson(opts: RequestOptions): Promise<unknown> {
  return (await requestJsonWithMeta(opts)).value;
}
