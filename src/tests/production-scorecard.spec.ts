import { describe, expect, it } from "@jest/globals";
import { spawnSync } from "child_process";
import fs from "fs";
import path from "path";

const ROOT = path.resolve(__dirname, "..", "..");
const SCRIPT = path.join(ROOT, "scripts", "production-readiness-scorecard.js");

// Plain Node script outside src/, so it is required rather than imported.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const {
  hasRefreshRoute,
  metricsRouteIsProtected,
  dockerfileCopiesVendor,
  architectureDocIsComplete,
  packageUsesVendoredBindings,
} = require(SCRIPT) as {
  hasRefreshRoute: (authRoutesSource: string | null) => boolean;
  metricsRouteIsProtected: (
    metricsRoutesSource: string | null,
    appFactorySource: string | null,
  ) => boolean;
  dockerfileCopiesVendor: (dockerfileSource: string | null) => boolean;
  architectureDocIsComplete: (docSource: string | null) => boolean;
  packageUsesVendoredBindings: (
    dependencies?: Record<string, string> | null,
  ) => boolean;
};

const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const GUARDED_ROUTER = `
  import { requirePublicMetricsAuth } from '../middleware/auth.middleware';
  router.get('/', requirePublicMetricsAuth, async (_req, res) => { res.end(''); });
`;
const FACTORY = `
  import metricsRoutes from './routes/metrics.routes';
  app.use('/metrics', metricsRoutes);
`;

describe("production-readiness scorecard heuristics (#632)", () => {
  describe("JWT refresh route", () => {
    it("recognises the real auth router", () => {
      expect(hasRefreshRoute(read("src/routes/auth.routes.ts"))).toBe(true);
    });

    it("fails when no refresh route is registered", () => {
      const source = `router.post("/connect", authRateLimiter, connectHandler);`;
      expect(hasRefreshRoute(source)).toBe(false);
      expect(hasRefreshRoute(null)).toBe(false);
    });

    it("is not satisfied by unrelated mentions of refresh", () => {
      const source = `
        /**
         * @swagger
         * /api/auth/refresh:
         *   post:
         *     summary: Refresh JWT access token
         */
        // router.post("/refresh", authRateLimiter, handler);
        const refreshLeaderboardCache = () => {};
        router.post("/connect", authRateLimiter, connectHandler);
      `;
      expect(hasRefreshRoute(source)).toBe(false);
    });
  });

  describe("/metrics protection", () => {
    it("recognises the real metrics router and app factory", () => {
      expect(
        metricsRouteIsProtected(
          read("src/routes/metrics.routes.ts"),
          read("src/app-factory.ts"),
        ),
      ).toBe(true);
    });

    it("passes for a guarded scrape handler mounted through the factory", () => {
      expect(metricsRouteIsProtected(GUARDED_ROUTER, FACTORY)).toBe(true);
    });

    it("fails when the scrape handler has no guard middleware", () => {
      const open = `
        // Requires auth (see requirePublicMetricsAuth)
        import { requirePublicMetricsAuth } from '../middleware/auth.middleware';
        router.get('/', async (_req, res) => { res.end(''); });
      `;
      expect(metricsRouteIsProtected(open, FACTORY)).toBe(false);
    });

    it("fails when only a sibling route is guarded", () => {
      const siblingOnly = `
        router.get('/', async (_req, res) => { res.end(''); });
        router.get('/readiness', requireAdmin, async (_req, res) => { res.end(''); });
      `;
      expect(metricsRouteIsProtected(siblingOnly, FACTORY)).toBe(false);
    });

    it("fails when the factory mounts an inline /metrics handler", () => {
      const inline = `
        import metricsRoutes from './routes/metrics.routes';
        app.use('/metrics', metricsRoutes);
        app.get('/metrics', (_req, res) => res.end(registry.metrics()));
      `;
      expect(metricsRouteIsProtected(GUARDED_ROUTER, inline)).toBe(false);
    });

    it("fails when sources are missing", () => {
      expect(metricsRouteIsProtected(null, FACTORY)).toBe(false);
      expect(metricsRouteIsProtected(GUARDED_ROUTER, null)).toBe(false);
    });
  });

  describe("Architecture doc headings (#1133)", () => {
    it("recognises the real docs/architecture.md", () => {
      expect(architectureDocIsComplete(read("docs/architecture.md"))).toBe(true);
    });

    it("fails when the file is missing", () => {
      expect(architectureDocIsComplete(null)).toBe(false);
    });

    it("fails when the app factory or layers headings are missing", () => {
      expect(architectureDocIsComplete("# Architecture\n\n### Layers\n")).toBe(false);
      expect(architectureDocIsComplete("# Architecture\n\n### App factory\n")).toBe(false);
      // Words in prose do not satisfy the heading requirement.
      expect(
        architectureDocIsComplete("# Architecture\n\nUses an app factory and layers.\n"),
      ).toBe(false);
    });
  });

  describe("Dockerfile vendor/xelma-bindings copy (#1116, #1134)", () => {
    it("recognises the real Dockerfile", () => {
      expect(dockerfileCopiesVendor(read("Dockerfile"))).toBe(true);
    });

    it("detects file:vendor dependencies in package.json", () => {
      expect(packageUsesVendoredBindings()).toBe(true);
      expect(
        packageUsesVendoredBindings({ "@tevalabs/xelma-bindings": "file:vendor/xelma-bindings" }),
      ).toBe(true);
      expect(packageUsesVendoredBindings({ express: "^4.18.2" })).toBe(false);
      expect(packageUsesVendoredBindings(null)).toBe(false);
    });

    it("fails when COPY vendor is missing or commented out", () => {
      const missingVendor = `
        FROM node:22-alpine AS base
        FROM base AS deps
        COPY package.json package-lock.json ./
        # COPY vendor ./vendor
        RUN npm ci
        FROM base AS runner
        COPY package.json package-lock.json ./
        RUN npm ci --omit=dev
      `;
      expect(dockerfileCopiesVendor(missingVendor)).toBe(false);
      expect(dockerfileCopiesVendor(null)).toBe(false);
    });

    it("fails when multi-stage Dockerfile only copies vendor into deps and not runner", () => {
      const depsOnly = `
        FROM node:22-alpine AS base
        FROM base AS deps
        COPY package.json package-lock.json ./
        COPY vendor ./vendor
        RUN npm ci
        FROM base AS runner
        COPY package.json package-lock.json ./
        RUN npm ci --omit=dev
      `;
      expect(dockerfileCopiesVendor(depsOnly)).toBe(false);
    });
  });

  describe("npm run scorecard", () => {
    it("reports the production checks individually and exits 0", () => {
      const result = spawnSync(process.execPath, [SCRIPT], {
        cwd: ROOT,
        encoding: "utf8",
      });

      expect(result.stdout).toMatch(
        /PASS\s+Architecture documentation exists \(docs\/architecture\.md\) \[required\]/,
      );
      expect(result.stdout).toMatch(
        /PASS\s+Auth routes expose a JWT refresh endpoint \[required\]/,
      );
      expect(result.stdout).toMatch(
        /PASS\s+\/metrics is protected by an auth guard \[required\]/,
      );
      expect(result.stdout).toMatch(
        /PASS\s+Dockerfile copies vendor\/xelma-bindings into image \[required\]/,
      );
      expect(result.status).toBe(0);
    });
  });
});
