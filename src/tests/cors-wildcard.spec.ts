/**
 * Wildcard subdomain entries in ALLOWED_ORIGINS (for example
 * https://*.example.com). The same resolved list is used by the HTTP `cors`
 * middleware, Socket.IO, and /api/admin/cors-diagnostics.
 */
import { describe, it, expect, afterEach } from "@jest/globals";
import cors from "cors";
import express from "express";
import request from "supertest";

import {
  getCorsOrigins,
  isOriginAllowed,
  parseWildcardOrigin,
  resolveOriginEntries,
  WildcardOrigin,
} from "../utils/cors";

const originalEnv = process.env;

afterEach(() => {
  process.env = originalEnv;
});

describe("parseWildcardOrigin", () => {
  const pattern = parseWildcardOrigin("https://*.example.com");

  it("matches exactly one subdomain label", () => {
    expect(pattern.test("https://app.example.com")).toBe(true);
    expect(pattern.test("https://preview-42.example.com")).toBe(true);
  });

  it.each([
    ["the apex domain", "https://example.com"],
    ["nested subdomains", "https://a.b.example.com"],
    ["another scheme", "http://app.example.com"],
    ["an explicit port", "https://app.example.com:8443"],
    ["a lookalike suffix", "https://app.example.com.evil.test"],
    ["a lookalike host", "https://appexample.com"],
    ["a host merely ending in the suffix", "https://evil-example.com"],
    ["a path", "https://app.example.com/"],
    ["user info", "https://user@app.example.com"],
    ["a label starting with a hyphen", "https://-app.example.com"],
    ["an empty label", "https://.example.com"],
  ])("rejects %s", (_name, origin) => {
    expect(pattern.test(origin)).toBe(false);
  });

  it("keeps the configured pattern for diagnostics", () => {
    expect(pattern).toBeInstanceOf(RegExp);
    expect(pattern).toBeInstanceOf(WildcardOrigin);
    expect(pattern.pattern).toBe("https://*.example.com");
  });

  it("requires the configured port when one is given", () => {
    const withPort = parseWildcardOrigin("http://*.preview.example.com:8080");
    expect(withPort.test("http://pr-1.preview.example.com:8080")).toBe(true);
    expect(withPort.test("http://pr-1.preview.example.com")).toBe(false);
    expect(withPort.test("http://pr-1.preview.example.com:8081")).toBe(false);
  });

  it("treats configuration case-insensitively", () => {
    expect(parseWildcardOrigin("HTTPS://*.Example.COM").test("https://app.example.com")).toBe(
      true,
    );
  });

  it.each([
    "*",
    "https://*",
    "https://*.com",
    "https://*example.com",
    "https://app.*.example.com",
    "https://*.*.example.com",
    "*.example.com",
    "ftp://*.example.com",
    "https://*.example.com/",
    "https://*.example.com/path",
    "https://*.exa_mple.com",
    "https://*.example.com:0",
    "https://*.example.com:65536",
    "https://*.example.com:080",
  ])("refuses the unsafe or malformed entry %s", (entry) => {
    expect(() => parseWildcardOrigin(entry)).toThrow(/Invalid CORS wildcard origin/);
  });
});

describe("resolveOriginEntries", () => {
  it("keeps exact origins as strings and compiles wildcard entries", () => {
    const [exact, wildcard] = resolveOriginEntries([
      "https://staging.example.com",
      "https://*.example.com",
    ]);
    expect(exact).toBe("https://staging.example.com");
    expect(wildcard).toBeInstanceOf(WildcardOrigin);
  });
});

describe("getCorsOrigins with wildcard entries", () => {
  it("adds compiled wildcard entries after CLIENT_URL", () => {
    process.env = {
      ...originalEnv,
      NODE_ENV: "production",
      CLIENT_URL: "https://app.example.com",
      ALLOWED_ORIGINS: "https://*.preview.example.com, https://partner.example.org",
    };
    const origins = getCorsOrigins();

    expect(isOriginAllowed("https://app.example.com", origins)).toBe(true);
    expect(isOriginAllowed("https://pr-7.preview.example.com", origins)).toBe(true);
    expect(isOriginAllowed("https://partner.example.org", origins)).toBe(true);
    expect(isOriginAllowed("https://preview.example.com", origins)).toBe(false);
    expect(isOriginAllowed("https://evil.example.net", origins)).toBe(false);
  });

  it("fails startup on an unsafe wildcard instead of widening the allowlist", () => {
    process.env = {
      ...originalEnv,
      NODE_ENV: "production",
      CLIENT_URL: "https://app.example.com",
      ALLOWED_ORIGINS: "https://*",
    };
    expect(() => getCorsOrigins()).toThrow(/Invalid CORS wildcard origin "https:\/\/\*"/);
  });

  it("leaves exact-only configuration unchanged", () => {
    process.env = {
      ...originalEnv,
      NODE_ENV: "production",
      CLIENT_URL: "https://app.example.com",
      ALLOWED_ORIGINS: "https://staging.example.com",
    };
    expect(getCorsOrigins()).toEqual(["https://app.example.com", "https://staging.example.com"]);
  });
});

describe("isOriginAllowed", () => {
  it("honours allow-all and deny-all configurations", () => {
    expect(isOriginAllowed("https://any.example", true)).toBe(true);
    expect(isOriginAllowed("https://any.example", false)).toBe(false);
    expect(isOriginAllowed("https://app.example.com", "https://app.example.com")).toBe(true);
  });
});

describe("cors middleware with a wildcard entry", () => {
  function app() {
    const server = express();
    server.use(
      cors({
        origin: ["https://app.example.com", parseWildcardOrigin("https://*.example.com")],
        credentials: true,
      }),
    );
    server.get("/ping", (_req, res) => {
      res.json({ ok: true });
    });
    return server;
  }

  it("reflects an allowed subdomain origin", async () => {
    const response = await request(app()).get("/ping").set("Origin", "https://pr-3.example.com");
    expect(response.headers["access-control-allow-origin"]).toBe("https://pr-3.example.com");
    expect(response.headers["access-control-allow-credentials"]).toBe("true");
  });

  it("does not reflect a lookalike origin", async () => {
    const response = await request(app())
      .get("/ping")
      .set("Origin", "https://pr-3.example.com.evil.test");
    expect(response.headers["access-control-allow-origin"]).toBeUndefined();
  });
});
