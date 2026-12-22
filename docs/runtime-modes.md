# Runtime Modes Matrix

This document is the **single source of truth** for Xelma Backend's runtime
mode flags — the environment variables that change how endpoints *behave*.
Refer to it when setting up a local environment, debugging unexpected endpoint
behavior, or choosing the right flags for a deployment profile.

> **Not to be confused with app feature flags.** Which *routes exist* on each
> entrypoint is a separate concern, owned by `AppFeatures` in
> [`src/app-factory.ts`](../src/app-factory.ts) and documented in the
> "Feature flags" section of [CONTRIBUTING.md](../CONTRIBUTING.md). The env
> vars below change behaviour; the feature flags change surface area.

> **Startup tip:** The server logs the active mode flags at boot. Look for
> `Active DATA_MODE=...`, `Bet mode: ...`, `ROUNDS_MOCK_MODE=...`, and
> `Soroban money-path policy: ...` in the console output. Each log line
> references this document: `Runtime modes documented at docs/runtime-modes.md`.

---

## Quick-reference table

| Flag | Config key / env var | Values | Default | Where parsed |
|---|---|---|---|---|
| `DATA_MODE` | `config.app.dataMode` | `live`, `mock` | `live` | `src/config/index.ts` |
| `DATA_STORE` | `config.app.dataStore` | `postgres`, `memory` | auto (see below) | `src/config/index.ts` |
| `BET_STUB_MODE` | `process.env.BET_STUB_MODE` | `true`, `false` | unset = on-chain (`false`) | `src/services/bet.service.ts` |
| `ROUNDS_MOCK_MODE` | `config.app.roundsMockMode` | `true`, `false` | `false` | `src/config/index.ts` |
| `API_ONLY` | `process.env.API_ONLY` | `true`, `false` | `false` | `src/index.ts` |
| `ENABLE_GLOBAL_API_RATE_LIMIT` | `process.env.ENABLE_GLOBAL_API_RATE_LIMIT` | `true`, `false` | `false` (full), always on (hackathon) | `src/app-factory.ts` |
| `SOROBAN_FAIL_CLOSED` | `config.soroban.failClosed` | `true`, `false` | `false` | `src/config/index.ts` |

### DATA_STORE auto-derivation

When `DATA_MODE=mock`, the config defaults `DATA_STORE` to `memory`.
You can override it explicitly: `DATA_MODE=mock DATA_STORE=postgres` is valid.
When `DATA_MODE=live`, `DATA_STORE` defaults to `postgres`.

---

## Flag-by-flag behavior matrix

### DATA_MODE

Controls whether **price** and **stats** data come from live external APIs
or from in-memory mock data. This is the highest-level mode switch.

| Endpoint | `DATA_MODE=live` (default) | `DATA_MODE=mock` |
|---|---|---|
| `GET /api/prices` | CoinGecko (30 s cache), falls back to stale cache, then static defaults | Static in-memory array (`mockData.prices`) |
| `GET /api/rounds` | Prisma / Postgres (`hackathon_rounds` table) | **Same** — Prisma is always used for rounds |
| `GET /api/leaderboard` | Prisma / Postgres leaderboard table | In-memory seed (`mockLeaderboard`) when `DATA_STORE=memory` |
| `GET /api/stats` | Prisma / Postgres aggregation | `MOCK_PLATFORM_STATS` constants (zero-value defaults) |
| `GET /api/health` | Live Soroban RPC readiness check | Soroban `isReady()` flag only (no RPC call) |

**Implementation:** `src/services/priceService.ts` reads `config.app.dataMode`;
`src/services/stats.service.ts` falls back to `MOCK_PLATFORM_STATS` when the DB
is empty or unreachable.

### BET_STUB_MODE

Controls whether `/api/bets` endpoints submit transactions **on-chain** via
Soroban or just record the intent **locally**.

| `BET_STUB_MODE` | Behavior | Use case |
|---|---|---|
| `true` | Bets recorded locally; no on-chain calls. Returns `{ state: "stub" }`. | Local dev, demos, hackathon — no Soroban keypairs needed |
| `false` or unset | Bets submitted to Soroban smart contract via `sorobanService.placeBet` / `placePrecisionBet`. | Production or Stellar testnet with deployed contract |

**Affected endpoints:** `POST /api/bets/up-down`, `POST /api/bets/precision`

**Implementation:** `src/services/bet.service.ts` (`recordUpDownBet`, `recordPrecisionBet`)

**Full-mode preflight:** On-chain mode (`BET_STUB_MODE=false` or unset) requires
`SOROBAN_ADMIN_SECRET` and a contract id (`SOROBAN_CONTRACT_ID`, alias
`CONTRACT_ID`) at startup. Missing either fails preflight before the server
boots, instead of failing on the first bet. `BET_STUB_MODE=true` and hackathon
mode (`DATA_MODE=mock`) skip these on-chain prerequisites. The production safety
profile still enforces its stricter secret policy.

> The active mode is logged at startup:
> `Bet mode: STUB (no on-chain calls)` or `Bet mode: ON-CHAIN (Soroban)`.

### MAX_STAKE

Circuit breaker on bet / prediction size, enforced in the Zod schemas
(`src/utils/max-stake.util.ts`) so it applies identically to stub and on-chain
paths.

| Setting | Value |
|---|---|
| Env var | `MAX_STAKE` (alias: `MAX_PREDICTION_AMOUNT`) |
| Unit | **XLM** (same unit as every `amount` field; never stroops) |
| Default | `1000000` (also used if the value is unset or not a positive number) |
| Over-max result | `400` with a field error on `amount` |

**Affected endpoints:** `POST /api/bets/*`, `POST /api/rounds/:id/bet*`,
`POST /api/predictions/submit` and batch, and legends predictions.

Precision bet `predictedPrice` uses the same cap and the same 8-decimal scale
as `amount` (`Decimal(20, 8)` in storage). Values above the cap or with more
than 8 decimal places are rejected with a `400` field error on
`predictedPrice`, so a request accepted by validation can always be stored
without rounding.

### Data retention (expired challenges, chat, audit logs, multiplayer sessions)

`SchedulerService` runs `retentionService.runAllPolicies()` daily at 03:00 under
the `run-retention-policies` distributed lock. In memory mode the
`MemoryHousekeepingService` sweep runs the same auth-challenge and idempotency
cleanups.

Every retention variable is optional and read once when the service is
constructed. When unset, the defaults below apply. `RETENTION_BATCH_SIZE` is a
shared knob used by every policy.

#### Retention environment variables

| Variable | Meaning | Default |
|---|---|---|
| `RETENTION_AUTH_CHALLENGES_ENABLED` | Enable/disable deletion of expired auth challenges (`false` disables) | `true` |
| `RETENTION_AUTH_CHALLENGES_TTL_DAYS` | Days an auth challenge is retained before deletion | `7` |
| `RETENTION_CHAT_MESSAGES_ENABLED` | Enable/disable deletion of old chat messages (`false` disables) | `true` |
| `RETENTION_CHAT_MESSAGES_TTL_DAYS` | Days a chat message is retained before deletion | `90` |
| `RETENTION_AUDIT_LOGS_ENABLED` | Enable/disable deletion of old audit logs (`false` disables) | `true` |
| `RETENTION_AUDIT_LOGS_TTL_DAYS` | Days an audit log is retained before deletion | `90` |
| `RETENTION_MULTIPLAYER_SESSIONS_ENABLED` | Enable/disable deletion of stale multiplayer sessions (`false` disables) | `true` |
| `RETENTION_MULTIPLAYER_SESSIONS_TTL_DAYS` | Days a disconnected multiplayer session is retained before deletion | `30` |
| `RETENTION_BATCH_SIZE` | Maximum records handled per retention policy | `1000` |

> **Data-loss warning:** retention deletes are **irreversible**. Setting a
> shorter TTL (or disabling/enabling a policy) permanently removes rows that
> cannot be restored from backup. Audit logs and chat history are the highest
> risk — lowering their TTL may violate compliance or user expectations. Choose
> TTLs deliberately and keep backups before shortening retention.

#### What is deleted

| Data | Expiry / TTL | Deleted when |
|---|---|---|
| `AuthChallenge` | `expiresAt` (challenge lifetime) and `RETENTION_AUTH_CHALLENGES_TTL_DAYS` (default `7`) | `expiresAt` passed **or** older than the TTL |
| `IdempotencyKey` | Per-key `expiresAt`: 10 min default for `checkIdempotency`/`storeIdempotencyResult`, 24 h default for locks | `expiresAt` passed |
| Chat messages / audit logs | `RETENTION_CHAT_MESSAGES_TTL_DAYS` / `RETENTION_AUDIT_LOGS_TTL_DAYS` (default `90`) | older than the TTL |
| `MultiplayerSession` | `RETENTION_MULTIPLAYER_SESSIONS_TTL_DAYS` (default `30`), `RETENTION_MULTIPLAYER_SESSIONS_ENABLED` (default `true`) | `disconnectedAt` is non-null and older than the TTL (active sessions untouched) |
| Outbox `PROCESSED` rows | `OUTBOX_RETENTION_DAYS` (default `7`) | `processedAt` older than the TTL (daily 03:30 cleanup) |
| Outbox `FAILED` rows (post-DLQ escalation) | `OUTBOX_FAILED_RETENTION_DAYS` (default `30`) | `updatedAt` older than the TTL (same daily 03:30 cleanup); the `FailedDispatch` DLQ row is deleted separately by DLQ cleanup |
| Failed-dispatch `RESOLVED` rows | `DLQ_RESOLVED_RETENTION_DAYS` (default `7`), cron `DLQ_CLEANUP_CRON` (`45 3 * * *`) | `resolvedAt` older than the TTL (daily DLQ cleanup) |

Expired idempotency keys are also ignored on read, so a stale key cannot replay
a response even before the job runs. Tests: `src/tests/retention-expiry.spec.ts`,
`src/tests/idempotency.spec.ts`.

### Outbox crash recovery

Outbox dispatch claims a row as `PROCESSING` before side effects run. If the
process dies mid-dispatch, `processOutbox()` reclaims `PROCESSING` rows whose
`updatedAt` is older than `OUTBOX_PROCESSING_LEASE_SECONDS` (default `60`) and
moves them back to `PENDING` (or to `FAILED` + DLQ when attempts are exhausted).
`OUTBOX_RETRY_BACKOFF_SECONDS` (default `10`) sets the minimum delay before
pending rows with previous attempts become eligible again.
This makes delivery at-least-once after a crash; handlers should remain
idempotent.

### Scheduler locks without Redis (`REDIS_URL`, `SCHEDULER_LOCK_REQUIRED`)

Every cron job in `src/services/scheduler.service.ts` runs under
`withDistributedLock(...)` (`src/utils/distributed-lock.ts`). `REDIS_URL`
unset is the supported single-instance local mode: it never blocks cron jobs.

| `REDIS_URL` | Redis reachable | Behavior | Metric (`distributed_lock_acquisitions_total`) |
|---|---|---|---|
| unset (`SCHEDULER_LOCK_REQUIRED` unset/`false`) | — | **Runs** behind the in-process mutex with a warning per run. Safe only for a single replica. | `outcome="unlocked"` |
| unset + `SCHEDULER_LOCK_REQUIRED=true` | — | **Fail-closed:** job skipped. | `outcome="unavailable"` |
| set | yes | Normal distributed locking. | `outcome="acquired"` / `"denied"` |
| set | no | **Fail-closed:** job skipped, error logged, no duplicate work. | `outcome="unavailable"` |

The `unavailable` counter climbing means jobs are being skipped; alert on it
(see `docs/multi-instance-deployment.md`). Tests for all three local/failure
paths live in `src/tests/distributed-lock.spec.ts` (`Redis availability
policy`).

### SOROBAN_FAIL_CLOSED

Controls whether **money paths** (bet placement and round resolve) abort when
Soroban chain verification fails, or silently continue with database-only
settlement.

| `SOROBAN_FAIL_CLOSED` | Behavior | Use case |
|---|---|---|
| `false` (default) | Fail-open: log a warning and proceed with DB-only on Soroban failure | Local demos, hackathons without a live contract |
| `true` | Fail-closed: abort bet/resolve when chain verification fails | **Production / real stakes — recommended** |

**Affected paths:** UP_DOWN round create, `placeBet`, and `resolveRound` call sites
in `round.service`, `round.routes`, and `resolution.service`. Policy helper:
`sorobanService.applyMoneyPathFailure`.

> **Production recommendation:** set `SOROBAN_FAIL_CLOSED=true` so a broken or
> unavailable Soroban path cannot silently skip on-chain verification.

> The active mode is logged at startup:
> `Soroban money-path policy: FAIL-CLOSED ...` or `FAIL-OPEN ...`.

### ENABLE_GLOBAL_API_RATE_LIMIT

Opts the `full` backend into mounting the global `/api` read (`apiRateLimiter`)
and write (`writeRateLimiter`) rate limiters as a safety net alongside per-route
limiters (Issue #1122). Hackathon mode always enables `globalApiRateLimit`.

| `ENABLE_GLOBAL_API_RATE_LIMIT` | Behavior in `full` mode | Use case |
|---|---|---|
| `false` (default) | Relies on per-route rate limiters only (`globalApiRateLimit: false`) | Backward-compatible default |
| `true` | Mounts `apiRateLimiter` and `writeRateLimiter` across all `/api/*` routes | **Recommended for production** so newly added routes cannot ship without read/write limits |

**Implementation:** `src/app-factory.ts` (`resolveFeatures`, `createApp`), `src/middleware/rateLimiter.middleware.ts`.

### ROUNDS_MOCK_MODE

Controls whether the **round listing** endpoint skips Soroban and the database
and returns mock data immediately.

| `ROUNDS_MOCK_MODE` | Behavior |
|---|---|
| `false` (default) | Fallback chain: **Soroban → Database → Mock**. Tries on-chain first, falls back to DB, then mock data as last resort. |
| `true` | Skips Soroban and database entirely. Returns mock rounds from `getMockRounds()` immediately. |

**Affected endpoints:** `GET /api/rounds/active` (production), `GET /api/rounds` (hackathon)

**Implementation:** `src/services/round.service.ts` (`getRoundsForApi`); checked in both
`src/routes/rounds.routes.ts` and `src/routes/rounds.ts`. Which of those two
routers is mounted is decided by the app mode — see
[CONTRIBUTING.md](../CONTRIBUTING.md).

### API_ONLY

Controls whether `src/index.ts` (`startServer`) runs background oracle/round
workers alongside the HTTP/WebSocket server, or runs as a stateless API node
for split HTTP/worker deployments. Parsed case-insensitively by
`isApiOnlyMode()` (`process.env.API_ONLY?.toLowerCase() === 'true'`).

| Subsystem | `API_ONLY=false` (default) | `API_ONLY=true` |
|---|---|---|
| HTTP API routes | Active | Active |
| WebSocket transport (`initializeSocket`) | Active | Active |
| `SchedulerService` (outbox poller & retention jobs) | Active | Active (drains outbox in split deploys) |
| `priceOracle.startPolling()` | Active | **Skipped** |
| `roundSchedulerService.start()` | Active | **Skipped** |
| `oracleService.start()` | Active | **Skipped** |
| WebSocket price broadcast ticker (`setInterval`) | Active | **Skipped** |

**Recommended split-deployment pairing:**
- **API replicas (`API_ONLY=true`)**: horizontally scaled stateless HTTP + WebSocket nodes sharing `DATABASE_URL` and `REDIS_URL`.
- **Worker replica (`API_ONLY=false`)**: runs price oracle polling, round scheduling, oracle service, and price broadcasts (guarded by Redis distributed locks when multiple workers run).

**Implementation:** `src/index.ts` (`isApiOnlyMode`, `startServer`). Tests: `src/tests/api-only-mode.spec.ts`.

---

## Post-deploy smoke test profiles

`scripts/smoke-test.js` supports two profiles via `SMOKE_PROFILE`:

| Profile | Default health path | Checks executed | Use case |
|---|---|---|---|
| `full` (default) | `/health` | `GET /health`, `GET /api/rounds`, `GET /api/price`, `GET /api/leaderboard`, optional WebSocket | Production / staging full backend (`npm start`) |
| `hackathon` | `/api/health` | `GET /api/health`, `GET /api/prices`, `GET /api/leaderboard` (skips DB-backed `/api/rounds`, legacy `/api/price`, and WebSocket by default) | Hackathon mock/demo server (`npm run start:hackathon`, `DATA_MODE=mock`) |

Examples:
```bash
# Full production backend
SMOKE_PROFILE=full node scripts/smoke-test.js https://api.example.com

# Hackathon / mock-mode backend
SMOKE_PROFILE=hackathon node scripts/smoke-test.js https://demo.example.com
```
`HEALTHCHECK_PATH` can still override the profile's default health path when needed.

---

## Recommended combinations

## Operator diagnostics

The full application exposes `GET /api/admin/runtime-flags` to administrators.
It returns only a whitelist of non-secret mode and scheduler flags, including
`dataMode`, `dataStore`, `roundsMockMode`, and the scheduler state. It never
returns `DATABASE_URL`, JWT secrets, Soroban secrets, or other credentials.
The endpoint is not mounted by the hackathon app.

Public price and stats responses use **per-endpoint** browser/CDN caches
(Issue #871): the price feeds (`GET /api/prices`, `GET /api/price`) default to
30 seconds (`PRICES_CACHE_TTL_SECONDS`), while the landing-page counters
(`GET /api/stats`) default to a short 5 seconds (`STATS_CACHE_TTL_SECONDS`) so
a CDN never pins stale numbers. The stats TTL also caps the origin-side
in-process stats cache, so the short window is real end to end (Issue #876).
Health responses are always `no-store`; Redis and database caching are
separate concerns from HTTP caching.

### 1. Full local development (no external deps)

```env
DATA_MODE=mock
BET_STUB_MODE=true
ROUNDS_MOCK_MODE=true
```

- No CoinGecko calls, no Soroban, no database required.
- All endpoints return mock data.
- Fastest setup for UI prototyping.

### 2. Database-backed local development (no blockchain)

```env
DATA_MODE=live
BET_STUB_MODE=true
ROUNDS_MOCK_MODE=false
DATABASE_URL=postgresql://...
```

- Real DB, real CoinGecko prices, stub bets.
- Good for testing DB migrations and queries locally.

### 3. Full blockchain testnet

```env
DATA_MODE=live
BET_STUB_MODE=false
ROUNDS_MOCK_MODE=false
SOROBAN_CONTRACT_ID=...
SOROBAN_ADMIN_SECRET=...
SOROBAN_ORACLE_SECRET=...
SOROBAN_FAIL_CLOSED=true
DATABASE_URL=postgresql://...
```

- Live CoinGecko, on-chain bets, real DB.
- Closest to production; money paths abort if chain verification fails.

### 4. Hackathon / demo

```env
DATA_MODE=mock
BET_STUB_MODE=true
ROUNDS_MOCK_MODE=true
```

- No infrastructure needed. Run `npm run dev:hackathon`.

### 5. Split HTTP / worker deployment (`API_ONLY`)

**API replica (stateless HTTP + WebSocket node):**
```env
API_ONLY=true
DATA_MODE=live
DATABASE_URL=postgresql://...
REDIS_URL=redis://...
```

- Serves HTTP routes, WebSocket transport, and `SchedulerService` (outbox/retention).
- Skips `priceOracle` polling, `roundSchedulerService`, `oracleService`, and WebSocket price broadcast ticker.

**Worker replica (background schedulers + oracle):**
```env
API_ONLY=false
DATA_MODE=live
ROUND_SCHEDULER_ENABLED=true
AUTO_RESOLVE_ENABLED=true
DATABASE_URL=postgresql://...
REDIS_URL=redis://...
```

- Runs oracle polling, round scheduler, auto-resolution, and WebSocket price broadcasts.

---

## How the flags interact

```
┌──────────────────────────────────────────────────────────────────┐
│                        DATA_MODE                                 │
│  ┌─────────────┐                     ┌──────────────────────┐    │
│  │    mock      │                     │        live          │    │
│  │             │                     │                      │    │
│  │ Prices:     │                     │ Prices: CoinGecko    │    │
│  │   mockData  │                     │ Stats:  Prisma/DB    │    │
│  │ Stats:      │                     │                      │    │
│  │   MOCK_     │                     │                      │    │
│  │   PLATFORM_ │                     │                      │    │
│  │   STATS     │                     │                      │    │
│  └──────┬──────┘                     └──────────┬───────────┘    │
│         │                                       │                │
│         └─────── DATA_STORE ────────────────────┘                │
│                  auto: memory              auto: postgres         │
│                  (can override)            (can override)         │
└──────────────────────────────────────────────────────────────────┘

BET_STUB_MODE (independent of DATA_MODE)
  true  → stub bets (no chain)
  false → on-chain bets via Soroban

ROUNDS_MOCK_MODE (independent of DATA_MODE)
  true  → skip soroban + db, return mock rounds
  false → soroban → db → mock fallback chain
```

The three flags are **independent** — you can mix and match them:

- `DATA_MODE=live` + `BET_STUB_MODE=true` = real prices, stub bets
- `DATA_MODE=mock` + `BET_STUB_MODE=false` = mock prices, on-chain bets
- `ROUNDS_MOCK_MODE=true` + `DATA_MODE=live` = mock rounds, real prices/stats
- etc.

This independence lets you isolate exactly which external services are needed
for your current workflow.

---

## Where to find the implementation

| Flag | Primary implementation file(s) |
|---|---|
| `DATA_MODE` | `src/config/index.ts`, `src/services/priceService.ts`, `src/services/stats.service.ts` |
| `DATA_STORE` | `src/config/index.ts`, `src/repositories/` |
| `BET_STUB_MODE` | `src/services/bet.service.ts` |
| `ROUNDS_MOCK_MODE` | `src/config/index.ts`, `src/services/round.service.ts` |
| `API_ONLY` | `src/index.ts` (`isApiOnlyMode`, `startServer`) |
| `SOROBAN_FAIL_CLOSED` | `src/config/index.ts`, `src/services/soroban.service.ts` |
| Mock data | `src/data/mockData.ts` |

---

## Environment file templates

- **`.env.example`** — Full production-ready template with all flags and documentation.
- **`.env.hackathon.example`** — Minimal template for hackathon/demo mode (mock data, no DB).

Both files are in the repository root and include these flags with inline comments.

---

## Docker Deployment Profiles & Soroban Bindings

The multi-stage `Dockerfile` packages both full production (with live Soroban contracts and database migrations) and lightweight hackathon/API-only deployment profiles.

### Vendored Bindings & Dependency Resolution
- The dependency `@tevalabs/xelma-bindings` is declared via `"file:vendor/xelma-bindings"`.
- The `Dockerfile` explicitly copies `./vendor` in both `deps` and `runner` stages to guarantee offline/container build resolution.
- `docker/entrypoint.sh` executes `scripts/install-bindings.js --check` when `DATA_MODE=live` or `BET_STUB_MODE=false` before booting the API server.

### Container Profiles
| Profile | Environment Configuration | Entrypoint Behavior |
|---|---|---|
| **Full Production (Live)** | `DATA_MODE=live`, `BET_STUB_MODE=false`, `API_MODE=full` | Verifies Soroban bindings, applies Prisma migrations, and boots full app `dist/index.js`. |
| **Demo / Hackathon** | `DATA_MODE=mock`, `API_MODE=hackathon`, `RUN_MIGRATIONS=false` | Boots lightweight mock demo server `dist/server.js` without requiring external database or Soroban keys. |
| **API Only** | `API_ONLY=true`, `BET_STUB_MODE=true` | Boots standard API server without running background schedulers or oracle loops. |

---

## Kubernetes Readiness vs Liveness Probes

Kubernetes relies on two distinct probe mechanisms to manage container lifecycles and traffic routing: **Liveness Probes** and **Readiness Probes**. Configuring these incorrectly can cause cascading failure loops in production.

### Key Conceptual Differences

| Probe Type | Purpose | Failure Consequence | Recommended Endpoint |
|---|---|---|---|
| **Liveness Probe** | Detects if the Node.js process is stuck, deadlocked, or unresponsive. | **Container restart** (Kubelet kills the container and initiates restart backoff). | `GET /health/live` (Full mode) or `GET /api/live` (Hackathon mode) |
| **Readiness Probe** | Detects whether the backend container is ready to accept incoming user traffic. | **Traffic isolation** (Pod removed from Service endpoints; no restarts). | `GET /health/ready` (Full mode) / `GET /api/ready` (Hackathon mode) |

> [!WARNING]
> **Never probe downstream dependencies (PostgreSQL, Redis, Soroban RPC) in a Liveness Probe!**
> If an external database or network connection has a transient 10-second outage, a deep liveness check fails and triggers pod restarts across all replicas simultaneously. This exacerbates cluster congestion ("restart storm"). External dependencies must **only** be checked in Readiness Probes.

---

### Endpoint Semantics by Mode

#### 1. Full Backend Mode (`src/index.ts`, `API_MODE=full`)

- **Liveness (`GET /health/live`)**:
  - Returns `200 OK` with `data.status: "alive"` without querying downstream services.
- **Readiness (`GET /health/ready`)**:
  - Evaluates Prisma PostgreSQL connection, Redis cache ping, Soroban RPC initialization, and Price Oracle staleness.
  - Status semantics:
    - `healthy` (`200 OK`): All services online and operational.
    - `degraded` (`200 OK`): Non-critical dependency (e.g. stale price oracle, uninitialized Soroban testnet) is impaired, but backend can still serve requests.
    - `unhealthy` (`503 Service Unavailable`): Critical dependency (PostgreSQL database) unreachable. Pod is immediately removed from load balancing until database connectivity recovers.

- **Legacy health (`GET /health`)** continues to report dependency status with HTTP 200.

Docker uses liveness by default. The full Compose and Render services use readiness to detect an unavailable PostgreSQL database.

#### 2. Hackathon / Mock Mode (`src/server.ts`, `API_MODE=hackathon`)

- **Liveness (`GET /api/live`)** is used by Docker, Compose, and Render.
- **Readiness (`GET /api/ready`)** returns HTTP 503 when PostgreSQL is configured via `DATA_STORE=postgres` and unavailable.
- **Demo health (`GET /api/health`)** returns lightweight process and configured dependency status.

---

### Kubernetes Manifest Examples

#### Production Deployment (`full` mode)

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: xelma-backend
  labels:
    app: xelma-backend
spec:
  replicas: 3
  selector:
    matchLabels:
      app: xelma-backend
  template:
    metadata:
      labels:
        app: xelma-backend
    spec:
      containers:
        - name: api
          image: ghcr.io/tevalabs/xelma-backend:latest
          ports:
            - containerPort: 3000
          env:
            - name: NODE_ENV
              value: "production"
            - name: DATA_MODE
              value: "live"
            - name: BET_STUB_MODE
              value: "false"
            - name: SOROBAN_FAIL_CLOSED
              value: "true"
          # Liveness: checks that the process is alive. Never check DB here!
          livenessProbe:
            httpGet:
              path: /health/live
              port: 3000
            initialDelaySeconds: 15
            periodSeconds: 10
            timeoutSeconds: 3
            failureThreshold: 3
          # Readiness: checks database, redis, soroban, and price feeds
          readinessProbe:
            httpGet:
              path: /health/ready
              port: 3000
            initialDelaySeconds: 10
            periodSeconds: 10
            timeoutSeconds: 5
            failureThreshold: 2
```

#### Demo / Hackathon Deployment (`hackathon` mode)

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: xelma-hackathon
spec:
  replicas: 1
  template:
    spec:
      containers:
        - name: hackathon-api
          image: ghcr.io/tevalabs/xelma-backend:latest
          ports:
            - containerPort: 3001
          env:
            - name: API_MODE
              value: "hackathon"
            - name: DATA_MODE
              value: "mock"
          livenessProbe:
            httpGet:
              path: /api/live
              port: 3001
            initialDelaySeconds: 10
            periodSeconds: 10
            timeoutSeconds: 3
          readinessProbe:
            httpGet:
              path: /api/ready
              port: 3001
            initialDelaySeconds: 5
            periodSeconds: 10
            timeoutSeconds: 3
```
