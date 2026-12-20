import type { Request, Response } from "express";
import { cacheJsonResponse } from "../middleware/cache.middleware";
import * as redisLib from "../lib/redis";

jest.mock("../lib/redis", () => ({
  isRedisCacheEnabled: jest.fn(),
  getJsonFromCache: jest.fn(),
  setJsonToCache: jest.fn(),
}));

function makeMockReq(overrides: Partial<Request> = {}): Request {
  return {
    path: "/api/education/articles",
    query: {},
    headers: {},
    ...overrides,
  } as unknown as Request;
}

function makeMockRes(statusCode = 200) {
  const headers = new Map<string, string>();
  let jsonBody: unknown;
  const res = {
    statusCode,
    setHeader: jest.fn((name: string, value: string) => {
      headers.set(name.toLowerCase(), value);
    }),
    getHeader: jest.fn((name: string) => headers.get(name.toLowerCase())),
    json: jest.fn((body: unknown) => {
      jsonBody = body;
      return res;
    }),
  };
  return {
    res: res as unknown as Response,
    headers,
    getJsonBody: () => jsonBody,
  };
}

describe("cacheJsonResponse middleware (#1126)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (redisLib.isRedisCacheEnabled as jest.Mock).mockReturnValue(true);
    (redisLib.getJsonFromCache as jest.Mock).mockResolvedValue(null);
    (redisLib.setJsonToCache as jest.Mock).mockResolvedValue(undefined);
  });

  it("emits Cache-Control: public, max-age=<ttl> on 2xx cache miss and stores envelope", async () => {
    const mw = cacheJsonResponse({ namespace: "education", ttlSeconds: 300 });
    const req = makeMockReq();
    const { res, headers, getJsonBody } = makeMockRes(200);
    const next = jest.fn();

    await mw(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);

    res.json({ items: [1, 2] });
    expect(headers.get("cache-control")).toBe("public, max-age=300");
    expect(getJsonBody()).toEqual({ items: [1, 2] });
    expect(redisLib.setJsonToCache).toHaveBeenCalledWith(
      "education",
      "/api/education/articles",
      expect.objectContaining({
        __xelmaCacheEnvelope: true,
        payload: { items: [1, 2] },
      }),
      300,
    );
  });

  it("emits Cache-Control and Age on cache hit without calling next()", async () => {
    const cachedAtMs = Date.now() - 12_000;
    (redisLib.getJsonFromCache as jest.Mock).mockResolvedValueOnce({
      __xelmaCacheEnvelope: true,
      cachedAtMs,
      payload: { ok: true },
    });

    const mw = cacheJsonResponse({ namespace: "education", ttlSeconds: 120 });
    const req = makeMockReq();
    const { res, headers, getJsonBody } = makeMockRes(200);
    const next = jest.fn();

    await mw(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(headers.get("cache-control")).toBe("public, max-age=120");
    expect(Number(headers.get("age"))).toBeGreaterThanOrEqual(11);
    expect(getJsonBody()).toEqual({ ok: true });
  });

  it("emits Cache-Control: private for authenticated requests", async () => {
    const mw = cacheJsonResponse({ namespace: "profile", ttlSeconds: 60 });
    const req = makeMockReq({
      headers: { authorization: "Bearer token-123" },
    });
    const { res, headers } = makeMockRes(200);
    const next = jest.fn();

    await mw(req, res, next);
    res.json({ me: "u1" });
    expect(headers.get("cache-control")).toBe("private, max-age=60");
  });

  it("leaves Cache-Control unset on bypass when Redis cache is disabled", async () => {
    (redisLib.isRedisCacheEnabled as jest.Mock).mockReturnValue(false);
    const mw = cacheJsonResponse({ namespace: "education", ttlSeconds: 300 });
    const req = makeMockReq();
    const { res, headers } = makeMockRes(200);
    const next = jest.fn();

    await mw(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    res.json({ items: [] });
    expect(headers.get("cache-control")).toBeUndefined();
    expect(redisLib.setJsonToCache).not.toHaveBeenCalled();
  });

  it("does not cache or set Cache-Control on non-2xx responses", async () => {
    const mw = cacheJsonResponse({ namespace: "education", ttlSeconds: 300 });
    const req = makeMockReq();
    const { res, headers } = makeMockRes(500);
    const next = jest.fn();

    await mw(req, res, next);
    res.json({ error: "boom" });
    expect(headers.get("cache-control")).toBeUndefined();
    expect(redisLib.setJsonToCache).not.toHaveBeenCalled();
  });
});

