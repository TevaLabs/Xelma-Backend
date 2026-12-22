#!/usr/bin/env ts-node
/**
 * Database seed entrypoint.
 *
 * Seeds the demo user, the demo ADMIN/ORACLE users used for local RBAC
 * testing, and the demo tournaments. Logging goes through the shared Winston
 * logger so seed output matches the rest of the service.
 *
 * Usage: npm run db:seed
 */
import { Prisma, PrismaClient } from '@prisma/client';
import { buildDemoUsers } from '../seed/demo-users';
import logger from '../utils/logger';

export async function seedDatabase(prisma: PrismaClient): Promise<void> {
  logger.info('🌱 Starting seed...');

  const user = await prisma.user.upsert({
    where: { walletAddress: 'G_TEST_WALLET_ADDRESS_123456789' },
    update: {},
    create: {
      walletAddress: 'G_TEST_WALLET_ADDRESS_123456789',
      publicKey: 'G_TEST_PUBLIC_KEY',
      wins: 5,
      streak: 2,
      virtualBalance: 2500.5,
      messages: {
        create: [
          { content: 'Hello World! This is a test message.' },
          { content: 'Xelma backend is looking great! 🚀' },
        ],
      },
    },
  });

  // Demo ADMIN and ORACLE users for local RBAC testing (#1013). `update`
  // sets the role too, so re-running the seed repairs a changed role.
  for (const demo of buildDemoUsers()) {
    if (demo.role === 'USER') continue;
    await prisma.user.upsert({
      where: { walletAddress: demo.walletAddress },
      update: { role: demo.role },
      create: {
        walletAddress: demo.walletAddress,
        publicKey: demo.publicKey,
        nickname: demo.nickname,
        role: demo.role,
        virtualBalance: demo.virtualBalance,
      },
    });
    logger.info(`✅ ${demo.role} seeded: ${demo.walletAddress}`);
  }

  logger.info(`✅ User seeded: ${user.walletAddress}`);
  logger.info(
    `stats: wins=${user.wins}, streak=${user.streak}, balance=${user.virtualBalance}`,
  );

  const messages = await prisma.message.findMany({ where: { userId: user.id } });
  logger.info(`✅ Seeded ${messages.length} messages for user.`);

  // Seed demo tournaments across the saga lifecycle (Issue #502).
  // These give the tournaments API a full spread of states for local
  // development and testing of the create->join->lock->settle workflow.
  const tournamentSeeds: Prisma.TournamentUncheckedCreateInput[] = [
    {
      name: 'XLM Prediction Championship',
      description:
        'Compete against the best predictors in a multi-round UP/DOWN tournament.',
      mode: 'UP_DOWN',
      status: 'ACTIVE',
      entryFee: 50,
      prizePool: 5000,
      maxParticipants: 100,
      currentParticipants: 67,
      startTime: new Date('2026-06-25T10:00:00Z'),
      endTime: new Date('2026-06-28T10:00:00Z'),
      rounds: 10,
    },
    {
      name: 'Legends Weekly Showdown',
      description:
        'Range-based prediction tournament for experienced players. Weekly prizes.',
      mode: 'LEGENDS',
      status: 'UPCOMING',
      entryFee: 100,
      prizePool: 10000,
      maxParticipants: 50,
      currentParticipants: 12,
      startTime: new Date('2026-07-01T00:00:00Z'),
      endTime: new Date('2026-07-07T23:59:59Z'),
      rounds: 20,
    },
    {
      name: 'Beginner Friendly Cup',
      description:
        'Low entry fee tournament perfect for newcomers. Learn and earn!',
      mode: 'UP_DOWN',
      status: 'COMPLETED',
      entryFee: 10,
      prizePool: 500,
      maxParticipants: 200,
      currentParticipants: 143,
      startTime: new Date('2026-06-18T00:00:00Z'),
      endTime: new Date('2026-06-20T23:59:59Z'),
      rounds: 5,
    },
  ];

  for (const t of tournamentSeeds) {
    await prisma.tournament.upsert({
      where: { id: `${t.name.toLowerCase().replace(/\s+/g, '-')}` },
      update: t,
      create: { ...t, id: `${t.name.toLowerCase().replace(/\s+/g, '-')}` },
    });
  }
  logger.info(`✅ Seeded ${tournamentSeeds.length} demo tournaments.`);
}

/**
 * Runs the seed against a Prisma client and disconnects afterwards.
 *
 * @returns the process exit code: 0 on success, 1 on failure.
 */
export async function runSeed(
  prisma: PrismaClient = new PrismaClient(),
): Promise<number> {
  try {
    await seedDatabase(prisma);
    return 0;
  } catch (err) {
    logger.error('Seeding failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return 1;
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  void runSeed().then((exitCode) => {
    if (exitCode !== 0) {
      process.exit(exitCode);
    }
  });
}
