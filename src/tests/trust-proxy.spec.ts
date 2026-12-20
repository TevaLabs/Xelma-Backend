import { describe, expect, it, afterEach } from "@jest/globals";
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
import { resolveTrustProxy } from "../utils/trust-proxy";

describe("resolveTrustProxy (issue #1055)", () => {
  it("trusts nothing by default", () => {
    expect(resolveTrustProxy(undefined)).toBe(false);
    expect(resolveTrustProxy("")).toBe(false);
    expect(resolveTrustProxy("false")).toBe(false);
    expect(resolveTrustProxy("0")).toBe(false);
    expect(resolveTrustProxy("off")).toBe(false);
  });

  it("accepts a bounded hop count", () => {
    expect(resolveTrustProxy("1")).toBe(1);
    expect(resolveTrustProxy("2")).toBe(2);
  });

  it("never resolves to blanket trust", () => {
    expect(resolveTrustProxy("true")).toBe(1);
    expect(resolveTrustProxy("yes")).toBe(1);
    expect(resolveTrustProxy("on")).toBe(1);
  });

  it("accepts proxy IPs, CIDR ranges, and presets", () => {
    expect(resolveTrustProxy("loopback")).toBe("loopback");
    expect(resolveTrustProxy("10.0.0.0/8, 192.168.1.1")).toBe(
      "10.0.0.0/8,192.168.1.1",
    );
    expect(resolveTrustProxy("uniquelocal")).toBe("uniquelocal");
  });

  it("fails closed on unrecognised values", () => {
    expect(resolveTrustProxy("all")).toBe(false);
    expect(resolveTrustProxy("*")).toBe(false);
    expect(resolveTrustProxy("1.5")).toBe(false);
    expect(resolveTrustProxy("-1")).toBe(false);
  });
});

describe("client IP behind a proxy (issue #1055)", () => {
  const original = process.env.TRUST_PROXY;

  afterEach(() => {
    if (original === undefined) {
      delete process.env.TRUST_PROXY;
    } else {
      process.env.TRUST_PROXY = original;
    }
  });

  function appEchoingIp() {
    const app = createApp({ includeErrorHandlers: false });
    app.get("/__client-ip", (req, res) => res.json({ ip: req.ip }));
    return app;
  }

  it("uses X-Forwarded-For for the rate-limit client IP when TRUST_PROXY=1", async () => {
    process.env.TRUST_PROXY = "1";
    const app = appEchoingIp();
    expect(app.get("trust proxy")).toBe(1);

    const response = await request(app)
      .get("/__client-ip")
      .set("X-Forwarded-For", "203.0.113.7");

    expect(response.status).toBe(200);
    expect(response.body.ip).toBe("203.0.113.7");
  });

  it("ignores a spoofed X-Forwarded-For when TRUST_PROXY is unset", async () => {
    delete process.env.TRUST_PROXY;
    const app = appEchoingIp();
    expect(app.get("trust proxy")).toBe(false);

    const response = await request(app)
      .get("/__client-ip")
      .set("X-Forwarded-For", "203.0.113.7");

    expect(response.status).toBe(200);
    expect(response.body.ip).not.toBe("203.0.113.7");
  });
});
