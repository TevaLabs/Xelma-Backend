import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import { SocketRateLimiter, type SocketRateLimiterRedisClient } from '../socket';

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

