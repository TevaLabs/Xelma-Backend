import { describe, it, expect, jest, beforeEach } from "@jest/globals";
import { readFileSync } from "fs";
import { join } from "path";
import type { PrismaClient } from "@prisma/client";

jest.mock("../utils/logger", () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import { runMigrations } from "../db/migrate";
import { runSeed } from "../db/seed";

const loggerMock = (jest.requireMock("../utils/logger") as any).default as {
  info: jest.Mock;
  error: jest.Mock;
};

const root = join(__dirname, "..", "..");

function readScript(relativePath: string): string {
  return readFileSync(join(root, relativePath), "utf8").replace(/\r\n/g, "\n");
}

function fakePrisma(overrides: Record<string, any> = {}): PrismaClient {
  return {
    user: {
      upsert: jest.fn().mockResolvedValue({
        id: "user-1",
        walletAddress: "G_TEST_WALLET_ADDRESS_123456789",
        wins: 5,
        streak: 2,
        virtualBalance: 2500.5,
      }),
    },
    message: { findMany: jest.fn().mockResolvedValue([{}, {}]) },
    tournament: { upsert: jest.fn().mockResolvedValue({}) },
    $disconnect: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  } as unknown as PrismaClient;
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe("src/db scripts use the shared logger (Issue #1219)", () => {
  it.each(["src/db/migrate.ts", "src/db/seed.ts"])(
    "%s contains no console.* calls",
    (path) => {
      expect(readScript(path)).not.toMatch(
        /\bconsole\.(log|error|warn|info|debug|trace)\b/,
      );
    },
  );

  it.each(["src/db/migrate.ts", "src/db/seed.ts"])(
    "%s imports the shared logger and uses info/error",
    (path) => {
      const source = readScript(path);
      expect(source).toMatch(/from ['"]\.\.\/utils\/logger['"]/);
      expect(source).toMatch(/logger\.info\(/);
      expect(source).toMatch(/logger\.error\(/);
    },
  );

  it("keeps both scripts reachable through npm scripts", () => {
    const pkg = JSON.parse(readScript("package.json"));
    expect(pkg.scripts["db:migrate:script"]).toContain("src/db/migrate.ts");
    expect(pkg.scripts["db:seed"]).toContain("src/db/seed.ts");
    // The deploy entrypoint still applies Prisma migrations directly.
    expect(pkg.scripts["db:migrate"]).toBe("prisma migrate deploy");
  });
});

describe("runMigrations", () => {
  it("returns 0 and logs completion when prisma succeeds", () => {
    const spawn = jest.fn().mockReturnValue({ status: 0, error: undefined });

    expect(runMigrations(spawn as any)).toBe(0);
    expect(spawn).toHaveBeenCalledWith(
      "npx",
      ["prisma", "migrate", "deploy"],
      expect.objectContaining({ stdio: "inherit" }),
    );
    expect(loggerMock.info).toHaveBeenCalledWith(
      "Running database migrations...",
    );
    expect(loggerMock.info).toHaveBeenCalledWith(
      "Database migrations completed successfully!",
    );
    expect(loggerMock.error).not.toHaveBeenCalled();
  });

  it("returns the child exit code when prisma fails", () => {
    const spawn = jest.fn().mockReturnValue({ status: 2, error: undefined });

    expect(runMigrations(spawn as any)).toBe(2);
    expect(loggerMock.error).toHaveBeenCalledWith(
      "Database migration failed",
      { exitCode: 2 },
    );
  });

  it("returns 1 when the child process cannot be started", () => {
    const spawn = jest
      .fn()
      .mockReturnValue({ status: null, error: new Error("npx not found") });

    expect(runMigrations(spawn as any)).toBe(1);
    expect(loggerMock.error).toHaveBeenCalledWith(
      "Database migration failed",
      { error: "npx not found" },
    );
  });

  it("returns 1 when the child is terminated without an exit code", () => {
    const spawn = jest.fn().mockReturnValue({ status: null, error: undefined });

    expect(runMigrations(spawn as any)).toBe(1);
    expect(loggerMock.error).toHaveBeenCalledWith(
      "Database migration failed",
      { exitCode: 1 },
    );
  });
});

describe("runSeed", () => {
  it("returns 0, seeds demo data, and disconnects on success", async () => {
    const prisma = fakePrisma();

    await expect(runSeed(prisma)).resolves.toBe(0);

    expect(loggerMock.info).toHaveBeenCalledWith("🌱 Starting seed...");
    expect(loggerMock.info).toHaveBeenCalledWith(
      "✅ Seeded 3 demo tournaments.",
    );
    expect(loggerMock.error).not.toHaveBeenCalled();
    // One demo user plus the ADMIN and ORACLE demo roles.
    expect((prisma as any).user.upsert).toHaveBeenCalledTimes(3);
    expect((prisma as any).tournament.upsert).toHaveBeenCalledTimes(3);
    expect((prisma as any).$disconnect).toHaveBeenCalledTimes(1);
  });

  it("returns 1, logs the failure, and disconnects when seeding fails", async () => {
    const prisma = fakePrisma({
      user: { upsert: jest.fn().mockRejectedValue(new Error("db down")) },
    });

    await expect(runSeed(prisma)).resolves.toBe(1);

    expect(loggerMock.error).toHaveBeenCalledWith("Seeding failed", {
      error: "db down",
    });
    expect((prisma as any).$disconnect).toHaveBeenCalledTimes(1);
  });
});
