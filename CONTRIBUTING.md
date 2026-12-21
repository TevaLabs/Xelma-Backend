# Contributing to Xelma Backend

Thanks for contributing! This guide covers the essentials. For deeper architecture
details, see [docs/architecture.md](docs/architecture.md) and the [README](README.md).

## Entrypoints and the app factory

The repo ships **two Express applications**, but only **one** of them owns HTTP
wiring. [`src/app-factory.ts`](src/app-factory.ts) builds both; the entrypoints
only choose a mode.

| Command | Entrypoint | Mode | Use when |
| --- | --- | --- | --- |
| `npm run dev` | `src/index.ts` | `full` | **Default.** Full backend — real DB, WebSocket, Soroban. Almost all work belongs here. |
| `npm run dev:hackathon` | `src/server.ts` → `src/app.ts` | `hackathon` | Mock/demo app, no database. |

```ts
// src/index.ts
createAppFromFactory({ mode: 'full' });

// src/app.ts
createAppFromFactory({ mode: 'hackathon' });
```

Route mounting, middleware order, CORS, security headers, rate limiting, the
OpenAPI spec and the error handlers all live in the factory. **Adding a route in
one entrypoint but not the other is no longer possible by accident** — the two
apps read the same mounting code, and everything that differs is an explicit
feature flag.

### Feature flags

Every surface that exists in only one app is a flag on `AppFeatures` in
[`src/app-factory.ts`](src/app-factory.ts):

| Flag | Surface it gates | `full` | `hackathon` |
| --- | --- | --- | --- |
| `auth` | `/api/auth/*` — wallet challenge/connect | on | on |
| `predictions` | `/api/predictions/*` | on | off |
| `education` | `/api/education/*` | on | off |
| `errorCatalog` | `GET /api/errors` | on | off |
| `adminRoutes` | `/api/admin/metrics`, `/api/admin/cors-diagnostics`, `/api/admin/dead-letter` | on | off |
| `versionedAlias` | mirrors every `/api/*` route under `/api/v1/*` | on | off |
| `deprecationHeaders` | `Deprecation` / `Sunset` / `Link` headers on unversioned `/api/*` | on | off |
| `globalApiRateLimit` | applies the read/write limiters to all of `/api` | off | on |
| `platformStats` | `GET /api/stats` | off | on |
| `multiplayerSocial` | `/api/chat`, `/api/notifications` (also gated by `ENABLE_MULTIPLAYER_SOCIAL`) | on | on |
| `legacyPriceEndpoint` | `GET /api/price` (single-asset XLM) | on | off |
| `rootBanner` | `GET /` welcome banner | on | off |
| `apiDocs` | Swagger UI and `/api-docs.json` | on | on |

Two further differences are driven by the mode rather than a flag, because the
two apps deliberately serve different implementations:

| Surface | `full` | `hackathon` |
| --- | --- | --- |
| Rounds router | `src/routes/rounds.routes.ts` (production) | `src/routes/rounds.ts` (mock) |
| Leaderboard router | `src/routes/leaderboard.routes.ts` | `src/routes/leaderboard.ts` |
| Prices router | `src/routes/prices.ts` (owns `getPricesHandler`) | `src/routes/index.ts` (same handler, hackathon OpenAPI docs) |
| Health mount | `GET /health` | `GET /api`, `GET /api/health` |
| OpenAPI spec | `src/docs/openapi.ts` | `src/docs/hackathon-openapi.ts` |
| Error handler | `middleware/errorHandler.middleware.ts` | `middleware/errorHandler.ts` |

Security headers are *not* mode-dependent: both apps register the shared
`middleware/securityHeaders.middleware.ts` (helmet plus an explicit CSP,
`X-XSS-Protection` and `Permissions-Policy`).

Flags can be overridden per call, which is mostly useful in tests:

```ts
createApp({ mode: 'full', features: { adminRoutes: false } });
```

### Adding a route

1. Add it to `mountApiRoutes()` in `src/app-factory.ts`. It is then served by
   **both** apps and mirrored under `/api/v1` automatically.
2. If it should exist in only one app, gate it behind a feature flag — add a new
   one to `AppFeatures` if none fits.
3. Add a matching entry to `PARITY_ALLOWLIST` in
   [`src/security/route-parity.registry.ts`](src/security/route-parity.registry.ts),
   including the `flag` field naming the flag responsible.

`src/tests/route-parity.spec.ts` fails if a route appears in one app without an
allowlist entry, if an allowlist entry goes stale, or if an entry has no `flag`
or `reason`. That test is the guard against the drift this structure exists to
prevent.

**Always verify your change on the default `npm run dev` path before opening a PR.**
If your change touches functionality shared by both apps, verify it on the
hackathon entrypoint too.

## Development workflow

```bash
npm ci                 # install dependencies
npm run db:prepare     # generate the Prisma client and apply all migrations
npm run dev            # start the default (production) dev server

npm run lint           # type-check (tsc --noEmit)
npm test               # run the test suite
npm run build          # compile to dist/
```

## Running a single test file

Jest discovers `*.spec.ts` files under `src/` (nearly all live in
`src/tests/*.spec.ts`, plus [`src/__tests__/error.spec.ts`](src/__tests__/error.spec.ts);
[`src/tests/hackathon.test.ts`](src/tests/hackathon.test.ts) is a standalone
`node:test` script run with `npm run test:hackathon`, not Jest).

Run a single file directly with `npx jest`:

```bash
npx jest src/tests/education-tip.service.spec.ts
# or filter by substring
npx jest --testPathPattern="education-tip"
```

### Selecting the `unit` vs `integration` project

[`jest.config.ts`](jest.config.ts) defines two named Jest projects under
`projects`:

- **`unit`** (`displayName: "unit"`) — matches `**/*.spec.ts` under
  `src/`, excluding every filename in `integrationTestFiles` via
  `testPathIgnorePatterns`. Selected by `npm run test:unit`
  (`jest --selectProjects unit`).
- **`integration`** (`displayName: "integration"`) — matches only the
  filenames listed in `integrationTestFiles` in
  [`jest.config.ts`](jest.config.ts). Selected by `npm run test:integration`
  (`jest --selectProjects integration`).

Because `--selectProjects` accepts multiple project names, placing a file path
*after* `--selectProjects unit` (including `npm run test:unit -- src/tests/...`)
makes Jest treat the file path as another project name and run the **entire**
project. Put the file path **before** `--selectProjects`, or use
`--testPathPattern`:

```bash
# Single unit test file
npx jest src/tests/education-tip.service.spec.ts --selectProjects unit
npx jest --selectProjects unit --testPathPattern="education-tip\.service\.spec\.ts"
npm run test:unit -- --testPathPattern="education-tip\.service\.spec\.ts"

# Single integration test file
npx jest src/tests/auth-race.spec.ts --selectProjects integration
npx jest --selectProjects integration --testPathPattern="auth-race\.spec\.ts"
npm run test:integration -- --testPathPattern="auth-race\.spec\.ts"
```

Omit `--coverage` (used by `npm run test:unit:coverage` and
`npm run test:coverage`) when running a single file, because
[`jest.config.ts`](jest.config.ts) enforces repo-wide coverage thresholds.

### Environment setup and `.env.test`

Both Jest projects load [`jest.setup.js`](jest.setup.js) via `setupFiles`, so
`npx jest` runs with the same environment initialization as the `npm` test
scripts: it sets `NODE_ENV=test`, loads [`.env.test`](.env.test) (then `.env`
without overriding existing shell or CI variables), and provides fallback
`JWT_SECRET`, dummy `DATABASE_URL`, and `SOROBAN_*` fixture values when unset.

- Review [`.env.test`](.env.test) before running DB-backed tests (there is no
  separate `.env.test.example` file). Its default `DATABASE_URL`
  (`postgresql://xelma:xelma@localhost:5432/xelma`) matches
  [`docker-compose.yml`](docker-compose.yml); override `DATABASE_URL` in
  [`.env.test`](.env.test) or your shell if your local Postgres credentials differ.
- [`.github/workflows/ci.yml`](.github/workflows/ci.yml) sets `TEST_TYPE=unit`
  in the `test-unit` job and `RUN_DB_TESTS=true` in `test-integration`, whereas
  `package.json` runs Jest without those variables. Avoid setting
  `TEST_TYPE=unit` locally for [`src/tests/retention.service.spec.ts`](src/tests/retention.service.spec.ts),
  since [`src/lib/prisma.ts`](src/lib/prisma.ts) substitutes a partial mock
  client when `TEST_TYPE=unit`.

### Database requirement for integration tests

Database-backed integration suites require a running PostgreSQL server with
Prisma migrations applied (Redis-backed suites such as
[`src/tests/bets-idempotency-concurrency.spec.ts`](src/tests/bets-idempotency-concurrency.spec.ts)
and [`src/tests/redis-adapter.spec.ts`](src/tests/redis-adapter.spec.ts) also
need `docker compose up -d redis` and `REDIS_URL=redis://localhost:6379`):

```bash
# 1. Start PostgreSQL (add `redis` if the test requires Redis)
docker compose up -d postgres

# 2. Generate the Prisma client and apply migrations to the test database
#    (Prisma reads DATABASE_URL from .env or your shell, not .env.test)
DATABASE_URL="postgresql://xelma:xelma@localhost:5432/xelma" npm run db:prepare

# 3. Run the integration test file
npx jest src/tests/auth-race.spec.ts --selectProjects integration
```

## Database migrations

Prisma is the single database ORM and migration tool. The schema lives in
`prisma/schema.prisma`, and committed migrations live under
`prisma/migrations/`. Run `npm run db:prepare` to generate the Prisma client
and apply migrations, or use `npm run prisma:migrate` when changing the schema.
See the README "Migration story" section for more detail.

## Keeping the repo root clean

Accidental empty files at the repo root (e.g. `src*.ts` leftovers from misplacing
entries while creating new files) clutter search results and confuse contributors.
Before committing, run `git status --short` and delete any zero-byte or stray
`.ts` files that do not belong at the root. If your new file lives under `src/`,
make sure it is created there — not at the repository root.

## Opening a pull request

1. Branch off `main`.
2. Make your change and add tests.
3. Run `npm run lint` and `npm test` locally.
4. Fill out every section of the pull request template, including the
   **Affected endpoints** list and the entrypoint-verification checklist.
5. Reference the issue you are closing (`Closes #123`).

The pull request template is applied automatically to new PRs from
[.github/pull_request_template.md](.github/pull_request_template.md).

## Error responses

The envelope returned by the central error handler is published as a JSON Schema in
[`docs/error-response.schema.json`](docs/error-response.schema.json). Update the
schema when you change the handler. Some middleware (authentication, rate limiting)
still writes its own shorter error body, which the schema does not describe.

## Runtime modes

Before opening a PR, verify your change works under the appropriate runtime
mode flags. The authoritative matrix of `DATA_MODE`, `BET_STUB_MODE`,
`ROUNDS_MOCK_MODE`, and their interactions lives in
**[docs/runtime-modes.md](docs/runtime-modes.md)**.
