import logger from './logger';

export type CorsOriginConfig = string | string[] | boolean;

export function parseOriginList(raw: string | undefined | null): string[] {
  if (!raw) {
    return [];
  }
  return raw
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}

export function getCorsOrigins(): CorsOriginConfig {
  const clientUrl = process.env.CLIENT_URL;
  const isProduction = process.env.NODE_ENV === 'production';
  const additional = parseOriginList(process.env.ALLOWED_ORIGINS);

  if (!clientUrl) {
    if (isProduction) {
      throw new Error(
        'CLIENT_URL environment variable is required in production. ' +
          'CORS cannot use a wildcard origin (*) with credentials enabled.',
      );
    }
    logger.warn(
      'CLIENT_URL not set; allowing all origins for development. ' +
        'Set CLIENT_URL to restrict origins.',
    );
    return true;
  }

  if (additional.length > 0) {
    return [clientUrl, ...additional];
  }

  return clientUrl;
}

export const getHttpCorsOrigins = getCorsOrigins;

/** HTTP methods Socket.IO accepts cross-origin during the handshake. */
export const SOCKET_CORS_METHODS: readonly string[] = ['GET', 'POST'];

/** Socket.IO always allows credentials, so the origin must never be `*`. */
export const SOCKET_CORS_CREDENTIALS = true;

export interface SocketCorsOptions {
  origin: CorsOriginConfig;
  methods: string[];
  credentials: boolean;
}

/**
 * Socket.IO CORS options — the exact value handed to `new SocketIOServer(...)`.
 *
 * Socket.IO deliberately shares the HTTP origin allowlist (`getCorsOrigins`),
 * so this only layers on the transport-specific `methods`/`credentials`.
 * Keeping the object in a single place lets the admin CORS diagnostics endpoint
 * (Issue #1040) report the real Socket.IO snapshot, not just the HTTP one.
 */
export function getSocketCorsOptions(): SocketCorsOptions {
  return {
    origin: getCorsOrigins(),
    methods: [...SOCKET_CORS_METHODS],
    credentials: SOCKET_CORS_CREDENTIALS,
  };
}
