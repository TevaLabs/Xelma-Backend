/**
 * Regression tests for Issue #1166 - ENABLE_CHAT_WRITE kill switch.
 *
 * Disabled: POST /api/chat/send fails fast with 503 + code CHAT_WRITE_DISABLED
 * (no auth/DB work), while GET /api/chat/history still returns 200.
 * Enabled (default and explicit true): POST /api/chat/send still returns 201.
 */
import { describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import request from "supertest";
import type { Express } from "express";

const mockUserFindUnique = jest.fn();
const mockMessageCreate = jest.fn();
const mockMessageFindMany = jest.fn();
const mockMessageCount = jest.fn();

jest.mock("../lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: (...args: any[]) => mockUserFindUnique(...args),
    },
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
  default: { emitChatMessage: jest.fn() },
}));

const USER = {
  id: "chat-flag-user-id",
  walletAddress: "GCHATFLAGUSER_______________________________________",
};

const ORIGINAL_FLAG = process.env.ENABLE_CHAT_WRITE;

/**
 * Load an isolated app instance with a specific ENABLE_CHAT_WRITE value.
 * `jest.resetModules()` makes the config singleton re-read the env var.
 */
function loadApp(flagValue: string | undefined): { app: Express; token: string } {
  if (flagValue === undefined) {
    delete process.env.ENABLE_CHAT_WRITE;
  } else {
    process.env.ENABLE_CHAT_WRITE = flagValue;
  }
  jest.resetModules();

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { createApp } = require("../index");
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { generateToken } = require("../utils/jwt.util");
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { UserRole } = require("@prisma/client");

  return {
    app: createApp(),
    token: generateToken(USER.id, USER.walletAddress, UserRole.USER),
  };
}

describe("ENABLE_CHAT_WRITE kill switch (Issue #1166)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUserFindUnique.mockResolvedValue({
      id: USER.id,
      walletAddress: USER.walletAddress,
      role: "USER",
    });
    mockMessageFindMany.mockResolvedValue([]);
    mockMessageCount.mockResolvedValue(0);
    mockMessageCreate.mockImplementation((args: any) => ({
      id: "msg-created-1",
      userId: args?.data?.userId ?? USER.id,
      content: args?.data?.content ?? "",
      createdAt: new Date("2026-12-18T00:00:00.000Z"),
      user: { walletAddress: USER.walletAddress },
    }));
  });

  afterEach(() => {
    if (ORIGINAL_FLAG === undefined) {
      delete process.env.ENABLE_CHAT_WRITE;
    } else {
      process.env.ENABLE_CHAT_WRITE = ORIGINAL_FLAG;
    }
  });

  describe("when ENABLE_CHAT_WRITE=false", () => {
    it("rejects writes with 503 CHAT_WRITE_DISABLED and never calls Prisma", async () => {
      const { app, token } = loadApp("false");

      const res = await request(app)
        .post("/api/chat/send")
        .set("Authorization", `Bearer ${token}`)
        .send({ content: "hello during a spam wave" });

      expect(res.status).toBe(503);
      expect(res.body.code).toBe("CHAT_WRITE_DISABLED");
      expect(res.body.error).toContain("disabled");
      expect(res.body.path).toBe("/api/chat/send");
      expect(mockMessageCreate).not.toHaveBeenCalled();
      expect(mockUserFindUnique).not.toHaveBeenCalled();
    });

    it("still serves chat history reads (GET /api/chat/history -> 200)", async () => {
      const { app } = loadApp("false");

      const res = await request(app).get("/api/chat/history?limit=10&offset=0");

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.messages).toEqual([]);
      expect(mockMessageFindMany).toHaveBeenCalledTimes(1);
    });
  });

  describe("when ENABLE_CHAT_WRITE is enabled", () => {
    it.each([
      ["unset (default true)", undefined],
      ["explicit true", "true"],
    ])("keeps POST /api/chat/send working with ENABLE_CHAT_WRITE %s", async (_label, value) => {
      const { app, token } = loadApp(value as string | undefined);

      const res = await request(app)
        .post("/api/chat/send")
        .set("Authorization", `Bearer ${token}`)
        .send({ content: "hello from the chat" });

      expect(res.status).toBe(201);
      expect(res.body.success).toBe(true);
      expect(res.body.message.id).toBe("msg-created-1");
      expect(mockMessageCreate).toHaveBeenCalledTimes(1);
    });
  });
});
