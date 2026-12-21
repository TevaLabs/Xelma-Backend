/**
 * Unit tests for outbox backlog Prometheus gauges (Issue #1139).
 *
 * Verifies:
 *   - computeOutboxBacklogSnapshot counts PENDING/PROCESSING rows and the age
 *     of the oldest row.
 *   - collectOutboxBacklogMetrics queries Prisma and pushes the snapshot into
 *     the registered gauges, including an injected old PROCESSING row.
 *   - /metrics exposition includes the new series.
 */
import { describe, it, expect, jest, beforeEach } from '@jest/globals';

const mockFindMany: any = jest.fn();

jest.mock('../lib/prisma', () => ({
  __esModule: true,
  prisma: {
    outboxEvent: {
      findMany: (...args: any[]) => mockFindMany(...args),
    },
  },
}));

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

jest.mock('../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('../services/dead-letter-queue.service', () => ({
  __esModule: true,
  default: { record: jest.fn() },
}));

import {
  computeOutboxBacklogSnapshot,
  collectOutboxBacklogMetrics,
} from '../services/outbox.service';
import {
  metricsRegistry,
  outboxBacklogMaxAgeSeconds,
  outboxPendingCount,
  outboxProcessingCount,
} from '../metrics/application.metrics';

const NOW = new Date('2026-11-24T12:00:00.000Z').getTime();

describe('Outbox backlog metrics (#1139)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    outboxPendingCount.reset();
    outboxProcessingCount.reset();
    outboxBacklogMaxAgeSeconds.reset();
  });

  it('computes counts and max age from PENDING/PROCESSING rows', () => {
    const snapshot = computeOutboxBacklogSnapshot(
      [
        { status: 'PENDING', createdAt: new Date(NOW - 5_000) },
        { status: 'PENDING', createdAt: new Date(NOW - 30_000) },
        { status: 'PROCESSING', createdAt: new Date(NOW - 120_000) },
        { status: 'PROCESSED', createdAt: new Date(NOW - 999_000) },
      ],
      NOW,
    );

    expect(snapshot).toEqual({ pending: 2, processing: 1, maxAgeSeconds: 120 });
  });

  it('returns zero max age when there is no backlog', () => {
    expect(computeOutboxBacklogSnapshot([], NOW)).toEqual({
      pending: 0,
      processing: 0,
      maxAgeSeconds: 0,
    });
  });

  it('handles string createdAt values and ignores invalid dates for age', () => {
    const snapshot = computeOutboxBacklogSnapshot(
      [
        { status: 'PENDING', createdAt: new Date(NOW - 10_000).toISOString() },
        { status: 'PROCESSING', createdAt: 'not-a-date' },
      ],
      NOW,
    );

    expect(snapshot).toEqual({ pending: 1, processing: 1, maxAgeSeconds: 10 });
  });

  it('collects from Prisma and updates gauges for an old PROCESSING row', async () => {
    mockFindMany.mockResolvedValue([
      { status: 'PENDING', createdAt: new Date(NOW - 4_000) },
      { status: 'PROCESSING', createdAt: new Date(NOW - 90_000) },
    ]);

    const snapshot = await collectOutboxBacklogMetrics(NOW);

    expect(mockFindMany).toHaveBeenCalledWith({
      where: { status: { in: ['PENDING', 'PROCESSING'] } },
      select: { status: true, createdAt: true },
    });
    expect(snapshot).toEqual({ pending: 1, processing: 1, maxAgeSeconds: 90 });

    const metrics = await metricsRegistry.metrics();
    expect(metrics).toMatch(/^outbox_pending_count 1$/m);
    expect(metrics).toMatch(/^outbox_processing_count 1$/m);
    expect(metrics).toMatch(/^outbox_backlog_max_age_seconds 90$/m);
  });

  it('exposes the new series on /metrics exposition even at zero', async () => {
    mockFindMany.mockResolvedValue([]);
    await collectOutboxBacklogMetrics(NOW);

    const metrics = await metricsRegistry.metrics();
    expect(metrics).toContain('outbox_pending_count');
    expect(metrics).toContain('outbox_processing_count');
    expect(metrics).toContain('outbox_backlog_max_age_seconds');
  });
});
