/**
 * Admin routes for the dead-letter queue (Issue #193). Lets an operator
 * inspect and replay notification/websocket dispatches that failed at
 * runtime, without needing shell or DB access.
 *
 * Gated by `requireAdmin`. All write actions return a structured summary so
 * a CI smoke test or an on-call runbook can assert against it.
 */
import { Router, Request, Response } from 'express';
import { DispatchChannel, DispatchStatus } from '@prisma/client';
import { requireAdmin } from '../middleware/auth.middleware';
import { validate } from '../middleware/validate.middleware';
import {
  retryAllBodySchema,
  retryOneBodySchema,
} from '../schemas/dead-letter.schema';
import deadLetterQueueService, {
  RetryHandlers,
} from '../services/dead-letter-queue.service';
import notificationService from '../services/notification.service';
import websocketService from '../services/websocket.service';
import logger from '../utils/logger';

const router = Router();

/**
 * Build retry handlers that delegate back into the existing dispatchers.
 * Lives in the route module on purpose: keeps the DLQ service free of a
 * compile-time dependency on the dispatchers (no import cycle).
 */
function buildRetryHandlers(): RetryHandlers {
  return {
    notificationCreate: async (payload) => {
      return notificationService.createNotificationForRetry(payload);
    },
    websocketEmit: ({ eventName, payload }) => {
      websocketService.replayEmit(eventName, payload);
    },
  };
}

function parseStatus(raw: unknown): DispatchStatus | undefined {
  if (typeof raw !== 'string') return undefined;
  const upper = raw.toUpperCase();
  return (Object.values(DispatchStatus) as string[]).includes(upper)
    ? (upper as DispatchStatus)
    : undefined;
}

function parseChannel(raw: unknown): DispatchChannel | undefined {
  if (typeof raw !== 'string') return undefined;
  const upper = raw.toUpperCase();
  return (Object.values(DispatchChannel) as string[]).includes(upper)
    ? (upper as DispatchChannel)
    : undefined;
}

function parseInt32(raw: unknown, fallback: number): number {
  const n = typeof raw === 'string' ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

function parseDryRun(req: Request): boolean {
  const fromQuery = req.query.dryRun;
  if (fromQuery === 'true' || fromQuery === '1') return true;
  // Body has already been validated/normalised to boolean by Zod.
  return req.body?.dryRun === true;
}

/**
 * @openapi
 * /api/admin/dead-letter:
 *   get:
 *     summary: List failed notification/event dispatches
 *     description: |
 *       Returns the dead-letter queue contents, newest first. Admin only.
 *       Use `?status=` and `?channel=` to filter; defaults to all rows.
 *     tags:
 *       - Admin
 *     security:
 *       - bearerAuth: []
 */
router.get('/', requireAdmin, async (req: Request, res: Response) => {
  try {
    const { entries, total, limit, offset } = await deadLetterQueueService.list({
      status: parseStatus(req.query.status),
      channel: parseChannel(req.query.channel),
      limit: parseInt32(req.query.limit, 50),
      offset: parseInt32(req.query.offset, 0),
    });
    res.json({ entries, total, limit, offset });
  } catch (err) {
    logger.error('DLQ list failed', { error: err });
    res.status(500).json({ error: 'Failed to list dead-letter entries' });
  }
});

/**
 * @openapi
 * /api/admin/dead-letter/retry-all:
 *   post:
 *     summary: Replay every pending/retrying dispatch in the DLQ
 *     description: Admin only. Returns a counts summary.
 *     tags:
 *       - Admin
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               limit:
 *                 type: integer
 *                 minimum: 1
 *                 description: Maximum entries to replay (clamped to [1, 200], default 50).
 *               dryRun:
 *                 type: boolean
 *                 description: When true, preview the replay without dispatching.
 *     responses:
 *       200:
 *         description: Replay summary (or dry-run previews)
 *       400:
 *         description: Invalid request body
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/retry-all', requireAdmin, validate(retryAllBodySchema), async (req: Request, res: Response) => {
  try {
    const limit = req.body.limit ?? parseInt32(req.query?.limit, 50);
    const dryRun = parseDryRun(req);
    const result = await deadLetterQueueService.retryAll(
      buildRetryHandlers(),
      limit,
      undefined,
      { dryRun },
    );
    res.json(result);
  } catch (err) {
    logger.error('DLQ retry-all failed', { error: err });
    res.status(500).json({ error: 'Failed to replay dead-letter entries' });
  }
});

/**
 * @openapi
 * /api/admin/dead-letter/{id}/retry:
 *   post:
 *     summary: Replay a single DLQ entry
 *     tags:
 *       - Admin
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               dryRun:
 *                 type: boolean
 *                 description: When true, preview the replay without dispatching.
 *     responses:
 *       200:
 *         description: Replay result (or dry-run preview)
 *       400:
 *         description: Invalid request body
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       404:
 *         description: Dead-letter entry not found
 */
router.post('/:id/retry', requireAdmin, validate(retryOneBodySchema), async (req: Request, res: Response) => {
  try {
    const dryRun = parseDryRun(req);
    const result = await deadLetterQueueService.retry(
      req.params.id,
      buildRetryHandlers(),
      undefined,
      { dryRun },
    );
    if (!result) {
      res.status(404).json({ error: 'Dead-letter entry not found' });
      return;
    }
    res.json(result);
  } catch (err) {
    logger.error('DLQ retry failed', { error: err, id: req.params.id });
    res.status(500).json({ error: 'Failed to replay dead-letter entry' });
  }
});

export default router;
