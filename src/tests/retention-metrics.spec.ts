/**
 * Issue #1213 — Prometheus counters for rows deleted and failures in the
 * retention job.
 *
 * Uses a mocked Prisma client to verify per-batch increments, failure counter
 * increments, low-cardinality table labels, and visibility on GET /metrics.
 */
import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import express from 'express';
import request from 'supertest';

const mockAuthChallengeDeleteMany = jest.fn<(...args: any[]) => Promise<{ count: number }>>();
const mockMessageDeleteMany = jest.fn<(...args: any[]) => Promise<{ count: number }>>();
const mockAuditLogDeleteMany = jest.fn<(...args: any[]) => Promise<{ count: number }>>();
const mockMultiplayerSessionDeleteMany = jest.fn<(...args: any[]) => Promise<{ count: number }>>();
const mockIdempotencyKeyDeleteMany = jest.fn<(...args: any[]) => Promise<{ count: number }>>();

jest.mock('../lib/prisma', () => ({
  __esModule: true,
  prisma: {
    authChallenge: { deleteMany: mockAuthChallengeDeleteMany },
    message: { deleteMany: mockMessageDeleteMany },
    auditLog: { deleteMany: mockAuditLogDeleteMany },
    multiplayerSession: { deleteMany: mockMultiplayerSessionDeleteMany },
    idempotencyKey: { deleteMany: mockIdempotencyKeyDeleteMany },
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

import retentionService, { RETENTION_TABLES } from '../services/retention.service';
import {
  metricsRegistry,
  retentionRowsDeletedTotal,
  retentionRunFailuresTotal,
} from '../metrics/application.metrics';
import metricsRouter from '../routes/metrics.routes';

async function getCounterValue(
  counter: typeof retentionRowsDeletedTotal | typeof retentionRunFailuresTotal,
  table: string,
): Promise<number> {
  const metric = await counter.get();
  const sample = metric.values.find((v) => v.labels.table === table);
  return sample ? sample.value : 0;
}

describe('RetentionService — Prometheus counters (#1213)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    retentionRowsDeletedTotal.reset();
    retentionRunFailuresTotal.reset();
    // Ensure Prisma path (not in-memory store) is used for idempotency cleanup
    delete process.env.DATA_STORE;
    delete process.env.DATA_MODE;
    delete process.env.BET_STUB_MODE;
  });

  it('registers counters with the expected Prometheus names and low-cardinality table label', async () => {
    const deletedMetric = await retentionRowsDeletedTotal.get();
    const failureMetric = await retentionRunFailuresTotal.get();

    expect(deletedMetric.name).toBe('retention_rows_deleted_total');
    expect(failureMetric.name).toBe('retention_run_failures_total');
    expect(Object.values(RETENTION_TABLES)).toEqual([
      'auth_challenges',
      'chat_messages',
      'audit_logs',
      'idempotency_keys',
      'multiplayer_sessions',
    ]);
  });

  it('increments retention_rows_deleted_total after each cleanup batch', async () => {
    mockAuthChallengeDeleteMany
      .mockResolvedValueOnce({ count: 7 })
      .mockResolvedValueOnce({ count: 3 });
    mockMessageDeleteMany.mockResolvedValueOnce({ count: 42 });
    mockAuditLogDeleteMany.mockResolvedValueOnce({ count: 15 });
    mockMultiplayerSessionDeleteMany.mockResolvedValueOnce({ count: 4 });
    mockIdempotencyKeyDeleteMany.mockResolvedValueOnce({ count: 9 });

    await retentionService.cleanupAuthChallenges();
    expect(await getCounterValue(retentionRowsDeletedTotal, RETENTION_TABLES.authChallenges)).toBe(7);

    // Second batch accumulates
    await retentionService.cleanupAuthChallenges();
    expect(await getCounterValue(retentionRowsDeletedTotal, RETENTION_TABLES.authChallenges)).toBe(10);

    await retentionService.cleanupChatMessages();
    await retentionService.cleanupAuditLogs();
    await retentionService.cleanupMultiplayerSessions();
    await retentionService.cleanupIdempotencyKeys();

    expect(await getCounterValue(retentionRowsDeletedTotal, RETENTION_TABLES.chatMessages)).toBe(42);
    expect(await getCounterValue(retentionRowsDeletedTotal, RETENTION_TABLES.auditLogs)).toBe(15);
    expect(
      await getCounterValue(retentionRowsDeletedTotal, RETENTION_TABLES.multiplayerSessions),
    ).toBe(4);
    expect(
      await getCounterValue(retentionRowsDeletedTotal, RETENTION_TABLES.idempotencyKeys),
    ).toBe(9);

    // No failure counters should have incremented
    const failureMetric = await retentionRunFailuresTotal.get();
    expect(failureMetric.values).toHaveLength(0);
  });

  it('increments retention_rows_deleted_total for all tables during runAllPolicies', async () => {
    mockAuthChallengeDeleteMany.mockResolvedValueOnce({ count: 5 });
    mockMessageDeleteMany.mockResolvedValueOnce({ count: 100 });
    mockAuditLogDeleteMany.mockResolvedValueOnce({ count: 25 });
    mockIdempotencyKeyDeleteMany.mockResolvedValueOnce({ count: 11 });
    mockMultiplayerSessionDeleteMany.mockResolvedValueOnce({ count: 6 });

    await retentionService.runAllPolicies();

    expect(await getCounterValue(retentionRowsDeletedTotal, RETENTION_TABLES.authChallenges)).toBe(5);
    expect(await getCounterValue(retentionRowsDeletedTotal, RETENTION_TABLES.chatMessages)).toBe(100);
    expect(await getCounterValue(retentionRowsDeletedTotal, RETENTION_TABLES.auditLogs)).toBe(25);
    expect(
      await getCounterValue(retentionRowsDeletedTotal, RETENTION_TABLES.idempotencyKeys),
    ).toBe(11);
    expect(
      await getCounterValue(retentionRowsDeletedTotal, RETENTION_TABLES.multiplayerSessions),
    ).toBe(6);

    // Verify only low-cardinality `table` labels were emitted
    const metric = await retentionRowsDeletedTotal.get();
    for (const sample of metric.values) {
      expect(Object.keys(sample.labels)).toEqual(['table']);
      expect(Object.values(RETENTION_TABLES)).toContain(sample.labels.table);
    }
  });

  it('increments retention_run_failures_total when a table cleanup fails', async () => {
    mockAuthChallengeDeleteMany.mockRejectedValueOnce(new Error('db down'));
    mockMessageDeleteMany.mockRejectedValueOnce(new Error('timeout'));
    mockAuditLogDeleteMany.mockRejectedValueOnce(new Error('deadlock'));
    mockMultiplayerSessionDeleteMany.mockRejectedValueOnce(new Error('conn reset'));

    await expect(retentionService.cleanupAuthChallenges()).rejects.toThrow('db down');
    await expect(retentionService.cleanupChatMessages()).rejects.toThrow('timeout');
    await expect(retentionService.cleanupAuditLogs()).rejects.toThrow('deadlock');
    await expect(retentionService.cleanupMultiplayerSessions()).rejects.toThrow('conn reset');

    expect(
      await getCounterValue(retentionRunFailuresTotal, RETENTION_TABLES.authChallenges),
    ).toBe(1);
    expect(await getCounterValue(retentionRunFailuresTotal, RETENTION_TABLES.chatMessages)).toBe(1);
    expect(await getCounterValue(retentionRunFailuresTotal, RETENTION_TABLES.auditLogs)).toBe(1);
    expect(
      await getCounterValue(retentionRunFailuresTotal, RETENTION_TABLES.multiplayerSessions),
    ).toBe(1);

    // None of the failed batches should have incremented deleted rows
    const deletedMetric = await retentionRowsDeletedTotal.get();
    expect(deletedMetric.values).toHaveLength(0);
  });

  it('preserves completed batch increments when a later table fails in runAllPolicies', async () => {
    mockAuthChallengeDeleteMany.mockResolvedValueOnce({ count: 8 });
    mockMessageDeleteMany.mockRejectedValueOnce(new Error('message delete failed'));

    await expect(retentionService.runAllPolicies()).rejects.toThrow('message delete failed');

    expect(await getCounterValue(retentionRowsDeletedTotal, RETENTION_TABLES.authChallenges)).toBe(8);
    expect(await getCounterValue(retentionRowsDeletedTotal, RETENTION_TABLES.chatMessages)).toBe(0);
    expect(await getCounterValue(retentionRunFailuresTotal, RETENTION_TABLES.chatMessages)).toBe(1);
    expect(
      await getCounterValue(retentionRunFailuresTotal, RETENTION_TABLES.authChallenges),
    ).toBe(0);
  });

  it('does not increment counters when a retention policy is disabled', async () => {
    const originalEnv = process.env;
    process.env = {
      ...originalEnv,
      RETENTION_AUTH_CHALLENGES_ENABLED: 'false',
    };

    try {
      jest.resetModules();
      const { default: disabledRetentionService } = await import(
        '../services/retention.service'
      );
      const {
        retentionRowsDeletedTotal: reloadedDeleted,
        retentionRunFailuresTotal: reloadedFailures,
      } = await import('../metrics/application.metrics');

      reloadedDeleted.reset();
      reloadedFailures.reset();

      const result = await disabledRetentionService.cleanupAuthChallenges();
      expect(result.deletedCount).toBe(0);
      expect((await reloadedDeleted.get()).values).toHaveLength(0);
      expect((await reloadedFailures.get()).values).toHaveLength(0);
    } finally {
      process.env = originalEnv;
    }
  });

  it('exposes retention counters on GET /metrics in Prometheus exposition format', async () => {
    mockAuthChallengeDeleteMany.mockResolvedValueOnce({ count: 12 });
    mockMessageDeleteMany.mockRejectedValueOnce(new Error('scrape check failure'));

    await retentionService.cleanupAuthChallenges();
    await expect(retentionService.cleanupChatMessages()).rejects.toThrow('scrape check failure');

    const registryText = await metricsRegistry.metrics();
    expect(registryText).toContain('retention_rows_deleted_total{table="auth_challenges"} 12');
    expect(registryText).toContain('retention_run_failures_total{table="chat_messages"} 1');

    const app = express();
    app.use('/metrics', metricsRouter);

    const res = await request(app).get('/metrics');
    expect(res.status).toBe(200);
    expect(res.text).toContain('# TYPE retention_rows_deleted_total counter');
    expect(res.text).toContain('retention_rows_deleted_total{table="auth_challenges"} 12');
    expect(res.text).toContain('# TYPE retention_run_failures_total counter');
    expect(res.text).toContain('retention_run_failures_total{table="chat_messages"} 1');
  });
});
