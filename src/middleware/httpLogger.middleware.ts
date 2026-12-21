import { Request, Response, NextFunction } from 'express';
import logger from '../utils/logger';

export const REDACTED = '[REDACTED]';

/**
 * Header names whose values are credentials. Matching is case-insensitive
 * (Node lower-cases incoming header names, but callers may not).
 */
const SENSITIVE_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-auth-token',
  'x-csrf-token',
]);

/**
 * Copy of `headers` that is safe to log: values of credential headers are
 * replaced with `[REDACTED]`, every other header is kept as is. The input is
 * never modified, so request handling still sees the real values.
 */
export function redactHeaders(
  headers: Record<string, unknown> | undefined | null,
): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    safe[name] = SENSITIVE_HEADERS.has(name.toLowerCase()) ? REDACTED : value;
  }
  return safe;
}

/**
 * Structured HTTP request logging middleware.
 *
 * Logs a single `http request` entry on every response with consistent fields:
 *
 *   method, path, status, durationMs, requestId
 *
 * The log line is emitted on the response `finish` event so durationMs
 * reflects the full request lifecycle.
 *
 * Request headers are not logged by default. Set `LOG_HTTP_HEADERS=true` to add
 * a `headers` field; credential headers (Authorization, Cookie, API keys) are
 * always redacted by {@link redactHeaders}.
 */
export function httpLoggerMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const startMs = Date.now();
  const path = req.originalUrl.split('?')[0];

  res.on('finish', () => {
    logger.info('http request', {
      requestId: req.requestId,
      method: req.method,
      path,
      status: res.statusCode,
      durationMs: Date.now() - startMs,
      ...(process.env.LOG_HTTP_HEADERS === 'true'
        ? { headers: redactHeaders(req.headers as Record<string, unknown>) }
        : {}),
    });
  });

  next();
}
