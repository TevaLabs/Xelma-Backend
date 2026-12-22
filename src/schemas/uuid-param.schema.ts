import { z } from 'zod';

export const uuidParamSchema = z.object({
  id: z.string().uuid('Invalid id parameter: expected UUID'),
});

export const roundIdParamSchema = z.object({
  roundId: z.string().uuid('Invalid roundId parameter: expected UUID'),
});
