import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createServer, SERVER_NAME, SERVER_VERSION } from "../src/server.js";
import { installFetch, makeMarket, resetState, routeMarket } from "./helpers.js";
import { setWsFactory } from "../src/ws.js";
import { guardRealSockets } from "./wsfake.js";

const TOOL_NAMES = [
  "compare_funding",
  "get_basis",
  "get_funding",
  "get_open_interest",
  "get_orderbook",
  "get_recent_liquidations",
  "get_ticker",
];

async function connect() {
  const server = createServer();
  const client = new Client({ name: "atlas-test-client", version: "0.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  return { server, client };
}

function text(res: any): string {
  return res.content?.[0]?.text ?? "";
}

describe("MCP server over in-memory transport", () => {
  let client: Client;
  let server: ReturnType<typeof createServer>;
  beforeEach(async () => {
    resetState();
    ({ client, server } = await connect());
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    setWsFactory();
    await client.close();
    await server.close();
  });

  it("server info", () => {
    expect(client.getServerVersion()).toMatchObject({ name: SERVER_NAME, version: SERVER_VERSION });
    expect(client.getInstructions()).toMatch(/Keyless/);
  });

  it("listTools returns all 7 tools with object input schemas and read-only annotations", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(TOOL_NAMES);
    for (const t of tools) {
      expect(t.inputSchema.type).toBe("object");
      expect(t.description && t.description.length).toBeGreaterThan(10);
      expect(t.annotations).toMatchObject({ readOnlyHint: true });
    }
    const ob = tools.find((t) => t.name === "get_orderbook")!;
    const props = ob.inputSchema.properties as any;
    // Phase B (0.3.0): analytics, bands_bps, estimates added.
    expect(Object.keys(props).sort()).toEqual(["analytics", "bands_bps", "depth", "estimates", "exchange", "symbol"]);
    expect(props.depth).toMatchObject({ type: "integer", minimum: 1, maximum: 50, default: 10 });
    expect(props.exchange.enum).toEqual(["binance", "bybit", "hyperliquid"]);
    expect(ob.inputSchema.required?.sort()).toEqual(["exchange", "symbol"]);
    const fund = tools.find((t) => t.name === "get_funding")!;
    expect((fund.inputSchema.properties as any).symbols).toMatchObject({ type: "array", minItems: 1, maxItems: 20 });
    expect(fund.inputSchema.required).toEqual(["symbols"]);
  });

  it("valid callTool works with mocked fetch", async () => {
    installFetch(routeMarket(makeMarket()));
    const res: any = await client.callTool({ name: "get_funding", arguments: { symbols: ["BTC", "ETH"] } });
    expect(res.isError).toBeFalsy();
    const data = JSON.parse(text(res));
    expect(data.summary).toEqual({ ok: 6, failed: 0 });
  });

  it("valid get_orderbook with default depth", async () => {
    installFetch(routeMarket(makeMarket()));
    const res: any = await client.callTool({ name: "get_orderbook", arguments: { symbol: "ETH", exchange: "bybit" } });
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(text(res)).depthRequested).toBe(10);
  });

  it("get_recent_liquidations on hyperliquid over MCP is an isError result with typed JSON", async () => {
    const { attempts } = guardRealSockets();
    const { fn } = installFetch(routeMarket(makeMarket()));
    const res: any = await client.callTool({ name: "get_recent_liquidations", arguments: { exchange: "hyperliquid" } });
    expect(res.isError).toBe(true);
    expect(JSON.parse(text(res)).results.map((r: any) => r.error.type)).toEqual(["not_supported"]);
    expect(fn).not.toHaveBeenCalled();
    expect(attempts).toEqual([]);
  });

  // --- How invalid input surfaces at the MCP layer -------------------------------------------
  // All validation goes through callTool: isError tool result (never a JSON-RPC error) whose
  // text is the typed JSON payload {"error":{"type":"invalid_input",...}}.

  async function expectTypedInvalid(name: string, args: any, msg?: RegExp) {
    const { fn } = installFetch(routeMarket(makeMarket()));
    const res: any = await client.callTool({ name, arguments: args });
    expect(res.isError).toBe(true);
    const data = JSON.parse(text(res));
    expect(data.error.type).toBe("invalid_input");
    if (msg) expect(data.error.message).toMatch(msg);
    expect(fn).not.toHaveBeenCalled();
  }

  it("depth 999: typed invalid_input, server keeps working", async () => {
    await expectTypedInvalid("get_orderbook", { symbol: "BTC", exchange: "binance", depth: 999 }, /depth/);
    const again = await client.listTools();
    expect(again.tools).toHaveLength(7);
  });

  it('symbol "BTC;DROP": typed invalid_input, no network', () =>
    expectTypedInvalid("get_ticker", { symbols: ["BTC;DROP"] }, /symbols\.0/));

  it("unknown tool: typed invalid_input (not a JSON-RPC error)", () => expectTypedInvalid("get_everything", {}, /unknown tool: get_everything/));

  it.each([
    ["get_orderbook", { symbol: "BTC", exchange: "binance", depth: 0 }],
    ["get_orderbook", { symbol: "BTC", exchange: "binance", depth: 2.5 }],
    ["get_orderbook", { symbol: "BTC", exchange: "kraken" }],
    ["get_orderbook", { exchange: "binance" }],
    ["get_ticker", {}],
    ["get_ticker", { symbols: [] }],
    ["get_ticker", { symbols: Array.from({ length: 21 }, (_, i) => `C${i}`) }],
    ["get_ticker", { symbols: [42] }],
    ["get_ticker", { symbols: ["BTC"], exchanges: ["okx"] }],
    ["compare_funding", { symbols: ["BTC"], annualize: "yes" }],
    ["get_recent_liquidations", { symbols: ["BTC"] }],
  ])("%s %j -> typed invalid_input", (name, args) => expectTypedInvalid(name, args));

  it("missing arguments object -> typed invalid_input", async () => {
    const res: any = await client.callTool({ name: "get_funding" });
    expect(res.isError).toBe(true);
    expect(JSON.parse(text(res)).error.type).toBe("invalid_input");
  });

  it("get_recent_liquidations with no arguments object works", async () => {
    guardRealSockets(); // no real sockets: binance/bybit rows become typed network_error
    installFetch(routeMarket(makeMarket()));
    const res: any = await client.callTool({ name: "get_recent_liquidations" });
    const data = JSON.parse(text(res));
    expect(data.results).toHaveLength(3);
    expect(data.window.requestedSeconds).toBe(10);
  });

  it("listTools schemas are strict, with sensible types/bounds/enums/required", async () => {
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t.inputSchema as any]));
    const symbolItem = { type: "string", minLength: 1, maxLength: 24 };
    for (const name of ["get_funding", "get_open_interest", "get_ticker", "get_basis", "compare_funding"]) {
      const s = byName[name];
      expect(s.type).toBe("object");
      expect(s.additionalProperties).toBe(false);
      expect(s.required).toEqual(["symbols"]);
      expect(s.properties.symbols).toMatchObject({ type: "array", minItems: 1, maxItems: 20, items: symbolItem });
      expect(typeof s.properties.symbols.items.pattern).toBe("string");
      expect(s.properties.exchanges).toMatchObject({ type: "array", minItems: 1, maxItems: 3, items: { type: "string", enum: ["binance", "bybit", "hyperliquid"] } });
      expect(s).not.toHaveProperty("$schema");
    }
    expect(Object.keys(byName.get_funding.properties).sort()).toEqual(["exchanges", "symbols"]);
    expect(byName.compare_funding.properties.annualize).toMatchObject({ type: "boolean", default: true });
    expect(byName.compare_funding.required).not.toContain("annualize");
    const ob = byName.get_orderbook;
    expect(ob.additionalProperties).toBe(false);
    expect(ob.required.sort()).toEqual(["exchange", "symbol"]);
    expect(ob.properties.symbol).toMatchObject(symbolItem);
    expect(ob.properties.depth).toMatchObject({ type: "integer", minimum: 1, maximum: 50, default: 10 });
    const liq = byName.get_recent_liquidations;
    expect(liq.additionalProperties).toBe(false);
    expect(liq.required ?? []).toEqual([]);
    expect(Object.keys(liq.properties).sort()).toEqual(["exchange", "symbol", "window_seconds"]);
    expect(liq.properties.window_seconds).toMatchObject({ type: "integer", minimum: 1, maximum: 30, default: 10 });
    expect(liq.properties.exchange.enum).toEqual(["binance", "bybit", "hyperliquid"]);
  });

  it("advertised symbol pattern agrees with the runtime regex on sample inputs", async () => {
    const { tools } = await client.listTools();
    const re = new RegExp((tools[0]!.inputSchema as any).properties.symbols.items.pattern);
    for (const ok of ["BTC", "btc", "BTC-USDT", "BTC/USDT:USDT", "kPEPE", "1000PEPE"]) expect(re.test(ok), ok).toBe(true);
    for (const bad of ["BTC;DROP", "../x", "BTC USDT", "BTC€", ""]) expect(re.test(bad), bad).toBe(false);
  });

  it("README contract: invalid input at the MCP layer should come back as typed JSON {error:{type:'invalid_input'}}", async () => {
    installFetch(routeMarket(makeMarket()));
    const res: any = await client.callTool({ name: "get_orderbook", arguments: { symbol: "BTC", exchange: "binance", depth: 999 } });
    expect(res.isError).toBe(true);
    let parsed: any = null;
    try {
      parsed = JSON.parse(text(res));
    } catch {
      /* plain text */
    }
    expect(parsed?.error?.type).toBe("invalid_input");
  });

  it("README contract: unknown extra keys are rejected (callTool is strict) - also over MCP", async () => {
    const { fn } = installFetch(routeMarket(makeMarket()));
    const res: any = await client.callTool({ name: "get_ticker", arguments: { symbols: ["BTC"], exchanges: ["binance"], bogus: true } });
    expect(res.isError).toBe(true);
    expect(fn).not.toHaveBeenCalled();
  });

  it("BTC-EUR passes the SDK schema but is rejected by our normalizer -> typed JSON invalid_input", async () => {
    const res: any = await client.callTool({ name: "get_ticker", arguments: { symbols: ["BTC-EUR"] } });
    expect(res.isError).toBe(true);
    expect(JSON.parse(text(res)).error.type).toBe("invalid_input");
  });
});

describe("built dist/index.js over real stdio", () => {
  const entry = join(__dirname, "..", "dist", "index.js");

  it("answers initialize + tools/list with only JSON-RPC on stdout", async () => {
    expect(existsSync(entry), "run `npm run build` first").toBe(true);
    const child = spawn(process.execPath, [entry], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));

    const send = (msg: unknown) => child.stdin.write(JSON.stringify(msg) + "\n");
    const waitFor = async (pred: () => boolean, ms = 5000) => {
      const t0 = Date.now();
      while (!pred()) {
        if (Date.now() - t0 > ms) throw new Error(`timeout; stdout=${stdout} stderr=${stderr}`);
        await new Promise((r) => setTimeout(r, 20));
      }
    };
    try {
      send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "stdio-test", version: "0" } },
      });
      await waitFor(() => stdout.includes('"id":1'));
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      await waitFor(() => stdout.includes('"id":2'));
      // invalid call must not kill the process
      send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_orderbook", arguments: { symbol: "BTC;DROP", exchange: "binance" } } });
      await waitFor(() => stdout.includes('"id":3'));
      // garbage line must not kill the process either
      child.stdin.write("this is not json\n");
      send({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} });
      await waitFor(() => stdout.includes('"id":4'));
    } finally {
      child.kill("SIGTERM");
    }

    const lines = stdout.split("\n").filter((l) => l.length > 0);
    const msgs = lines.map((l) => {
      const parsed = JSON.parse(l); // throws if anything non-JSON hit stdout
      expect(parsed.jsonrpc).toBe("2.0");
      return parsed;
    });
    const init = msgs.find((x) => x.id === 1);
    expect(init.result.serverInfo).toMatchObject({ name: "atlas-market-mcp", version: "0.3.0" }); // Phase B: was 0.2.1
    const list = msgs.find((x) => x.id === 2);
    expect(list.result.tools.map((t: any) => t.name).sort()).toEqual(TOOL_NAMES);
    const bad = msgs.find((x) => x.id === 3);
    expect(bad.result?.isError).toBe(true);
    expect(bad.error).toBeUndefined();
    expect(JSON.parse(bad.result.content[0].text).error.type).toBe("invalid_input");
    expect(msgs.find((x) => x.id === 4).result.tools).toHaveLength(7);
    expect(stderr).toMatch(/running on stdio/);
  });
});
