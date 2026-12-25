import { z } from "zod";
import { isPositiveDecimal } from "./money.schema";
import { offsetPaginationSchema } from "./pagination.schema";

export const joinTournamentParamsSchema = z.object({
  id: z.string().min(1, "Tournament ID is required"),
});

export type JoinTournamentParams = z.infer<typeof joinTournamentParamsSchema>;

export const tournamentModeSchema = z.preprocess(
  (value) => (typeof value === "string" ? value.toUpperCase() : value),
  z.enum(["UP_DOWN", "LEGENDS"]),
);

export const tournamentStatusSchema = z.preprocess(
  (value) => (typeof value === "string" ? value.toUpperCase() : value),
  z.enum(["UPCOMING", "ACTIVE", "COMPLETED", "CANCELLED"]),
);

/**
 * Query params for GET /api/tournaments.
 * Supports mode and/or status filters with shared offset pagination.
 *
 * The mode and status filters are case-insensitive (`?status=active` works)
 * and are normalised to their canonical upper-case form, so the service layer
 * only ever sees the persisted enum values.
 */
export const tournamentListQuerySchema = offsetPaginationSchema.extend({
  mode: tournamentModeSchema.optional(),
  status: tournamentStatusSchema.optional(),
});

export type TournamentListQuery = z.infer<typeof tournamentListQuerySchema>;

/**
 * Monetary fields accepted on tournament write payloads.
 * Positive decimal string with at most 8 fractional digits (Decimal(20, 8)).
 * Zero is rejected here, at the schema layer, same as stake amounts.
 */
export const tournamentMoneySchema = z
  .string({ message: "must be a decimal string" })
  .regex(
    /^\d+(\.\d{1,8})?$/,
    "must be a positive decimal string with up to 8 decimal places",
  )
  .refine(isPositiveDecimal, { message: "must be greater than zero" });

export const createTournamentSchema = z.object({
  name: z.string().min(1, "name is required"),
  description: z.string(),
  mode: tournamentModeSchema,
  entryFee: tournamentMoneySchema,
  prizePool: tournamentMoneySchema,
  maxParticipants: z.number().int().min(1, "maxParticipants must be at least 1"),
  startTime: z.coerce.date(),
  endTime: z.coerce.date(),
  rounds: z.number().int().min(1, "rounds must be at least 1"),
});

export type CreateTournamentInput = z.infer<typeof createTournamentSchema>;

export const updateTournamentSchema = createTournamentSchema.partial();

export type UpdateTournamentInput = z.infer<typeof updateTournamentSchema>;
