import { describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import request from "supertest";
import { Express } from "express";
import { UserRole } from "@prisma/client";
import { betAuditService } from "../services/bet-audit.service";
import { prisma } from "../lib/prisma";
import { generateToken } from "../utils/jwt.util";
import { createApp } from "../index";

jest.mock("../lib/prisma", () => ({
  prisma: {
    user: { findUnique: jest.fn() },
    auditLog: { create: jest.fn() },
  },
}));

jest.mock("../utils/logger", () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const mockPrisma = prisma as any;

// Preflight (full mode) requires JWT_SECRET >= 16 chars, and auth middleware
// verifies tokens against process.env.JWT_SECRET at request time. Set one
// value BEFORE generateToken() runs so tokens and verification agree.
const TEST_JWT_SECRET = "admin-bet-audit-test-jwt-secret-2026-x";
process.env.JWT_SECRET = TEST_JWT_SECRET;

// Valid Stellar StrKey account addresses, so query validation accepts them.
const ADMIN_ADDRESS = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const USER_ADDRESS = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";

describe("Admin Bet-Audit Endpoint (Issue #426)", () => {
  let app: Express;
  const ADMIN_TOKEN = generateToken("admin-id", ADMIN_ADDRESS, UserRole.ADMIN);
  const USER_TOKEN = generateToken("user-id", USER_ADDRESS, UserRole.USER);

  beforeEach(() => {
    betAuditService.clear();
    jest.clearAllMocks();
    betAuditService.emitBetAccepted({
      address: USER_ADDRESS,
      amount: 100,
      side: "UP",
      mode: "UP_DOWN",
      result: "stub",
    });
    betAuditService.emitBetAccepted({
      address: ADMIN_ADDRESS,
      amount: 200,
      side: "DOWN",
      mode: "UP_DOWN",
      result: "on-chain-success",
      txHash: "0xabc123def456ghi789jkl012mno345pqr678stu901vwx234",
    });
    betAuditService.emitBetAccepted({
      address: USER_ADDRESS,
      amount: 50,
      mode: "PRECISION",
      result: "stub",
      txHash: "0xf1e2d3c4b5a697887766554433221100ffeeddccbbaa99",
    });

    mockPrisma.user.findUnique.mockImplementation((args: any) => {
      const id = args?.where?.id ?? args?.where?.walletAddress;
      if (id === USER_ADDRESS || id === "user-id") {
        return Promise.resolve({
          id: "user-id",
          walletAddress: USER_ADDRESS,
          role: UserRole.USER,
        });
      }
      return Promise.resolve({
        id: "admin-id",
        walletAddress: ADMIN_ADDRESS,
        role: UserRole.ADMIN,
      });
    });

    process.env.NODE_ENV = "development";
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    app = createApp();
  });

  afterEach(() => {
    betAuditService.clear();
  });

  describe("authorization", () => {
    it("returns 200 with events for admin users", async () => {
      const res = await request(app)
        .get("/api/admin/bet-audit")
        .set("Authorization", `Bearer ${ADMIN_TOKEN}`);

      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty("events");
      expect(res.body).toHaveProperty("total");
      expect(res.body.total).toBeLessThanOrEqual(3);
      expect(Array.isArray(res.body.events)).toBe(true);
    });

    it("returns 403 for non-admin users", async () => {
      const res = await request(app)
        .get("/api/admin/bet-audit")
        .set("Authorization", `Bearer ${USER_TOKEN}`);

      expect(res.status).toBe(403);
    });

    it("returns 401 when no token is provided", async () => {
      const res = await request(app).get("/api/admin/bet-audit");
      expect(res.status).toBe(401);
    });
  });

  describe("query validation (Issue #1221)", () => {
    it("uses the default limit when none is supplied", async () => {
      const res = await request(app)
        .get("/api/admin/bet-audit")
        .set("Authorization", `Bearer ${ADMIN_TOKEN}`);

      expect(res.status).toBe(200);
      expect(res.body.limit).toBe(50);
      expect(res.body.total).toBe(3);
    });

    it("returns all events when no address filter is supplied", async () => {
      const res = await request(app)
        .get("/api/admin/bet-audit")
        .set("Authorization", `Bearer ${ADMIN_TOKEN}`);

      expect(res.status).toBe(200);
      expect(res.body.events.length).toBe(3);
    });

    it("accepts a valid address and limit", async () => {
      const res = await request(app)
        .get(
          `/api/admin/bet-audit?address=${encodeURIComponent(USER_ADDRESS)}&limit=2`,
        )
        .set("Authorization", `Bearer ${ADMIN_TOKEN}`);

      expect(res.status).toBe(200);
      expect(res.body.limit).toBe(2);
      expect(res.body.total).toBeGreaterThanOrEqual(2);
      res.body.events.forEach((event: any) => {
        expect(event.address).toBe(USER_ADDRESS);
      });
    });

    it("respects the limit query param", async () => {
      const res = await request(app)
        .get("/api/admin/bet-audit?limit=1")
        .set("Authorization", `Bearer ${ADMIN_TOKEN}`);

      expect(res.status).toBe(200);
      expect(res.body.limit).toBe(1);
      expect(res.body.events.length).toBeLessThanOrEqual(1);
    });

    it("accepts the maximum limit of 100", async () => {
      const res = await request(app)
        .get("/api/admin/bet-audit?limit=100")
        .set("Authorization", `Bearer ${ADMIN_TOKEN}`);

      expect(res.status).toBe(200);
      expect(res.body.limit).toBe(100);
    });

    it.each([
      ["non-numeric", "abc"],
      ["above the maximum", "101"],
      ["far above the maximum", "9999"],
      ["negative", "-5"],
      ["zero", "0"],
      ["fractional", "1.5"],
      ["empty", ""],
    ])("rejects a %s limit with 400", async (_label, limit) => {
      const res = await request(app)
        .get(`/api/admin/bet-audit?limit=${limit}`)
        .set("Authorization", `Bearer ${ADMIN_TOKEN}`);

      expect(res.status).toBe(400);
      expect(res.body.code).toBe("VALIDATION_ERROR");
      expect(res.body.message).toBeDefined();
      expect(res.body.path).toBe(`/api/admin/bet-audit?limit=${limit}`);
      expect(res.body.details).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ field: "limit" }),
        ]),
      );
    });

    it("rejects a malformed address with 400", async () => {
      const res = await request(app)
        .get("/api/admin/bet-audit?address=not-a-stellar-address")
        .set("Authorization", `Bearer ${ADMIN_TOKEN}`);

      expect(res.status).toBe(400);
      expect(res.body.code).toBe("VALIDATION_ERROR");
      expect(res.body.details).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ field: "address" }),
        ]),
      );
    });

    it("rejects an oversized address string with 400", async () => {
      const oversized = `G${"A".repeat(120)}`;
      const res = await request(app)
        .get(`/api/admin/bet-audit?address=${oversized}`)
        .set("Authorization", `Bearer ${ADMIN_TOKEN}`);

      expect(res.status).toBe(400);
      expect(res.body.code).toBe("VALIDATION_ERROR");
      expect(res.body.details).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ field: "address" }),
        ]),
      );
    });
  });

  describe("output", () => {
    it("redacts txHash in event output", async () => {
      const res = await request(app)
        .get("/api/admin/bet-audit")
        .set("Authorization", `Bearer ${ADMIN_TOKEN}`);

      expect(res.status).toBe(200);
      const txHashEvents = res.body.events.filter(
        (e: any) => e.txHash !== undefined,
      );
      txHashEvents.forEach((event: any) => {
        expect(event.txHash).toMatch(/^\w{8}\.\.\.$/);
      });
    });

    it("returns 500 when service throws", async () => {
      jest.spyOn(betAuditService, "queryEvents").mockImplementation(() => {
        throw new Error("Simulated failure");
      });

      const res = await request(app)
        .get("/api/admin/bet-audit")
        .set("Authorization", `Bearer ${ADMIN_TOKEN}`);

      expect(res.status).toBe(500);
      expect(res.body).toHaveProperty("error");
    });
  });
});
