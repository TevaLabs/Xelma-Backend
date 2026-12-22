import logger from './logger';

/**
 * An `ALLOWED_ORIGINS` wildcard entry such as `https://*.example.com`,
 * compiled to an anchored expression. Both the `cors` middleware and
 * Socket.IO accept `RegExp` origins, and `pattern` keeps the configured text
 * for diagnostics.
 */
export class WildcardOrigin extends RegExp {
  readonly pattern: string;

  constructor(pattern: string, source: string) {
    super(source);
    this.pattern = pattern;
    Object.setPrototypeOf(this, WildcardOrigin.prototype);
  }
}

export type CorsOriginEntry = string | WildcardOrigin;

export type CorsOriginConfig = string | CorsOriginEntry[] | boolean;

/** One DNS label: 1 to 63 letters, digits, or hyphens, not starting or ending with a hyphen. */
const DNS_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const dnsLabel = new RegExp(`^${DNS_LABEL}$`);
const wildcardEntry = /^(https?):\/\/\*\.([^/:*]+)(?::(\d{1,5}))?$/;

export function parseOriginList(raw: string | undefined | null): string[] {
  if (!raw) {
    return [];
  }
  return raw
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}

/**
 * Compiles a wildcard origin such as `https://*.example.com` or
 * `http://*.preview.example.com:8080`.
 *
 * The wildcard must be the whole leftmost label and matches exactly one DNS
 * label, like a TLS wildcard certificate: `https://*.example.com` allows
 * `https://app.example.com` but not `https://example.com`,
 * `https://a.b.example.com`, another scheme, or another port. The fixed part
 * needs at least two labels, so `*.com` style entries are refused. Anything
 * else containing `*` throws instead of being silently widened or ignored.
 */
export function parseWildcardOrigin(entry: string): WildcardOrigin {
  const match = wildcardEntry.exec(entry.toLowerCase());
  const invalid = () =>
    new Error(
      `Invalid CORS wildcard origin "${entry}". Use the form https://*.example.com, ` +
        'with the wildcard as the whole leftmost label and no path.',
    );
  if (!match) throw invalid();

  const [, scheme, suffix, port] = match;
  const labels = suffix.split('.');
  if (labels.length < 2 || !labels.every((label) => dnsLabel.test(label))) {
    throw invalid();
  }
  if (port !== undefined) {
    const value = Number(port);
    if (!Number.isInteger(value) || value < 1 || value > 65535 || port !== String(value)) {
      throw invalid();
    }
  }

  const escapedSuffix = labels.join('\\.');
  const portPart = port === undefined ? '' : `:${port}`;
  return new WildcardOrigin(
    entry,
    `^${scheme}:\\/\\/${DNS_LABEL}\\.${escapedSuffix}${portPart}$`,
  );
}

/** Keeps exact origins as strings and compiles entries containing `*`. */
export function resolveOriginEntries(entries: string[]): CorsOriginEntry[] {
  return entries.map((entry) => (entry.includes('*') ? parseWildcardOrigin(entry) : entry));
}

/** Applies a resolved CORS configuration to one request origin. */
export function isOriginAllowed(origin: string, config: CorsOriginConfig): boolean {
  if (config === true) return true;
  if (config === false) return false;
  const entries = Array.isArray(config) ? config : [config];
  return entries.some((entry) =>
    typeof entry === 'string' ? entry === origin : entry.test(origin),
  );
}

export function getCorsOrigins(): CorsOriginConfig {
  const clientUrl = process.env.CLIENT_URL;
  const isProduction = process.env.NODE_ENV === 'production';
  const additional = resolveOriginEntries(parseOriginList(process.env.ALLOWED_ORIGINS));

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
