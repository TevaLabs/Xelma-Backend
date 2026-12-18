import { describe, it, expect, beforeEach } from '@jest/globals';
import type { Request, Response, NextFunction } from 'express';

const mockGetJsonFromCache = jest.fn();
const mockSetJsonToCache = jest.fn();
const mockIsRedisCacheEnabled = jest.fn();

jest.mock('../lib/redis', () => ({
  getJsonFromCache: (...args: any[]) => mockGetJsonFromCache(...args),
  setJsonToCache: (...args: any[]) => mockSetJsonToCache(...args),
  isRedisCacheEnabled: () => mockIsRedisCacheEnabled(),
}));

import { cacheJsonResponse } from '../middleware/cache.middleware';

function makeReq(path = '/guides', query: Record<string, unknown> = {}): Request {
  return { path, query } as unknown as Request;
}

function makeRes(statusCode = 200) {
  const headers: Record<string, string> = {};
  const res = {
    statusCode,
    headers,
    setHeader: jest.fn((name: string, value: string) => {
      headers[name] = value;
      return res;
    }),
    json: jest.fn((body: unknown) => body),
  };
  return res as unknown as Response & {
    headers: Record<string, string>;
    setHeader: jest.Mock;
    json: jest.Mock;
  };
}

describe('cacheJsonResponse Cache-Control headers (#1126)', () => {
  beforeEach(() => {
    mockGetJsonFromCache.mockReset();
    mockSetJsonToCache.mockReset();
    mockIsRedisCacheEnabled.mockReset();
    mockSetJsonToCache.mockResolvedValue(undefined);
  });

  it('leaves headers unset when Redis caching is disabled (bypass path)', async () => {
    mockIsRedisCacheEnabled.mockReturnValue(false);
    const req = makeReq();
    const res = makeRes();
    const next = jest.fn() as unknown as NextFunction;

    await cacheJsonResponse({ namespace: 'education-guides', ttlSeconds: 86400 })(
      req,
      res,
      next,
    );

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.setHeader).not.toHaveBeenCalled();
    expect(mockGetJsonFromCache).not.toHaveBeenCalled();
  });

  it('sets Cache-Control matching ttlSeconds on a cache hit and serves the cached body', async () => {
    mockIsRedisCacheEnabled.mockReturnValue(true);
    const cached = { guides: [{ id: 'g-1' }] };
    mockGetJsonFromCache.mockResolvedValue(cached);
    const req = makeReq('/guides', { category: 'oracles' });
    const res = makeRes();
    const next = jest.fn() as unknown as NextFunction;

    await cacheJsonResponse({ namespace: 'education-guides', ttlSeconds: 86400 })(
      req,
      res,
      next,
    );

    expect(res.headers['Cache-Control']).toBe('public, max-age=86400');
    expect(res.json).toHaveBeenCalledWith(cached);
    expect(next).not.toHaveBeenCalled();
    expect(mockSetJsonToCache).not.toHaveBeenCalled();
  });

  it('sets Cache-Control on a cache miss before caching the successful response', async () => {
    mockIsRedisCacheEnabled.mockReturnValue(true);
    mockGetJsonFromCache.mockResolvedValue(null);
    const req = makeReq('/guides');
    const res = makeRes();
    const next = jest.fn() as unknown as NextFunction;

    await cacheJsonResponse({ namespace: 'education-guides', ttlSeconds: 3600 })(
      req,
      res,
      next,
    );

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.setHeader).not.toHaveBeenCalled();

    const body = { guides: [] };
    res.json(body);
    await Promise.resolve();

    expect(res.headers['Cache-Control']).toBe('public, max-age=3600');
    expect(mockSetJsonToCache).toHaveBeenCalledWith(
      'education-guides',
      '/guides',
      body,
      3600,
    );
  });

  it('does not set Cache-Control or cache non-2xx responses', async () => {
    mockIsRedisCacheEnabled.mockReturnValue(true);
    mockGetJsonFromCache.mockResolvedValue(null);
    const req = makeReq('/guides');
    const res = makeRes(500);
    const next = jest.fn() as unknown as NextFunction;

    await cacheJsonResponse({ namespace: 'education-guides', ttlSeconds: 3600 })(
      req,
      res,
      next,
    );
    res.json({ error: 'boom' });
    await Promise.resolve();

    expect(res.setHeader).not.toHaveBeenCalled();
    expect(mockSetJsonToCache).not.toHaveBeenCalled();
  });

  it('supports a private visibility directive with clamped ttl', async () => {
    mockIsRedisCacheEnabled.mockReturnValue(true);
    mockGetJsonFromCache.mockResolvedValue({ ok: true });
    const req = makeReq('/user/settings');
    const res = makeRes();

    await cacheJsonResponse({
      namespace: 'user-settings',
      ttlSeconds: 60.9,
      visibility: 'private',
    })(req, res, jest.fn() as unknown as NextFunction);

    expect(res.headers['Cache-Control']).toBe('private, max-age=60');
  });
});
