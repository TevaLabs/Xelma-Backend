/**
 * Route-level tests for the ENABLE_CHAT_WRITE kill switch (Issue #1166).
 *
 * Verifies:
 *   - ENABLE_CHAT_WRITE=false blocks POST /api/chat/send with 503 and
 *     CHAT_WRITE_DISABLED, and does not create a message.
 *   - ENABLE_CHAT_WRITE=false leaves GET /api/chat/history working.
 *   - ENABLE_CHAT_WRITE=true (default) allows writes.
 *
 * Uses a mocked config module so the flag can be flipped between requests.
 */
import { describe, it, expect, beforeAll, beforeEach } from "@jest/globals";
import request from "supertest";
import { UserRole } from "@prisma/client";
import { Express } from "express";
import { generateToken } from "../utils/jwt.util";

const USER_ID = "chat-flag-user";
const WALLET = "GCHATFLAGUSERWALLETADDRESS____________________";

const mockUserFindUnique = jest.fn();
const mockMessageCreate = jest.fn();
const mockMessageFindMany = jest.fn();
const mockMessageCount = jest.fn();
const mockEmitChatMessage = jest.fn();

jest.mock("../lib/prisma", () => ({
  prisma: {
    user: { findUnique: (...args: any[]) => mockUserFindUnique(...args) },
    message: {
      create: (...args: any[]) => mockMessageCreate(...args),
      findMany: (...args: any[]) => mockMessageFindMany(...args),
      count: (...args: any[]) => mockMessageCount(...args),
    },
    $disconnect: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.mock("../services/websocket.service", () => ({
  __esModule: true,
  default: {
    emitChatMessage: (...args: any[]) => mockEmitChatMessage(...args),
  },
}));

jest.mock("../middleware/rateLimiter.middleware", () => {
  const pass = (_req: any, _res: any, next: any) => next();
  return {
    apiRateLimiter: pass,
    writeRateLimiter: pass,
    challengeRateLimiter: pass,
    connectRateLimiter: pass,
    authRateLimiter: pass,
    chatMessageRateLimiter: pass,
    predictionRateLimiter: pass,
    batchPredictionRateLimiter: pass,
    batchLeaderboardRateLimiter: pass,
    adminRoundRateLimiter: pass,
    oracleResolveRateLimiter: pass,
    betRateLimiter: pass,
  };
});

const mockConfigState = { enableChatWrite: true };

jest.mock("../config", () => ({
  __esModule: true,
  default: {
    app: {
      port: 3000,
      nodeEnv: "test",
      clientUrl: "*",
      logLevel: "info",
      apiOnly: false,
      roundsMockMode: false,
      dataMode: "mock",
      dataStore: "postgres",
      enableSimulation: false,
      enableMultiplayerSocial: true,
      enableChatWrite: mockConfigState.enableChatWrite,
      socketDemoMode: false,
      safetyProfile: "demo",
    },
    jwt: {
      secret: "test-jwt-secret-for-mock",
      expiry: "7d",
    },
    database: {
      url: "postgresql://mock:mock@localhost:5432/mock",
      connectionLimit: 10,
      poolTimeoutSeconds: 10,
      connectTimeoutSeconds: 10,
      statementTimeoutMs: 0,
      pgbouncer: false,
    },
    soroban: {
      contractId: "",
      network: "testnet",
      rpcUrl: "https://soroban-testnet.stellar.org",
      adminSecret: "",
      oracleSecret: "",
      failClosed: false,
      breakerFailureThreshold: 3,
      breakerOpenBackoffMs: 30000,
      moneyPathMaxInFlight: 8,
    },
    scheduler: {
      autoResolveEnabled: false,
      autoResolveIntervalSeconds: 30,
      roundSchedulerEnabled: false,
      roundSchedulerMode: "UP_DOWN",
    },
    stellar: { network: "testnet" },
    socket: { clientUrl: "*" },
    oracle: {
      pollingIntervalMs: 10000,
      requestTimeoutMs: 5000,
      maxRetries: 3,
      stalenessThresholdMs: 60000,
      coinGeckoUrl: "",
      coinCapUrl: "",
    },
  },
}));

describe("ENABLE_CHAT_WRITE kill switch (Issue #1166)", () => {
  let userToken: string;

  beforeAll(() => {
    userToken = generateToken(USER_ID, WALLET, UserRole.USER);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockUserFindUnique.mockResolvedValue({
      id: USER_ID,
      walletAddress: WALLET,
      role: UserRole.USER,
    });
  });

  function buildApp(enableChatWrite: boolean): Express {
    mockConfigState.enableChatWrite = enableChatWrite;
    jest.resetModules();
    const { createApp } = require("../app-factory");
    return createApp({ mode: "full" });
  }

  describe("flag OFF (ENABLE_CHAT_WRITE=false)", () => {
    it("blocks POST /api/chat/send with 503 CHAT_WRITE_DISABLED", async () => {
      const app = buildApp(false);

      const res = await request(app)
        .post("/api/chat/send")
        .set("Authorization", `Bearer ${userToken}`)
        .send({ content: "hello during incident" });

      expect(res.status).toBe(503);
      expect(res.body.code).toBe("CHAT_WRITE_DISABLED");
      expect(res.body.message).toMatch(/ENABLE_CHAT_WRITE=true/);
      expect(mockMessageCreate).not.toHaveBeenCalled();
      expect(mockEmitChatMessage).not.toHaveBeenCalled();
    });

    it("still serves GET /api/chat/history", async () => {
      const app = buildApp(false);
      mockMessageFindMany.mockResolvedValue([
        {
          id: "msg-1",
          userId: USER_ID,
          content: "old message",
          createdAt: new Date("2026-06-01T12:00:00Z"),
          user: { walletAddress: WALLET },
        },
      ]);
      mockMessageCount.mockResolvedValue(1);

      const res = await request(app).get("/api/chat/history?limit=10");

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.messages).toHaveLength(1);
      expect(res.body.messages[0].content).toBe("old message");
    });
  });

  describe("flag ON (ENABLE_CHAT_WRITE=true)", () => {
    it("allows authenticated POST /api/chat/send", async () => {
      const app = buildApp(true);
      mockMessageCreate.mockResolvedValue({
        id: "msg-new",
        userId: USER_ID,
        content: "hello",
        createdAt: new Date("2026-06-01T12:00:00Z"),
        user: { walletAddress: WALLET },
      });

      const res = await request(app)
        .post("/api/chat/send")
        .set("Authorization", `Bearer ${userToken}`)
        .send({ content: "hello" });

      expect(res.status).toBe(201);
      expect(res.body.success).toBe(true);
      expect(res.body.message.id).toBe("msg-new");
      expect(mockMessageCreate).toHaveBeenCalledTimes(1);
    });
  });
});
