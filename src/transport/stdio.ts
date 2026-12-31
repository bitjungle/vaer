/**
 * Stdio transport
 * Serves MCP 2026-07-28 and 2025-era clients over stdin/stdout; the opening
 * exchange decides the connection's protocol era.
 */

import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { logger } from '../domain/logger.js';
import type { ServerConfig } from '../config/env.js';
import { createMcpServer, createServerDependencies } from '../server.js';

/**
 * Start the MCP server with stdio transport. Returns a function that closes it.
 */
export async function startStdioServer(config: ServerConfig): Promise<() => Promise<void>> {
  logger.info('Initializing MCP server with stdio transport');

  const deps = createServerDependencies(config);
  const handle = serveStdio(() => createMcpServer(config, deps));

  logger.info('MCP server connected via stdio transport');

  return async () => {
    await handle.close();
  };
}
