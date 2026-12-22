/**
 * Shared, validated parsing of integer environment variables.
 *
 * Direct `parseInt(process.env.X || "default", 10)` calls accept garbage
 * (`"abc"` -> NaN, `"12abc"` -> 12) and can put unusable values into runtime
 * configuration. Everything numeric that comes from the environment should go
 * through `parseIntEnv` so an invalid value fails loudly with the variable
 * name instead of silently corrupting behaviour.
 */

export interface ParseIntEnvOptions {
  /** Inclusive lower bound. */
  min?: number;
  /** Inclusive upper bound. */
  max?: number;
  /** Environment source; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
}

export class EnvValidationError extends Error {
  constructor(
    public readonly variableName: string,
    message: string,
  ) {
    super(message);
    this.name = "EnvValidationError";
  }
}

const INTEGER_PATTERN = /^[+-]?\d+$/;

function expectedRange(min?: number, max?: number): string {
  if (min !== undefined && max !== undefined) return `between ${min} and ${max}`;
  if (min !== undefined) return `>= ${min}`;
  if (max !== undefined) return `<= ${max}`;
  return "any integer";
}

function assertInRange(
  name: string,
  value: number,
  min: number | undefined,
  max: number | undefined,
  source: string,
): void {
  if (min !== undefined && value < min) {
    throw new EnvValidationError(
      name,
      `${name} must be ${expectedRange(min, max)}, got "${source}". ` +
        `Fix ${name} in your environment or .env file.`,
    );
  }
  if (max !== undefined && value > max) {
    throw new EnvValidationError(
      name,
      `${name} must be ${expectedRange(min, max)}, got "${source}". ` +
        `Fix ${name} in your environment or .env file.`,
    );
  }
}

/**
 * Parse an integer environment variable.
 *
 * - Unset or blank values return `defaultValue` (existing defaults are kept).
 * - Non-integer input (NaN, `"abc"`, `"1.5"`, `"12abc"`) throws.
 * - Values outside `[min, max]` (including negatives when `min >= 0`) throw.
 *
 * Every error names the variable and explains how to fix it.
 */
export function parseIntEnv(
  name: string,
  defaultValue: number,
  options: ParseIntEnvOptions = {},
): number {
  const { min, max, env = process.env } = options;

  if (!Number.isSafeInteger(defaultValue)) {
    throw new EnvValidationError(
      name,
      `Default value for ${name} must be a safe integer, got "${defaultValue}".`,
    );
  }
  if (min !== undefined && max !== undefined && min > max) {
    throw new EnvValidationError(
      name,
      `Invalid configuration for ${name}: min (${min}) is greater than max (${max}).`,
    );
  }
  assertInRange(name, defaultValue, min, max, String(defaultValue));

  const raw = env[name];
  if (raw === undefined || raw.trim().length === 0) {
    return defaultValue;
  }

  const trimmed = raw.trim();
  if (!INTEGER_PATTERN.test(trimmed)) {
    throw new EnvValidationError(
      name,
      `${name} must be an integer ${expectedRange(min, max)}, got "${trimmed}". ` +
        `Fix ${name} in your environment or .env file.`,
    );
  }

  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) {
    throw new EnvValidationError(
      name,
      `${name} must be an integer ${expectedRange(min, max)}, got "${trimmed}". ` +
        `Fix ${name} in your environment or .env file.`,
    );
  }

  assertInRange(name, parsed, min, max, trimmed);
  return parsed;
}
