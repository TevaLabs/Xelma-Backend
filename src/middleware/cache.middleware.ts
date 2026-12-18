import type { Request, Response, NextFunction } from "express";
import logger from "../utils/logger";
import {
  getJsonFromCache,
  isRedisCacheEnabled,
  setJsonToCache,
} from "../lib/redis";

type CacheMiddlewareOptions = {
  namespace: string;
  ttlSeconds: number;
  /**
   * Compute a deterministic cache key from the request.
   * If not provided, defaults to `<path>?<sortedQuery>`.
   */
  keyFn?: (req: Request) => string;
  /**
   * Cache-Control visibility shared by browser and CDN caches. Defaults to
   * `public`, which is appropriate for the anonymous public GET endpoints this
   * middleware currently guards. Authenticated or per-user responses must pass
   * `private` (or avoid this middleware) so shared caches never store them.
   */
  visibility?: "public" | "private";
};

/**
 * Build the Cache-Control header value that mirrors the Redis TTL. Fractional
 * or negative TTLs are clamped to a non-negative whole number of seconds.
 */
function cacheControlValue(
  ttlSeconds: number,
  visibility: "public" | "private" = "public",
): string {
  const ttl = Number.isFinite(ttlSeconds)
    ? Math.max(0, Math.floor(ttlSeconds))
    : 0;
  return `${visibility}, max-age=${ttl}`;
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
    // If Redis cache isn't enabled, keep request semantics unchanged.
    if (!isRedisCacheEnabled()) return next();

    // Raw key is later namespaced + versioned by `src/lib/redis.ts`.
    // Default raw key format: `<path>?<sortedQuery>` (query parts sorted for determinism).
    const rawKey = opts.keyFn
      ? opts.keyFn(req)
      : (() => {
          const query = serializeQuery(req.query);
          return query ? `${req.path}?${query}` : req.path;
        })();

    const cacheControl = cacheControlValue(opts.ttlSeconds, opts.visibility);

    try {
      const cached = await getJsonFromCache<unknown>(opts.namespace, rawKey);
      if (cached) {
        // Mirror the server-side TTL to browser/CDN caches on hits too, so they
        // can satisfy repeat requests without reaching this process.
        res.setHeader("Cache-Control", cacheControl);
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
    (res as any).json = (body: any) => {
      try {
        const shouldCache =
          res.statusCode >= 200 && res.statusCode < 300;

        if (shouldCache) {
          res.setHeader("Cache-Control", cacheControl);
          void setJsonToCache(opts.namespace, rawKey, body, opts.ttlSeconds).catch(
            () => {
              // Already logged inside setJsonToCache; ignore here.
            },
          );
        }
      } catch (error) {
        // Never break response serialization.
      }

      return originalJson(body);
    };

    next();
  };
}

