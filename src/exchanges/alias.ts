import { MarketError } from "../errors.js";
import { kiloNote } from "./types.js";

type Annotated = { exchangeSymbol: string; note?: string };

/**
 * Builds a helper that runs a request against a list of candidate exchange
 * symbols for a base (e.g. PEPEUSDT, then 1000PEPEUSDT), moving on only when
 * the exchange reports the symbol as unknown. The winning non-default symbol
 * is remembered so later calls skip the failed lookups.
 */
export function makeSymbolResolver(candidates: (base: string) => string[]) {
  const learned = new Map<string, string>();

  function annotate<T extends Annotated>(base: string, out: T): T {
    // Only explain the 1000x contract when the caller did not ask for it explicitly.
    if (!base.startsWith("1000")) out.note = kiloNote(base, out.exchangeSymbol);
    return out;
  }

  async function withSymbol<T extends Annotated>(
    base: string,
    fn: (symbol: string) => Promise<T>,
  ): Promise<T> {
    const known = learned.get(base);
    if (known) return annotate(base, await fn(known));

    const list = candidates(base);
    let first: unknown;
    for (let i = 0; i < list.length; i++) {
      const symbol = list[i] as string;
      try {
        const out = await fn(symbol);
        if (i === 0) return out;
        learned.set(base, symbol);
        return annotate(base, out);
      } catch (err) {
        if (!(err instanceof MarketError) || err.type !== "unknown_symbol") throw err;
        first ??= err;
      }
    }
    throw first;
  }

  return { withSymbol, clear: () => learned.clear() };
}
