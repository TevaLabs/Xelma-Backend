/**
 * Seed idempotency (Issue #1220).
 *
 * Runs the real seed helpers against PostgreSQL twice and proves that the
 * second run inserts nothing, logs the skipped rows, and leaves every row
 * count unchanged. Also covers a partially populated database where the
 * test user exists but its messages are missing.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { prisma } from '../lib/prisma';
import {
  MOCK_LEADERBOARD_ADDRESSES,
  MOCK_PLATFORM_STAT_ID,
  MOCK_ROUND_IDS,
  SEED_TEST_MESSAGES,
  SEED_TEST_USER,
  SEED_TOURNAMENT_IDS,
  seedDevelopmentData,
  seedMockData,
  seededWalletAddresses,
} from '../db/seed';

const shouldRunDbTests =
  process.env.RUN_DB_TESTS === 'true' ||
  process.env.CI === 'true' ||
  (global as any).hasDb;

const describeDb = shouldRunDbTests ? describe : describe.skip;
const quiet = () => {};

const wallets = seededWalletAddresses({});

async function seededCounts() {
  const users = await prisma.user.findMany({
    where: { walletAddress: { in: wallets } },
    select: { id: true },
  });
  const userIds = users.map((u) => u.id);

  const [userCount, messageCount, tournamentCount, mockRoundCount, mockUserCount, mockStatCount] =
    await Promise.all([
      prisma.user.count({ where: { walletAddress: { in: wallets } } }),
      prisma.message.count({ where: { userId: { in: userIds } } }),
      prisma.tournament.count({ where: { id: { in: SEED_TOURNAMENT_IDS } } }),
      prisma.mockRound.count({ where: { id: { in: MOCK_ROUND_IDS } } }),
      prisma.mockLeaderboard.count({
        where: { address: { in: MOCK_LEADERBOARD_ADDRESSES } },
      }),
      prisma.mockPlatformStat.count({ where: { id: MOCK_PLATFORM_STAT_ID } }),
    ]);

  return {
    users: userCount,
    messages: messageCount,
    tournaments: tournamentCount,
    mockRounds: mockRoundCount,
    mockLeaderboard: mockUserCount,
    mockPlatformStats: mockStatCount,
  };
}

describeDb('seed idempotency (Issue #1220)', () => {
  beforeAll(async () => {
    await prisma.$queryRaw`SELECT 1`;
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('inserts nothing and keeps row counts identical on a second run', async () => {
    await seedMockData(prisma, { log: quiet });
    await seedDevelopmentData(prisma, { env: {}, log: quiet });
    const firstRunCounts = await seededCounts();

    const secondMock = await seedMockData(prisma, { log: quiet });
    const secondDev = await seedDevelopmentData(prisma, { env: {}, log: quiet });
    const secondRunCounts = await seededCounts();

    expect(secondRunCounts).toEqual(firstRunCounts);
    expect(secondMock.inserted).toBe(0);
    expect(secondDev.inserted).toBe(0);
    expect(secondMock.skipped).toBeGreaterThan(0);
    expect(secondDev.skipped).toBeGreaterThan(0);
    expect(secondDev.skippedDetails).toContain(
      `user ${SEED_TEST_USER.walletAddress}`,
    );
    expect(secondDev.skippedDetails).toContain(
      `tournament ${SEED_TOURNAMENT_IDS[0]}`,
    );
  });

  it('repairs missing messages for an existing user without duplicating them', async () => {
    await seedDevelopmentData(prisma, { env: {}, log: quiet });
    const user = await prisma.user.findUnique({
      where: { walletAddress: SEED_TEST_USER.walletAddress },
    });
    expect(user).not.toBeNull();

    await prisma.message.deleteMany({ where: { userId: user!.id } });

    const repair = await seedDevelopmentData(prisma, { env: {}, log: quiet });
    expect(repair.inserted).toBe(SEED_TEST_MESSAGES.length);

    const afterRepair = await prisma.message.count({ where: { userId: user!.id } });
    expect(afterRepair).toBe(SEED_TEST_MESSAGES.length);

    const rerun = await seedDevelopmentData(prisma, { env: {}, log: quiet });
    expect(rerun.inserted).toBe(0);
    const afterRerun = await prisma.message.count({ where: { userId: user!.id } });
    expect(afterRerun).toBe(afterRepair);
  });
});
