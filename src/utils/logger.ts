import winston from 'winston';

// Augment winston.Logger type to include our custom method
declare global {
  namespace Express {
    interface Logger {
      withRequestId(requestId?: string): winston.Logger;
    }
  }
}

/**
 * Stellar Ed25519 public keys (StrKey `G...`) — the wallet addresses this
 * service handles. Anchored on word boundaries so a 56-char account id
 * embedded in a longer token is left untouched.
 */
const STELLAR_WALLET_RE = /\bG[A-Z2-7]{55}\b/g;

/** printf-style splat args live under a symbol key, not a string key. */
const SPLAT = Symbol.for('splat');

/**
 * Whether wallet-address redaction is enabled. Off by default so existing log
 * output is unchanged unless an operator opts in with `LOG_REDACT_WALLETS=true`.
 */
export function isWalletRedactionEnabled(): boolean {
  return process.env.LOG_REDACT_WALLETS === 'true';
}

/**
 * Truncate every Stellar wallet address (PII) in `text` to a `prefix…suffix`
 * form, keeping just enough to correlate log lines without persisting the full
 * account id (Issue #1042).
 */
export function redactWalletAddresses(text: string): string {
  return text.replace(
    STELLAR_WALLET_RE,
    (address) => `${address.slice(0, 4)}…${address.slice(-4)}`,
  );
}

/**
 * Recursively truncate wallet addresses inside a logged value. Plain objects
 * and arrays are rebuilt (without mutating the input); every other value
 * (Error instances, Dates, primitives, ...) is returned unchanged so their
 * formatting is preserved.
 */
function redactValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return redactWalletAddresses(value);
  }
  if (Array.isArray(value)) {
    return value.map(redactValue);
  }
  if (value !== null && typeof value === 'object' && value.constructor === Object) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = redactValue(entry);
    }
    return out;
  }
  return value;
}

/**
 * Truncate wallet addresses in a winston log record in place: the `message`
 * string, every string-valued metadata field, and printf-style splat args.
 * Returns the same record so it can be used directly as a winston `format`.
 * A no-op unless {@link isWalletRedactionEnabled} is true.
 */
export function redactWalletFields(
  info: Record<string, any>,
): Record<string, any> {
  if (!isWalletRedactionEnabled()) {
    return info;
  }

  if (typeof info.message === 'string') {
    info.message = redactWalletAddresses(info.message);
  }

  for (const [key, value] of Object.entries(info)) {
    if (key === 'message' || key === 'level') continue;
    info[key] = redactValue(value);
  }

  const splat = (info as Record<PropertyKey, unknown>)[SPLAT];
  if (Array.isArray(splat)) {
    (info as Record<PropertyKey, unknown>)[SPLAT] = splat.map(redactValue);
  }

  return info;
}

const redactWallets = winston.format((info) => {
  redactWalletFields(info as Record<string, any>);
  return info;
});

const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: winston.format.combine(
    redactWallets(),
    winston.format.timestamp(),
    winston.format.errors({ stack: true }),
    winston.format.json()
  ),
  transports: [
    new winston.transports.Console({
      format: winston.format.combine(
        winston.format.colorize(),
        winston.format.simple()
      )
    })
  ]
});

/**
 * Create a child logger with request ID context.
 * Adds requestId to all log entries for that context.
 */
(logger as any).withRequestId = function (requestId?: string): winston.Logger {
  if (!requestId) return this;
  
  return this.child({ requestId });
};

export default logger;
