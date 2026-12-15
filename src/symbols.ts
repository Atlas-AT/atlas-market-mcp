import { MarketError } from "./errors.js";

export const EXCHANGES = ["binance", "bybit", "hyperliquid"] as const;
export type Exchange = (typeof EXCHANGES)[number];

export const MAX_SYMBOL_INPUT_LENGTH = 24;
export const MAX_BASE_LENGTH = 16;

/** Shape allowed for raw user input: alphanumerics with up to two separator-joined suffixes. */
export const SYMBOL_INPUT_PATTERN = /^[A-Za-z0-9]+(?:[-_/:][A-Za-z0-9]+){0,2}$/;

const SEPARATED_SUFFIXES = new Set(["USDT", "USDC", "USD", "PERP", "SWAP"]);
/** Suffixes stripped from un-separated input. Bare "USD" is not stripped (it would mangle e.g. FDUSD). */
const GLUED_SUFFIXES = ["USDT", "USDC", "PERP"];
const BASE_PATTERN = /^[A-Z0-9]+$/;
/** Hyperliquid "kilo" notation, e.g. kPEPE == 1000 PEPE. Case-sensitive: lowercase k, uppercase rest. */
const KILO_PATTERN = /^k[A-Z][A-Z0-9]*$/;

/**
 * Normalise any common spelling of a perp symbol to a canonical base asset.
 *
 *   BTC, btc, BTCUSDT, BTC-USDT, BTC/USDT, BTC_USDT, BTC/USDT:USDT, BTC-PERP -> "BTC"
 *   kPEPE, 1000PEPE, 1000PEPEUSDT                                           -> "1000PEPE"
 */
export function normalizeSymbol(input: string): string {
  if (typeof input !== "string") {
    throw new MarketError("invalid_input", "symbol must be a string");
  }
  const raw = input.trim();
  if (raw.length === 0 || raw.length > MAX_SYMBOL_INPUT_LENGTH) {
    throw new MarketError(
      "invalid_input",
      `symbol must be 1-${MAX_SYMBOL_INPUT_LENGTH} characters`,
    );
  }
  if (!SYMBOL_INPUT_PATTERN.test(raw)) {
    throw new MarketError(
      "invalid_input",
      `invalid symbol "${raw}": use letters/digits, optionally with a quote suffix (e.g. BTC, BTCUSDT, BTC-USDT, BTC/USDT)`,
    );
  }

  const parts = raw.split(/[-_/:]/);
  let head = parts[0] as string;
  const suffixes = parts.slice(1).map((p) => p.toUpperCase());
  for (const s of suffixes) {
    if (!SEPARATED_SUFFIXES.has(s)) {
      throw new MarketError(
        "invalid_input",
        `invalid symbol "${raw}": unsupported quote/suffix "${s}" (supported: USDT, USDC, USD, PERP, SWAP)`,
      );
    }
  }

  // Detect kilo notation before upper-casing; tolerate a glued quote (kPEPEUSDT).
  const kilo = KILO_PATTERN.test(head);
  if (kilo) head = head.slice(1);

  let base = head.toUpperCase();
  if (suffixes.length === 0) {
    for (const suffix of GLUED_SUFFIXES) {
      if (base.length > suffix.length && base.endsWith(suffix)) {
        base = base.slice(0, -suffix.length);
        break;
      }
    }
  }
  if (kilo) base = `1000${base}`;

  if (!BASE_PATTERN.test(base) || base.length > MAX_BASE_LENGTH) {
    throw new MarketError("invalid_input", `invalid symbol "${raw}"`);
  }
  return base;
}

/** Binance USDS-M / Bybit linear symbol for a canonical base. */
export function usdtSymbol(base: string): string {
  return `${base}USDT`;
}

/**
 * Resolve a canonical base to a Hyperliquid coin name using the live universe.
 * Order: exact match, case-insensitive match (non-kilo names only), then kilo
 * aliases (1000PEPE -> kPEPE, PEPE -> kPEPE). Kilo aliases are matched exactly
 * so that e.g. "AS" can never resolve to "KAS".
 */
export function resolveHyperliquidCoin(base: string, universe: readonly string[]): string | undefined {
  if (universe.includes(base)) return base;
  const upper = base.toUpperCase();
  // Kilo names (kPEPE) are excluded here: "KPEPE" must not silently become a 1000x contract.
  const ci = universe.find((name) => !KILO_PATTERN.test(name) && name.toUpperCase() === upper);
  if (ci !== undefined) return ci;
  const kiloName = base.startsWith("1000") && base.length > 4 ? `k${base.slice(4)}` : `k${base}`;
  if (universe.includes(kiloName)) return kiloName;
  return undefined;
}

/** For Binance/Bybit: alternative symbol to try when the plain base is unknown (PEPE -> 1000PEPE). */
export function kiloAlias(base: string): string | undefined {
  if (base.startsWith("1000")) return undefined;
  if (base.length + 4 > MAX_BASE_LENGTH) return undefined;
  return `1000${base}`;
}
