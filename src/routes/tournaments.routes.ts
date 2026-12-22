import { Router, Request, Response } from "express";
import { validate } from "../middleware/validate.middleware";
import { authenticateUser, AuthenticatedRequest } from "../middleware/auth.middleware";
import { asyncHandler } from "../middleware/errorHandler.middleware";
import {
  createTournamentSchema,
  joinTournamentParamsSchema,
  tournamentListQuerySchema,
  TournamentListQuery,
} from "../schemas/tournament.schema";
import tournamentService from "../services/tournament.service";
import { sendSuccess } from "../utils/response";
import { NotFoundError } from "../utils/errors";

const router = Router();

/**
 * @openapi
 * /api/tournaments:
 *   get:
 *     tags: [tournaments]
 *     summary: List tournaments
 *     description: Supports optional mode and status filters with offset pagination.
 *     parameters:
 *       - in: query
 *         name: mode
 *         schema:
 *           type: string
 *           enum: [UP_DOWN, LEGENDS]
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *           enum: [UPCOMING, ACTIVE, COMPLETED, CANCELLED]
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 100
 *           default: 20
 *       - in: query
 *         name: offset
 *         schema:
 *           type: integer
 *           minimum: 0
 *           default: 0
 *     responses:
 *       200:
 *         description: Paginated tournament list
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [success, data]
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/Tournament'
 *                 meta:
 *                   type: object
 *                   properties:
 *                     pagination:
 *                       type: object
 *                       required: [limit, offset, total]
 *                       properties:
 *                         limit: { type: integer }
 *                         offset: { type: integer }
 *                         total: { type: integer }
 *       400:
 *         description: Invalid mode or status
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get(
  "/",
  validate(tournamentListQuerySchema, "query"),
  asyncHandler(async (req: Request, res: Response) => {
    const query = req.query as unknown as TournamentListQuery;
    const result = await tournamentService.listTournaments(query);
    return sendSuccess(res, result.data, { pagination: result.pagination });
  }),
);

/**
 * @openapi
 * /api/tournaments:
 *   post:
 *     tags: [tournaments]
 *     summary: Create a tournament (start of the saga lifecycle)
 *     description: |
 *       Starts the tournament saga at UPCOMING. Subsequent lifecycle steps
 *       (join -> lock -> settle -> payout) are validated exclusively in the
 *       service layer, not in this route, so out-of-order requests fail with a
 *       structured bad-state rejection. Requires authentication.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, description, mode, entryFee, prizePool, maxParticipants, startTime, endTime, rounds]
 *             properties:
 *               name: { type: string }
 *               description: { type: string }
 *               mode: { type: string, enum: [UP_DOWN, LEGENDS] }
 *               entryFee: { type: string }
 *               prizePool: { type: string }
 *               maxParticipants: { type: integer }
 *               startTime: { type: string, format: date-time }
 *               endTime: { type: string, format: date-time }
 *               rounds: { type: integer }
 *     responses:
 *       200:
 *         description: Tournament created
 *       400:
 *         description: Invalid tournament parameters
 *       401:
 *         description: Authentication required
 *       409:
 *         description: Lifecycle violation
 */
router.post(
  "/",
  authenticateUser,
  validate(createTournamentSchema),
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const created = await tournamentService.createTournament(req.body);
    return sendSuccess(res, created);
  }),
);

/**
 * GET /api/tournaments/:id
 * Get tournament detail by id. Uses the mock seed for idempotent listing/detail
 * demos (as before); the saga write endpoints below are DB-backed via the service.
 */
router.get(
  "/:id",
  validate(joinTournamentParamsSchema, "params"),
  asyncHandler(async (req: Request, res: Response) => {
    const tournament = tournamentService.getMockById(req.params.id);
    if (!tournament) {
      // Standard error envelope — the same shape every other route returns.
      throw new NotFoundError("Tournament not found");
    }
    return sendSuccess(res, tournament);
  }),
);

/**
 * @openapi
 * /api/tournaments/{id}/lock:
 *   post:
 *     tags: [tournaments]
 *     summary: Lock a tournament (close the join window)
 *     description: |
 *       Transitions the tournament UPCOMING -> ACTIVE, freezing registration
 *       before rounds begin. Validated by the saga state machine in the service.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Tournament locked
 *       401:
 *         description: Authentication required
 *       404:
 *         description: Tournament not found
 *       409:
 *         description: Lifecycle violation (e.g. locking a COMPLETED tournament)
 */
router.post(
  "/:id/lock",
  authenticateUser,
  validate(joinTournamentParamsSchema, "params"),
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const result = await tournamentService.lockTournament(req.params.id);
    return sendSuccess(res, result);
  }),
);

/**
 * @openapi
 * /api/tournaments/{id}/settle:
 *   post:
 *     tags: [tournaments]
 *     summary: Settle a tournament and pay out winners
 *     description: |
 *       Transitions the tournament ACTIVE -> COMPLETED and distributes the prize
 *       pool deterministically based on the tied round leaderboard. The settle +
 *       payout is atomic and validated by the saga state machine.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Settlement completed with winner allocations
 *       401:
 *         description: Authentication required
 *       404:
 *         description: Tournament not found
 *       409:
 *         description: Lifecycle violation (e.g. settling an un-locked tournament)
 */
router.post(
  "/:id/settle",
  authenticateUser,
  validate(joinTournamentParamsSchema, "params"),
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const result = await tournamentService.settleTournament(req.params.id);
    return sendSuccess(res, result);
  }),
);

/**
 * @openapi
 * /api/tournaments/{id}/cancel:
 *   post:
 *     tags: [tournaments]
 *     summary: Cancel a tournament
 *     description: |
 *       Transitions the tournament UPCOMING/ACTIVE -> CANCELLED. Terminal
 *       suppression: a COMPLETED tournament cannot be cancelled. Validated by
 *       the saga state machine in the service layer.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Tournament cancelled
 *       401:
 *         description: Authentication required
 *       404:
 *         description: Tournament not found
 *       409:
 *         description: Lifecycle violation (e.g. cancelling a COMPLETED tournament)
 */
router.post(
  "/:id/cancel",
  authenticateUser,
  validate(joinTournamentParamsSchema, "params"),
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const result = await tournamentService.cancelTournament(req.params.id);
    return sendSuccess(res, result);
  }),
);

/**
 * @openapi
 * /api/tournaments/{id}/join:
 *   post:
 *     tags: [tournaments]
 *     summary: Join a tournament or enter its waitlist
 *     description: |
 *       Joins the authenticated user to an open tournament (`UPCOMING` or `ACTIVE`)
 *       inside a row-locked (`FOR UPDATE`) database transaction. If the tournament is
 *       at capacity, the user is queued deterministically on the persistent waitlist
 *       (`status: "WAITLISTED"` with 1-based `waitlistPosition`). Duplicate join attempts
 *       from confirmed or actively waitlisted users return `409 Conflict`.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Tournament ID
 *     responses:
 *       200:
 *         description: Join confirmed or user added to waitlist
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [success, data]
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   type: object
 *                   required: [tournamentId, currentParticipants, status]
 *                   properties:
 *                     tournamentId:
 *                       type: string
 *                       example: t-002
 *                     currentParticipants:
 *                       type: integer
 *                       example: 13
 *                     status:
 *                       type: string
 *                       enum: [CONFIRMED, WAITLISTED]
 *                     waitlistPosition:
 *                       type: integer
 *                       description: 1-based rank among waiting entries (omitted when status is CONFIRMED)
 *             examples:
 *               confirmed:
 *                 summary: Seat confirmed
 *                 value:
 *                   success: true
 *                   data:
 *                     tournamentId: t-002
 *                     currentParticipants: 13
 *                     status: CONFIRMED
 *               waitlisted:
 *                 summary: Added to waitlist when tournament is full
 *                 value:
 *                   success: true
 *                   data:
 *                     tournamentId: t-002
 *                     currentParticipants: 50
 *                     status: WAITLISTED
 *                     waitlistPosition: 2
 *       400:
 *         description: Invalid tournament ID or tournament is COMPLETED/CANCELLED
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       401:
 *         description: Authentication required
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       404:
 *         description: Tournament not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       409:
 *         description: User has already joined or is already actively waitlisted
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *             examples:
 *               alreadyJoined:
 *                 summary: Already a confirmed participant
 *                 value:
 *                   error: Already joined this tournament
 *                   message: Already joined this tournament
 *                   code: CONFLICT
 *                   path: /api/tournaments/t-002/join
 *                   requestId: 3fa85f64-5717-4562-b3fc-2c963f66afa6
 *                   timestamp: "2026-06-25T10:00:00.000Z"
 *               alreadyWaitlisted:
 *                 summary: Already actively waitlisted
 *                 value:
 *                   error: Already on the tournament waitlist
 *                   message: Already on the tournament waitlist
 *                   code: CONFLICT
 *                   path: /api/tournaments/t-002/join
 *                   requestId: 3fa85f64-5717-4562-b3fc-2c963f66afa6
 *                   timestamp: "2026-06-25T10:00:00.000Z"
 */
router.post(
  "/:id/join",
  authenticateUser,
  validate(joinTournamentParamsSchema, "params"),
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const userId = req.user.userId;
    const { id } = req.params;

    const result = await tournamentService.joinTournament(userId, id);

    return sendSuccess(res, {
      tournamentId: id,
      currentParticipants: result.currentParticipants,
      status: result.status,
      ...(result.waitlistPosition !== undefined
        ? { waitlistPosition: result.waitlistPosition }
        : {}),
    });
  }),
);

export default router;