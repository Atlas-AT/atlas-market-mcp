import type { Exchange } from "../symbols.js";
import { binance, clearBinanceAliasCache } from "./binance.js";
import { bybit, clearBybitAliasCache } from "./bybit.js";
import { hyperliquid } from "./hyperliquid.js";
import type { ExchangeAdapter } from "./types.js";

export const adapters: Record<Exchange, ExchangeAdapter> = { binance, bybit, hyperliquid };

/** Forget learned symbol aliases (tests). */
export function clearAliasCaches(): void {
  clearBinanceAliasCache();
  clearBybitAliasCache();
}

export type * from "./types.js";
