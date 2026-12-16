import type { Exchange } from "../symbols.js";

/**
 * Machine-readable instrument identity and units.
 *
 * All three venues list linear perpetuals whose prices are quoted per one
 * EXCHANGE INSTRUMENT unit and whose sizes are counted in that same unit. For
 * most markets that unit is one base asset (BTCUSDT: 1 BTC). "Kilo" contracts
 * bundle 1000 of the underlying into one unit:
 *
 *   Binance / Bybit  1000PEPEUSDT   unit = 1000 PEPE
 *   Bybit            SHIB1000USDT   unit = 1000 SHIB
 *   Hyperliquid      kPEPE          unit = 1000 PEPE
 *
 * None of the venues publishes a multiplier field for these markets; the 1000x
 * factor comes from the symbol convention (`multiplierBasis`). Other numeric
 * prefixes (10000SATS, 1000000MOG, 1MBABYDOGE) are reported with an unknown
 * multiplier instead of being guessed, so nothing is normalised for them.
 */

export type MultiplierBasis = "none" | "symbol_convention" | "unknown";

export interface InstrumentInfo {
  /** The symbol exactly as the caller supplied it. */
  requestedSymbol: string;
  /** The market actually queried on the exchange. */
  exchangeSymbol: string;
  /** The unit every price and size refers to, as the exchange names it (BTC, 1000PEPE, kPEPE). */
  exchangeBaseAsset: string;
  /** The underlying asset (PEPE for 1000PEPE); null when the multiplier is unknown. */
  baseAsset: string | null;
  /** Currency prices are quoted in. Hyperliquid quotes in USD and settles in USDC. */
  quoteAsset: string;
  /** Currency margin and PnL settle in. */
  settleAsset: string;
  marketType: "linear_perpetual";
  /** Underlying units per exchange instrument unit: 1, 1000, or null when unknown. */
  contractMultiplier: number | null;
  multiplierBasis: MultiplierBasis;
  /** Sizes are always in exchange instrument units (exchangeBaseAsset), never pre-multiplied. */
  quantityUnit: "exchange_instrument";
  /** Prices are always quote currency per one exchange instrument unit. */
  priceUnit: "quote_per_exchange_instrument";
  /** Present when the request and the resolved market differ in a way the caller should know about. */
  warnings?: string[];
}

const KILO_PREFIX = /^1000([A-Z][A-Z0-9]*)$/;
const KILO_SUFFIX = /^([A-Z][A-Z0-9]*)1000$/;
const HL_KILO = /^k([A-Z][A-Z0-9]*)$/;
/** Looks like a multiplier prefix this server has not verified (10000SATS, 1000000MOG, 1MBABYDOGE). */
const UNVERIFIED_MULTIPLIER = /^(?:10+|1M)[A-Z]/;

const QUOTES: Record<Exchange, { quoteAsset: string; settleAsset: string }> = {
  binance: { quoteAsset: "USDT", settleAsset: "USDT" },
  bybit: { quoteAsset: "USDT", settleAsset: "USDT" },
  // Hyperliquid perps are quoted in USD and margined/settled in USDC; the venue applies no USDC/USDT conversion.
  hyperliquid: { quoteAsset: "USD", settleAsset: "USDC" },
};

function splitMultiplier(
  exchange: Exchange,
  exchangeBase: string,
): { baseAsset: string | null; multiplier: number | null; basis: MultiplierBasis } {
  if (exchange === "hyperliquid") {
    const kilo = HL_KILO.exec(exchangeBase);
    if (kilo) return { baseAsset: kilo[1] as string, multiplier: 1000, basis: "symbol_convention" };
  }
  const prefix = KILO_PREFIX.exec(exchangeBase);
  if (prefix) return { baseAsset: prefix[1] as string, multiplier: 1000, basis: "symbol_convention" };
  if (exchange === "bybit") {
    const suffix = KILO_SUFFIX.exec(exchangeBase);
    if (suffix) return { baseAsset: suffix[1] as string, multiplier: 1000, basis: "symbol_convention" };
  }
  if (UNVERIFIED_MULTIPLIER.test(exchangeBase)) return { baseAsset: null, multiplier: null, basis: "unknown" };
  return { baseAsset: exchangeBase, multiplier: 1, basis: "none" };
}

/** The quote the caller spelled out (BTC-USDC -> "USDC"), or null when the input names none. */
export function requestedQuote(input: string): string | null {
  const raw = input.trim().toUpperCase();
  const parts = raw.split(/[-_/:]/);
  for (const part of parts.slice(1)) {
    if (part === "USDT" || part === "USDC" || part === "USD") return part;
  }
  if (parts.length === 1) {
    for (const quote of ["USDT", "USDC"]) {
      if (raw.length > quote.length && raw.endsWith(quote)) return quote;
    }
  }
  return null;
}

export function describeInstrument(
  exchange: Exchange,
  exchangeSymbol: string,
  requestedSymbol: string,
): InstrumentInfo {
  const { quoteAsset, settleAsset } = QUOTES[exchange];
  // Binance and Bybit symbols are always built as <base>USDT by this server; Hyperliquid coins carry no quote.
  const exchangeBase =
    exchange !== "hyperliquid" && exchangeSymbol.endsWith(quoteAsset) && exchangeSymbol.length > quoteAsset.length
      ? exchangeSymbol.slice(0, -quoteAsset.length)
      : exchangeSymbol;
  const { baseAsset, multiplier, basis } = splitMultiplier(exchange, exchangeBase);

  const warnings: string[] = [];
  const asked = requestedQuote(requestedSymbol);
  if (asked !== null && asked !== quoteAsset) {
    warnings.push(
      `the request named ${asked} as quote, but this server queries the ${quoteAsset}-quoted ${exchange} market ${exchangeSymbol}; ${asked} and ${quoteAsset} are not treated as equivalent and no conversion is applied`,
    );
  }
  if (basis === "unknown") {
    warnings.push(
      `${exchangeBase} looks like a multiplied contract, but its multiplier is not verified: prices and sizes are per exchange instrument unit and no underlying-asset normalisation is provided`,
    );
  }

  return {
    requestedSymbol,
    exchangeSymbol,
    exchangeBaseAsset: exchangeBase,
    baseAsset,
    quoteAsset,
    settleAsset,
    marketType: "linear_perpetual",
    contractMultiplier: multiplier,
    multiplierBasis: basis,
    quantityUnit: "exchange_instrument",
    priceUnit: "quote_per_exchange_instrument",
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/**
 * Convert exchange-native price and size to underlying-asset units. Quote
 * notional is invariant: (price / m) x (size x m) == price x size.
 * Returns null when the multiplier is unknown.
 */
export function toUnderlying(
  price: number,
  size: number,
  multiplier: number | null,
): { price: number; size: number } | null {
  if (multiplier === null || !(multiplier > 0) || !Number.isFinite(multiplier)) return null;
  const converted = { price: price / multiplier, size: size * multiplier };
  // A result outside the double range (size overflow, price underflow to 0) is not a usable conversion.
  if (!Number.isFinite(converted.size) || !Number.isFinite(converted.price) || (price > 0 && !(converted.price > 0))) {
    return null;
  }
  return converted;
}
