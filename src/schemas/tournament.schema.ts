import { z } from "zod";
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
 * Non-negative decimal string that fits Prisma `Decimal(20, 8)`: at most 12
 * integer digits and 8 fractional digits. Rejecting loose values here keeps
 * malformed money strings out of the tournament service and database.
 */
export const tournamentMoneySchema = z
  .string()
  .trim()
  .regex(
    /^\d{1,12}(\.\d{1,8})?$/,
    "Must be a non-negative decimal string with up to 12 integer digits and 8 decimal places",
  );

const tournamentBaseSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(120, "Name is too long"),
  description: z
    .string()
    .trim()
    .min(1, "Description is required")
    .max(2000, "Description is too long"),
  mode: tournamentModeSchema,
  entryFee: tournamentMoneySchema,
  prizePool: tournamentMoneySchema,
  maxParticipants: z.number().int().min(1, "maxParticipants must be at least 1"),
  startTime: z.coerce.date(),
  endTime: z.coerce.date(),
  rounds: z.number().int().min(1, "rounds must be at least 1"),
});

const endAfterStart = (value: {
  startTime?: Date;
  endTime?: Date;
}): boolean => {
  if (!value.startTime || !value.endTime) return true;
  return value.endTime.getTime() > value.startTime.getTime();
};

/** Body validation for POST /api/tournaments. */
export const tournamentCreateSchema = tournamentBaseSchema.refine(endAfterStart, {
  message: "endTime must be after startTime",
  path: ["endTime"],
});

/** Body validation for a future partial tournament update. */
export const tournamentUpdateSchema = tournamentBaseSchema
  .partial()
  .refine(endAfterStart, {
    message: "endTime must be after startTime",
    path: ["endTime"],
  });

export type TournamentCreateInput = z.infer<typeof tournamentCreateSchema>;
export type TournamentUpdateInput = z.infer<typeof tournamentUpdateSchema>;
