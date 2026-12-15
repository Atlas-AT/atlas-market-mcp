#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { closeAllLiquidationFeeds } from "./liquidations/index.js";
import { createServer, SERVER_NAME, SERVER_VERSION } from "./server.js";

// stdout carries the MCP protocol: all diagnostics go to stderr.
async function main(): Promise<void> {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`${SERVER_NAME} v${SERVER_VERSION} running on stdio`);

  // A liquidation window in flight must not outlive the client.
  process.stdin.on("end", closeAllLiquidationFeeds);
  process.stdin.on("close", closeAllLiquidationFeeds);

  const shutdown = (): void => {
    closeAllLiquidationFeeds();
    void server.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(`${SERVER_NAME} failed to start:`, err);
  process.exit(1);
});
