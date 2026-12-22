/**
 * Zod schema for the admin bet-audit query string
 * (`GET /api/admin/bet-audit`).
 *
 * `limit` is coerced from the query string and bounded to 1-100, defaulting to
 * 50. `address` is optional but, when present, must be a valid Stellar account
 * address (StrKey).
 */
import { z } from 'zod';
import { optionalStellarAddressSchema } from '../utils/stellar-address.util';

export const betAuditQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  address: optionalStellarAddressSchema,
});

export type BetAuditQuery = z.infer<typeof betAuditQuerySchema>;
