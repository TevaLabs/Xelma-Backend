import { describe, it, expect, beforeAll, afterEach, afterAll, jest } from '@jest/globals';
import request from 'supertest';
import { UserRole } from '@prisma/client';
import { prisma } from '../lib/prisma';
import tournamentService, { resetTournamentDataSource } from '../services/tournament.service';
import { createApp } from '../app-factory';
import { generateToken } from '../utils/jwt.util';

const shouldRunDbTests =
  process.env.RUN_DB_TESTS === 'true' ||
  process.env.CI === 'true' ||
  (global as any).hasDb;

const describeDb = shouldRunDbTests ? describe : describe.skip;

// Tracked test entities — reassigned each beforeEach, cleaned up each afterEach
let tournament: any;
let users: any[] = [];

// Ids of the rows this suite created — used to clean up without touching the
// rows of the other tournament suites, which share the same database.
let createdUserIds: string[] = [];
let createdTournamentIds: string[] = [];

describeDb('TournamentService - Concurrent Join Race Safety (Issue #410)', () => {
  beforeAll(async () => {
    // Verify database connectivity before running tests
    if (shouldRunDbTests) {
      try {
        await prisma.$queryRaw`SELECT 1`;
      } catch (error) {
        console.error(
          'Database connectivity check failed:',
          error instanceof Error ? error.message : error,
        );
        throw new Error(
          'Database unavailable for integration tests. Ensure DATABASE_URL is configured and database is running.',
        );
      }
    }
  });

  afterEach(async () => {
    // Scoped cleanup: only the rows this suite created are removed. A blanket
    // `deleteMany({})` would wipe the rows of the other tournament suites,
    // which run in parallel against the same database.
    const tournamentIds = createdTournamentIds;
    const userIds = createdUserIds;
    createdTournamentIds = [];
    createdUserIds = [];

    if (tournamentIds.length > 0) {
      await prisma.tournamentWaitlist.deleteMany({
        where: { tournamentId: { in: tournamentIds } },
      });
      await prisma.tournamentParticipant.deleteMany({
        where: { tournamentId: { in: tournamentIds } },
      });
      await prisma.tournament.deleteMany({ where: { id: { in: tournamentIds } } });
    }

    if (userIds.length > 0) {
      await prisma.userStats.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.transaction.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  async function createTournament(maxParticipants = 3) {
    const created = await prisma.tournament.create({
      data: {
        name: 'Concurrency Test Tournament',
        description: 'Temporary tournament for concurrent join testing',
        mode: 'UP_DOWN',
        status: 'ACTIVE',
        entryFee: 10,
        prizePool: 100,
        maxParticipants,
        currentParticipants: 0,
        startTime: new Date(),
        endTime: new Date(Date.now() + 3600000),
        rounds: 5,
      },
    });
    createdTournamentIds.push(created.id);
    return created;
  }

  async function createUsers(count: number, tag: string) {
    const created = await Promise.all(
      Array.from({ length: count }, (_, i) =>
        prisma.user.create({
          data: {
            walletAddress: `G_TOURNEY_${tag}_${i}_${Date.now()}_${Math.random().toString(36).substring(7)}`,
            virtualBalance: 1000,
          },
        }),
      ),
    );
    createdUserIds.push(...created.map((user) => user.id));
    return created;
  }

  it('concurrent joins cannot overfill the tournament', async () => {
    // Create a tournament with capacity for 3 participants
    tournament = await createTournament(3);

    // Create 5 test users
    users = await createUsers(5, 'CONCURRENCY');

    // Launch 5 concurrent join attempts on a tournament with capacity of 3.
    // Each user is unique so the @@unique constraint won't prevent the overfill —
    // the interactive transaction must be the one enforcing capacity.
    const results = await Promise.allSettled(
      users.map((user) => tournamentService.joinTournament(user.id, tournament.id)),
    );

    const fulfilled = results.filter((r) => r.status === 'fulfilled') as PromiseFulfilledResult<any>[];
    const rejected = results.filter(
      (r) => r.status === 'rejected',
    ) as PromiseRejectedResult[];

    // Exactly 3 should get a seat (one per capacity slot)
    const confirmed = fulfilled.filter((r) => r.value.status === 'CONFIRMED');
    expect(confirmed.length).toBe(3);
    // The remaining 2 are queued on the waitlist instead of being rejected
    // (Issue #874) — a full tournament is not a dead end.
    const waitlisted = fulfilled.filter((r) => r.value.status === 'WAITLISTED');
    expect(waitlisted.length).toBe(2);
    expect(rejected.length).toBe(0);

    // The waitlist is ordered deterministically: first come, first served.
    const waitlist = await tournamentService.getWaitlist(tournament.id);
    expect(waitlist.map((entry) => entry.userId)).toEqual(
      waitlisted
        .map((r) => r.value.waitlistPosition)
        .sort((a, b) => a - b)
        .map((position) => waitlist.find((entry) => entry.position === position)!.userId),
    );
    expect(waitlist.map((entry) => entry.position)).toEqual([1, 2]);

    // Verify the database state reflects exactly 3 participants
    const participantCount = await prisma.tournamentParticipant.count({
      where: { tournamentId: tournament.id },
    });
    expect(participantCount).toBe(3);

    // Verify currentParticipants was incremented exactly to maxParticipants
    const updatedTournament = await prisma.tournament.findUnique({
      where: { id: tournament.id },
    });
    expect(updatedTournament!.currentParticipants).toBe(3);
  });

  it('rejects duplicate join from the same user under concurrency', async () => {
    // Create a tournament with capacity for 3 participants
    tournament = await createTournament(3);

    // Create one test user
    users = await createUsers(1, 'DUP');

    const user = users[0];

    // Launch 5 simultaneous join attempts from the same user
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        tournamentService.joinTournament(user.id, tournament.id),
      ),
    );

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter(
      (r) => r.status === 'rejected',
    ) as PromiseRejectedResult[];

    // Only 1 should succeed due to the @@unique constraint + duplicate check
    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(4);

    // All rejections should be "Already joined this tournament"
    for (const rejection of rejected) {
      expect(rejection.reason).toBeDefined();
      expect(rejection.reason.constructor.name).toBe('ConflictError');
      expect(rejection.reason.message).toBe('Already joined this tournament');
    }

    // Verify only 1 participant in DB
    const dbCount = await prisma.tournamentParticipant.count({
      where: { tournamentId: tournament.id },
    });
    expect(dbCount).toBe(1);
  });

  it('combined stress: 10 concurrent joiners on capacity 3', async () => {
    // Create a tournament with capacity for 3 participants
    tournament = await createTournament(3);

    // Create 10 test users
    users = await createUsers(10, 'STRESS');

    const results = await Promise.allSettled(
      users.map((user) =>
        tournamentService.joinTournament(user.id, tournament.id),
      ),
    );

    const fulfilled = results.filter((r) => r.status === 'fulfilled') as PromiseFulfilledResult<any>[];
    const rejected = results.filter((r) => r.status === 'rejected');

    // Exactly 3 should get a seat (capacity = 3)
    expect(fulfilled.filter((r) => r.value.status === 'CONFIRMED').length).toBe(3);
    // All 7 others are queued — nobody is turned away
    expect(fulfilled.filter((r) => r.value.status === 'WAITLISTED').length).toBe(7);
    expect(rejected.length).toBe(0);

    // Verify DB state
    const dbCount = await prisma.tournamentParticipant.count({
      where: { tournamentId: tournament.id },
    });
    expect(dbCount).toBe(3);

    const waitlistCount = await prisma.tournamentWaitlist.count({
      where: { tournamentId: tournament.id, status: 'WAITING' },
    });
    expect(waitlistCount).toBe(7);
  });

  it('queues a new join when the tournament is already full before any join', async () => {
    // Create a tournament with capacity for 3 participants
    tournament = await createTournament(3);

    // Pre-fill the tournament to capacity
    const fillUsers = await createUsers(tournament.maxParticipants, 'FILL');

    for (const fillUser of fillUsers) {
      await tournamentService.joinTournament(fillUser.id, tournament.id);
    }

    // The tournament is full — the new join is queued instead of rejected
    const freshUser = (await createUsers(1, 'FRESH'))[0];

    const result = await tournamentService.joinTournament(freshUser.id, tournament.id);

    expect(result.status).toBe('WAITLISTED');
    expect(result.waitlistPosition).toBe(1);
    expect(result.currentParticipants).toBe(tournament.maxParticipants);

    // Verify participant count did not change
    const dbCount = await prisma.tournamentParticipant.count({
      where: { tournamentId: tournament.id },
    });
    expect(dbCount).toBe(tournament.maxParticipants);
  });

  it('promotes the first user in line when a participant leaves', async () => {
    tournament = await createTournament(3);

    const [first, second, third] = await createUsers(3, 'PROMOTE');
    const waiting = (await createUsers(2, 'WAITING'))[0];

    await tournamentService.joinTournament(first.id, tournament.id);
    await tournamentService.joinTournament(second.id, tournament.id);
    await tournamentService.joinTournament(third.id, tournament.id);

    // The tournament is full → the next user is queued
    const queued = await tournamentService.joinTournament(waiting.id, tournament.id);
    expect(queued.status).toBe('WAITLISTED');
    expect(queued.waitlistPosition).toBe(1);

    // A participant leaves → the queued user takes the free seat
    const leaveResult = await tournamentService.leaveTournament(second.id, tournament.id);
    expect(leaveResult.promotedUserId).toBe(waiting.id);
    expect(leaveResult.currentParticipants).toBe(3);

    const participants = await prisma.tournamentParticipant.findMany({
      where: { tournamentId: tournament.id },
    });
    expect(participants.map((p) => p.userId).sort()).toEqual(
      [first.id, third.id, waiting.id].sort(),
    );

    const waitlist = await tournamentService.getWaitlist(tournament.id);
    expect(waitlist).toHaveLength(0);
  });

  it('guards >= 10 concurrent duplicate joins for an open tournament (Issue #1174)', async () => {
    tournament = await createTournament(5);
    const [user] = await createUsers(1, 'DUP10_OPEN');
    const initialEntryFee = tournament.entryFee.toString();
    const initialPrizePool = tournament.prizePool.toString();
    const initialBalance = user.virtualBalance.toString();

    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        tournamentService.joinTournament(user.id, tournament.id, 'prisma'),
      ),
    );

    const fulfilled = results.filter(
      (r): r is PromiseFulfilledResult<any> => r.status === 'fulfilled',
    );
    const rejected = results.filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected',
    );

    expect(fulfilled).toHaveLength(1);
    expect(fulfilled[0].value).toEqual({
      currentParticipants: 1,
      status: 'CONFIRMED',
    });
    expect(rejected).toHaveLength(9);
    for (const r of rejected) {
      expect(r.reason.constructor.name).toBe('ConflictError');
      expect(r.reason.statusCode).toBe(409);
      expect(r.reason.message).toBe('Already joined this tournament');
    }

    const [participantCount, activeWaitlistCount, updatedTournament, updatedUser] =
      await Promise.all([
        prisma.tournamentParticipant.count({
          where: { tournamentId: tournament.id, userId: user.id },
        }),
        prisma.tournamentWaitlist.count({
          where: { tournamentId: tournament.id, userId: user.id, status: 'WAITING' },
        }),
        prisma.tournament.findUnique({ where: { id: tournament.id } }),
        prisma.user.findUnique({ where: { id: user.id } }),
      ]);

    expect(participantCount).toBe(1);
    expect(activeWaitlistCount).toBe(0);
    expect(updatedTournament!.currentParticipants).toBe(1);
    expect(updatedTournament!.entryFee.toString()).toBe(initialEntryFee);
    expect(updatedTournament!.prizePool.toString()).toBe(initialPrizePool);
    expect(updatedUser!.virtualBalance.toString()).toBe(initialBalance);
  });

  it('guards >= 10 concurrent duplicate joins on a full tournament with one waitlist entry (Issue #1174)', async () => {
    tournament = await createTournament(2);
    const fillers = await createUsers(2, 'DUP10_FILL');
    for (const filler of fillers) {
      await tournamentService.joinTournament(filler.id, tournament.id, 'prisma');
    }

    const [waitlistUser] = await createUsers(1, 'DUP10_WAIT');
    const initialEntryFee = tournament.entryFee.toString();
    const initialPrizePool = tournament.prizePool.toString();

    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        tournamentService.joinTournament(waitlistUser.id, tournament.id, 'prisma'),
      ),
    );

    const fulfilled = results.filter(
      (r): r is PromiseFulfilledResult<any> => r.status === 'fulfilled',
    );
    const rejected = results.filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected',
    );

    expect(fulfilled).toHaveLength(1);
    expect(fulfilled[0].value).toEqual({
      currentParticipants: 2,
      status: 'WAITLISTED',
      waitlistPosition: 1,
    });
    expect(rejected).toHaveLength(9);
    for (const r of rejected) {
      expect(r.reason.constructor.name).toBe('ConflictError');
      expect(r.reason.statusCode).toBe(409);
      expect(r.reason.message).toBe('Already on the tournament waitlist');
    }

    const [userParticipantCount, waitlistCount, updatedTournament] =
      await Promise.all([
        prisma.tournamentParticipant.count({
          where: { tournamentId: tournament.id, userId: waitlistUser.id },
        }),
        prisma.tournamentWaitlist.count({
          where: { tournamentId: tournament.id, userId: waitlistUser.id, status: 'WAITING' },
        }),
        prisma.tournament.findUnique({ where: { id: tournament.id } }),
      ]);

    expect(userParticipantCount).toBe(0);
    expect(waitlistCount).toBe(1);
    expect(updatedTournament!.currentParticipants).toBe(2);
    expect(updatedTournament!.entryFee.toString()).toBe(initialEntryFee);
    expect(updatedTournament!.prizePool.toString()).toBe(initialPrizePool);
  });

  it('returns one 200 and nine 409 envelopes over HTTP for 10 concurrent POST /api/tournaments/:id/join requests (Issue #1174)', async () => {
    const prevSource = process.env.TOURNAMENTS_SOURCE;
    process.env.TOURNAMENTS_SOURCE = 'prisma';
    resetTournamentDataSource();
    try {
      const app = createApp({ mode: 'full' });
      tournament = await createTournament(5);
      const [user] = await createUsers(1, 'HTTP10');
      const token = generateToken(user.id, user.walletAddress, UserRole.USER);

      const responses = await Promise.all(
        Array.from({ length: 10 }, () =>
          request(app)
            .post(`/api/tournaments/${tournament.id}/join`)
            .set('Authorization', `Bearer ${token}`),
        ),
      );

      const okResponses = responses.filter((r) => r.status === 200);
      const conflictResponses = responses.filter((r) => r.status === 409);

      expect(okResponses).toHaveLength(1);
      expect(okResponses[0].body).toEqual({
        success: true,
        data: {
          tournamentId: tournament.id,
          currentParticipants: 1,
          status: 'CONFIRMED',
        },
      });

      expect(conflictResponses).toHaveLength(9);
      for (const res of conflictResponses) {
        expect(res.body).toMatchObject({
          error: 'Already joined this tournament',
          message: 'Already joined this tournament',
          code: 'CONFLICT',
          path: `/api/tournaments/${tournament.id}/join`,
          requestId: expect.any(String),
          timestamp: expect.any(String),
        });
      }
    } finally {
      if (prevSource === undefined) {
        delete process.env.TOURNAMENTS_SOURCE;
      } else {
        process.env.TOURNAMENTS_SOURCE = prevSource;
      }
    }
  });

  it('remains deterministic across 20 repeated 10-way concurrent duplicate join rounds (Issue #1174)', async () => {
    const iterations = Number(process.env.TOURNAMENT_RACE_ITERATIONS ?? 20);

    for (let run = 0; run < iterations; run++) {
      const openTournament = await createTournament(3);
      const [openUser] = await createUsers(1, `REP_OPEN_${run}`);

      const openResults = await Promise.allSettled(
        Array.from({ length: 10 }, () =>
          tournamentService.joinTournament(openUser.id, openTournament.id, 'prisma'),
        ),
      );

      expect(openResults.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(openResults.filter((r) => r.status === 'rejected')).toHaveLength(9);
      expect(
        await prisma.tournamentParticipant.count({
          where: { tournamentId: openTournament.id, userId: openUser.id },
        }),
      ).toBe(1);
      expect(
        await prisma.tournamentWaitlist.count({
          where: { tournamentId: openTournament.id, userId: openUser.id, status: 'WAITING' },
        }),
      ).toBe(0);
      expect(
        (await prisma.tournament.findUnique({ where: { id: openTournament.id } }))!
          .currentParticipants,
      ).toBe(1);

      const fullTournament = await createTournament(1);
      const [filler, waitUser] = await createUsers(2, `REP_FULL_${run}`);
      await tournamentService.joinTournament(filler.id, fullTournament.id, 'prisma');

      const fullResults = await Promise.allSettled(
        Array.from({ length: 10 }, () =>
          tournamentService.joinTournament(waitUser.id, fullTournament.id, 'prisma'),
        ),
      );

      expect(fullResults.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(fullResults.filter((r) => r.status === 'rejected')).toHaveLength(9);
      expect(
        await prisma.tournamentParticipant.count({
          where: { tournamentId: fullTournament.id, userId: waitUser.id },
        }),
      ).toBe(0);
      expect(
        await prisma.tournamentWaitlist.count({
          where: { tournamentId: fullTournament.id, userId: waitUser.id, status: 'WAITING' },
        }),
      ).toBe(1);
    }
  }, 60_000);
});
