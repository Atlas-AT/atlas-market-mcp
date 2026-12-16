/**
 * MCP-layer checks for Phase A: tool list, unchanged get_orderbook input
 * schema, version 0.2.1, new get_orderbook response sections over the MCP
 * transport, and the other six tools not picking up order-book fields.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, SERVER_VERSION } from "../src/server.js";
import { installFetch, makeMarket, resetState, routeMarket } from "./helpers.js";
import { pinClock } from "./obhelpers.js";

let client: Client;
let server: ReturnType<typeof createServer>;

beforeEach(async () => {
  resetState();
  pinClock();
  server = createServer();
  client = new Client({ name: "atlas-qa-client", version: "0.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  await client.close();
  await server.close();
});

const call = async (name: string, args: Record<string, unknown>) => {
  const res: any = await client.callTool({ name, arguments: args });
  return { isError: res.isError === true, data: JSON.parse(res.content[0].text) };
};

describe("MCP layer, Phase A", () => {
  // Phase B (0.3.0): version bumped from 0.2.1.
  it("version is 0.3.0 in package.json, SERVER_VERSION and serverInfo", () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8"));
    expect(pkg.version).toBe("0.3.0");
    expect(SERVER_VERSION).toBe("0.3.0");
    expect(client.getServerVersion()?.version).toBe("0.3.0");
  });

  // Phase B (0.3.0): analytics, bands_bps, estimates added to the input schema.
  it("still 7 tools; get_orderbook input schema is exactly symbol / exchange / depth / analytics / bands_bps / estimates", async () => {
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(7);
    const ob = tools.find((t) => t.name === "get_orderbook")!;
    expect(Object.keys(ob.inputSchema.properties as object).sort()).toEqual([
      "analytics", "bands_bps", "depth", "estimates", "exchange", "symbol",
    ]);
    expect(ob.inputSchema.required?.sort()).toEqual(["exchange", "symbol"]);
    expect((ob.inputSchema as any).additionalProperties).toBe(false);
    expect(ob.description).toMatch(/integrity\.status/);
    expect(ob.description).toMatch(/freshness\.status/);
    expect(ob.description).toMatch(/coverage/);
    expect(ob.description).toMatch(/quoteCurrency/);
  });

  it("unknown extra argument (e.g. a Phase B option) is rejected, not silently ignored", async () => {
    installFetch(routeMarket(makeMarket()));
    const r = await call("get_orderbook", { symbol: "BTC", exchange: "binance", staleAfterMs: 1 });
    expect(r.isError).toBe(true);
    expect(r.data.error.type).toBe("invalid_input");
  });

  it("get_orderbook over MCP carries every new section and the legacy fields", async () => {
    installFetch(routeMarket(makeMarket()));
    const r = await call("get_orderbook", { symbol: "BTC", exchange: "bybit", depth: 3 });
    expect(r.isError).toBe(false);
    for (const k of [
      "asOf", "symbol", "exchange", "exchangeSymbol", "timestamp", "depthRequested", "levelsReturned",
      "bestBid", "bestAsk", "mid", "spread", "spreadBps", "bidDepth", "askDepth", "bidDepthUsd", "askDepthUsd",
      "depthImbalance", "quoteCurrency", "bidDepthQuote", "askDepthQuote", "integrity", "freshness",
      "instrument", "normalized", "coverage", "bids", "asks",
    ]) {
      expect(r.data, k).toHaveProperty(k);
    }
    expect(r.data.freshness.status).toBe("fresh");
    expect(r.data.asOf).toBe(r.data.freshness.servedAt);
  });

  it("the other six tools do not pick up order-book fields", async () => {
    installFetch(routeMarket(makeMarket()));
    const forbidden = ["integrity", "freshness", "coverage", "normalized", "instrument", "quoteCurrency"];
    const calls: Array<[string, Record<string, unknown>]> = [
      ["get_funding", { symbols: ["BTC"] }],
      ["get_open_interest", { symbols: ["BTC"] }],
      ["get_ticker", { symbols: ["BTC"] }],
      ["get_basis", { symbols: ["BTC"] }],
      ["compare_funding", { symbols: ["BTC"] }],
    ];
    for (const [name, args] of calls) {
      const r = await call(name, args);
      expect(r.isError, name).toBe(false);
      const text = JSON.stringify(r.data);
      for (const f of forbidden) expect(text, `${name} ${f}`).not.toContain(`"${f}"`);
    }
  });
});
