/**
 * Route-level validation coverage for the admin dead-letter replay
 * endpoints (Issue #1159). Verifies that the Zod body schemas wired through
 * `validate()` reject malformed bodies with the standard 400 error envelope
 * while preserving valid replays and the `?dryRun=` / `?limit=` query fallback.
 */
import { describe, it, expect, beforeEach } from '@jest/globals';
import request from 'supertest';
import express from 'express';

const mockRetryAll: any = jest.fn();
const mockRetry: any = jest.fn();

jest.mock('../middleware/auth.middleware', () => ({
  requireAdmin: (_req: any, _res: any, next: any) => next(),
}));

jest.mock('../services/dead-letter-queue.service', () => ({
  __esModule: true,
  default: {
    retryAll: (...args: any[]) => mockRetryAll(...args),
    retry: (...args: any[]) => mockRetry(...args),
  },
}));

jest.mock('../services/notification.service', () => ({
  __esModule: true,
  default: { createNotificationForRetry: jest.fn() },
}));

jest.mock('../services/websocket.service', () => ({
  __esModule: true,
  default: { replayEmit: jest.fn() },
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

import deadLetterRoutes from '../routes/admin-dead-letter.routes';
import { errorHandler } from '../middleware/errorHandler.middleware';

const app = express();
app.use(express.json());
app.use('/api/admin/dead-letter', deadLetterRoutes);
app.use(errorHandler);

describe('Admin dead-letter routes validation', () => {
  beforeEach(() => {
    mockRetryAll.mockReset();
    mockRetry.mockReset();
  });

  describe('POST /api/admin/dead-letter/retry-all', () => {
    it('rejects a non-numeric limit with a 400 validation envelope', async () => {
      const res = await request(app)
        .post('/api/admin/dead-letter/retry-all')
        .send({ limit: 'not-a-number' });

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'VALIDATION_ERROR',
        path: '/api/admin/dead-letter/retry-all',
      });
      expect(res.body.message).toEqual(expect.any(String));
      expect(Array.isArray(res.body.details)).toBe(true);
      expect(mockRetryAll).not.toHaveBeenCalled();
    });

    it('rejects a limit below 1', async () => {
      const res = await request(app)
        .post('/api/admin/dead-letter/retry-all')
        .send({ limit: 0 });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
      expect(mockRetryAll).not.toHaveBeenCalled();
    });

    it('rejects a non-boolean dryRun', async () => {
      const res = await request(app)
        .post('/api/admin/dead-letter/retry-all')
        .send({ dryRun: 'sometimes' });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
      expect(mockRetryAll).not.toHaveBeenCalled();
    });

    it('replays with coerced body values', async () => {
      mockRetryAll.mockResolvedValue({
        attempted: 1,
        resolved: 1,
        failed: 0,
        abandoned: 0,
      });

      const res = await request(app)
        .post('/api/admin/dead-letter/retry-all')
        .send({ limit: '10', dryRun: 'true' });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ attempted: 1, resolved: 1 });
      expect(mockRetryAll).toHaveBeenCalledTimes(1);
      const [handlers, limit, , options] = mockRetryAll.mock.calls[0];
      expect(typeof handlers.notificationCreate).toBe('function');
      expect(typeof handlers.websocketEmit).toBe('function');
      expect(limit).toBe(10);
      expect(options).toEqual({ dryRun: true });
    });

    it('keeps the query fallback for limit and dryRun when the body is empty', async () => {
      mockRetryAll.mockResolvedValue({
        dryRun: true,
        attempted: 0,
        previews: [],
      });

      const res = await request(app)
        .post('/api/admin/dead-letter/retry-all?limit=25&dryRun=1');

      expect(res.status).toBe(200);
      expect(mockRetryAll).toHaveBeenCalledTimes(1);
      expect(mockRetryAll.mock.calls[0][1]).toBe(25);
      expect(mockRetryAll.mock.calls[0][3]).toEqual({ dryRun: true });
    });

    it('defaults limit to 50 when neither body nor query supplies one', async () => {
      mockRetryAll.mockResolvedValue({
        attempted: 0,
        resolved: 0,
        failed: 0,
        abandoned: 0,
      });

      const res = await request(app).post('/api/admin/dead-letter/retry-all');

      expect(res.status).toBe(200);
      expect(mockRetryAll.mock.calls[0][1]).toBe(50);
      expect(mockRetryAll.mock.calls[0][3]).toEqual({ dryRun: false });
    });
  });

  describe('POST /api/admin/dead-letter/:id/retry', () => {
    it('rejects an invalid dryRun with a 400 validation envelope', async () => {
      const res = await request(app)
        .post('/api/admin/dead-letter/dlq-1/retry')
        .send({ dryRun: 123 });

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'VALIDATION_ERROR',
        path: '/api/admin/dead-letter/dlq-1/retry',
      });
      expect(mockRetry).not.toHaveBeenCalled();
    });

    it('replays a single entry with the validated dryRun flag', async () => {
      mockRetry.mockResolvedValue({ dryRun: true, id: 'dlq-1' });

      const res = await request(app)
        .post('/api/admin/dead-letter/dlq-1/retry')
        .send({ dryRun: true });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ dryRun: true, id: 'dlq-1' });
      expect(mockRetry).toHaveBeenCalledTimes(1);
      expect(mockRetry.mock.calls[0][0]).toBe('dlq-1');
      expect(mockRetry.mock.calls[0][3]).toEqual({ dryRun: true });
    });

    it('accepts an empty body and the ?dryRun=true query flag', async () => {
      mockRetry.mockResolvedValue({ id: 'dlq-2', status: 'RESOLVED', attempts: 2 });

      const res = await request(app).post(
        '/api/admin/dead-letter/dlq-2/retry?dryRun=true',
      );

      expect(res.status).toBe(200);
      expect(mockRetry.mock.calls[0][3]).toEqual({ dryRun: true });
    });

    it('still returns 404 when the entry does not exist', async () => {
      mockRetry.mockResolvedValue(null);

      const res = await request(app)
        .post('/api/admin/dead-letter/missing/retry')
        .send({});

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: 'Dead-letter entry not found' });
    });
  });
});
