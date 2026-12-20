import { z } from 'zod';

export const sendMessageSchema = z.object({
  content: z
    .string()
    .min(1, 'Message content is required')
    .max(500, 'Message cannot exceed 500 characters'),
});

/** Room ids are client-supplied, so bound their length and charset (#1163). */
export const roundIdSchema = z
  .string()
  .max(64, 'Room id cannot exceed 64 characters')
  .regex(/^[A-Za-z0-9_-]+$/, 'Room id contains invalid characters');

/** Full room names may carry a prefix, such as `user:<id>`. */
export const roomNameSchema = z
  .string()
  .max(128, 'Room name cannot exceed 128 characters')
  .regex(/^[A-Za-z0-9_:-]+$/, 'Room name contains invalid characters');
