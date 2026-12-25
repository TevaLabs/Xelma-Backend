/**
 * Admin routes for inspecting transactional outbox events (Issue #1140).
 * Lets operators view PENDING/PROCESSING/PROCESSED/FAILED rows without DB access.
 *
 * Gated by `requireAdmin`.
 */
import { Router, Request, Response } from 'express';
import { OutboxEventStatus } from '@prisma/client';
import { requireAdmin } from '../middleware/auth.middleware';
import outboxService from '../services/outbox.service';
import logger from '../utils/logger';
import { setNoStore } from '../utils/http-cache';

const router = Router();

const VALID_STATUSES = new Set<string>(
  OutboxEventStatus
    ? Object.values(OutboxEventStatus)
    : ['PENDING', 'PROCESSING', 'PROCESSED', 'FAILED'],
);

function parseStatus(raw: unknown): { value?: OutboxEventStatus; invalid: boolean } {
  if (raw === undefined || raw === '') return { invalid: false };
  if (typeof raw !== 'string') return { invalid: true };
  const upper = raw.trim().toUpperCase();
  if (!upper) return { invalid: false };
  if (!VALID_STATUSES.has(upper)) return { invalid: true };
  return { value: upper as OutboxEventStatus, invalid: false };
}

function parseInt32(raw: unknown, fallback: number): number {
  const n = typeof raw === 'string' ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

/**
 * @openapi
 * /api/admin/outbox:
 *   get:
 *     summary: List transactional outbox events
 *     description: |
 *       Returns outbox event rows, newest first. Admin only.
 *       Use `?status=PENDING|PROCESSING|PROCESSED|FAILED`, `?limit=`, and `?offset=` to filter and paginate.
 *     tags:
 *       - Admin
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: status
 *         required: false
 *         schema:
 *           type: string
 *           enum: [PENDING, PROCESSING, PROCESSED, FAILED]
 *         description: Filter by outbox event status.
 *       - in: query
 *         name: limit
 *         required: false
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 200
 *           default: 50
 *         description: Maximum rows to return (clamped to [1, 200]).
 *       - in: query
 *         name: offset
 *         required: false
 *         schema:
 *           type: integer
 *           minimum: 0
 *           default: 0
 *         description: Number of rows to skip.
 *     responses:
 *       200:
 *         description: Outbox event list with pagination metadata
 *       400:
 *         description: Invalid status filter
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Admin access required
 */
router.get('/', requireAdmin, async (req: Request, res: Response) => {
  const parsedStatus = parseStatus(req.query.status);
  if (parsedStatus.invalid) {
    res.status(400).json({
      error: `Invalid status filter. Must be one of: ${Array.from(VALID_STATUSES).join(', ')}`,
    });
    return;
  }

  try {
    setNoStore(res);
    const { entries, total, limit, offset } = await outboxService.list({
      status: parsedStatus.value,
      limit: parseInt32(req.query.limit, 50),
      offset: parseInt32(req.query.offset, 0),
    });
    res.json({ entries, total, limit, offset });
  } catch (err) {
    logger.error('Admin outbox list failed', { error: err });
    res.status(500).json({ error: 'Failed to list outbox events' });
  }
});

export default router;
