/**
 * Infrastructure wiring contract tests.
 *
 * Issue #1051: the CI integration job must provide PostgreSQL and apply the
 * Prisma migrations before any integration suite runs.
 * Issue #1048: the Compose `api` service (full API) must reach the bundled
 * Redis instance through `REDIS_URL`.
 *
 * These assertions read the committed configuration, so they run in the unit
 * project without Docker, PostgreSQL or Redis, and fail fast if the wiring is
 * removed or reordered.
 */
import { describe, it, expect } from "@jest/globals";
import { readFileSync } from "fs";
import { resolve } from "path";

const repoRoot = resolve(__dirname, "../..");

function readConfig(file: string): string {
  return readFileSync(resolve(repoRoot, file), "utf8").replace(/\r\n/g, "\n");
}

/**
 * Extracts a top-level YAML mapping block (2-space indent) for `name` — a
 * Compose service or a workflow job — up to the next sibling key.
 */
function blockOf(text: string, name: string): string {
  const header = `\n  ${name}:\n`;
  const start = text.indexOf(header);
  if (start === -1) return "";
  const body = text.slice(start + header.length);
  const next = body.search(/\n {2}[A-Za-z0-9_-]+:\n/);
  return next === -1 ? body : body.slice(0, next + 1);
}

describe("docker compose full API <-> Redis wiring (#1048)", () => {
  const compose = readConfig("docker-compose.yml");
  const redisService = blockOf(compose, "redis");
  const apiService = blockOf(compose, "api");

  it("defines a Redis service with a health check", () => {
    expect(redisService).toMatch(/image:\s*redis:7/);
    expect(redisService).toContain("redis-cli");
    expect(redisService).toContain("ping");
  });

  it("gives the full API a REDIS_URL defaulting to the compose Redis", () => {
    expect(apiService).toContain(
      "REDIS_URL: ${REDIS_URL:-redis://redis:6379}",
    );
    // The in-container URL must never point the API at its own localhost.
    expect(apiService).not.toContain("REDIS_URL: redis://localhost");
  });

  it("waits for Redis to become healthy before starting the API", () => {
    expect(apiService).toMatch(
      /depends_on:[\s\S]*redis:\s*\n\s*condition: service_healthy/,
    );
  });

  it("documents the in-network Redis URL in the compose env template", () => {
    expect(readConfig(".env.docker.example")).toContain(
      "REDIS_URL=redis://redis:6379",
    );
  });
});

describe("CI integration job <-> PostgreSQL/Redis wiring (#1051)", () => {
  const workflow = readConfig(".github/workflows/ci.yml");
  const integrationJob = blockOf(workflow, "test-integration");

  it("runs the integration suites in a dedicated job", () => {
    expect(integrationJob).toContain("npm run test:integration");
  });

  it("provides PostgreSQL and Redis service containers", () => {
    expect(integrationJob).toMatch(
      /postgres:[\s\S]*image:\s*public\.ecr\.aws\/docker\/library\/postgres:16/,
    );
    expect(integrationJob).toMatch(/redis:[\s\S]*image:\s*redis:7-alpine/);
  });

  it("points the suites at the service containers", () => {
    expect(integrationJob).toContain(
      "DATABASE_URL: postgresql://postgres:postgres@localhost:5432/xelma_ci",
    );
    expect(integrationJob).toContain("REDIS_URL: redis://localhost:6379");
    expect(integrationJob).toContain('RUN_DB_TESTS: "true"');
  });

  it("generates the Prisma client and applies migrations before the suites", () => {
    const generateAt = integrationJob.indexOf("prisma generate");
    const migrateAt = integrationJob.indexOf("prisma migrate deploy");
    const testAt = integrationJob.indexOf("npm run test:integration");

    expect(generateAt).toBeGreaterThan(-1);
    expect(migrateAt).toBeGreaterThan(-1);
    expect(testAt).toBeGreaterThan(-1);
    expect(generateAt).toBeLessThan(migrateAt);
    expect(migrateAt).toBeLessThan(testAt);
  });
});
