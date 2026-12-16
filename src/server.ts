import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { callTool, inputJsonSchema, tools } from "./tools.js";

export const SERVER_NAME = "atlas-market-mcp";
export const SERVER_VERSION = "0.3.0";

/**
 * Build the MCP server with every market-data tool registered.
 *
 * The low-level Server is used on purpose: all argument validation goes
 * through callTool, so clients get the same strict checks (unknown keys
 * rejected) and the same typed JSON error payloads as every other failure,
 * instead of the SDK's built-in plain-text validation errors.
 */
export function createServer(): Server {
  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      capabilities: { tools: {} },
      instructions:
        "Keyless, read-only crypto perp market data from Binance USDS-M futures, Bybit linear and Hyperliquid. get_recent_liquidations listens to public WebSocket feeds for a few seconds and reports only what it observed live (Binance and Bybit; not historical). get_orderbook returns one REST snapshot with integrity, freshness and coverage metadata, and optional snapshot analytics (microprice, liquidity bands, hypothetical execution-cost estimates); these describe resting liquidity, not executed order flow, and are not trading signals. Symbols accept any common form (BTC, BTCUSDT, BTC-USDT). Multi-exchange tools return partial results with a per-exchange error when one venue fails (e.g. geo-blocks). Public data only, not financial advice.",
    },
  );

  const listed = tools.map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: inputJsonSchema(tool) as { type: "object"; [key: string]: unknown },
    annotations: { readOnlyHint: true, openWorldHint: true, idempotentHint: true },
  }));

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listed }));

  // callTool never throws: validation and upstream failures become isError results.
  server.setRequestHandler(CallToolRequestSchema, async (request) =>
    callTool(request.params.name, request.params.arguments ?? {}),
  );

  return server;
}
