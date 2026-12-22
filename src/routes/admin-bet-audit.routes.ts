import { Router, Request, Response } from 'express';
import { requireAdmin } from '../middleware/auth.middleware';
import { validate } from '../middleware/validate.middleware';
import { betAuditQuerySchema, BetAuditQuery } from '../schemas/bet-audit.schema';
import { betAuditService } from '../services/bet-audit.service';
import logger from '../utils/logger';

const router = Router();

/**
 * @openapi
 * /api/admin/bet-audit:
 *   get:
 *     summary: List recent bet-audit events
 *     description: |
 *       Returns bet-audit events with optional filtering by wallet address
 *       and configurable result limit. Sensitive fields (txHash) are
 *       redacted to partial values. Admin only.
 *     tags:
 *       - Admin
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: address
 *         schema:
 *           type: string
 *           pattern: '^G[A-Z2-7]{55}$'
 *         description: |
 *           Filter events by Stellar wallet address. Must be a valid Stellar
 *           account address (StrKey).
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 100
 *           default: 50
 *         description: Maximum number of events to return (1-100)
 *     responses:
 *       200:
 *         description: Bet-audit event list
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 total:
 *                   type: integer
 *                 limit:
 *                   type: integer
 *                 events:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/BetAuditEvent'
 *       400:
 *         description: Invalid query parameters
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 */
router.get(
  '/',
  requireAdmin,
  validate(betAuditQuerySchema, 'query'),
  async (req: Request, res: Response) => {
    try {
      const { address, limit } = req.query as unknown as BetAuditQuery;

      const events = betAuditService.queryEvents({ address, limit, redact: true });

      res.json({
        total: events.length,
        limit,
        events,
      });
    } catch (err) {
      logger.error('Bet-audit query failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      res.status(500).json({ error: 'Failed to query bet-audit events' });
    }
  },
);

export default router;