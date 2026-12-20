import type { Request, Response, NextFunction } from "express";
import logger from "../utils/logger";
import {
  getJsonFromCache,
  isRedisCacheEnabled,
  setJsonToCache,
} from "../lib/redis";

export type CacheVisibility = "public" | "private";

export type CacheMiddlewareOptions = {
  namespace: string;
  ttlSeconds: number;
  /**
   * Compute a deterministic cache key from the request.
   * If not provided, defaults to `<path>?<sortedQuery>`.
   */
  keyFn?: (req: Request) => string;
  /**
   * HTTP `Cache-Control` visibility directive.
   *
   * Interaction with authenticated routes:
   * - If omitted, requests carrying an `Authorization` header or `req.user`
   *   default to `"private"` so shared CDNs/proxies never cache per-user
   *   responses; unauthenticated requests default to `"public"`.
   * - Callers serving user-scoped payloads should also include the user id in
   *   `keyFn` and/or set `visibility: "private"` explicitly.
   */
  visibility?: CacheVisibility;
};

interface CachedEnvelope {
  __xelmaCacheEnvelope: true;
  cachedAtMs: number;
  payload: unknown;
}

function isCachedEnvelope(value: unknown): value is CachedEnvelope {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<string, unknown>).__xelmaCacheEnvelope === true &&
    typeof (value as Record<string, unknown>).cachedAtMs === "number" &&
    "payload" in (value as Record<string, unknown>)
  );
}

function resolveVisibility(
  req: Request,
  explicit?: CacheVisibility,
): CacheVisibility {
  if (explicit) return explicit;
  const hasAuthHeader = Boolean(req.headers?.authorization);
  const hasUser = Boolean((req as Request & { user?: unknown }).user);
  return hasAuthHeader || hasUser ? "private" : "public";
}

function buildCacheControl(
  visibility: CacheVisibility,
  ttlSeconds: number,
): string {
  const maxAge = Math.max(0, Math.floor(ttlSeconds));
  if (maxAge === 0) return "no-store";
  return `${visibility}, max-age=${maxAge}`;
}

function serializeQuery(query: Request["query"]): string {
  const params = new URLSearchParams();
  for (const [key, rawValue] of Object.entries(query)) {
    if (rawValue === undefined) continue;
    if (Array.isArray(rawValue)) {
      for (const value of rawValue) params.append(key, String(value));
    } else {
      params.set(key, String(rawValue));
    }
  }
  return params.toString();
}

export function cacheJsonResponse(opts: CacheMiddlewareOptions) {
  return async (req: Request, res: Response, next: NextFunction) => {
    // Bypass path: when Redis cache isn't enabled, leave Cache-Control unset
    // and keep request semantics unchanged.
    if (!isRedisCacheEnabled()) return next();

    const visibility = resolveVisibility(req, opts.visibility);
    const cacheControl = buildCacheControl(visibility, opts.ttlSeconds);

    // Raw key is later namespaced + versioned by `src/lib/redis.ts`.
    // Default raw key format: `<path>?<sortedQuery>` (query parts sorted for determinism).
    const rawKey = opts.keyFn
      ? opts.keyFn(req)
      : (() => {
          const query = serializeQuery(req.query);
          return query ? `${req.path}?${query}` : req.path;
        })();

    try {
      const cached = await getJsonFromCache<unknown>(opts.namespace, rawKey);
      if (cached !== null && cached !== undefined) {
        if (!res.getHeader("Cache-Control")) {
          res.setHeader("Cache-Control", cacheControl);
        }
        if (isCachedEnvelope(cached)) {
          const ageSeconds = Math.max(
            0,
            Math.floor((Date.now() - cached.cachedAtMs) / 1000),
          );
          res.setHeader("Age", String(ageSeconds));
          res.json(cached.payload);
          return;
        }
        res.json(cached);
        return;
      }
    } catch (error) {
      // Cache must never break the request.
      logger.warn("Cache read failed; bypassing cache", {
        namespace: opts.namespace,
        rawKey,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    const originalJson = res.json.bind(res);

    // Monkey-patch res.json to capture successful responses.
    (res as unknown as { json: (body: unknown) => Response }).json = (
      body: unknown,
    ) => {
      try {
        const shouldCache = res.statusCode >= 200 && res.statusCode < 300;

        if (shouldCache) {
          if (!res.getHeader("Cache-Control")) {
            res.setHeader("Cache-Control", cacheControl);
          }
          if (opts.ttlSeconds > 0) {
            const envelope: CachedEnvelope = {
              __xelmaCacheEnvelope: true,
              cachedAtMs: Date.now(),
              payload: body,
            };
            void setJsonToCache(
              opts.namespace,
              rawKey,
              envelope,
              opts.ttlSeconds,
            ).catch(() => {
              // Already logged inside setJsonToCache; ignore here.
            });
          }
        }
      } catch {
        // Never break response serialization.
      }

      return originalJson(body);
    };

    next();
  };
}
