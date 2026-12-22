/**
 * Unit tests for the transactional outbox processor (Issue #18).
 *
 * Verifies the core contract:
 *   - PENDING rows are claimed, dispatched, and marked PROCESSED on success.
 *   - Failed dispatches increment `attempts` and reset to PENDING for retry.
 *   - Once `maxAttempts` is exhausted the row is marked FAILED and escalated
 *     to the DLQ so an operator can replay it.
 *   - `cleanupProcessed` deletes PROCESSED rows older than the cutoff and
 *     FAILED rows older than the separate failed-retention TTL.
 *   - The poller skips rows that were already claimed by another instance
 *     (updateMany returns count=0).
 */
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';

// ─── mock prisma ─────────────────────────────────────────────────────────────

const mockFindMany: any = jest.fn();
const mockUpdateMany: any = jest.fn();
const mockDeleteMany: any = jest.fn();
const mockFailedDispatchDeleteMany: any = jest.fn();

jest.mock('../lib/prisma', () => ({
  prisma: {
    outboxEvent: {
      findMany: (...args: any[]) => mockFindMany(...args),
      updateMany: (...args: any[]) => mockUpdateMany(...args),
      deleteMany: (...args: any[]) => mockDeleteMany(...args),
    },
    failedDispatch: {
      deleteMany: (...args: any[]) => mockFailedDispatchDeleteMany(...args),
    },
  },
}));

// ─── mock DLQ ────────────────────────────────────────────────────────────────

const mockDlqRecord: any = jest.fn();

jest.mock('../services/dead-letter-queue.service', () => ({
  __esModule: true,
  default: { record: (...args: any[]) => mockDlqRecord(...args) },
}));

// ─── mock logger ─────────────────────────────────────────────────────────────

jest.mock('../utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

// ─── mock Prisma enums ───────────────────────────────────────────────────────

jest.mock('@prisma/client', () => ({
  OutboxEventStatus: {
    PENDING: 'PENDING',
    PROCESSING: 'PROCESSING',
    PROCESSED: 'PROCESSED',
    FAILED: 'FAILED',
  },
  OutboxEventType: {
    NOTIFICATION_CREATE: 'NOTIFICATION_CREATE',
    WEBSOCKET_EMIT: 'WEBSOCKET_EMIT',
  },
  DispatchChannel: {
    NOTIFICATION_CREATE: 'NOTIFICATION_CREATE',
    WEBSOCKET_EMIT: 'WEBSOCKET_EMIT',
  },
}));

import outboxService, { getOutboxFailedRetentionDays } from '../services/outbox.service';

// ─── helpers ─────────────────────────────────────────────────────────────────

function makeRow(overrides: Partial<any> = {}): any {
  return {
    id: 'evt-1',
    eventType: 'NOTIFICATION_CREATE',
    aggregateId: 'round-1',
    aggregateType: 'round',
    payload: {
      userId: 'user-1',
      type: 'WIN',
      title: 'You Won!',
      message: 'Congrats',
      data: { roundId: 'round-1', amount: 150 },
    },
    status: 'PENDING',
    attempts: 0,
    ...overrides,
  };
}

function makeHandlers(overrides: Partial<any> = {}): any {
  return {
    notificationCreate: jest.fn().mockResolvedValue({ id: 'notif-1' }),
    websocketEmit: jest.fn(),
    ...overrides,
  };
}

// ─── tests ───────────────────────────────────────────────────────────────────

describe('OutboxService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDlqRecord.mockResolvedValue({ id: 'dlq-1' });
    // First findMany call in processOutbox is reclaim scan; default no stuck rows.
    mockFindMany.mockResolvedValue([]);
    mockUpdateMany.mockResolvedValue({ count: 0 });
  });

  describe('processOutbox', () => {
    it('returns zero counts when there are no pending rows', async () => {
      mockFindMany.mockResolvedValue([]);

      const result = await outboxService.processOutbox(makeHandlers());

      expect(result).toEqual({ processed: 0, failed: 0, escalated: 0, reclaimed: 0 });
      expect(mockUpdateMany).not.toHaveBeenCalled();
    });

    it('claims, dispatches, and marks PROCESSED on success', async () => {
      const row = makeRow();
      mockFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([row]);
      mockUpdateMany.mockResolvedValue({ count: 1 }); // claim succeeds

      const handlers = makeHandlers();
      const result = await outboxService.processOutbox(handlers, 50, 3);

      expect(result).toEqual({ processed: 1, failed: 0, escalated: 0, reclaimed: 0 });

      // Claim step
      expect(mockUpdateMany).toHaveBeenCalledWith({
        where: { id: row.id, status: 'PENDING', updatedAt: row.updatedAt },
        data: { status: 'PROCESSING', updatedAt: expect.any(Date) },
      });

      // Handler called with payload
      expect(handlers.notificationCreate).toHaveBeenCalledWith(row.payload);
      expect(mockUpdateMany.mock.calls[1][0].where).toEqual({
        id: row.id,
        status: 'PROCESSING',
        updatedAt: mockUpdateMany.mock.calls[0][0].data.updatedAt,
      });

      // Mark PROCESSED
      const updateArgs: any = mockUpdateMany.mock.calls[1][0];
      expect(updateArgs.data.status).toBe('PROCESSED');
      expect(updateArgs.data.processedAt).toBeInstanceOf(Date);
    });

    it('does not count completion after another worker takes over the lease', async () => {
      const row = makeRow();
      mockFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([row]);
      mockUpdateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });

      const result = await outboxService.processOutbox(makeHandlers());

      expect(result.processed).toBe(0);
      expect(mockDlqRecord).not.toHaveBeenCalled();
    });

    it('dispatches WEBSOCKET_EMIT rows via the websocketEmit handler', async () => {
      const row = makeRow({
        eventType: 'WEBSOCKET_EMIT',
        payload: {
          eventName: 'notification:new',
          room: 'user:user-1',
          userId: 'user-1',
          data: { type: 'WIN' },
        },
      });
      mockFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([row]);
      mockUpdateMany.mockResolvedValue({ count: 1 });

      const handlers = makeHandlers();
      const result = await outboxService.processOutbox(handlers, 50, 3);

      expect(result.processed).toBe(1);
      expect(result.reclaimed).toBe(0);
      expect(handlers.websocketEmit).toHaveBeenCalledWith(row.payload);
      expect(handlers.notificationCreate).not.toHaveBeenCalled();
    });

    it('skips a row when the claim races (updateMany returns count=0)', async () => {
      const row = makeRow();
      mockFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([row]);
      mockUpdateMany.mockResolvedValue({ count: 0 }); // another instance claimed it

      const handlers = makeHandlers();
      const result = await outboxService.processOutbox(handlers, 50, 3);

      expect(result).toEqual({ processed: 0, failed: 0, escalated: 0, reclaimed: 0 });
      expect(handlers.notificationCreate).not.toHaveBeenCalled();
      expect(mockUpdateMany).toHaveBeenCalledTimes(1);
    });

    it('increments attempts and resets to PENDING on dispatch failure below cap', async () => {
      const row = makeRow({ attempts: 1 });
      mockFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([row]);
      mockUpdateMany.mockResolvedValue({ count: 1 });

      const handlers = makeHandlers({
        notificationCreate: jest.fn().mockRejectedValue(new Error('db down')),
      });

      const result = await outboxService.processOutbox(handlers, 50, 3);

      expect(result).toEqual({ processed: 0, failed: 1, escalated: 0, reclaimed: 0 });

      const updateArgs: any = mockUpdateMany.mock.calls[1][0];
      expect(updateArgs.data.status).toBe('PENDING');
      expect(updateArgs.data.attempts).toBe(2);
      expect(typeof updateArgs.data.lastError).toBe('string');
      expect(updateArgs.data.lastError).toContain('db down');

      // DLQ not called yet — not exhausted
      expect(mockDlqRecord).not.toHaveBeenCalled();
    });

    it('marks FAILED and escalates to DLQ when maxAttempts is reached', async () => {
      const row = makeRow({ attempts: 2 }); // next attempt = 3 = cap
      mockFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([row]);
      mockUpdateMany.mockResolvedValue({ count: 1 });

      const handlers = makeHandlers({
        notificationCreate: jest.fn().mockRejectedValue(new Error('still down')),
      });

      const result = await outboxService.processOutbox(handlers, 50, 3);

      expect(result).toEqual({ processed: 0, failed: 1, escalated: 1, reclaimed: 0 });

      const updateArgs: any = mockUpdateMany.mock.calls[1][0];
      expect(updateArgs.data.status).toBe('FAILED');
      expect(updateArgs.data.attempts).toBe(3);

      // DLQ escalation
      expect(mockDlqRecord).toHaveBeenCalledTimes(1);
      const dlqArgs: any = mockDlqRecord.mock.calls[0][0];
      expect(dlqArgs.channel).toBe('NOTIFICATION_CREATE');
      expect(dlqArgs.payload).toEqual(row.payload);
    });

    it('escalates WEBSOCKET_EMIT failures to DLQ with correct channel', async () => {
      const row = makeRow({
        eventType: 'WEBSOCKET_EMIT',
        attempts: 2,
        payload: { eventName: 'round:resolved', room: 'round', data: {} },
      });
      mockFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([row]);
      mockUpdateMany.mockResolvedValue({ count: 1 });

      const handlers = makeHandlers({
        websocketEmit: jest.fn().mockImplementation(() => {
          throw new Error('socket crash');
        }),
      });

      await outboxService.processOutbox(handlers, 50, 3);

      const dlqArgs: any = mockDlqRecord.mock.calls[0][0];
      expect(dlqArgs.channel).toBe('WEBSOCKET_EMIT');
    });

    it('processes multiple rows and returns correct aggregate counts', async () => {
      const rows = [
        makeRow({ id: 'evt-a', attempts: 0 }),
        makeRow({ id: 'evt-b', attempts: 2 }), // will be exhausted
        makeRow({ id: 'evt-c', attempts: 0 }),
      ];
      mockFindMany.mockResolvedValueOnce([]).mockResolvedValue(rows);
      mockUpdateMany.mockResolvedValue({ count: 1 });

      const handlers = makeHandlers({
        notificationCreate: jest
          .fn()
          .mockResolvedValueOnce({ id: 'n1' })   // evt-a: success
          .mockRejectedValueOnce(new Error('x'))  // evt-b: fail → exhausted
          .mockResolvedValueOnce({ id: 'n3' }),   // evt-c: success
      });

      const result = await outboxService.processOutbox(handlers, 50, 3);

      expect(result).toEqual({ processed: 2, failed: 1, escalated: 1, reclaimed: 0 });
    });

    it('truncates long error messages to 1000 chars', async () => {
      const row = makeRow({ attempts: 0 });
      mockFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([row]);
      mockUpdateMany.mockResolvedValue({ count: 1 });

      const longError = new Error('x'.repeat(3000));
      const handlers = makeHandlers({
        notificationCreate: jest.fn().mockRejectedValue(longError),
      });

      await outboxService.processOutbox(handlers, 50, 3);

      const updateArgs: any = mockUpdateMany.mock.calls[1][0];
      expect(updateArgs.data.lastError.length).toBeLessThanOrEqual(1000);
    });
  });

  describe('cleanupProcessed', () => {
    it('deletes PROCESSED rows older than the processed cutoff', async () => {
      mockDeleteMany
        .mockResolvedValueOnce({ count: 12 })
        .mockResolvedValueOnce({ count: 0 });

      const count = await outboxService.cleanupProcessed(7, 30);

      expect(count).toBe(12);
      expect(mockDeleteMany).toHaveBeenCalledTimes(2);
      const processedArgs: any = mockDeleteMany.mock.calls[0][0];
      expect(processedArgs.where.status).toBe('PROCESSED');
      expect(processedArgs.where.processedAt.lt).toBeInstanceOf(Date);

      const failedArgs: any = mockDeleteMany.mock.calls[1][0];
      expect(failedArgs.where.status).toBe('FAILED');
      expect(failedArgs.where.updatedAt.lt).toBeInstanceOf(Date);
    });

    it('uses a separate cutoff for FAILED rows and sums both deletions', async () => {
      mockDeleteMany
        .mockResolvedValueOnce({ count: 3 })
        .mockResolvedValueOnce({ count: 4 });

      const before = Date.now();
      const count = await outboxService.cleanupProcessed(7, 30);
      const after = Date.now();

      expect(count).toBe(7);
      const processedCutoff: Date = mockDeleteMany.mock.calls[0][0].where.processedAt.lt;
      const failedCutoff: Date = mockDeleteMany.mock.calls[1][0].where.updatedAt.lt;
      // FAILED rows are kept longer, so their cutoff is further in the past
      // (30d vs 7d).
      expect(failedCutoff.getTime()).toBeLessThan(processedCutoff.getTime());
      expect(failedCutoff.getTime()).toBeGreaterThanOrEqual(before - 30 * 86_400_000);
      expect(failedCutoff.getTime()).toBeLessThanOrEqual(after - 30 * 86_400_000);
    });

    it('leaves FailedDispatch DLQ rows for their own cleanup TTL', async () => {
      mockDeleteMany
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 2 });

      await outboxService.cleanupProcessed(7, 30);

      expect(mockFailedDispatchDeleteMany).not.toHaveBeenCalled();
    });

    it('returns 0 when nothing is deleted', async () => {
      mockDeleteMany
        .mockResolvedValueOnce({ count: 0 })
        .mockResolvedValueOnce({ count: 0 });
      const count = await outboxService.cleanupProcessed(7);
      expect(count).toBe(0);
    });
  });

  describe('getOutboxFailedRetentionDays', () => {
    const original = process.env.OUTBOX_FAILED_RETENTION_DAYS;

    afterEach(() => {
      if (original === undefined) delete process.env.OUTBOX_FAILED_RETENTION_DAYS;
      else process.env.OUTBOX_FAILED_RETENTION_DAYS = original;
    });

    it('defaults to 30 days', () => {
      delete process.env.OUTBOX_FAILED_RETENTION_DAYS;
      expect(getOutboxFailedRetentionDays()).toBe(30);
    });

    it('honours a positive OUTBOX_FAILED_RETENTION_DAYS override', () => {
      process.env.OUTBOX_FAILED_RETENTION_DAYS = '45';
      expect(getOutboxFailedRetentionDays()).toBe(45);
    });

    it('falls back to 30 for invalid values', () => {
      process.env.OUTBOX_FAILED_RETENTION_DAYS = 'nope';
      expect(getOutboxFailedRetentionDays()).toBe(30);
    });
  });

  describe('reclaimStuckProcessing', () => {
    it('requeues stale PROCESSING rows back to PENDING', async () => {
      const stuck = makeRow({
        id: 'evt-stuck',
        status: 'PROCESSING',
        attempts: 1,
        updatedAt: new Date(Date.now() - 120_000),
      });
      mockFindMany.mockResolvedValueOnce([stuck]);
      mockUpdateMany.mockResolvedValueOnce({ count: 1 });

      const reclaimed = await outboxService.reclaimStuckProcessing(3, 60);

      expect(reclaimed).toBe(1);
      const updateArgs: any = mockUpdateMany.mock.calls[0][0];
      expect(updateArgs.where.id).toBe('evt-stuck');
      expect(updateArgs.where.status).toBe('PROCESSING');
      expect(updateArgs.data.status).toBe('PENDING');
      expect(updateArgs.data.attempts).toBe(2);
      expect(mockDlqRecord).not.toHaveBeenCalled();
    });

    it('marks exhausted stuck rows FAILED and escalates to DLQ', async () => {
      const stuck = makeRow({
        id: 'evt-stuck-2',
        status: 'PROCESSING',
        attempts: 2,
        updatedAt: new Date(Date.now() - 120_000),
        eventType: 'NOTIFICATION_CREATE',
        payload: { userId: 'u1', eventName: 'X' },
      });
      mockFindMany.mockResolvedValueOnce([stuck]);
      mockUpdateMany.mockResolvedValueOnce({ count: 1 });

      const reclaimed = await outboxService.reclaimStuckProcessing(3, 60);

      expect(reclaimed).toBe(1);
      const updateArgs: any = mockUpdateMany.mock.calls[0][0];
      expect(updateArgs.data.status).toBe('FAILED');
      expect(updateArgs.data.attempts).toBe(3);
      expect(mockDlqRecord).toHaveBeenCalledTimes(1);
      expect(mockDlqRecord.mock.calls[0][0].channel).toBe('NOTIFICATION_CREATE');
    });

    it('skips rows claimed by another worker during reclaim', async () => {
      const stuck = makeRow({
        id: 'evt-race',
        status: 'PROCESSING',
        attempts: 0,
        updatedAt: new Date(Date.now() - 120_000),
      });
      mockFindMany.mockResolvedValueOnce([stuck]);
      mockUpdateMany.mockResolvedValueOnce({ count: 0 });

      const reclaimed = await outboxService.reclaimStuckProcessing(3, 60);

      expect(reclaimed).toBe(0);
      expect(mockDlqRecord).not.toHaveBeenCalled();
    });
  });
});
