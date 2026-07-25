#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { createServer } from "./server.js";

async function main(): Promise<void> {
  const server = createServer();
  await server.connect(new StdioServerTransport());
}

main().catch((error) => {
  // stdout carries the protocol, so diagnostics must go to stderr.
  console.error("paperless-tax-mcp failed to start:", error);
  process.exit(1);
});
