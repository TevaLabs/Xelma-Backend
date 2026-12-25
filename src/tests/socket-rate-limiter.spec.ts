import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import {
  SocketRateLimiter,
  CONNECTION_RATE_LIMITED,
  connectRateLimiter,
  getSocketClientIp,
  initializeSocket,
  closeWebSocket,
  type SocketRateLimiterRedisClient,
} from '../socket';
import { createServer, type Server as HTTPServer } from 'http';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import { websocketConnectionRateLimitedTotal } from '../metrics/application.metrics';

/**
 * In-memory sorted-set mock implementing the Redis subset used by
 * SocketRateLimiter, shared across simulated replicas.
 */
function createMockRedisStore(): SocketRateLimiterRedisClient {
  const zsets = new Map<string, Array<{ score: number; value: string }>>();

  return {
    async zRemRangeByScore(key, min, max) {
      const entries = zsets.get(key) ?? [];
      const minVal = min === '-inf' ? -Infinity : Number(min);
      const maxVal = Number(max);
      const kept = entries.filter((e) => e.score < minVal || e.score > maxVal);
      const removed = entries.length - kept.length;
      zsets.set(key, kept);
      return removed;
    },
    async zCard(key) {
      return (zsets.get(key) ?? []).length;
    },
    async zAdd(key, member) {
      const entries = zsets.get(key) ?? [];
      entries.push(member);
      zsets.set(key, entries);
      return 1;
    },
    async pExpire(_key, _ms) {
      return true;
    },
    async del(key) {
      return zsets.delete(key) ? 1 : 0;
    },
  };
}

describe('SocketRateLimiter — Redis-backed multi-instance quota (#1125)', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
  });

  it('shares the same per-user quota across two simulated instances backed by Redis', async () => {
    const sharedRedis = createMockRedisStore();

    const instanceA = new SocketRateLimiter(5, 60_000, {
      getRedisClient: async () => sharedRedis,
    });
    const instanceB = new SocketRateLimiter(5, 60_000, {
      getRedisClient: async () => sharedRedis,
    });

    // 3 messages on instance A
    expect(await instanceA.isAllowedAsync('user-1')).toBe(true);
    expect(await instanceA.isAllowedAsync('user-1')).toBe(true);
    expect(await instanceA.isAllowedAsync('user-1')).toBe(true);

    // 2 messages on instance B exhaust the shared 5-message quota
    expect(await instanceB.isAllowedAsync('user-1')).toBe(true);
    expect(await instanceB.isAllowedAsync('user-1')).toBe(true);

    // 6th message is rejected on BOTH instance A and instance B
    expect(await instanceA.isAllowedAsync('user-1')).toBe(false);
    expect(await instanceB.isAllowedAsync('user-1')).toBe(false);

    // Different user has an independent quota
    expect(await instanceB.isAllowedAsync('user-2')).toBe(true);
  });

  it('restores quota across instances once the sliding window expires', async () => {
    const sharedRedis = createMockRedisStore();
    let fakeNow = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    const instanceA = new SocketRateLimiter(2, 10_000, {
      getRedisClient: async () => sharedRedis,
    });
    const instanceB = new SocketRateLimiter(2, 10_000, {
      getRedisClient: async () => sharedRedis,
    });

    expect(await instanceA.isAllowedAsync('user-win')).toBe(true);
    expect(await instanceB.isAllowedAsync('user-win')).toBe(true);
    expect(await instanceA.isAllowedAsync('user-win')).toBe(false);

    // Advance past the 10s sliding window
    fakeNow += 10_001;
    expect(await instanceB.isAllowedAsync('user-win')).toBe(true);
  });

  it('falls back to in-memory limiting when Redis is unavailable (local mode unchanged)', async () => {
    const limiter = new SocketRateLimiter(2, 60_000, {
      getRedisClient: async () => null,
    });

    expect(await limiter.isAllowedAsync('local-user')).toBe(true);
    expect(await limiter.isAllowedAsync('local-user')).toBe(true);
    expect(await limiter.isAllowedAsync('local-user')).toBe(false);

    limiter.reset('local-user');
    expect(await limiter.isAllowedAsync('local-user')).toBe(true);
  });

  it('falls back gracefully to in-memory limiting when Redis throws an error', async () => {
    const failingRedis: SocketRateLimiterRedisClient = {
      zRemRangeByScore: async () => {
        throw new Error('ECONNRESET');
      },
      zCard: async () => 0,
      zAdd: async () => 1,
      pExpire: async () => true,
      del: async () => 0,
    };

    const limiter = new SocketRateLimiter(2, 60_000, {
      getRedisClient: async () => failingRedis,
    });

    expect(await limiter.isAllowedAsync('err-user')).toBe(true);
    expect(await limiter.isAllowedAsync('err-user')).toBe(true);
    expect(await limiter.isAllowedAsync('err-user')).toBe(false);
  });
});

describe('Socket.IO per-IP connection rate limiting (#1144)', () => {
  let httpServer: HTTPServer | null = null;

  beforeEach(() => {
    jest.restoreAllMocks();
    connectRateLimiter.reset();
    websocketConnectionRateLimitedTotal.reset();
  });

  afterEach(async () => {
    connectRateLimiter.reset();
    closeWebSocket();
    if (httpServer) {
      await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
      httpServer = null;
    }
  });

  it('extracts handshake address and falls back to unknown when missing', () => {
    expect(getSocketClientIp({ handshake: { address: ' 127.0.0.1 ' } })).toBe('127.0.0.1');
    expect(getSocketClientIp({ handshake: { address: '' } })).toBe('unknown');
    expect(getSocketClientIp({})).toBe('unknown');
  });

  it('rejects the N+1th connection attempt from the same IP and allows reconnect after window expires', async () => {
    let fakeNow = 2_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    const limiter = new SocketRateLimiter(2, 10_000, {
      getRedisClient: async () => null,
    });

    expect(await limiter.isAllowedAsync('10.0.0.1')).toBe(true);
    expect(await limiter.isAllowedAsync('10.0.0.1')).toBe(true);
    // N+1th attempt from same IP is blocked
    expect(await limiter.isAllowedAsync('10.0.0.1')).toBe(false);
    // Different IP is unaffected
    expect(await limiter.isAllowedAsync('10.0.0.2')).toBe(true);

    // Legitimate reconnect after sliding window expires succeeds
    fakeNow += 10_001;
    expect(await limiter.isAllowedAsync('10.0.0.1')).toBe(true);
  });

  it('rejects over-limit Socket.IO handshakes with CONNECTION_RATE_LIMITED and increments metric counter', async () => {
    httpServer = createServer();
    await initializeSocket(httpServer);
    await new Promise<void>((resolve) => httpServer!.listen(0, '127.0.0.1', resolve));
    const port = (httpServer.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}`;

    // Deny all attempts after the first one
    let calls = 0;
    jest.spyOn(connectRateLimiter, 'isAllowedAsync').mockImplementation(async () => {
      calls += 1;
      return calls === 1;
    });

    const firstClient: ClientSocket = ioClient(url, {
      transports: ['websocket'],
      reconnection: false,
    });
    await new Promise<void>((resolve, reject) => {
      firstClient.on('connect', () => resolve());
      firstClient.on('connect_error', reject);
    });
    firstClient.disconnect();

    const blockedClient: ClientSocket = ioClient(url, {
      transports: ['websocket'],
      reconnection: false,
    });
    const connectError = await new Promise<Error>((resolve) => {
      blockedClient.on('connect_error', (err) => resolve(err));
    });
    blockedClient.disconnect();

    expect(connectError.message).toBe(CONNECTION_RATE_LIMITED);

    const metric = await websocketConnectionRateLimitedTotal.get();
    expect(metric.values[0]?.value).toBe(1);
    expect(metric.values[0]?.labels).toEqual({ reason: 'connect_rate_limit' });
  });
});

