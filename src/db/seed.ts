/**
 * Idempotent database seeding (Issue #1220).
 *
 * Every record below is identified by a stable key (wallet address, round id,
 * tournament id). Seeding checks for the row first and only inserts what is
 * missing, so re-running against a populated or partially populated database
 * never duplicates rows, never raises a unique-constraint error, and never
 * overwrites existing user data.
 *
 * Both entry points use this module:
 *   - `prisma/seed.ts`            → development data (users, messages, tournaments)
 *   - `scripts/seed-mock-data.ts` → hackathon mock tables
 */
import { GameMode, PrismaClient, TournamentStatus } from '@prisma/client';
import { buildDemoUsers, DemoUser } from '../seed/demo-users';

export interface SeedOptions {
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
}

export interface SeedSummary {
  inserted: number;
  updated: number;
  skipped: number;
  skippedDetails: string[];
}

class SeedReport {
  inserted = 0;
  updated = 0;
  skipped = 0;
  skippedDetails: string[] = [];

  constructor(private readonly log: (message: string) => void) {}

  created(label: string): void {
    this.inserted += 1;
    this.log(`✅ created ${label}`);
  }

  repaired(label: string): void {
    this.updated += 1;
    this.log(`↺ updated ${label}`);
  }

  skip(label: string): void {
    this.skipped += 1;
    this.skippedDetails.push(label);
    this.log(`↷ skipped ${label} (already exists)`);
  }

  note(label: string): void {
    this.log(`ℹ️ ${label}`);
  }

  summary(): SeedSummary {
    return {
      inserted: this.inserted,
      updated: this.updated,
      skipped: this.skipped,
      skippedDetails: [...this.skippedDetails],
    };
  }
}

export const SEED_TEST_USER = {
  walletAddress: 'G_TEST_WALLET_ADDRESS_123456789',
  publicKey: 'G_TEST_PUBLIC_KEY',
  wins: 5,
  streak: 2,
  virtualBalance: 2500.5,
} as const;

export const SEED_TEST_MESSAGES = [
  'Hello World! This is a test message.',
  'Xelma backend is looking great! 🚀',
] as const;

export const SEED_TOURNAMENTS = [
  {
    name: 'XLM Prediction Championship',
    description: 'Compete against the best predictors in a multi-round UP/DOWN tournament.',
    mode: GameMode.UP_DOWN,
    status: TournamentStatus.ACTIVE,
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
    description: 'Range-based prediction tournament for experienced players. Weekly prizes.',
    mode: GameMode.LEGENDS,
    status: TournamentStatus.UPCOMING,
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
    description: 'Low entry fee tournament perfect for newcomers. Learn and earn!',
    mode: GameMode.UP_DOWN,
    status: TournamentStatus.COMPLETED,
    entryFee: 10,
    prizePool: 500,
    maxParticipants: 200,
    currentParticipants: 143,
    startTime: new Date('2026-06-18T00:00:00Z'),
    endTime: new Date('2026-06-20T23:59:59Z'),
    rounds: 5,
  },
] as const;

export function tournamentIdFor(name: string): string {
  return name.toLowerCase().replace(/\s+/g, '-');
}

export const SEED_TOURNAMENT_IDS = SEED_TOURNAMENTS.map((t) => tournamentIdFor(t.name));

export const MOCK_PLATFORM_STAT_ID = 1;

export const MOCK_PLATFORM_STATS = {
  id: MOCK_PLATFORM_STAT_ID,
  totalRounds: 1247,
  totalVxlmDistributed: 4200000,
  activePlayers: 893,
  totalBetsPlaced: 8432,
} as const;

export const MOCK_LEADERBOARD = [
  { rank: 1, address: 'GBZX...9QRA', totalWins: 42, totalLosses: 8, winStreak: 9, xp: 18400, rankTitle: 'Oracle' },
  { rank: 2, address: 'GDK4...2LXM', totalWins: 37, totalLosses: 10, winStreak: 6, xp: 15950, rankTitle: 'Market Sage' },
  { rank: 3, address: 'GAV7...8PQN', totalWins: 35, totalLosses: 13, winStreak: 4, xp: 14820, rankTitle: 'Trend Master' },
  { rank: 4, address: 'GC9M...5VTE', totalWins: 31, totalLosses: 14, winStreak: 3, xp: 13210, rankTitle: 'Signal Hunter' },
  { rank: 5, address: 'GCB2...7KDW', totalWins: 29, totalLosses: 15, winStreak: 5, xp: 12490, rankTitle: 'Pool Climber' },
  { rank: 6, address: 'GDPT...4NLA', totalWins: 26, totalLosses: 16, winStreak: 2, xp: 11160, rankTitle: 'Price Reader' },
  { rank: 7, address: 'GB7N...6XHF', totalWins: 24, totalLosses: 18, winStreak: 1, xp: 10240, rankTitle: 'Streak Keeper' },
  { rank: 8, address: 'GCR8...3MLB', totalWins: 22, totalLosses: 20, winStreak: 2, xp: 9480, rankTitle: 'Chart Scout' },
  { rank: 9, address: 'GAF5...1ZQH', totalWins: 19, totalLosses: 17, winStreak: 1, xp: 8360, rankTitle: 'Breakout Seeker' },
  { rank: 10, address: 'GDT6...8RCV', totalWins: 17, totalLosses: 19, winStreak: 0, xp: 7540, rankTitle: 'Rookie Prophet' },
] as const;

export const MOCK_LEADERBOARD_ADDRESSES = MOCK_LEADERBOARD.map((u) => u.address);

export const MOCK_ROUND_IDS = ['btc-updown-live', 'eth-precision-live', 'xlm-updown-new'];

function minutesFromNow(minutes: number): string {
  return new Date(Date.now() + minutes * 60 * 1000).toISOString();
}

export interface MockRoundSeed {
  id: string;
  asset: string;
  mode: string;
  status: string;
  startPrice: number;
  poolUp: number | null;
  poolDown: number | null;
  totalPool: number | null;
  predictionCount: number | null;
  closesAt: string;
}

export function buildMockRounds(): MockRoundSeed[] {
  return [
    {
      id: 'btc-updown-live',
      asset: 'BTC',
      mode: 'updown',
      status: 'live',
      startPrice: 67420,
      poolUp: 2800,
      poolDown: 1400,
      totalPool: null,
      predictionCount: null,
      closesAt: minutesFromNow(3),
    },
    {
      id: 'eth-precision-live',
      asset: 'ETH',
      mode: 'precision',
      status: 'live',
      startPrice: 3241,
      poolUp: null,
      poolDown: null,
      totalPool: 1800,
      predictionCount: 22,
      closesAt: minutesFromNow(12),
    },
    {
      id: 'xlm-updown-new',
      asset: 'XLM',
      mode: 'updown',
      status: 'new',
      startPrice: 0.2891,
      poolUp: 200,
      poolDown: 0,
      totalPool: null,
      predictionCount: null,
      closesAt: minutesFromNow(20),
    },
  ];
}

/** Wallets the development seed owns; useful for scoping verification queries. */
export function seededWalletAddresses(env: NodeJS.ProcessEnv = process.env): string[] {
  return [SEED_TEST_USER.walletAddress, ...buildDemoUsers(env).map((u) => u.walletAddress)];
}

async function seedTestUser(prisma: PrismaClient, report: SeedReport) {
  const existing = await prisma.user.findUnique({
    where: { walletAddress: SEED_TEST_USER.walletAddress },
  });
  if (existing) {
    report.skip(`user ${SEED_TEST_USER.walletAddress}`);
    return existing;
  }

  const user = await prisma.user.create({
    data: {
      walletAddress: SEED_TEST_USER.walletAddress,
      publicKey: SEED_TEST_USER.publicKey,
      wins: SEED_TEST_USER.wins,
      streak: SEED_TEST_USER.streak,
      virtualBalance: SEED_TEST_USER.virtualBalance,
    },
  });
  report.created(`user ${user.walletAddress}`);
  return user;
}

async function seedMessages(
  prisma: PrismaClient,
  userId: string,
  report: SeedReport,
): Promise<void> {
  for (const content of SEED_TEST_MESSAGES) {
    const existing = await prisma.message.findFirst({ where: { userId, content } });
    if (existing) {
      report.skip(`message "${content}"`);
      continue;
    }
    await prisma.message.create({ data: { userId, content } });
    report.created(`message "${content}"`);
  }
}

async function seedDemoUser(
  prisma: PrismaClient,
  demo: DemoUser,
  report: SeedReport,
): Promise<void> {
  const existing = await prisma.user.findUnique({
    where: { walletAddress: demo.walletAddress },
  });

  if (!existing) {
    const nicknameOwner = await prisma.user.findUnique({
      where: { nickname: demo.nickname },
    });
    if (nicknameOwner) {
      report.note(
        `nickname "${demo.nickname}" belongs to ${nicknameOwner.walletAddress}; ` +
          `seeding ${demo.role} ${demo.walletAddress} without a nickname`,
      );
    }
    await prisma.user.create({
      data: {
        walletAddress: demo.walletAddress,
        publicKey: demo.publicKey,
        nickname: nicknameOwner ? undefined : demo.nickname,
        role: demo.role,
        virtualBalance: demo.virtualBalance,
      },
    });
    report.created(`${demo.role} user ${demo.walletAddress}`);
    return;
  }

  if (existing.role !== demo.role) {
    await prisma.user.update({
      where: { id: existing.id },
      data: { role: demo.role },
    });
    report.repaired(`${demo.role} role for ${demo.walletAddress}`);
    return;
  }

  report.skip(`${demo.role} user ${demo.walletAddress}`);
}

async function seedTournaments(prisma: PrismaClient, report: SeedReport): Promise<void> {
  for (const tournament of SEED_TOURNAMENTS) {
    const id = tournamentIdFor(tournament.name);
    const existing = await prisma.tournament.findUnique({ where: { id } });
    if (existing) {
      report.skip(`tournament ${id}`);
      continue;
    }
    await prisma.tournament.create({ data: { ...tournament, id } });
    report.created(`tournament ${id}`);
  }
}

/** Seed the development fixtures used by local setup and full-mode demos. */
export async function seedDevelopmentData(
  prisma: PrismaClient,
  options: SeedOptions = {},
): Promise<SeedSummary> {
  const report = new SeedReport(options.log ?? ((message) => console.log(message)));
  const env = options.env ?? process.env;

  const user = await seedTestUser(prisma, report);
  await seedMessages(prisma, user.id, report);

  for (const demo of buildDemoUsers(env)) {
    if (demo.role === 'USER') continue;
    await seedDemoUser(prisma, demo, report);
  }

  await seedTournaments(prisma, report);
  return report.summary();
}

/** Seed the hackathon mock tables (platform stats, leaderboard, rounds). */
export async function seedMockData(
  prisma: PrismaClient,
  options: SeedOptions = {},
): Promise<SeedSummary> {
  const report = new SeedReport(options.log ?? ((message) => console.log(message)));

  const platformStats = await prisma.mockPlatformStat.findUnique({
    where: { id: MOCK_PLATFORM_STAT_ID },
  });
  if (platformStats) {
    report.skip(`mock platform stats (id ${MOCK_PLATFORM_STAT_ID})`);
  } else {
    await prisma.mockPlatformStat.create({ data: MOCK_PLATFORM_STATS });
    report.created(`mock platform stats (id ${MOCK_PLATFORM_STAT_ID})`);
  }

  for (const entry of MOCK_LEADERBOARD) {
    const existing = await prisma.mockLeaderboard.findUnique({
      where: { address: entry.address },
    });
    if (existing) {
      report.skip(`mock leaderboard entry ${entry.address}`);
      continue;
    }
    await prisma.mockLeaderboard.create({ data: entry });
    report.created(`mock leaderboard entry ${entry.address}`);
  }

  for (const round of buildMockRounds()) {
    const existing = await prisma.mockRound.findUnique({ where: { id: round.id } });
    if (existing) {
      report.skip(`mock round ${round.id}`);
      continue;
    }
    await prisma.mockRound.create({ data: round });
    report.created(`mock round ${round.id}`);
  }

  return report.summary();
}
