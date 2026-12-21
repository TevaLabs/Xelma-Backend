# Architecture

This document gives new contributors a quick map of the system: how requests
flow, where data lives, and where the Soroban blockchain boundary sits.

For the runtime-mode flag matrix (`DATA_MODE`, `BET_STUB_MODE`, etc.) see
[runtime-modes.md](runtime-modes.md).

---

## Entrypoints

### App factory

The repo ships **two Express applications** built from a single factory.
`src/app-factory.ts` owns all HTTP wiring — middleware, route mounting, CORS,
error handlers — and exposes a `createApp({ mode })` function. The
entrypoints only choose a mode.

| npm command | Entry file | Mode | Use when |
|---|---|---|---|
| `npm run dev` | `src/index.ts` | `full` | Default. Full backend — real DB, WebSocket, Soroban, schedulers. |
| `npm run dev:hackathon` | `src/server.ts` → `src/app.ts` | `hackathon` | Mock/demo app, no database required. |
| `npm start` / `npm run start:full` | `dist/index.js` | `full` | Production Render start (compiled). |
| `npm run start:hackathon` | `dist/server.js` | `hackathon` | Production Render hackathon profile (compiled). |

Both entrypoints create an HTTP server, initialize Socket.IO, and listen on
`PORT` (default 3000 for full, 3001 for hackathon). The full entrypoint also
starts the price oracle, round scheduler, and oracle settlement service.

The feature-flag surface that differs between modes is defined in
`AppFeatures` inside [`src/app-factory.ts`](../src/app-factory.ts) and
documented in the [CONTRIBUTING.md](../CONTRIBUTING.md) "Feature flags" table.

---

## Request flow

```
                          ┌──────────────────────────────┐
                          │        Express router         │
                          └──────────┬───────────────────┘
                                     │
                          ┌──────────▼───────────────────┐
                          │     Middleware stack           │
                          │  (auth, rate-limit, CORS,     │
                          │   helmet, request-id, logs)   │
                          └──────────┬───────────────────┘
                                     │
                    ┌────────────────▼────────────────────────┐
                    │            src/routes/                   │
                    │  Thin handlers that validate the        │
                    │  request and delegate to a service.     │
                    └──┬─────────┬────────────┬──────────────┘
                       │         │            │
            ┌──────────▼───┐ ┌──▼──────────┐ ┌▼───────────────┐
            │   Services    │ │   Prisma    │ │   Soroban      │
            │  (business    │ │   ORM       │ │   (blockchain)  │
            │   logic)      │ │             │ │                 │
            └──────┬────────┘ └──────┬──────┘ └───────┬────────┘
                   │                 │                 │
            ┌──────▼──────┐  ┌──────▼──────┐  ┌──────▼────────┐
            │ PostgreSQL   │  │ Stellar RPC │  │ CoinGecko     │
            │ (primary)    │  │ (on-chain)  │  │ (price feed)  │
            └─────────────┘  └─────────────┘  └───────────────┘
```

### Layers

| Layer | Directory | Responsibility |
|---|---|---|
| **Routes** | `src/routes/` | Parse request, run Zod validation, call a service, return JSON. No business logic. |
| **Services** | `src/services/` | All business rules, pricing math, payout calculation, lifecycle management. |
| **ORM** | `src/lib/prisma.ts` | Singleton Prisma client. All DB access goes through Prisma. |
| **Soroban** | `src/services/soroban.service.ts` | Smart-contract calls via vendored `@tevalabs/xelma-bindings`. |
| **Middleware** | `src/middleware/` | Auth (JWT), rate limiting, security headers, metrics, request-id. |

---

## Data stores

| Store | Purpose | Access |
|---|---|---|
| **PostgreSQL** | Users, rounds, predictions, bets, leaderboard, notifications, chat, audit logs, outbox events, idempotency keys. | Prisma ORM (`src/lib/prisma.ts`) |
| **Redis** | Socket.IO multi-instance adapter, distributed idempotency locks, scheduler leader election. | `redis` npm package; configured via `REDIS_URL` |
| **Soroban (Stellar)** | On-chain round creation, bet placement, and payout settlement. | `@tevalabs/xelma-bindings` vendored at `vendor/xelma-bindings` |
| **CoinGecko API** | Real-time XLM/USD price feed (polled every 10 s). | `src/services/oracle.ts` via axios |

### ORM ownership — where do I put a new table?

**Prisma is the single ORM and migration tool.** The schema is
[`prisma/schema.prisma`](../prisma/schema.prisma), migrations live in
[`prisma/migrations/`](../prisma/migrations/), and all database access goes
through [`src/lib/prisma.ts`](../src/lib/prisma.ts). Drizzle was removed; do
not add Drizzle schemas, configs, tables, seeds, or migrations.

| What you are adding or changing | Where it belongs | Details |
|---|---|---|
| A new core domain table | **Prisma** in `prisma/schema.prisma` | Users, rounds, predictions, bets, tournaments, notifications, chat, audit logs, outbox, idempotency keys. |
| A new hackathon/demo feature table | **Prisma** in `prisma/schema.prisma` | Prefer normal Prisma models. Reuse an existing legacy table only when it is the intended storage. |
| Existing `hackathon_*` mock tables | **Prisma models mapped to the legacy tables** | `MockRound` → `hackathon_rounds`, `MockLeaderboard` → `hackathon_users`, `MockBet` → `hackathon_bets`. `MockPlatformStat` uses the legacy `MockPlatformStat` table. Change columns in Prisma and add a migration. |
| A new Hackathon-*only* table with a tempting separate ORM | **Prisma**, not Drizzle | There is one migration and seed toolchain; an extra ORM recreates the dual-schema/dual-migration drift this repo removed. |

**Migration commands:**

```bash
npm run prisma:generate    # regenerate Prisma client after schema changes
npm run prisma:migrate     # create/apply a development migration
npm run db:migrate         # apply committed migrations (prisma migrate deploy)
npm run db:prepare         # generate client + apply committed migrations
```

When you add a table: edit `prisma/schema.prisma`, run
`npm run prisma:migrate` locally, and commit both the schema change and the
generated SQL under `prisma/migrations/`. Deployments and CI apply committed
migrations with `npm run db:prepare` / `npm run db:migrate`. Seed data uses
the same Prisma schema (`npm run db:seed:mock`, `npx prisma db seed`, or
`npm run db:seed:tournaments`). If a legacy `hackathon_*` table needs a column,
update its `Mock*` Prisma model and generate a migration — never introduce a
parallel ORM or direct ad-hoc schema change.

---

## Soroban boundary

The Soroban smart contract is the **settlement layer**. The backend calls it
for three operations:

1. **Round creation** — `sorobanService.createRound()` records the round on-chain.
2. **Bet placement** — `sorobanService.placeBet()` / `placePrecisionBet()` submits a transaction to the contract.
3. **Round resolution** — `sorobanService.resolveRound()` finalises the outcome and triggers payout distribution.

### Controlling flags

| Flag | Effect |
|---|---|
| `BET_STUB_MODE=true` (default) | Bets are recorded in PostgreSQL only; no on-chain calls. Use for local dev and demos. |
| `BET_STUB_MODE=false` | Bets are submitted to the Soroban contract. |
| `SOROBAN_FAIL_CLOSED=true` | Money paths (bet, resolve) abort if chain verification fails. Recommended for production. |
| `SOROBAN_FAIL_CLOSED=false` (default) | Chain failures are logged and settlement proceeds with DB-only data. |
| `SOROBAN_CONTRACT_ID` unset | Soroban service disables entirely; health endpoint shows `unavailable`. |

### Vendored bindings

The contract client is vendored at `vendor/xelma-bindings` and pinned by
[`bindings.pin.json`](../bindings.pin.json). The startup validator
(`src/utils/bindings-validator.ts`) checks that the vendored commit matches
the pin. See [bindings-upgrade.md](bindings-upgrade.md) before changing
anything under `vendor/`.

### Money-path safety

All balance/amount fields use `Decimal(20,8)` in Prisma. Financial math must
use the utilities in `src/utils/decimal.util.ts` — never native JS floats.

---

## Observability

`GET /health` provides liveness/readiness checks. When `REDIS_URL` is set, a
Redis ping failure (`degraded`/`unavailable`) makes the overall status
`degraded`; set `HEALTH_REDIS_FAILURE_STATUS=unhealthy` to make it `unhealthy`
(HTTP 503). Without `REDIS_URL`, Redis is reported as `bypassed` and does not
lower the status.

`GET /metrics` exports outbox backlog gauges (`outbox_pending_count`,
`outbox_processing_count`, `outbox_backlog_max_age_seconds`) refreshed by the
outbox poller. `GET /metrics` serves
Prometheus text exposition from `src/routes/metrics.routes.ts` and is gated by
`requirePublicMetricsAuth`: anonymous scrape is available only when no token is
configured and `NODE_ENV != production`. Otherwise a `METRICS_SCRAPE_TOKEN`
(legacy alias `METRICS_BEARER_TOKEN`) bearer token or an Admin JWT is required.
See the README's "Metrics contract" section for Prometheus/Render wiring.

## Socket.IO

The HTTP app factory does not own the socket transport. `src/index.ts`
attaches Socket.IO to the HTTP server and delegates emits to
`src/services/websocket.service.ts`. Routes and services emit domain events
(`bet:accepted`, `bet:confirmed`, `notification:new`, ...) through that
service; it handles per-user/per-room fan-out and the Redis adapter for
multi-instance deployments (`REDIS_URL`). Hackathon mode can use lightweight
socket demo behavior via config.

## Outbox and DLQ

Side effects that must survive a crash (notifications, socket emits, bet
events) are persisted as `OutboxEvent` rows in the same database transaction
as the business change. `src/services/outbox.service.ts` polls `PENDING`
rows, claims them as `PROCESSING`, dispatches them, and marks them
`PROCESSED`. Failed dispatches increment `attempts` and return to `PENDING`;
once `OUTBOX_MAX_ATTEMPTS` is reached the row is escalated to `FailedDispatch`
in the dead-letter queue (DLQ).

A worker that dies mid-dispatch leaves a row in `PROCESSING`.
`processOutbox()` reclaims rows stalled past
`OUTBOX_PROCESSING_LEASE_SECONDS` (default 60) back to `PENDING`, or to
`FAILED` + DLQ when attempts are exhausted. A conditional `PROCESSING ->`
status update prevents concurrent reclaim of the same claim. The poller waits
`OUTBOX_RETRY_BACKOFF_SECONDS` before retrying. The lease should exceed expected
dispatch latency. Delivery is at least once, so a crash after a side effect but
before the completion write can cause redelivery.

`src/services/dead-letter-queue.service.ts` persists failed dispatches for
inspection and admin replay (`/api/admin/dead-letter`). The scheduler runs
`cleanupResolved()` daily to delete `RESOLVED` rows older than
`DLQ_RESOLVED_RETENTION_DAYS` (default 7). See `docs/runtime-modes.md` for
the retention and outbox lease settings.

## App-factory feature flag matrix

`AppFeatures` in `src/app-factory.ts` is the single source of truth for
routes that exist in only one mode. The current defaults are:

| Flag | Surface | `full` | `hackathon` |
|---|---|---|---|
| `auth` | `/api/auth/*` | on | on |
| `predictions` | `/api/predictions/*` | on | off |
| `education` | `/api/education/*` | on | off |
| `errorCatalog` | `/api/errors` | on | off |
| `adminRoutes` | `/api/admin/*` (metrics, DLQ, bet audit, runtime flags) | on | off |
| `corsDiagnostics` | `/api/admin/cors-diagnostics` (hackathon, env-gated) | on | env |
| `versionedAlias` | `/api/v1/*` mirror | on | off |
| `deprecationHeaders` | `Deprecation`/`Sunset` on `/api/*` | on | off |
| `globalApiRateLimit` | read/write limiters on all `/api` | off | on |
| `platformStats` | `/api/stats` | off | on |
| `multiplayerSocial` | `/api/chat`, `/api/notifications` (also env-gated) | on | on |
| `legacyPriceEndpoint` | `/api/price` | on | off |
| `rootBanner` | `GET /` welcome JSON | on | off |
| `apiDocs` | Swagger UI / OpenAPI JSON | on | on |

Flags can be overridden in tests via `createApp({ mode, features })`. The
matrix in [CONTRIBUTING.md](../CONTRIBUTING.md) mirrors these values; update
both when adding a flag.

## Adding a route

1. Add it to `mountApiRoutes()` in `src/app-factory.ts`. It is served by both apps and mirrored under `/api/v1` automatically.
2. If it should exist in only one app, gate it behind a feature flag — add a new one to `AppFeatures` if none fits.
3. Add a matching entry to `PARITY_ALLOWLIST` in `src/security/route-parity.registry.ts` with the responsible `flag` and a `reason`.
4. Add OpenAPI annotations and update `src/tests/route-parity.spec.ts` / contract tests where applicable.
5. Verify on `npm run dev` (full); also verify `npm run dev:hackathon` when the surface is shared or hackathon-specific.

`src/tests/route-parity.spec.ts` fails CI if a route appears in one app
without an allowlist entry, if an entry goes stale, or if an entry has no
`flag` or `reason`.

---

## See also

- [CONTRIBUTING.md](../CONTRIBUTING.md) — development workflow, feature flags, PR checklist.
- [runtime-modes.md](runtime-modes.md) — `DATA_MODE`, `BET_STUB_MODE`, `ROUNDS_MOCK_MODE` flag matrix.
- [bindings-upgrade.md](bindings-upgrade.md) — how to update vendored Soroban bindings.
- [README.md](../README.md) — full project documentation, endpoint list, environment setup.
