/**
 * Zod schemas for the admin dead-letter replay request bodies
 * (`POST /api/admin/dead-letter/retry-all` and `POST /api/admin/dead-letter/:id/retry`).
 *
 * `dryRun` may also be supplied as the query flag `?dryRun=true|1`; the route
 * handlers keep that fallback, so the body field stays optional here.
 */
import { z } from 'zod';

/** Accept booleans and the string forms sent by forms/curl. */
const dryRunFlag = z.preprocess((value) => {
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'true' || lower === '1') return true;
    if (lower === 'false' || lower === '0') return false;
  }
  return value;
}, z.boolean());

/**
 * Body for `POST /api/admin/dead-letter/retry-all`.
 * - `limit`: positive integer batch cap (service clamps to [1, 200], default 50).
 * - `dryRun`: preview only, no dispatches are replayed.
 */
export const retryAllBodySchema = z.object({
  limit: z.coerce.number().int().min(1).optional(),
  dryRun: dryRunFlag.optional(),
}).default({});

/**
 * Body for `POST /api/admin/dead-letter/:id/retry`.
 * - `dryRun`: preview only, the entry is not replayed.
 */
export const retryOneBodySchema = z.object({
  dryRun: dryRunFlag.optional(),
}).default({});

export type RetryAllBody = z.infer<typeof retryAllBodySchema>;
export type RetryOneBody = z.infer<typeof retryOneBodySchema>;
