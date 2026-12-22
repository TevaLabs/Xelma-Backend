import { describe, it, expect } from '@jest/globals';
import { buildDemoUsers, resolveSeedWallet } from '../seed/demo-users';

const ADMIN = `G${'A'.repeat(55)}`;
const ORACLE = `G${'B'.repeat(55)}`;

describe('demo users for RBAC (#1013)', () => {
  it('seeds one USER, one ADMIN and one ORACLE with distinct wallets and nicknames', () => {
    const users = buildDemoUsers({});
    expect(users.map((u) => u.role).sort()).toEqual(['ADMIN', 'ORACLE', 'USER']);
    expect(new Set(users.map((u) => u.walletAddress)).size).toBe(3);
    expect(new Set(users.map((u) => u.nickname)).size).toBe(3);
  });

  it('uses the configured wallets for ADMIN and ORACLE', () => {
    const users = buildDemoUsers({ SEED_ADMIN_WALLET: ` ${ADMIN} `, SEED_ORACLE_WALLET: ORACLE });
    expect(users.find((u) => u.role === 'ADMIN')?.walletAddress).toBe(ADMIN);
    expect(users.find((u) => u.role === 'ORACLE')?.walletAddress).toBe(ORACLE);
    expect(users.find((u) => u.role === 'ADMIN')?.publicKey).toBe(ADMIN);
  });

  it('falls back to placeholders when the variables are unset or blank', () => {
    expect(resolveSeedWallet('X', undefined, 'fallback')).toBe('fallback');
    expect(resolveSeedWallet('X', '   ', 'fallback')).toBe('fallback');
  });

  it.each(['not-a-key', 'G123', `g${'A'.repeat(55)}`, `G${'A'.repeat(56)}`, `G${'1'.repeat(55)}`])(
    'rejects the malformed wallet %p instead of seeding a role onto it',
    (bad) => {
      expect(() => buildDemoUsers({ SEED_ADMIN_WALLET: bad })).toThrow(/SEED_ADMIN_WALLET/);
      expect(() => buildDemoUsers({ SEED_ORACLE_WALLET: bad })).toThrow(/SEED_ORACLE_WALLET/);
    },
  );

  it('refuses to give one wallet both roles', () => {
    expect(() => buildDemoUsers({ SEED_ADMIN_WALLET: ADMIN, SEED_ORACLE_WALLET: ADMIN })).toThrow(/different wallets/);
  });

  it('is deterministic, so re-running the seed targets the same rows', () => {
    expect(buildDemoUsers({})).toEqual(buildDemoUsers({}));
  });
});
