/**
 * Configuration management for Vær MCP Server
 * Loads and validates environment variables
 */

export interface ServerConfig {
  // Proxy configuration
  metnoProxyBaseUrl: string;
  metnoTimeoutMs: number;
  metnoConnectTimeoutMs: number;

  // Frost API configuration
  frostClientId?: string;
  frostBaseUrl?: string;
  frostTimeoutMs: number;

  // Server configuration
  weatherMcpPort?: number;
  weatherMcpLogLevel: 'debug' | 'info' | 'warn' | 'error';
  /** HTTP bind address (VAER_HOST). Default 127.0.0.1 (local only). */
  httpHost: string;
  /**
   * Hostnames clients may use to reach the HTTP transport (VAER_ALLOWED_HOSTS,
   * comma-separated), for Host/Origin validation against DNS rebinding.
   * Needed when binding to all interfaces; localhost is always included.
   */
  httpAllowedHosts: string[];

  // Server metadata
  serverName: string;
  serverVersion: string;

  // Places database (Phase 7)
  placesDbPath: string;

  /** vaer-sky service (astronomy: Skyfield, Starplot). Sky tools are offered only when set. */
  skyServiceUrl?: string;
  skyTimeoutMs: number;
}

/**
 * Load and validate configuration from environment variables
 */
export function loadConfig(): ServerConfig {
  // Required: Proxy base URL
  const metnoProxyBaseUrl = process.env.METNO_PROXY_BASE_URL;
  if (!metnoProxyBaseUrl) {
    throw new Error(
      'METNO_PROXY_BASE_URL is required. Set it to http://localhost:8080 (dev) or http://metno-proxy:80 (docker)'
    );
  }

  // Validate proxy URL format
  try {
    new URL(metnoProxyBaseUrl);
  } catch {
    throw new Error(`Invalid METNO_PROXY_BASE_URL: ${metnoProxyBaseUrl}`);
  }

  // Optional: Timeouts
  const metnoTimeoutMs = parseInt(process.env.METNO_TIMEOUT_MS || '5000', 10);
  const metnoConnectTimeoutMs = parseInt(process.env.METNO_CONNECT_TIMEOUT_MS || '2000', 10);

  // Optional: Frost API configuration
  const frostClientId = process.env.FROST_CLIENT_ID;
  const frostBaseUrl = process.env.FROST_BASE_URL;
  const frostTimeoutMs = parseInt(process.env.FROST_TIMEOUT_MS || '10000', 10);

  // Optional: HTTP transport port
  const weatherMcpPort = process.env.VAER_PORT
    ? parseInt(process.env.VAER_PORT, 10)
    : undefined;

  // HTTP bind address and allowed hostnames (DNS rebinding protection)
  const httpHost = process.env.VAER_HOST || '127.0.0.1';
  const httpAllowedHosts = [
    'localhost',
    '127.0.0.1',
    '[::1]',
    ...(process.env.VAER_ALLOWED_HOSTS || '')
      .split(',')
      .map((h) => h.trim())
      .filter(Boolean),
  ];

  // Log level
  const weatherMcpLogLevel = (process.env.VAER_LOG_LEVEL || 'info') as ServerConfig['weatherMcpLogLevel'];
  if (!['debug', 'info', 'warn', 'error'].includes(weatherMcpLogLevel)) {
    throw new Error(`Invalid VAER_LOG_LEVEL: ${weatherMcpLogLevel}`);
  }

  // Authentication is not implemented yet. Refuse to start rather than
  // let an operator believe the HTTP transport is protected.
  const authMode = process.env.VAER_AUTH_MODE || 'none';
  if (authMode !== 'none') {
    throw new Error(
      `VAER_AUTH_MODE=${authMode} is not supported: VÆR has no authentication yet. ` +
        'Run the HTTP transport on a trusted network only (see VAER_HOST / VAER_ALLOWED_HOSTS).'
    );
  }

  // Places database path (Phase 7)
  const placesDbPath = process.env.PLACES_DB_PATH || './data/places.db';

  // Optional astronomy sidecar (sky tools disabled without it)
  const skyServiceUrl = process.env.SKY_SERVICE_URL || undefined;
  const skyTimeoutMs = parseInt(process.env.SKY_TIMEOUT_MS || '20000', 10);

  return {
    metnoProxyBaseUrl,
    metnoTimeoutMs,
    metnoConnectTimeoutMs,
    frostClientId,
    frostBaseUrl,
    frostTimeoutMs,
    weatherMcpPort,
    weatherMcpLogLevel,
    httpHost,
    httpAllowedHosts,
    serverName: 'vaer-metno',
    serverVersion: '0.1.0',
    placesDbPath,
    skyServiceUrl,
    skyTimeoutMs,
  };
}

// Singleton config instance
let configInstance: ServerConfig | null = null;

/**
 * Get the current configuration (loads on first call)
 */
export function getConfig(): ServerConfig {
  if (!configInstance) {
    configInstance = loadConfig();
  }
  return configInstance;
}
