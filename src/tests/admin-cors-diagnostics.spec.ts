/**
 * Tests for the admin CORS diagnostics endpoint (Issue #1040).
 *
 * The response must report both the HTTP and the Socket.IO CORS snapshots,
 * with the Socket.IO entry carrying the transport-specific `methods` and
 * `credentials` it is actually configured with.
 */
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import request from 'supertest';
import { Express } from 'express';
import { UserRole } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { generateToken } from '../utils/jwt.util';
import { createApp } from '../index';

jest.mock('../lib/prisma', () => ({
  prisma: {
    user: { findUnique: jest.fn() },
  },
}));

const mockPrisma = prisma as any;

// generateToken() signs with process.env.JWT_SECRET, so pin one value before
// the token is minted and before createApp() verifies it.
const TEST_JWT_SECRET = 'admin-cors-diagnostics-test-jwt-secret';
process.env.JWT_SECRET = TEST_JWT_SECRET;

const ADMIN_ADDRESS = 'GADMIN_CORS_DIAGNOSTICS_AAAAAAAAAAAAAAAAAAAA';
const USER_ADDRESS = 'GUSER_CORS_DIAGNOSTICS_BBBBBBBBBBBBBBBBBBBBBB';

const ADMIN_TOKEN = generateToken('admin-id', ADMIN_ADDRESS, UserRole.ADMIN);
const USER_TOKEN = generateToken('user-id', USER_ADDRESS, UserRole.USER);

const CLIENT_URL = 'https://app.example.com';
const EXTRA_ORIGIN = 'https://staging.example.com';

const ENV_KEYS = ['NODE_ENV', 'CLIENT_URL', 'ALLOWED_ORIGINS'] as const;
const originalEnv: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) originalEnv[key] = process.env[key];

describe('Admin CORS diagnostics (Issue #1040)', () => {
  let app: Express;

  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.user.findUnique.mockImplementation((args: any) => {
      const id = args?.where?.id;
      if (id === 'admin-id') {
        return Promise.resolve({
          id: 'admin-id',
          walletAddress: ADMIN_ADDRESS,
          role: UserRole.ADMIN,
        });
      }
      return Promise.resolve({
        id: 'user-id',
        walletAddress: USER_ADDRESS,
        role: UserRole.USER,
      });
    });

    process.env.NODE_ENV = 'development';
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    process.env.CLIENT_URL = CLIENT_URL;
    process.env.ALLOWED_ORIGINS = EXTRA_ORIGIN;
    app = createApp();
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
  });

  it('returns matching HTTP and Socket.IO origin snapshots', async () => {
    const res = await request(app)
      .get('/api/admin/cors-diagnostics')
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body.http.origins).toEqual([CLIENT_URL, EXTRA_ORIGIN]);
    expect(res.body.http.allowAll).toBe(false);
    // Socket.IO shares the HTTP allowlist (single source of truth)...
    expect(res.body.socket.origins).toEqual([CLIENT_URL, EXTRA_ORIGIN]);
    expect(res.body.socket.allowAll).toBe(false);
    // ...but the snapshot also exposes the transport-specific options.
    expect(res.body.socket.methods).toEqual(['GET', 'POST']);
    expect(res.body.socket.credentials).toBe(true);
  });

  it('reports a tested origin as allowed for both transports', async () => {
    const res = await request(app)
      .get(`/api/admin/cors-diagnostics?origin=${encodeURIComponent(EXTRA_ORIGIN)}`)
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body.test).toEqual({
      origin: EXTRA_ORIGIN,
      httpAllowed: true,
      socketAllowed: true,
    });
  });

  it('reports an unknown origin as not allowed for either transport', async () => {
    const res = await request(app)
      .get('/api/admin/cors-diagnostics?origin=https://evil.example.com')
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body.test).toEqual({
      origin: 'https://evil.example.com',
      httpAllowed: false,
      socketAllowed: false,
    });
  });

  it('omits the test block when no origin is supplied', async () => {
    const res = await request(app)
      .get('/api/admin/cors-diagnostics')
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body.test).toBeNull();
  });

  it('reports allow-all for both transports when CLIENT_URL is unset in dev', async () => {
    // Rebuild the app without CLIENT_URL so the resolver falls back to allow-all.
    delete process.env.CLIENT_URL;
    delete process.env.ALLOWED_ORIGINS;
    app = createApp();

    const res = await request(app)
      .get('/api/admin/cors-diagnostics')
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body.http.allowAll).toBe(true);
    expect(res.body.socket.allowAll).toBe(true);
  });

  it('requires admin auth', async () => {
    const unauth = await request(app).get('/api/admin/cors-diagnostics');
    expect(unauth.status).toBe(401);

    const forbidden = await request(app)
      .get('/api/admin/cors-diagnostics')
      .set('Authorization', `Bearer ${USER_TOKEN}`);
    expect(forbidden.status).toBe(403);
  });
});
