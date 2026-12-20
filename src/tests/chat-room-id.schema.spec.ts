import { roomNameSchema, roundIdSchema } from '../schemas/chat.schema';

describe('chat room id validation (#1163)', () => {
  it('accepts the id formats in use', () => {
    for (const id of ['round-123', 'btc-updown-live', '3f2b8c1a-9d4e-4f6a-8b2c-1a2b3c4d5e6f']) {
      expect(roundIdSchema.safeParse(id).success).toBe(true);
    }
    expect(roomNameSchema.safeParse('user:socket-owner-user-id').success).toBe(true);
  });

  it('rejects overlong ids', () => {
    expect(roundIdSchema.safeParse('a'.repeat(64)).success).toBe(true);
    expect(roundIdSchema.safeParse('a'.repeat(65)).success).toBe(false);
    expect(roomNameSchema.safeParse('a'.repeat(129)).success).toBe(false);
  });

  it('rejects other characters and non-strings', () => {
    for (const id of ['has space', 'new\nline', '../x', '', 5]) {
      expect(roundIdSchema.safeParse(id).success).toBe(false);
      expect(roomNameSchema.safeParse(id).success).toBe(false);
    }
  });
});
