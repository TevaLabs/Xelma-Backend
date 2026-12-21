/**
 * Demo users for local RBAC testing (#1013).
 *
 * `/api/admin/*` needs an ADMIN and the oracle routes need an ORACLE, and the
 * only way to get either used to be editing the database by hand. The seed now
 * creates one of each, plus a regular USER.
 *
 * To sign in as one of them you need the secret key for its wallet, so the
 * ADMIN and ORACLE wallets can be set to keys you control:
 *
 *   SEED_ADMIN_WALLET=G...   SEED_ORACLE_WALLET=G...   npx prisma db seed
 *
 * Without them the seed uses fixed placeholder addresses (fine for tests and
 * for assigning a role, not for signing a login challenge).
 *
 * This file has no database access so it can be unit tested.
 */

export type DemoRole = 'USER' | 'ADMIN' | 'ORACLE';

export interface DemoUser {
  walletAddress: string;
  publicKey: string;
  nickname: string;
  role: DemoRole;
  virtualBalance: number;
}

const STELLAR_PUBLIC_KEY = /^G[A-Z2-7]{55}$/;

/** A configured wallet, or `fallback` when the variable is unset or blank. Throws on a malformed key. */
export function resolveSeedWallet(name: string, value: string | undefined, fallback: string): string {
  const trimmed = value?.trim();
  if (!trimmed) return fallback;
  if (!STELLAR_PUBLIC_KEY.test(trimmed)) {
    throw new Error(`${name} must be a Stellar public key (56 characters starting with G)`);
  }
  return trimmed;
}

export function buildDemoUsers(env: Record<string, string | undefined> = process.env): DemoUser[] {
  const adminWallet = resolveSeedWallet('SEED_ADMIN_WALLET', env.SEED_ADMIN_WALLET, 'G_DEMO_ADMIN_WALLET_123456789');
  const oracleWallet = resolveSeedWallet('SEED_ORACLE_WALLET', env.SEED_ORACLE_WALLET, 'G_DEMO_ORACLE_WALLET_123456789');

  const users: DemoUser[] = [
    { walletAddress: 'G_TEST_WALLET_ADDRESS_123456789', publicKey: 'G_TEST_PUBLIC_KEY', nickname: 'demo-user', role: 'USER', virtualBalance: 2500.5 },
    { walletAddress: adminWallet, publicKey: adminWallet, nickname: 'demo-admin', role: 'ADMIN', virtualBalance: 1000 },
    { walletAddress: oracleWallet, publicKey: oracleWallet, nickname: 'demo-oracle', role: 'ORACLE', virtualBalance: 1000 },
  ];

  const wallets = new Set(users.map((u) => u.walletAddress));
  if (wallets.size !== users.length) {
    throw new Error('SEED_ADMIN_WALLET and SEED_ORACLE_WALLET must be different wallets');
  }
  return users;
}
