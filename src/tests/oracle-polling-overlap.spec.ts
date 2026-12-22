/**
 * Polling overlap guard (Issue #1216).
 *
 * A slow upstream must never let a second `fetchPrice` start while the first
 * one is still pending. These tests drive the real `startPolling` timer loop
 * with fake timers and a deferred HTTP response.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import axios from 'axios';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

jest.mock('../config', () => {
  const actualConfig = jest.requireActual('../config') as any;
  return {
    __esModule: true,
    default: {
      ...actualConfig.default,
      oracle: {
        ...actualConfig.default.oracle,
        pollingIntervalMs: 1_000,
        requestTimeoutMs: 60_000,
        maxRetries: 1,
        stalenessThresholdMs: 60_000,
      },
    },
  };
});

const mockLogger = {
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
};
jest.mock('../utils/logger', () => ({
  __esModule: true,
  default: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

import logger from '../utils/logger';
import priceOracle from '../services/oracle';

const loggerMock = logger as unknown as typeof mockLogger;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const successResponse = { data: { stellar: { usd: '0.12340000' } } };

describe('PriceOracle polling overlap guard (#1216)', () => {
  const oracle = priceOracle as any;
  const originalChain = [...oracle.providerChain];

  beforeEach(() => {
    jest.useFakeTimers();
    loggerMock.debug.mockClear();
    loggerMock.info.mockClear();
    loggerMock.warn.mockClear();
    loggerMock.error.mockClear();
    mockedAxios.get.mockReset();
    mockedAxios.get.mockResolvedValue(successResponse as any);

    oracle.price = null;
    oracle.lastUpdatedAt = null;
    oracle.lastProvider = null;
    oracle.activeSource = null;
    oracle._running = false;
    oracle.fetchInFlight = null;
    oracle.pollingInterval = null;
    // One provider keeps "one upstream request per fetch" easy to assert.
    oracle.providerChain = [originalChain[0]];
    oracle.providerChain[0].breaker.reset();
  });

  afterEach(() => {
    oracle.stopPolling();
    oracle.fetchInFlight = null;
    oracle.providerChain = [...originalChain];
    jest.useRealTimers();
  });

  it('does not start a second fetch while the first is still pending', async () => {
    const pending = deferred<typeof successResponse>();
    mockedAxios.get.mockReturnValueOnce(pending.promise as any);

    priceOracle.startPolling();
    expect(mockedAxios.get).toHaveBeenCalledTimes(1);

    // Five polling ticks elapse while the first request is still pending.
    await jest.advanceTimersByTimeAsync(5_000);

    expect(mockedAxios.get).toHaveBeenCalledTimes(1);
    expect(loggerMock.debug).toHaveBeenCalledWith(
      'Price Oracle poll skipped: a price fetch is already in progress',
      expect.objectContaining({ pollingIntervalMs: 1_000 }),
    );

    pending.resolve(successResponse);
    await jest.advanceTimersByTimeAsync(0);
    expect(priceOracle.getPriceString()).toBe('0.12340000');

    // The next tick after the pending fetch settled starts a new request.
    await jest.advanceTimersByTimeAsync(1_000);
    expect(mockedAxios.get).toHaveBeenCalledTimes(2);
  });

  it('clears the in-flight guard after a failed fetch so polling resumes', async () => {
    const failing = deferred<never>();
    mockedAxios.get.mockReturnValueOnce(failing.promise as any);

    priceOracle.startPolling();
    await jest.advanceTimersByTimeAsync(2_000);
    expect(mockedAxios.get).toHaveBeenCalledTimes(1);

    failing.reject(new Error('upstream exploded'));
    await jest.advanceTimersByTimeAsync(0);

    mockedAxios.get.mockResolvedValueOnce(successResponse as any);
    await jest.advanceTimersByTimeAsync(1_000);

    expect(mockedAxios.get).toHaveBeenCalledTimes(2);
    expect(priceOracle.getPriceString()).toBe('0.12340000');
  });

  it('never runs two fetches concurrently across many ticks', async () => {
    const pending = deferred<typeof successResponse>();
    mockedAxios.get.mockReturnValueOnce(pending.promise as any);

    priceOracle.startPolling();
    await jest.advanceTimersByTimeAsync(9_000);
    expect(mockedAxios.get).toHaveBeenCalledTimes(1);
    expect(loggerMock.debug).toHaveBeenCalledTimes(9);

    pending.resolve(successResponse);
    await jest.advanceTimersByTimeAsync(0);
    expect(oracle.fetchInFlight).toBeNull();
  });
});
