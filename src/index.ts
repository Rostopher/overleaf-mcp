#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { close as closeActiveProject } from "./session/activeProject.js";
import { maybeRunCli } from "./auth/cli.js";
import { runCli } from "./cli.js";
import { createServer } from "./server.js";
import { logger } from "./util/logger.js";

async function main(): Promise<void> {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.info("overleaf-cli listening on stdio");

  const shutdown = async (sig: string) => {
    logger.info(`received ${sig}, shutting down`);
    closeActiveProject();
    await server.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

maybeRunCli(process.argv)
  .then(async (handled) => {
    if (handled) return;
    // CLI mode: any argv[2] that isn't an auth subcommand and isn't a known
    // MCP-server flag drops into the subcommand dispatcher. Bare
    // `overleaf-mcp` (no args) still boots the stdio MCP server.
    const sub = process.argv[2];
    const mcpFlags = new Set(["--stdio", "serve", "server", "mcp"]);
    if (sub !== undefined && !mcpFlags.has(sub)) {
      const code = await runCli(process.argv);
      process.exit(code);
    }
    await main();
  })
  .catch((err: unknown) => {
    logger.error("fatal startup error", err instanceof Error ? err.stack ?? err.message : err);
    process.exit(1);
  });
