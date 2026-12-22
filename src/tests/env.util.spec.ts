import { describe, it, expect } from '@jest/globals';
import { EnvValidationError, parseIntEnv } from '../utils/env.util';

describe('parseIntEnv', () => {
  it('parses a valid positive integer', () => {
    expect(parseIntEnv('TEST_INT', 10, { env: { TEST_INT: '42' } })).toBe(42);
  });

  it('parses a valid value at both range boundaries', () => {
    expect(parseIntEnv('TEST_INT', 5, { min: 1, max: 10, env: { TEST_INT: '1' } })).toBe(1);
    expect(parseIntEnv('TEST_INT', 5, { min: 1, max: 10, env: { TEST_INT: '10' } })).toBe(10);
  });

  it('returns the default when the variable is unset', () => {
    expect(parseIntEnv('TEST_INT', 25, { env: {} })).toBe(25);
  });

  it('returns the default when the variable is empty or whitespace', () => {
    expect(parseIntEnv('TEST_INT', 25, { env: { TEST_INT: '' } })).toBe(25);
    expect(parseIntEnv('TEST_INT', 25, { env: { TEST_INT: '   ' } })).toBe(25);
  });

  it('trims surrounding whitespace before parsing', () => {
    expect(parseIntEnv('TEST_INT', 0, { env: { TEST_INT: ' 7 ' } })).toBe(7);
  });

  it('rejects non-numeric input and names the variable', () => {
    expect(() => parseIntEnv('TEST_INT', 1, { env: { TEST_INT: 'abc' } })).toThrow(
      EnvValidationError,
    );
    expect(() => parseIntEnv('TEST_INT', 1, { env: { TEST_INT: 'abc' } })).toThrow(
      /TEST_INT/,
    );
  });

  it.each(['NaN', '12abc', '1.5', '1e3', '0x10', '--2', '+'])(
    'rejects malformed integer input %p',
    (raw) => {
      expect(() => parseIntEnv('TEST_INT', 1, { env: { TEST_INT: raw } })).toThrow(
        /TEST_INT/,
      );
    },
  );

  it('rejects a negative value when the minimum is zero', () => {
    expect(() =>
      parseIntEnv('TEST_INT', 1, { min: 0, env: { TEST_INT: '-1' } }),
    ).toThrow(/TEST_INT must be >= 0/);
  });

  it('rejects a value below the configured minimum', () => {
    expect(() =>
      parseIntEnv('TEST_INT', 10, { min: 5, max: 20, env: { TEST_INT: '4' } }),
    ).toThrow(/TEST_INT must be between 5 and 20/);
  });

  it('rejects a value above the configured maximum', () => {
    expect(() =>
      parseIntEnv('TEST_INT', 10, { min: 5, max: 20, env: { TEST_INT: '21' } }),
    ).toThrow(/TEST_INT must be between 5 and 20/);
  });

  it('rejects values outside the safe integer range', () => {
    expect(() =>
      parseIntEnv('TEST_INT', 1, { env: { TEST_INT: '9007199254740993' } }),
    ).toThrow(/TEST_INT/);
  });

  it('keeps the default when the default itself is valid', () => {
    expect(parseIntEnv('TEST_INT', 3, { min: 1, max: 5, env: {} })).toBe(3);
  });

  it('rejects a default outside the configured range', () => {
    expect(() => parseIntEnv('TEST_INT', 0, { min: 1, env: {} })).toThrow(
      /TEST_INT/,
    );
  });

  it('reads from process.env when no env source is supplied', () => {
    const original = process.env.TEST_INT_FROM_PROCESS;
    process.env.TEST_INT_FROM_PROCESS = '11';
    try {
      expect(parseIntEnv('TEST_INT_FROM_PROCESS', 1)).toBe(11);
    } finally {
      if (original === undefined) delete process.env.TEST_INT_FROM_PROCESS;
      else process.env.TEST_INT_FROM_PROCESS = original;
    }
  });

  it('includes actionable guidance in the error message', () => {
    try {
      parseIntEnv('RETENTION_BATCH_SIZE', 1000, {
        min: 1,
        max: 1_000_000,
        env: { RETENTION_BATCH_SIZE: 'nope' },
      });
      throw new Error('expected parseIntEnv to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(EnvValidationError);
      expect((error as EnvValidationError).variableName).toBe('RETENTION_BATCH_SIZE');
      expect((error as Error).message).toContain('RETENTION_BATCH_SIZE');
      expect((error as Error).message).toContain('environment or .env');
    }
  });
});
