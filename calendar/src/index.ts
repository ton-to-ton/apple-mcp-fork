#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "./server.js";
import { parsePolicy } from "./policy.js";

export { createServer, createCalendarServer } from "./server.js";
export { parsePolicy } from "./policy.js";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    console.log("Apple Calendar MCP\nDefault: read-only\nOptions: --read-only | --allow-writes [--confirm-destructive]\nRead-only and allow-writes conflict. Destructive confirmation is an intent flag, not human authorization.");
    return;
  }
  const policy = parsePolicy(args);
  const server = createServer(policy);
  await server.connect(new StdioServerTransport());
  console.error(`Apple Calendar MCP running on stdio (${policy.allowWrites ? "writes enabled" : "read-only"}).`);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Calendar server startup failed.");
    process.exitCode = 1;
  });
}
