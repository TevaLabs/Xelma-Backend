import { Router, Request, Response, NextFunction } from 'express';
import { getRepositories } from '../repositories';
import { sendSuccess } from '../utils/response';

const router = Router();

/**
 * @openapi
 * /api/leaderboard:
 *   get:
 *     summary: Mock leaderboard rankings
 *     tags:
 *       - leaderboard
 *     responses:
 *       200:
 *         description: Top players by rank
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 type: object
 */
router.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const rawLimit = Number(req.query.limit);
    const rawOffset = Number(req.query.offset);
    const limit = Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 500 ? rawLimit : 100;
    const offset = Number.isInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0;

    const result = await getRepositories().leaderboard.listLeaderboard(limit, offset);
    if (Array.isArray(result)) {
      const pagination = {
        limit,
        offset,
        total: result.length,
        hasNextPage: false,
      };
      return sendSuccess(res, { leaderboard: result }, { pagination });
    }

    const { pagination, ...data } = result as unknown as Record<string, unknown> & {
      pagination?: Record<string, unknown>;
    };
    return sendSuccess(
      res,
      data,
      pagination ? { pagination } : undefined,
    );
  } catch (err) {
    next(err);
  }
});

export default router;
