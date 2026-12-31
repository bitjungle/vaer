/**
 * HTTP transport (Streamable HTTP)
 *
 * Serves MCP 2026-07-28 (stateless) and 2025-era clients from one endpoint,
 * with a fresh McpServer per request as the SDK recommends.
 * createMcpExpressApp validates the Host and Origin headers against
 * DNS rebinding attacks (required by the spec).
 */

import { createMcpExpressApp } from '@modelcontextprotocol/express';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { logger } from '../domain/logger.js';
import { metrics } from '../domain/metrics.js';
import type { ServerConfig } from '../config/env.js';
import { createMcpServer, createServerDependencies } from '../server.js';

/**
 * Start the MCP server with HTTP transport
 */
export async function startHttpServer(config: ServerConfig): Promise<void> {
  const port = config.weatherMcpPort;
  if (!port) {
    throw new Error('VAER_PORT must be set for HTTP transport');
  }

  const { httpHost: host, httpAllowedHosts: allowedHosts } = config;
  logger.info('Initializing MCP server with HTTP transport', { host, port, allowedHosts });

  // Shared dependencies once; a new server per request from the factory
  const deps = createServerDependencies(config);
  const mcpHandler = toNodeHandler(createMcpHandler(() => createMcpServer(config, deps)));

  // Host and Origin validation for the given hostnames (port-agnostic)
  const app = createMcpExpressApp({ host, allowedHosts, allowedOrigins: allowedHosts });

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', transport: 'http' });
  });

  // Prometheus metrics
  app.get('/metrics', (_req, res) => {
    res.setHeader('Content-Type', 'text/plain; version=0.0.4');
    res.send(metrics.exportPrometheus());
  });

  // MCP endpoint: POST for requests; GET/DELETE answered by the SDK (405)
  app.all('/mcp', (req, res) => {
    void mcpHandler(req, res, req.body);
  });

  app
    .listen(port, host, () => {
      logger.info('MCP server listening on HTTP transport', {
        endpoint: `http://${host}:${port}/mcp`,
        health: `http://${host}:${port}/health`,
        metrics: `http://${host}:${port}/metrics`,
      });
    })
    .on('error', (error) => {
      logger.error('HTTP server error', { error });
      process.exit(1);
    });
}
