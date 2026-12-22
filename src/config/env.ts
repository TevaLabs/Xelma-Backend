/**
 * Environment variable resolution helpers.
 *
 * Supports canonical names with backward-compatible aliases so hackathon /
 * Render templates (CONTRACT_ID, STELLAR_RPC_URL) and production SOROBAN_*
 * names both work. Canonical SOROBAN_* names always win when both are set.
 */

export interface EnvResolution {
  /** Trimmed value, or undefined when unset / blank. */
  value: string | undefined;
  /** Env var name that supplied the value, or null when unset. */
  source: string | null;
}

/**
 * Resolve an env var preferring `canonical`, then each alias in order.
 * Empty / whitespace-only values are treated as unset.
 */
export function resolveEnv(
  env: NodeJS.ProcessEnv,
  canonical: string,
  aliases: readonly string[] = [],
): EnvResolution {
  for (const name of [canonical, ...aliases]) {
    const raw = env[name];
    if (raw !== undefined && raw.trim().length > 0) {
      return { value: raw.trim(), source: name };
    }
  }
  return { value: undefined, source: null };
}

/** Canonical Soroban env names and accepted aliases (#404). */
export const SOROBAN_ENV_ALIASES = {
  contractId: {
    canonical: "SOROBAN_CONTRACT_ID",
    aliases: ["CONTRACT_ID"] as const,
  },
  rpcUrl: {
    canonical: "SOROBAN_RPC_URL",
    aliases: ["STELLAR_RPC_URL"] as const,
  },
} as const;

export interface ResolvedSorobanEnv {
  contractId: EnvResolution;
  rpcUrl: EnvResolution;
  network: string | undefined;
  adminSecret: string | undefined;
  oracleSecret: string | undefined;
}

/** Resolve Soroban-related env vars with alias support. */
export function resolveSorobanEnvVars(
  env: NodeJS.ProcessEnv = process.env,
): ResolvedSorobanEnv {
  return {
    contractId: resolveEnv(
      env,
      SOROBAN_ENV_ALIASES.contractId.canonical,
      SOROBAN_ENV_ALIASES.contractId.aliases,
    ),
    rpcUrl: resolveEnv(
      env,
      SOROBAN_ENV_ALIASES.rpcUrl.canonical,
      SOROBAN_ENV_ALIASES.rpcUrl.aliases,
    ),
    network: env.SOROBAN_NETWORK?.trim() || undefined,
    adminSecret: env.SOROBAN_ADMIN_SECRET?.trim() || undefined,
    oracleSecret: env.SOROBAN_ORACLE_SECRET?.trim() || undefined,
  };
}

function redactSecret(present: boolean): string {
  return present ? "[set]" : "[unset]";
}

function redactContractId(id: string | undefined): string {
  if (!id) return "[unset]";
  if (id.length <= 8) return "[set]";
  return `${id.slice(0, 4)}…${id.slice(-4)}`;
}

/**
 * Safe-to-log summary of resolved Soroban config.
 * Secrets are never included — only presence flags / redacted identifiers.
 */
export function formatResolvedSorobanConfigForLog(
  resolved: ResolvedSorobanEnv,
  defaults?: { rpcUrl?: string; network?: string },
): Record<string, unknown> {
  const rpcUrl =
    resolved.rpcUrl.value ??
    defaults?.rpcUrl ??
    "https://soroban-testnet.stellar.org";
  const network = resolved.network ?? defaults?.network ?? "testnet";

  return {
    contractId: redactContractId(resolved.contractId.value),
    contractIdSource: resolved.contractId.source,
    rpcUrl,
    rpcUrlSource: resolved.rpcUrl.source ?? "(default)",
    network,
    adminSecret: redactSecret(Boolean(resolved.adminSecret)),
    oracleSecret: redactSecret(Boolean(resolved.oracleSecret)),
  };
}

export const DEFAULT_JWT_EXPIRES = "24h";

const DURATION_RE = /^(\d+)(ms|s|m|h|d)$/i;
const INTEGER_SECONDS_RE = /^\d+$/;

export interface JwtExpiresResolution {
  /** Validated duration string (e.g. "15m", "1h", "7d") or positive seconds string. */
  value: string;
  /** Parsed duration in seconds. */
  seconds: number;
  /** Whether the default fallback was used. */
  fromDefault: boolean;
}

/**
 * Validate and parse `JWT_EXPIRES`.
 * Accepts positive integer seconds or duration strings (`ms`, `s`, `m`, `h`, `d`).
 * Rejects empty/blank, zero, negative, or malformed values.
 */
export function parseJwtExpires(raw: string): JwtExpiresResolution {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Invalid JWT_EXPIRES: value must not be empty");
  }

  if (INTEGER_SECONDS_RE.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isSafeInteger(seconds) || seconds <= 0) {
      throw new Error(`Invalid JWT_EXPIRES "${raw}": must be a positive integer`);
    }
    return { value: String(seconds), seconds, fromDefault: false };
  }

  const match = DURATION_RE.exec(trimmed);
  if (!match) {
    throw new Error(
      `Invalid JWT_EXPIRES "${raw}": expected positive seconds or duration (ms, s, m, h, d)`,
    );
  }

  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error(`Invalid JWT_EXPIRES "${raw}": duration must be greater than 0`);
  }

  const multiplier: Record<string, number> = {
    ms: 0.001,
    s: 1,
    m: 60,
    h: 3600,
    d: 86400,
  };
  const seconds = amount * multiplier[unit];

  return {
    value: `${amount}${unit}`,
    seconds,
    fromDefault: false,
  };
}

/** Resolve and validate `JWT_EXPIRES` from env, falling back to `DEFAULT_JWT_EXPIRES`. */
export function resolveJwtExpires(
  env: NodeJS.ProcessEnv = process.env,
): JwtExpiresResolution {
  const raw = env.JWT_EXPIRES;
  if (raw === undefined) {
    const fallback = parseJwtExpires(DEFAULT_JWT_EXPIRES);
    return { ...fallback, fromDefault: true };
  }
  return parseJwtExpires(raw);
}
