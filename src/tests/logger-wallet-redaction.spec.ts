/**
 * Tests for optional wallet-address log redaction (Issue #1042).
 *
 * `LOG_REDACT_WALLETS` is off by default so existing output is unchanged;
 * when set to "true" every Stellar wallet address in a log record is
 * truncated to a `prefix…suffix` form.
 */
import { describe, it, expect, afterEach } from '@jest/globals';
import winston from 'winston';
import logger, {
  redactWalletAddresses,
  redactWalletFields,
  isWalletRedactionEnabled,
} from '../utils/logger';

const WALLET = 'GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVW';
const MASKED = `${WALLET.slice(0, 4)}…${WALLET.slice(-4)}`;

const ENV_KEY = 'LOG_REDACT_WALLETS';
const original = process.env[ENV_KEY];

afterEach(() => {
  if (original === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = original;
});

describe('isWalletRedactionEnabled (#1042)', () => {
  it('is off unless LOG_REDACT_WALLETS is exactly "true"', () => {
    delete process.env[ENV_KEY];
    expect(isWalletRedactionEnabled()).toBe(false);

    process.env[ENV_KEY] = 'false';
    expect(isWalletRedactionEnabled()).toBe(false);

    process.env[ENV_KEY] = 'true';
    expect(isWalletRedactionEnabled()).toBe(true);
  });
});

describe('redactWalletAddresses (#1042)', () => {
  it('truncates a single wallet address', () => {
    expect(redactWalletAddresses(WALLET)).toBe(MASKED);
  });

  it('truncates every wallet address in a string', () => {
    expect(redactWalletAddresses(`from ${WALLET} to ${WALLET}`)).toBe(
      `from ${MASKED} to ${MASKED}`,
    );
  });

  it('leaves non-address text untouched', () => {
    expect(redactWalletAddresses('nothing sensitive here')).toBe(
      'nothing sensitive here',
    );
    // Too short to be a Stellar account id.
    expect(redactWalletAddresses('GABC')).toBe('GABC');
    // A longer alphanumeric run has no word boundary, so it is not matched.
    const longer = `${WALLET}A`;
    expect(redactWalletAddresses(longer)).toBe(longer);
  });
});

describe('redactWalletFields (#1042)', () => {
  it('is a no-op when redaction is disabled', () => {
    delete process.env[ENV_KEY];
    const info = {
      level: 'info',
      message: `wallet ${WALLET} connected`,
      walletAddress: WALLET,
    };
    const out = redactWalletFields(info);
    expect(out.message).toBe(`wallet ${WALLET} connected`);
    expect(out.walletAddress).toBe(WALLET);
  });

  it('truncates the message and nested metadata when enabled', () => {
    process.env[ENV_KEY] = 'true';
    const info: Record<string, any> = {
      level: 'info',
      message: `wallet ${WALLET} connected`,
      walletAddress: WALLET,
      actor: { walletAddress: WALLET, id: 'u1' },
      wallets: [WALLET],
    };
    const out = redactWalletFields(info);
    expect(out.message).toBe(`wallet ${MASKED} connected`);
    expect(out.walletAddress).toBe(MASKED);
    expect(out.actor).toEqual({ walletAddress: MASKED, id: 'u1' });
    expect(out.wallets).toEqual([MASKED]);
    expect(out.level).toBe('info');
  });
});

describe('logger format wiring (#1042)', () => {
  class CaptureTransport extends winston.Transport {
    public messages: string[] = [];
    log(info: Record<string, any>, callback: () => void): void {
      this.messages.push(info.message);
      callback();
    }
  }

  it('redacts wallet addresses in records emitted by the shared logger', async () => {
    process.env[ENV_KEY] = 'true';
    const capture = new CaptureTransport();
    logger.add(capture);
    try {
      logger.info(`wallet ${WALLET} connected`);
      await new Promise(resolve => setImmediate(resolve));
    } finally {
      logger.remove(capture);
    }

    expect(capture.messages).toContain(`wallet ${MASKED} connected`);
    expect(capture.messages.join('\n')).not.toContain(WALLET);
  });
});
