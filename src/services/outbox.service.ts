/**
 * Transactional outbox processor (Issue #18).
 *
 * ## Why this exists
 * Before this change, `resolution.service.ts` called
 * `notificationService.createNotification()` and
 * `websocketService.emitNotification()` *after* the Prisma transaction
 * committed. If the process crashed between the commit and those calls the
 * side-effects were silently lost — a player would never learn they won.
 *
 * ## How it works
 * 1. The business transaction (payout, prediction, …) writes one or more
 *    `OutboxEvent` rows *inside the same `prisma.$transaction()`* call.
 *    Because both the state change and the event row commit atomically,
 *    the event can never be lost.
 * 2. A background poller (driven by `scheduler.service.ts`) calls
 *    `processOutbox()` on a configurable interval.
 * 3. For each PENDING row the poller:
 *    a. Marks it PROCESSING (prevents double-dispatch across instances).
 *    b. Dispatches the event (notification create or websocket emit).
 *    c. On success: marks it PROCESSED.
 *    d. On failure: increments `attempts`; marks FAILED once the cap is
 *       reached and escalates to the existing FailedDispatch DLQ so an
 *       operator can replay it via `/api/admin/dead-letter`.
 *
 * ## Env vars
 * - `OUTBOX_POLL_INTERVAL_SECONDS` – how often the poller runs (default 10).
 * - `OUTBOX_BATCH_SIZE`            – rows per poll cycle (default 50).
 * - `OUTBOX_MAX_ATTEMPTS`          – before escalating to DLQ (default 3).
 * - `OUTBOX_RETRY_BACKOFF_SECONDS` – minimum delay after a failed or expired attempt (default 10).
 * - `OUTBOX_RETENTION_DAYS`        – days to keep PROCESSED rows (default 7).
 * - `OUTBOX_FAILED_RETENTION_DAYS` – days to keep FAILED rows after DLQ escalation (default 30).
 *   The `FailedDispatch` DLQ row is separate and expires on `DLQ_RESOLVED_RETENTION_DAYS`.
 * - `OUTBOX_PROCESSING_LEASE_SECONDS` – reclaim PROCESSING rows older than this
 *   lease as stuck (crashed mid-dispatch) and move them back to PENDING, or to
 *   FAILED+DLQ when attempts are exhausted (default 60).
 */
import { OutboxEventStatus, OutboxEventType, DispatchChannel } from '@prisma/client';
import { prisma } from '../lib/prisma';
import logger from '../utils/logger';
import deadLetterQueueService from './dead-letter-queue.service';
import {
  outboxReclaimedTotal,
  recordOutboxBacklogMetrics,
} from '../metrics/application.metrics';

// ─── tunables ────────────────────────────────────────────────────────────────

export function getOutboxPollIntervalSeconds(): number {
  const raw = process.env.OUTBOX_POLL_INTERVAL_SECONDS;
  const n = raw ? parseInt(raw, 10) : NaN;
  return Number.isFinite(n) && n > 0 ? n : 10;
}

export function getOutboxBatchSize(): number {
  const raw = process.env.OUTBOX_BATCH_SIZE;
  const n = raw ? parseInt(raw, 10) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.min(n, 500) : 50;
}

export function getOutboxMaxAttempts(): number {
  const raw = process.env.OUTBOX_MAX_ATTEMPTS;
  const n = raw ? parseInt(raw, 10) : NaN;
  return Number.isFinite(n) && n > 0 ? n : 3;
}

export function getOutboxRetentionDays(): number {
  const raw = process.env.OUTBOX_RETENTION_DAYS;
  const n = raw ? parseInt(raw, 10) : NaN;
  return Number.isFinite(n) && n > 0 ? n : 7;
}

export function getOutboxFailedRetentionDays(): number {
  const raw = process.env.OUTBOX_FAILED_RETENTION_DAYS;
  const n = raw ? parseInt(raw, 10) : NaN;
  return Number.isFinite(n) && n > 0 ? n : 30;
}

export function getOutboxProcessingLeaseSeconds(): number {
  const raw = process.env.OUTBOX_PROCESSING_LEASE_SECONDS;
  const n = raw ? parseInt(raw, 10) : NaN;
  return Number.isFinite(n) && n > 0 ? n : 60;
}

// ─── payload shapes ──────────────────────────────────────────────────────────

export interface NotificationOutboxPayload {
  userId: string;
  type: 'WIN' | 'LOSS' | 'ROUND_START' | 'BONUS_AVAILABLE' | 'ANNOUNCEMENT';
  title: string;
  message: string;
  data?: unknown;
}

export interface WebsocketOutboxPayload {
  eventName: string;
  room: string;
  data: unknown;
  userId?: string | null;
}

export interface BetAcceptedOutboxPayload {
  betId: string;
  userId: string;
  roundId: string | null;
  mode: 'UP_DOWN' | 'PRECISION';
  side?: 'UP' | 'DOWN';
  amount: number;
  predictedPrice?: number;
  state: 'accepted' | 'stub';
  txHash?: string;
  requestId?: string;
  correlationId?: string;
}

export interface BetConfirmedOutboxPayload {
  betId: string;
  userId: string;
  roundId: string | null;
  mode: 'UP_DOWN' | 'PRECISION';
  txHash: string;
  requestId?: string;
  correlationId?: string;
}

export interface BetResolvedOutboxPayload {
  betId: string;
  userId: string;
  roundId: string;
  mode: 'UP_DOWN' | 'PRECISION';
  won: boolean;
  payout: number;
  requestId?: string;
  correlationId?: string;
}

export interface BetFailedOutboxPayload {
  betId: string;
  userId: string;
  roundId: string | null;
  mode: 'UP_DOWN' | 'PRECISION';
  failureReason: string;
  requestId?: string;
  correlationId?: string;
}

// ─── dispatch handlers (injected so the service stays testable) ───────────────

export interface OutboxDispatchHandlers {
  notificationCreate: (payload: NotificationOutboxPayload) => Promise<unknown>;
  websocketEmit: (payload: WebsocketOutboxPayload) => void | Promise<void>;
  betAccepted: (payload: BetAcceptedOutboxPayload) => Promise<unknown>;
  betConfirmed: (payload: BetConfirmedOutboxPayload) => Promise<unknown>;
  betResolved: (payload: BetResolvedOutboxPayload) => Promise<unknown>;
  betFailed: (payload: BetFailedOutboxPayload) => Promise<unknown>;
}

// ─── truncation helper (mirrors DLQ) ─────────────────────────────────────────

const MAX_ERROR_LEN = 1000;

function truncateError(err: unknown): string {
  const raw =
    err instanceof Error
      ? err.stack || err.message || String(err)
      : typeof err === 'string'
        ? err
        : (() => {
            try {
              return JSON.stringify(err);
            } catch {
              return String(err);
            }
          })();
  return raw.length > MAX_ERROR_LEN ? raw.slice(0, MAX_ERROR_LEN) : raw;
}

// ─── service ─────────────────────────────────────────────────────────────────

export interface ProcessOutboxResult {
  processed: number;
  failed: number;
  escalated: number;
  reclaimed: number;
}

export interface OutboxBacklogSnapshot {
  pending: number;
  processing: number;
  maxAgeSeconds: number;
}

/**
 * Pure helper that turns a set of PENDING/PROCESSING outbox rows into the
 * backlog snapshot exported as Prometheus gauges (Issue #1139).
 *
 * `maxAgeSeconds` is the age of the oldest row, clamped to >= 0; rows with a
 * missing or invalid `createdAt` are counted but ignored for the age.
 */
export function computeOutboxBacklogSnapshot(
  rows: Array<{ status?: string | null; createdAt?: Date | string | null }>,
  nowMs: number = Date.now(),
): OutboxBacklogSnapshot {
  let pending = 0;
  let processing = 0;
  let oldestCreatedMs: number | null = null;

  for (const row of rows) {
    if (row.status === OutboxEventStatus.PENDING) {
      pending += 1;
    } else if (row.status === OutboxEventStatus.PROCESSING) {
      processing += 1;
    } else {
      continue;
    }

    const createdMs =
      row.createdAt instanceof Date
        ? row.createdAt.getTime()
        : row.createdAt
          ? new Date(row.createdAt).getTime()
          : NaN;
    if (Number.isFinite(createdMs) && (oldestCreatedMs === null || createdMs < oldestCreatedMs)) {
      oldestCreatedMs = createdMs;
    }
  }

  const maxAgeSeconds =
    oldestCreatedMs === null ? 0 : Math.max(0, Math.floor((nowMs - oldestCreatedMs) / 1000));

  return { pending, processing, maxAgeSeconds };
}

/**
 * Query the current PENDING/PROCESSING backlog, update the Prometheus gauges
 * and return the snapshot. Called by the scheduler after each outbox poll so
 * `/metrics` reflects stalls without operators running SQL.
 */
export async function collectOutboxBacklogMetrics(
  nowMs: number = Date.now(),
): Promise<OutboxBacklogSnapshot> {
  const rows = await prisma.outboxEvent.findMany({
    where: {
      status: { in: [OutboxEventStatus.PENDING, OutboxEventStatus.PROCESSING] },
    },
    select: { status: true, createdAt: true },
  });
  const snapshot = computeOutboxBacklogSnapshot(rows, nowMs);
  recordOutboxBacklogMetrics(snapshot);
  return snapshot;
}

class OutboxService {
  /**
   * Poll for PENDING outbox events and dispatch them.
   * Called by the scheduler; safe to call concurrently across instances
   * because each row is claimed with a PROCESSING status update before
   * dispatch (optimistic claim — not a DB-level lock, but sufficient for
   * low-frequency polling where double-dispatch is acceptable and
   * idempotent notification creates are harmless).
   */
  async processOutbox(
    handlers: OutboxDispatchHandlers,
    batchSize: number = getOutboxBatchSize(),
    maxAttempts: number = getOutboxMaxAttempts(),
  ): Promise<ProcessOutboxResult> {
    const result: ProcessOutboxResult = { processed: 0, failed: 0, escalated: 0, reclaimed: 0 };

    result.reclaimed = await this.reclaimStuckProcessing(maxAttempts);

    const configuredBackoff = Number(process.env.OUTBOX_RETRY_BACKOFF_SECONDS || 10);
    const backoffSeconds = Number.isFinite(configuredBackoff) && configuredBackoff >= 0
      ? configuredBackoff
      : 10;
    const retryCutoff = new Date(Date.now() - backoffSeconds * 1000);
    const rows = await prisma.outboxEvent.findMany({
      where: {
        status: OutboxEventStatus.PENDING,
        OR: [{ attempts: 0 }, { updatedAt: { lte: retryCutoff } }],
      },
      orderBy: { createdAt: 'asc' },
      take: batchSize,
    });

    if (rows.length === 0) return result;

    logger.debug(`Outbox poller: found ${rows.length} pending event(s)`);

    for (const row of rows) {
      // Claim the row — mark PROCESSING so a concurrent poller skips it.
      // If the update races and the row was already claimed, skip it.
      const claimedAt = new Date();
      const claimed = await prisma.outboxEvent
        .updateMany({
          where: { id: row.id, status: OutboxEventStatus.PENDING, updatedAt: row.updatedAt },
          data: { status: OutboxEventStatus.PROCESSING, updatedAt: claimedAt },
        })
        .catch(() => ({ count: 0 }));

      if (claimed.count === 0) {
        // Another poller instance claimed it first — skip.
        continue;
      }

      const claim = { id: row.id, status: OutboxEventStatus.PROCESSING, updatedAt: claimedAt };
      try {
        await this.dispatch(row, handlers);
      } catch (err) {
        const nextAttempts = row.attempts + 1;
        const exhausted = nextAttempts >= maxAttempts;

        const failed = await prisma.outboxEvent.updateMany({
          where: claim,
          data: {
            status: exhausted ? OutboxEventStatus.FAILED : OutboxEventStatus.PENDING,
            attempts: nextAttempts,
            lastError: truncateError(err),
            updatedAt: new Date(),
          },
        });

        if (failed.count === 0) continue;
        result.failed += 1;

        if (exhausted) {
          // Escalate to the existing DLQ so an operator can replay it.
          await deadLetterQueueService.record({
            channel:
              row.eventType === OutboxEventType.NOTIFICATION_CREATE
                ? DispatchChannel.NOTIFICATION_CREATE
                : DispatchChannel.WEBSOCKET_EMIT,
            eventName: (row.payload as any)?.eventName ?? row.eventType,
            userId: (row.payload as any)?.userId ?? null,
            payload: row.payload,
            error: err,
          });
          result.escalated += 1;
          logger.warn(`Outbox: event ${row.id} exhausted ${maxAttempts} attempts; escalated to DLQ`);
        } else {
          logger.warn(`Outbox: dispatch failed for event ${row.id} (attempt ${nextAttempts}/${maxAttempts})`, {
            error: err instanceof Error ? err.message : String(err),
          });
        }
        continue;
      }

      const completed = await prisma.outboxEvent.updateMany({
        where: claim,
        data: {
          status: OutboxEventStatus.PROCESSED,
          processedAt: new Date(),
        },
      });
      if (completed.count > 0) {
        result.processed += 1;
        logger.debug(`Outbox: dispatched event ${row.id} (${row.eventType})`);
      }
    }

    return result;
  }

  /**
   * Dispatch a single outbox row to the appropriate handler.
   */
  private async dispatch(
    row: { id: string; eventType: OutboxEventType; payload: unknown },
    handlers: OutboxDispatchHandlers,
  ): Promise<void> {
    switch (row.eventType) {
      case OutboxEventType.NOTIFICATION_CREATE:
        await handlers.notificationCreate(row.payload as NotificationOutboxPayload);
        break;
      case OutboxEventType.WEBSOCKET_EMIT:
        await handlers.websocketEmit(row.payload as WebsocketOutboxPayload);
        break;
      case OutboxEventType.BET_ACCEPTED:
        await handlers.betAccepted(row.payload as BetAcceptedOutboxPayload);
        break;
      case OutboxEventType.BET_CONFIRMED:
        await handlers.betConfirmed(row.payload as BetConfirmedOutboxPayload);
        break;
      case OutboxEventType.BET_RESOLVED:
        await handlers.betResolved(row.payload as BetResolvedOutboxPayload);
        break;
      case OutboxEventType.BET_FAILED:
        await handlers.betFailed(row.payload as BetFailedOutboxPayload);
        break;
      default:
        throw new Error(`Unknown outbox event type: ${row.eventType}`);
    }
  }

  /**
   * Reclaim rows stuck in PROCESSING because a poller crashed mid-dispatch.
   *
   * A row is considered stuck when its updatedAt is older than the lease
   * window. Reclaiming resets it to PENDING so the next poll can retry it;
   * rows that have already exhausted maxAttempts are marked FAILED and
   * escalated to the DLQ instead of looping forever.
   *
   * This is safe under concurrent pollers: we only flip rows still in
   * PROCESSING past the lease, and normal dispatch claims with a PENDING ->
   * PROCESSING conditional update.
   */
  async reclaimStuckProcessing(
    maxAttempts: number = getOutboxMaxAttempts(),
    leaseSeconds: number = getOutboxProcessingLeaseSeconds(),
  ): Promise<number> {
    const cutoff = new Date(Date.now() - leaseSeconds * 1000);

    const stale = await prisma.outboxEvent.findMany({
      where: {
        status: OutboxEventStatus.PROCESSING,
        updatedAt: { lt: cutoff },
      },
      orderBy: { updatedAt: 'asc' },
      take: getOutboxBatchSize(),
    });

    if (stale.length === 0) return 0;

    let reclaimed = 0;
    for (const row of stale) {
      const nextAttempts = row.attempts + 1;
      const exhausted = nextAttempts >= maxAttempts;

      const error = row.lastError ?? `Dispatch lease expired after ${leaseSeconds}s`;
      const updated = await prisma.outboxEvent.updateMany({
        where: {
          id: row.id,
          status: OutboxEventStatus.PROCESSING,
          updatedAt: row.updatedAt,
        },
        data: {
          status: exhausted ? OutboxEventStatus.FAILED : OutboxEventStatus.PENDING,
          attempts: nextAttempts,
          lastError: error,
        },
      });

      if (updated.count === 0) {
        continue;
      }

      reclaimed += 1;
      outboxReclaimedTotal.inc({ outcome: exhausted ? 'escalated' : 'retried' });

      if (exhausted) {
        await deadLetterQueueService.record({
          channel:
            row.eventType === OutboxEventType.NOTIFICATION_CREATE
              ? DispatchChannel.NOTIFICATION_CREATE
              : DispatchChannel.WEBSOCKET_EMIT,
          eventName: (row.payload as any)?.eventName ?? row.eventType,
          userId: (row.payload as any)?.userId ?? null,
          payload: row.payload,
          error,
        });
        logger.warn(
          `Outbox: reclaimed stuck event ${row.id} exhausted ${maxAttempts} attempts; escalated to DLQ`,
        );
      } else {
        logger.warn(
          `Outbox: reclaimed stuck PROCESSING event ${row.id} (attempt ${nextAttempts}/${maxAttempts})`,
        );
      }
    }

    return reclaimed;
  }

  /**
   * Delete expired rows to keep the table lean:
   * - PROCESSED rows whose `processedAt` is older than `retentionDays`.
   * - FAILED rows whose `updatedAt` (when the row was last marked FAILED) is
   *   older than `failedRetentionDays`. The escalated DLQ row in
   *   `FailedDispatch` is untouched and expires on its own DLQ cleanup TTL.
   * Called by the scheduler alongside other retention jobs.
   */
  async cleanupProcessed(
    retentionDays: number = getOutboxRetentionDays(),
    failedRetentionDays: number = getOutboxFailedRetentionDays(),
  ): Promise<number> {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - retentionDays);
    const failedCutoff = new Date();
    failedCutoff.setDate(failedCutoff.getDate() - failedRetentionDays);

    const processed = await prisma.outboxEvent.deleteMany({
      where: {
        status: OutboxEventStatus.PROCESSED,
        processedAt: { lt: cutoff },
      },
    });
    const failed = await prisma.outboxEvent.deleteMany({
      where: {
        status: OutboxEventStatus.FAILED,
        updatedAt: { lt: failedCutoff },
      },
    });

    if (processed.count > 0) {
      logger.info(`Outbox cleanup: deleted ${processed.count} processed event(s) older than ${retentionDays} day(s)`);
    }
    if (failed.count > 0) {
      logger.info(`Outbox cleanup: deleted ${failed.count} failed event(s) older than ${failedRetentionDays} day(s)`);
    }

    return processed.count + failed.count;
  }
}

export const outboxService = new OutboxService();
export default outboxService;
