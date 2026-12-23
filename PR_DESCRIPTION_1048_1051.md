# fix: integrate PostgreSQL CI and Redis configuration for full API

## Summary

This PR makes the database and Redis integration paths real and verifiable:

- The `test-integration` GitHub Actions job now runs against **both** a
  PostgreSQL 16 service and a Redis 7 service, generates the Prisma client,
  applies migrations and confirms there are no pending migrations before any
  integration suite starts.
- The full API in `docker-compose.yml` reaches Redis through `REDIS_URL`,
  which now follows the same `${VAR:-default}` convention as `DATABASE_URL`
  so an external/managed Redis can be supplied without editing the file.
- A new configuration contract test locks both wirings in place, and the
  testing/Docker documentation matches the commands that actually exist.

Closes #1051
Closes #1048

## Problem addressed

**#1051 — PostgreSQL in CI.** The integration Jest project contains
database-backed suites, but the CI job only provided PostgreSQL. The
Redis-backed integration suites (`redis-adapter.spec.ts`,
`rate-limit-redis-store.integration.spec.ts`) skip themselves whenever
`REDIS_URL` is unset, and nothing in CI proved that migrations had been
applied before the suites ran. Locally, with PostgreSQL and Redis available,
those suites pass; without `REDIS_URL` they are skipped, which is exactly the
gap the issue reports.

**#1048 — Redis for the full API.** The base branch already defined a `redis`
service and a `depends_on` entry, but the wiring was unverified and could not
be pointed at an external Redis. The documented Compose command
(`docker compose --profile full up --build`) referenced a profile that does
not exist in `docker-compose.yml`, and the test comments repeated the same
invalid command, so contributors following the docs could not start the stack
as described.

## Implementation details — issue #1051

`.github/workflows/ci.yml`, job `test-integration`:

1. Adds a `redis:7-alpine` service container on port 6379 with a
   `redis-cli ping` health check, next to the existing PostgreSQL 16 service.
2. Exports `REDIS_URL: redis://localhost:6379` for the job and for the test
   step, so the Redis suites execute instead of skipping.
3. Renames the migration step to **Generate Prisma client and run database
   migrations** and runs:
   - `npx prisma generate`
   - `npx prisma migrate deploy`
   - `npx prisma migrate status` (fails the job if any migration is still
     pending)
4. Keeps `DATABASE_URL`, `RUN_DB_TESTS` and the existing PostgreSQL service
   unchanged, and leaves the other CI jobs (lint, scorecard, build,
   contract-drift, unit, hackathon HTTP) untouched.

## Implementation details — issue #1048

`docker-compose.yml`:

- `api.environment.REDIS_URL` is now
  `${REDIS_URL:-redis://redis:6379}` — the bundled Redis remains the default
  in-container address, while an operator can point the full API at an
  external/managed Redis using the same environment convention already used
  by `DATABASE_URL`.
- The existing `redis` service, its health check and
  `depends_on: redis: condition: service_healthy` are preserved.

Documentation:

- `README.md` removes the non-existent `--profile full` command, documents
  that the default Compose stack is API + PostgreSQL + Redis, adds an
  **Overriding `REDIS_URL` (External Redis)** section, and states the real
  prerequisites for `npm run test:integration` (PostgreSQL, plus Redis for the
  Redis suites) and what the CI job provides.
- `CLAUDE.md` and the `redis-adapter.spec.ts` instructions now describe the
  PostgreSQL 16 + Redis 7 service containers and use the valid
  `docker compose up -d redis` command.

Regression coverage:

- New `src/tests/infra-config.spec.ts` (unit project, no Docker required)
  asserts that the Compose `redis` service exists with a health check, that
  the `api` service has the `REDIS_URL` default and `depends_on` health
  condition, that the env template documents the in-network URL, and that the
  CI integration job has PostgreSQL + Redis services and runs
  `prisma generate` → `prisma migrate deploy` → `test:integration` in that
  order.

## Tests performed and actual results

Environment: Node.js v24.22.1 (CI uses Node 22), PostgreSQL 16.16 and Redis
7.2.5 running locally, no Docker daemon available. All commands below were
executed in this workspace.

| Check | Command | Result |
| --- | --- | --- |
| Migrations | `npx prisma migrate deploy` | **PASS** — all 15 migrations applied |
| DB/Redis integration suites | `npx jest --selectProjects integration --testPathPattern='(redis-adapter\|rate-limit-redis-store\.integration\|stats-rebuild\.integration\|db-pool-config\|tournament-lifecycle)\.spec\.ts'` with `DATABASE_URL` + `REDIS_URL` | **PASS** — 5/5 suites, 19/19 tests |
| Redis suites without `REDIS_URL` (control) | same pattern for the two Redis suites, `REDIS_URL` unset | 2 suites / 6 tests **skipped** (the behaviour this PR removes in CI) |
| New config contract test | `npx jest --selectProjects unit --testPathPattern=infra-config` | **PASS** — 8/8 tests |
| Type check | `npm run lint` (`tsc --noEmit`) | **PASS** |
| ESLint (changed test files) | `npx eslint src/tests/infra-config.spec.ts src/tests/redis-adapter.spec.ts` | **PASS** |
| Build | `npm run build` | **PASS** |
| Compose validation | `docker compose config` (Compose v5.8.1, default env) | **PASS** — `REDIS_URL: redis://redis:6379`, `depends_on` conditions intact |
| Compose override | `REDIS_URL=rediss://cache.example.com:6379 docker compose config` | **PASS** — override resolves to `rediss://cache.example.com:6379` |
| Redis client against live Redis | `checkRedisHealth()` from `src/lib/redis` with `REDIS_URL=redis://127.0.0.1:6379` | **PASS** — `{"status":"healthy","durationMs":65}` |
| Redis client with unreachable URL | same with `REDIS_URL=redis://127.0.0.1:1` | **PASS** — reports `{"status":"unavailable"}` (fail-path behaves as designed) |
| Full unit project | `npx jest --selectProjects unit --ci` | **13 failed / 140 passed suites; 37 failed / 1497 passed tests** — all failures are pre-existing and unrelated (see limitations); the new spec passes |
| Full integration project | `npx jest --selectProjects integration --ci` with PostgreSQL + Redis | **25 failed / 21 passed suites; 124 failed / 415 passed tests** — all failures are pre-existing (see limitations); the DB/Redis suites listed above pass |

## Files changed

- `.github/workflows/ci.yml` — Redis service, `REDIS_URL`, Prisma
  generate/migrate/status before integration tests.
- `docker-compose.yml` — `REDIS_URL` default with environment override.
- `README.md` — corrected Compose commands, external-Redis override section,
  integration-test prerequisites and CI service description.
- `CLAUDE.md` — testing prerequisites and CI services.
- `src/tests/redis-adapter.spec.ts` — corrected local run instructions.
- `src/tests/infra-config.spec.ts` — **new** configuration contract tests for
  both issues.
- `PR_DESCRIPTION_1048_1051.md` — this description.

## Limitations and remaining concerns

- **Pre-existing test failures on the base branch.** The unit project has 13
  failing suites (e.g. `deprecation-headers`, `prediction.service`,
  `outbox-prediction`, `stub-idempotency-no-redis`) and the integration
  project has 25 failing suites (e.g. `security.spec.ts` mocks the removed
  module path `../middleware/rateLimiter`, and several bet/round suites mock
  Prisma transactions without `round.findFirst`). These are unrelated to
  PostgreSQL/Redis wiring, were present before this change, and were left
  untouched to keep this PR scoped. They mean `npm run ci` is red on the base
  branch independently of this PR.
- **Docker containers were not started**: no Docker daemon is available in
  this environment. The Compose file was validated with
  `docker compose config` (including both the default and override
  interpolation), and the referenced image tags follow the existing
  PostgreSQL service pattern; actual container startup must be confirmed on a
  Docker-capable host or in CI.
- **Full API boot could not be exercised end-to-end locally**: `node
  dist/index.js` aborts while loading the vendored
  `vendor/xelma-bindings/dist/cjs/index.js` (ESM `import` syntax in a CJS
  build). This is a pre-existing packaging issue unrelated to this PR; Redis
  connectivity was therefore verified through the application's own Redis
  client and through the two Redis integration suites instead.
- **CI was not executed remotely** from this workspace; the workflow changes
  are validated structurally (YAML parse + contract test) and locally with the
  same service versions. The first PR run is the real end-to-end CI check.
