import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import request from "supertest";

// The app factory transitively imports Prisma enums at module load; this
// suite never touches the database, so every enum resolves to its own name.
jest.mock("@prisma/client", () =>
  new Proxy(
    {},
    {
      get: (_target, prop) =>
        prop === "PrismaClient"
          ? jest.fn().mockImplementation(() => ({
              $connect: jest.fn(),
              $disconnect: jest.fn(),
            }))
          : new Proxy({}, { get: (_t, key) => String(key) }),
    },
  ),
);

jest.mock("../services/stellar.service", () => ({
  isValidStellarAddress: (address: string) =>
    address && address.startsWith("G") && address.length === 56,
  verifySignature: jest.fn(),
}));

jest.mock("../services/soroban.service", () => ({
  __esModule: true,
  default: {
    getUserStats: jest.fn(),
    getPendingWinnings: jest.fn(),
    getHealth: jest.fn(),
    init: jest.fn(),
  },
  getUserStats: jest.fn(),
  getPendingWinnings: jest.fn(),
  getHealth: jest.fn(),
}));

import { createApp } from "../app-factory";

describe("JSON Request Body Limit (Issue #682)", () => {
  const originalEnv = process.env;

  beforeAll(() => {
    process.env = {
      ...originalEnv,
      JSON_BODY_LIMIT: "1kb",
      URLENCODED_BODY_LIMIT: "1kb",
    };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it("should reject JSON request bodies exceeding the configured limit with 413 and standard error envelope", async () => {
    const app = createApp();

    // Payload larger than 1kb
    const largeString = "x".repeat(2048);
    const response = await request(app)
      .post("/api/auth/connect")
      .set("Content-Type", "application/json")
      .send(JSON.stringify({ walletAddress: largeString }));

    expect(response.status).toBe(413);
    expect(response.body).toHaveProperty("error");
    expect(response.body.error).toBe("Payload too large");
    expect(response.body).toHaveProperty("code", "PAYLOAD_TOO_LARGE");
    expect(response.body).toHaveProperty("timestamp");
  });

  it("should accept JSON request bodies within the limit", async () => {
    const app = createApp();

    const response = await request(app)
      .post("/api/auth/connect")
      .set("Content-Type", "application/json")
      .send({ walletAddress: "invalid_address" });

    // Should not be 413 (it might fail validation with 400, but request body was accepted)
    expect(response.status).not.toBe(413);
  });

  it("should reject oversized urlencoded request bodies in full mode with 413 (#1123)", async () => {
    const app = createApp({ mode: "full" });

    const largeFormBody = `walletAddress=${"x".repeat(2048)}`;
    const response = await request(app)
      .post("/api/auth/connect")
      .set("Content-Type", "application/x-www-form-urlencoded")
      .send(largeFormBody);

    expect(response.status).toBe(413);
    expect(response.body).toHaveProperty("error", "Payload too large");
    expect(response.body).toHaveProperty("code", "PAYLOAD_TOO_LARGE");
  });

  it("should accept urlencoded request bodies within the limit in full mode (#1123)", async () => {
    const app = createApp({ mode: "full" });

    const response = await request(app)
      .post("/api/auth/connect")
      .set("Content-Type", "application/x-www-form-urlencoded")
      .send("walletAddress=invalid_address");

    expect(response.status).not.toBe(413);
  });
});

describe("Chat and predictions body limits (issue #1046)", () => {
  const originalEnv = process.env;

  beforeAll(() => {
    // Dedicated limits tighter than the global one, so a 413 here can only
    // come from the route-specific parser.
    process.env = {
      ...originalEnv,
      JSON_BODY_LIMIT: "16kb",
      CHAT_BODY_LIMIT: "1kb",
      PREDICTIONS_BODY_LIMIT: "1kb",
    };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  // ~2kb: over the 1kb dedicated limits, under the 16kb global limit.
  const oversized = JSON.stringify({ content: "x".repeat(2048) });

  it.each([
    "/api/chat/send",
    "/api/v1/chat/send",
    "/api/predictions/submit",
    "/api/v1/predictions/submit",
  ])("rejects an oversized body on %s with a structured 413", async (path) => {
    const app = createApp();

    const response = await request(app)
      .post(path)
      .set("Content-Type", "application/json")
      .send(oversized);

    expect(response.status).toBe(413);
    expect(response.body.error).toBe("Payload too large");
    expect(response.body.code).toBe("PAYLOAD_TOO_LARGE");
    expect(response.body.path).toBe(path);
    expect(response.body).toHaveProperty("timestamp");
  });

  it("accepts a chat body within the dedicated limit", async () => {
    const app = createApp();

    const response = await request(app)
      .post("/api/chat/send")
      .set("Content-Type", "application/json")
      .send({ content: "hello" });

    // Unauthenticated, so not 200 — but the body was accepted, not 413.
    expect(response.status).not.toBe(413);
  });
});
