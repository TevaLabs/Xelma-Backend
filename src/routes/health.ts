import { Router, Request, Response } from 'express';
import { prisma } from '../lib/prisma';
import sorobanService from '../services/soroban.service';
import priceOracle from '../services/oracle';
import { checkRedisHealth, isRedisCacheEnabled } from '../lib/redis';
import { withTimeout } from '../utils/timeout-wrapper';
import logger from '../utils/logger';
import { asyncHandler } from '../middleware/errorHandler.middleware';
import { sendSuccess } from '../utils/response';
import config from '../config';
import { setNoStore } from '../utils/http-cache';
import {
  isSorobanRpcProbeEnabled,
  probeSorobanRpcCached,
  sorobanRpcSlowThresholdMs,
} from '../services/soroban-rpc-probe';
import type { SorobanRpcProbeResult } from '../services/soroban-rpc-probe';
import { checkSchemaReadiness } from '../services/schema-readiness.service';

const router = Router();

const HEALTH_TIMEOUT_MS = 3000;

async function checkDatabase(): Promise<{
  status: string;
  durationMs: number;
  error?: string;
}> {
  const start = Date.now();
  try {
    const result = await withTimeout(
      () => prisma.$queryRaw`SELECT 1`,
      {
        timeoutMs: HEALTH_TIMEOUT_MS,
        operationName: 'health-db-ping',
        retries: 1,
      },
    );
    if (!result.success) {
      logger.warn('Health check: database unreachable', {
        error: result.error,
      });
      return {
        status: 'unhealthy',
        durationMs: Date.now() - start,
        error: result.error?.message,
      };
    }
    return { status: 'healthy', durationMs: Date.now() - start };
  } catch (err) {
    logger.warn('Health check: database unreachable', { error: err });
    return {
      status: 'unhealthy',
      durationMs: Date.now() - start,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function checkRedis(): Promise<{
  status: string;
  durationMs: number;
  error?: string;
}> {
  return checkRedisHealth(HEALTH_TIMEOUT_MS);
}

async function checkSoroban(): Promise<{
  status: string;
  durationMs: number;
  initialized?: boolean;
  rpc?: SorobanRpcProbeResult;
  error?: string;
}> {
  const start = Date.now();
  try {
    const health = await withTimeout(
      () => Promise.resolve(sorobanService.getHealth()),
      {
        timeoutMs: HEALTH_TIMEOUT_MS,
        operationName: 'health-soroban',
        retries: 1,
      },
    );
    const initialized = health.data?.initialized;
    let status = initialized ? 'healthy' : 'unavailable';
    let rpc: SorobanRpcProbeResult | undefined;

    // Active RPC latency probe (Issue #994). It only runs for an initialised
    // Soroban service, so unconfigured deployments never make an outbound RPC
    // call from the health endpoint. Results are cached for a few seconds so
    // frequent Kubernetes probes do not hammer the RPC node.
    if (initialized && config.soroban.rpcUrl && isSorobanRpcProbeEnabled()) {
      rpc = await probeSorobanRpcCached({
        rpcUrl: config.soroban.rpcUrl,
        timeoutMs: HEALTH_TIMEOUT_MS,
        slowThresholdMs: sorobanRpcSlowThresholdMs(),
      });
      if (rpc.status !== 'healthy') {
        status = 'degraded';
        logger.warn('Health check: Soroban RPC probe not healthy', {
          status: rpc.status,
          latencyMs: rpc.latencyMs,
        });
      }
    }

    return {
      status,
      durationMs: Date.now() - start,
      initialized,
      ...(rpc ? { rpc } : {}),
      error: health.error?.message ?? rpc?.error,
    };
  } catch (err) {
    return {
      status: 'degraded',
      durationMs: Date.now() - start,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function checkOracle(): Promise<{
  status: string;
  durationMs: number;
  stale?: boolean;
  lastUpdatedAt?: string | null;
  stalenessSeconds?: number | null;
  provider?: string | null;
  error?: string;
}> {
  const start = Date.now();
  try {
    if (!priceOracle.isRunning()) {
      return { status: 'not_running', durationMs: Date.now() - start };
    }
    const stale = priceOracle.isStale();
    const lastUpdatedAt = priceOracle.getLastUpdatedAt();
    return {
      status: stale ? 'stale' : 'healthy',
      durationMs: Date.now() - start,
      stale,
      lastUpdatedAt: lastUpdatedAt?.toISOString() ?? null,
      stalenessSeconds: priceOracle.getStalenessSeconds(),
      provider: priceOracle.getActiveSource(),
    };
  } catch (err) {
    return {
      status: 'degraded',
      durationMs: Date.now() - start,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function checkSchemaReadinessStatus(): Promise<{
  status: string;
  durationMs: number;
  schema?: string;
  pendingMigrations?: number;
  pendingNames?: string[];
  error?: string;
}> {
  const start = Date.now();
  try {
    const result = await checkSchemaReadiness(prisma);
    const status = result.ready
      ? 'healthy'
      : result.schema === 'outdated'
        ? 'outdated'
        : 'unknown';
    return {
      status,
      durationMs: Date.now() - start,
      schema: result.schema,
      pendingMigrations: result.pendingMigrations,
      pendingNames: result.pendingNames,
    };
  } catch (err) {
    logger.warn('Health check: schema readiness failed', { error: err });
    return {
      status: 'unknown',
      durationMs: Date.now() - start,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Shared deep readiness handler used by both GET / (legacy /health mount) and
 * GET /ready (/health/ready). Evaluates database, Redis, Soroban, Oracle, and
 * schema compatibility.
 *
 * Redis semantics (Issue #1142):
 * - REDIS_URL unset (or cache disabled): redis.status is `bypassed`, so Redis
 *   does not affect overall status.
 * - REDIS_URL set and ping fails: redis.status is `degraded` or `unavailable`,
 *   which marks overallStatus `degraded` (HTTP 503 only when
 *   HEALTH_DEGRADED_STATUS=503 / HEALTH_FAIL_ON_DEGRADED=true).
 * - Set HEALTH_REDIS_FAILURE_STATUS=unhealthy to make a Redis failure yield
 *   overallStatus `unhealthy` (HTTP 503) instead.
 */
async function handleReadinessCheck(res: Response, enforceReadiness: boolean): Promise<void> {
  setNoStore(res);
  const startTime = Date.now();
  const bypassDatabaseChecks = enforceReadiness && !isDatabaseConfigured();

  const [database, redis, soroban, oracle, schema] = await Promise.all([
    bypassDatabaseChecks
      ? Promise.resolve({ status: 'bypassed', durationMs: 0 })
      : checkDatabase(),
    checkRedis(),
    checkSoroban(),
    checkOracle(),
    bypassDatabaseChecks
      ? Promise.resolve({ status: 'bypassed', durationMs: 0 })
      : checkSchemaReadinessStatus(),
  ]);

  const services = { database, redis, soroban, oracle, schema };
  const schemaNotReady = schema.status !== 'healthy' && schema.status !== 'bypassed';

  // Issue #1142: when Redis is configured, any failure status from the probe
  // (degraded/unavailable/unhealthy) must lower the overall status. When
  // REDIS_URL is absent or the cache is disabled, checkRedisHealth returns
  // `bypassed`, which leaves the service healthy. Set
  // HEALTH_REDIS_FAILURE_STATUS=unhealthy to report a Redis outage as
  // `unhealthy` (HTTP 503) instead of `degraded`.
  const redisFailed =
    redis.status !== 'healthy' && redis.status !== 'bypassed';
  const redisFailureIsUnhealthy =
    process.env.HEALTH_REDIS_FAILURE_STATUS === 'unhealthy';

  let overallStatus: 'healthy' | 'degraded' | 'unhealthy';
  if (
    database.status === 'unhealthy' ||
    (enforceReadiness && schemaNotReady) ||
    (redisFailed && redisFailureIsUnhealthy)
  ) {
    overallStatus = 'unhealthy';
  } else if (
    schemaNotReady ||
    redisFailed ||
    soroban.status === 'degraded' ||
    oracle.status === 'degraded' ||
    oracle.status === 'stale'
  ) {
    overallStatus = 'degraded';
  } else {
    overallStatus = 'healthy';
  }

  const failOnDegraded =
    process.env.HEALTH_DEGRADED_STATUS === '503' ||
    process.env.HEALTH_FAIL_ON_DEGRADED === 'true';
  const httpStatus =
    overallStatus === 'unhealthy' || (overallStatus === 'degraded' && failOnDegraded)
      ? 503
      : 200;

  sendSuccess(res, {
    status: overallStatus,
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    durationMs: Date.now() - startTime,
    services,
  }, undefined, httpStatus);
}

/**
 * Kubernetes Liveness Probe: GET /live (mounted at /health/live in full mode, /api/live in hackathon mode).
 *
 * Pure process-liveness check: intentionally avoids database, Redis, Soroban,
 * and Oracle calls so downstream outages never trigger Kubernetes restart storms.
 */
router.get('/live', (_req: Request, res: Response) => {
  setNoStore(res);
  sendSuccess(res, {
    status: 'alive',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
  });
});

/**
 * Kubernetes Readiness Probe: GET /ready (mounted at /health/ready in full mode, /api/ready in hackathon mode).
 * Performs deep dependency checks across PostgreSQL, Redis, Soroban RPC, and Oracle.
 */
router.get('/ready', asyncHandler((_req, res) => handleReadinessCheck(res, true)));

/**
 * Full health report: GET / (mounted at /health in full mode).
 * Returns HTTP 200 when healthy (or degraded by default) and HTTP 503 when
 * overall status is unhealthy (or degraded when HEALTH_DEGRADED_STATUS=503).
 *
 * READINESS VS LIVENESS PROBE GUIDELINES:
 * - Readiness Probe: Point Kubernetes readinessProbe to /health/ready.
 *   Performs deep health checks across database (PostgreSQL), cache (Redis),
 *   smart contract RPC (Soroban), and oracle feeds. If critical dependencies
 *   fail, Kubernetes stops routing user traffic to this pod without killing it.
 * - Liveness Probe: Point Kubernetes livenessProbe to /health/live (full mode)
 *   or /api/live (hackathon mode) rather than full dependency checks.
 *   Liveness failure triggers container restart; failing liveness on downstream
 *   dependency outages causes cascading pod restart storms.
 *
 * See docs/runtime-modes.md for Kubernetes YAML manifest examples.
 */
router.get('/', asyncHandler((_req, res) => handleReadinessCheck(res, false)));

function isDatabaseConfigured(): boolean {
  // The DB is a configured dependency when the app runs in postgres mode
  // (i.e. DATA_STORE=postgres, which is the default for live mode).
  return config.app.dataStore === 'postgres';
}

function isRedisConfigured(): boolean {
  // Redis is configured when REDIS_URL is present and cache is not explicitly
  // disabled.  isRedisCacheEnabled() returns false both when REDIS_URL is
  // absent and when REDIS_CACHE_ENABLED=false.
  return isRedisCacheEnabled();
}

/**
 * Lightweight hackathon health endpoint.
 *
 * Returns the process status plus timed checks for deps that the hackathon
 * app actually owns: the price data source, the Soroban service, and — when
 * configured — the database and Redis cache.
 *
 * Unconfigured dependencies are omitted from the response entirely so the
 * health payload stays small and accurate.
 *
 * Status semantics:
 *   ok       – process is healthy, all checked deps report ok
 *   degraded – at least one non-critical dep (e.g. Soroban not initialized,
 *              database ping failed, Redis unreachable) is unavailable;
 *              the service is still serving requests
 */
router.get('/health', asyncHandler(async (_req: Request, res: Response) => {
  setNoStore(res);
  const startTime = Date.now();
  const isMockMode = config.app.dataMode === 'mock';
  const sorobanReady = sorobanService.isReady();

  const services: Record<string, unknown> = {
    price: {
      status: 'ok',
      source: isMockMode ? 'static-mock' : 'coingecko',
      mockMode: isMockMode,
    },
    soroban: {
      status: sorobanReady ? 'ok' : 'unavailable',
      initialized: sorobanReady,
    },
  };

  let degraded = !sorobanReady;

  // Run optional dependency probes in parallel so the response stays fast.
  const probes: Array<Promise<void>> = [];

  if (isDatabaseConfigured()) {
    probes.push(
      checkDatabase().then((result) => {
        services.database = result;
        if (result.status !== 'healthy') {
          degraded = true;
        }
      }),
    );
  }

  if (isRedisConfigured()) {
    probes.push(
      checkRedis().then((result) => {
        services.redis = result;
        if (result.status !== 'healthy' && result.status !== 'bypassed') {
          degraded = true;
        }
      }),
    );
  }

  await Promise.all(probes);

  const overallStatus: 'ok' | 'degraded' = degraded ? 'degraded' : 'ok';

  sendSuccess(res, {
    status: overallStatus,
    timestamp: Date.now(),
    durationMs: Date.now() - startTime,
    services,
  });
}));

/**
 * @openapi
 * /health:
 *   get:
 *     summary: Service health check with dependency checks
 *     description: |
 *       Checks DB, Redis, Soroban, and Oracle health with timeout bounds.
 *       Returns HTTP 200 when `status` is `healthy` (or `degraded` by default),
 *       and HTTP 503 when `status` is `unhealthy` (or `degraded` if
 *       `HEALTH_DEGRADED_STATUS=503` / `HEALTH_FAIL_ON_DEGRADED=true`).
 *       The `status` field is `healthy`, `degraded`, or `unhealthy`.
 *       When `REDIS_URL` is configured and the Redis ping fails (`degraded` or
 *       `unavailable`), the overall status is `degraded` (or `unhealthy` when
 *       `HEALTH_REDIS_FAILURE_STATUS=unhealthy`). Without `REDIS_URL`, Redis is
 *       `bypassed` and does not lower the overall status.
 *     tags:
 *       - health
 *     responses:
 *       200:
 *         description: Service is healthy (or degraded when degraded-as-503 is disabled)
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required:
 *                 - status
 *                 - timestamp
 *                 - uptime
 *                 - durationMs
 *                 - services
 *               properties:
 *                 status:
 *                   type: string
 *                   enum: [healthy, degraded, unhealthy]
 *                 timestamp:
 *                   type: string
 *                   format: date-time
 *                 uptime:
 *                   type: number
 *                 durationMs:
 *                   type: number
 *                 services:
 *                   type: object
 *                   required:
 *                     - database
 *                     - redis
 *                     - soroban
 *                     - oracle
 *                   properties:
 *                     database:
 *                       type: object
 *                       properties:
 *                         status:
 *                           type: string
 *                           enum: [healthy, unhealthy]
 *                         durationMs:
 *                           type: number
 *                         error:
 *                           type: string
 *                     redis:
 *                       type: object
 *                       properties:
 *                         status:
 *                           type: string
 *                           enum: [healthy, degraded, unavailable, bypassed]
 *                         durationMs:
 *                           type: number
 *                         error:
 *                           type: string
 *                     soroban:
 *                       type: object
 *                       properties:
 *                         status:
 *                           type: string
 *                           enum: [healthy, unavailable, degraded]
 *                         durationMs:
 *                           type: number
 *                         initialized:
 *                           type: boolean
 *                         rpc:
 *                           type: object
 *                           description: |
 *                             Result of an active JSON-RPC `getHealth` probe. Present only when
 *                             the Soroban service is initialised and the probe is enabled
 *                             (`HEALTH_SOROBAN_RPC_PROBE`). Latency is also recorded in the
 *                             `soroban_rpc_duration_seconds` histogram (`operation="health_probe"`).
 *                           properties:
 *                             status:
 *                               type: string
 *                               enum: [healthy, slow, unhealthy, timeout]
 *                             latencyMs:
 *                               type: number
 *                             latestLedger:
 *                               type: integer
 *                             error:
 *                               type: string
 *                         error:
 *                           type: string
 *                     oracle:
 *                       type: object
 *                       properties:
 *                         status:
 *                           type: string
 *                           enum: [healthy, stale, not_running, degraded]
 *                         durationMs:
 *                           type: number
 *                         stale:
 *                           type: boolean
 *                         lastUpdatedAt:
 *                           type: string
 *                           format: date-time
 *                           nullable: true
 *                         stalenessSeconds:
 *                           type: integer
 *                           nullable: true
 *                           description: Age of the current price in seconds; null if never fetched.
 *                         provider:
 *                           type: string
 *                           nullable: true
 *                           description: Provider that supplied the current price (e.g. coingecko).
 *                         error:
 *                           type: string
 *       503:
 *         description: Service is unhealthy (critical dependency such as PostgreSQL failed) or degraded with HEALTH_DEGRADED_STATUS=503
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required:
 *                 - status
 *                 - timestamp
 *                 - uptime
 *                 - durationMs
 *                 - services
 *               properties:
 *                 status:
 *                   type: string
 *                   enum: [unhealthy, degraded]
 *                 timestamp:
 *                   type: string
 *                   format: date-time
 *                 uptime:
 *                   type: number
 *                 durationMs:
 *                   type: number
 *                 services:
 *                   type: object
 *
 * /health/live:
 *   get:
 *     summary: Kubernetes liveness probe
 *     description: Lightweight process liveness check with no downstream dependency calls.
 *     tags:
 *       - health
 *     responses:
 *       200:
 *         description: Process is alive
 *
 * /health/ready:
 *   get:
 *     summary: Kubernetes readiness probe
 *     description: Deep dependency readiness check across DB, Redis, Soroban, and Oracle.
 *     tags:
 *       - health
 *     responses:
 *       200:
 *         description: Ready to serve traffic
 *       503:
 *         description: PostgreSQL is unavailable
 *
 * /api/health:
 *   get:
 *     summary: Lightweight hackathon health check
 *     tags:
 *       - health
 *     responses:
 *       200:
 *         description: Process and dependency status
 */
export default router;
