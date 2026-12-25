/**
 * Route-level and auth-gating tests for GET /api/admin/outbox (Issue #1140).
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import request from 'supertest';
import express from 'express';
import { OutboxEventStatus, UserRole } from '@prisma/client';

const mockList: any = jest.fn();
let mockRole: UserRole | null = UserRole.ADMIN;

jest.mock('../middleware/auth.middleware', () => ({
  requireAdmin: (_req: any, res: any, next: any) => {
    if (!mockRole) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    if (mockRole !== UserRole.ADMIN) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }
    next();
  },
}));

jest.mock('../services/outbox.service', () => ({
  __esModule: true,
  default: {
    list: (...args: any[]) => mockList(...args),
  },
}));

jest.mock('../utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import adminOutboxRoutes from '../routes/admin-outbox.routes';

const app = express();
app.use(express.json());
app.use('/api/admin/outbox', adminOutboxRoutes);

describe('GET /api/admin/outbox', () => {
  beforeEach(() => {
    mockList.mockReset();
    mockRole = UserRole.ADMIN;
  });

  it('lists outbox events with default pagination when no query params are supplied', async () => {
    const sample = {
      entries: [{ id: 'evt-1', status: OutboxEventStatus.PENDING }],
      total: 1,
      limit: 50,
      offset: 0,
    };
    mockList.mockResolvedValue(sample);

    const res = await request(app).get('/api/admin/outbox');

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toContain('no-store');
    expect(res.body).toEqual(sample);
    expect(mockList).toHaveBeenCalledWith({
      status: undefined,
      limit: 50,
      offset: 0,
    });
  });

  it('filters by status (case-insensitive) and forwards limit and offset', async () => {
    mockList.mockResolvedValue({ entries: [], total: 0, limit: 10, offset: 5 });

    const res = await request(app).get('/api/admin/outbox?status=failed&limit=10&offset=5');

    expect(res.status).toBe(200);
    expect(mockList).toHaveBeenCalledWith({
      status: OutboxEventStatus.FAILED,
      limit: 10,
      offset: 5,
    });
  });

  it('rejects an invalid status filter with 400', async () => {
    const res = await request(app).get('/api/admin/outbox?status=UNKNOWN');

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Invalid status filter/i);
    expect(mockList).not.toHaveBeenCalled();
  });

  it('returns 401 when unauthenticated', async () => {
    mockRole = null;

    const res = await request(app).get('/api/admin/outbox');

    expect(res.status).toBe(401);
    expect(mockList).not.toHaveBeenCalled();
  });

  it('returns 403 when authenticated user is not an admin', async () => {
    mockRole = UserRole.USER;

    const res = await request(app).get('/api/admin/outbox');

    expect(res.status).toBe(403);
    expect(mockList).not.toHaveBeenCalled();
  });

  it('returns 500 if the outbox service throws', async () => {
    mockList.mockRejectedValue(new Error('db down'));

    const res = await request(app).get('/api/admin/outbox');

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Failed to list outbox events' });
  });
});
