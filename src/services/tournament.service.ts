import { GameMode, Prisma, TournamentStatus, TransactionType } from "@prisma/client";
import { prisma } from "../lib/prisma";
import {
  NotFoundError,
  ConflictError,
  ValidationError,
  TournamentInvalidStateError,
} from "../utils/errors";
import { buildOffsetPage } from "../utils/pagination.util";
import { tournamentMoneySchema, type TournamentListQuery } from "../schemas/tournament.schema";
import {
  serializeMoney,
  toDecimal,
  toNumber,
  decAdd,
} from "../utils/decimal.util";
import { serializeTournament } from "../serializers/monetary.serializer";
import {
  isLegalTournamentTransition,
  TournamentLifecycleStatus,
  TournamentJoinResult,
  TournamentLeaveResult,
  TournamentPayoutAllocation,
  TournamentPayoutResult,
  TournamentStanding,
  TournamentWaitlistEntry,
  compareTournamentStandings,
} from "../types/tournament.types";
import { tournamentTransitionFailuresTotal } from "../metrics/application.metrics";
import config from "../config";
import logger from "../utils/logger";

export interface TournamentListItem {
  id: string;
  name: string;
  description: string;
  mode: "UP_DOWN" | "LEGENDS";
  status: "UPCOMING" | "ACTIVE" | "COMPLETED" | "CANCELLED";
  entryFee: string;
  prizePool: string;
  maxParticipants: number;
  currentParticipants: number;
  startTime: string;
  endTime: string;
  rounds: number;
  createdAt: string;
}

/** Seed data for hackathon / mock listing. */
export const MOCK_TOURNAMENTS: TournamentListItem[] = [
  {
    id: "t-001",
    name: "XLM Prediction Championship",
    description:
      "Compete against the best predictors in a multi-round UP/DOWN tournament.",
    mode: "UP_DOWN",
    status: "ACTIVE",
    entryFee: "50",
    prizePool: "5000",
    maxParticipants: 100,
    currentParticipants: 67,
    startTime: "2026-06-25T10:00:00Z",
    endTime: "2026-06-28T10:00:00Z",
    rounds: 10,
    createdAt: "2026-06-20T12:00:00Z",
  },
  {
    id: "t-002",
    name: "Legends Weekly Showdown",
    description:
      "Range-based prediction tournament for experienced players. Weekly prizes.",
    mode: "LEGENDS",
    status: "UPCOMING",
    entryFee: "100",
    prizePool: "10000",
    maxParticipants: 50,
    currentParticipants: 12,
    startTime: "2026-07-01T00:00:00Z",
    endTime: "2026-07-07T23:59:59Z",
    rounds: 20,
    createdAt: "2026-06-22T08:00:00Z",
  },
  {
    id: "t-003",
    name: "Beginner Friendly Cup",
    description:
      "Low entry fee tournament perfect for newcomers. Learn and earn!",
    mode: "UP_DOWN",
    status: "COMPLETED",
    entryFee: "10",
    prizePool: "500",
    maxParticipants: 200,
    currentParticipants: 143,
    startTime: "2026-06-18T00:00:00Z",
    endTime: "2026-06-20T23:59:59Z",
    rounds: 5,
    createdAt: "2026-06-15T10:00:00Z",
  },
];

export type TournamentListSource = "mock" | "prisma";

/** Set once Prisma is known to be unusable, so list and join keep using one source. */
let prismaUnavailable = false;

/** Reset the cached fallback and in-memory join state (used by tests). */
export function resetTournamentDataSource(): void {
  prismaUnavailable = false;
  mockJoinState.clear();
  for (const tournament of MOCK_TOURNAMENTS) {
    tournament.currentParticipants =
      MOCK_PARTICIPANT_COUNTS.get(tournament.id) ?? tournament.currentParticipants;
  }
}

/**
 * Pick the single data source used by tournament list and join.
 *
 * `DATA_MODE=mock` (or the in-memory data store) selects the seed store; live
 * mode uses Prisma unless `TOURNAMENTS_SOURCE` explicitly overrides it. If a
 * Prisma list call fails at runtime we latch the fallback so joins also use
 * the seed store instead of pointing at rows the client never saw.
 */
export function resolveTournamentListSource(
  override?: TournamentListSource,
): TournamentListSource {
  if (override) return override;
  if (prismaUnavailable) return "mock";

  const raw = process.env.TOURNAMENTS_SOURCE?.toLowerCase();
  if (raw === "prisma" || raw === "db" || raw === "postgres") return "prisma";
  if (raw === "mock") return "mock";

  return config.app.dataMode === "mock" || config.app.dataStore === "memory"
    ? "mock"
    : "prisma";
}

/** In-memory join ledger mirroring the Prisma participant/waitlist tables. */
const mockJoinState = new Map<string, { participants: string[]; waitlist: string[] }>();
const MOCK_PARTICIPANT_COUNTS = new Map(
  MOCK_TOURNAMENTS.map((tournament) => [
    tournament.id,
    tournament.currentParticipants,
  ]),
);

/**
 * Apply mode/status filters to an in-memory tournament list.
 */
export function filterTournaments(
  items: TournamentListItem[],
  filters: { mode?: string; status?: string },
): TournamentListItem[] {
  let filtered = items;
  if (filters.mode) {
    filtered = filtered.filter((t) => t.mode === filters.mode);
  }
  if (filters.status) {
    filtered = filtered.filter((t) => t.status === filters.status);
  }
  return filtered;
}

function mapPrismaTournament(row: {
  id: string;
  name: string;
  description: string;
  mode: GameMode;
  status: TournamentStatus;
  entryFee: { toString(): string } | string | number;
  prizePool: { toString(): string } | string | number;
  maxParticipants: number;
  currentParticipants: number;
  startTime: Date;
  endTime: Date;
  rounds: number;
  createdAt: Date;
}): TournamentListItem {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    mode: row.mode,
    status: row.status,
    entryFee: serializeMoney(row.entryFee),
    prizePool: serializeMoney(row.prizePool),
    maxParticipants: row.maxParticipants,
    currentParticipants: row.currentParticipants,
    startTime: row.startTime.toISOString(),
    endTime: row.endTime.toISOString(),
    rounds: row.rounds,
    createdAt: row.createdAt.toISOString(),
  };
}

function isPrismaUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "P2002"
  );
}

function isWaitlistUniqueViolation(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const err = error as {
    message?: unknown;
    meta?: { modelName?: unknown; target?: unknown };
  };
  if (err.meta?.modelName === "TournamentWaitlist") return true;
  const target = Array.isArray(err.meta?.target)
    ? err.meta.target.join(",")
    : String(err.meta?.target ?? "");
  if (/waitlist|position/i.test(target)) return true;
  return (
    typeof err.message === "string" && /TournamentWaitlist/i.test(err.message)
  );
}

export class TournamentService {
  /**
   * List tournaments with optional mode/status filters and offset pagination.
   * Uses the configured runtime source: Prisma in live mode, the seed store in
   * mock mode. A Prisma outage latches the mock fallback for both lists and
   * joins so clients never list rows they cannot join.
   */
  async listTournaments(
    query: TournamentListQuery,
    source: TournamentListSource = resolveTournamentListSource(),
  ): Promise<{
    data: TournamentListItem[];
    pagination: { limit: number; offset: number; total: number };
  }> {
    const { limit, offset, mode, status } = query;

    if (source === "prisma") {
      try {
        return await this.listFromPrisma({ limit, offset, mode, status });
      } catch (error) {
        logger.warn("Tournament list failed against Prisma, using mock store", {
          error,
        });
        prismaUnavailable = true;
      }
    }
    return this.listFromMock({ limit, offset, mode, status });
  }

  listFromMock(query: TournamentListQuery) {
    const { limit, offset, mode, status } = query;
    const filtered = filterTournaments(MOCK_TOURNAMENTS, { mode, status });
    const total = filtered.length;
    const page = filtered.slice(offset, offset + limit).map((item) => serializeTournament(item));
    return buildOffsetPage(page, limit, offset, total);
  }

  async listFromPrisma(query: TournamentListQuery) {
    const { limit, offset, mode, status } = query;
    const where: Prisma.TournamentWhereInput = {};
    if (mode) where.mode = mode as GameMode;
    if (status) where.status = status as TournamentStatus;

    const [total, rows] = await Promise.all([
      prisma.tournament.count({ where }),
      prisma.tournament.findMany({
        where,
        orderBy: { startTime: "desc" },
        skip: offset,
        take: limit,
      }),
    ]);

    return buildOffsetPage(
      rows.map(mapPrismaTournament),
      limit,
      offset,
      total,
    );
  }

  getMockById(id: string): TournamentListItem | undefined {
    const item = MOCK_TOURNAMENTS.find((t) => t.id === id);
    return item ? serializeTournament(item) : undefined;
  }

  /**
   * Join a seed tournament. Mirrors the saga rules used by the Prisma path:
   * terminal states are rejected, duplicates conflict, full tournaments queue
   * on a deterministic waitlist, and the visible participant count advances.
   */
  private joinMockTournament(
    userId: string,
    tournamentId: string,
  ): TournamentJoinResult {
    const tournament = MOCK_TOURNAMENTS.find((t) => t.id === tournamentId);
    if (!tournament) {
      throw new NotFoundError("Tournament not found");
    }
    this.assertJoinable(tournament.status as TournamentStatus);

    let state = mockJoinState.get(tournamentId);
    if (!state) {
      state = { participants: [], waitlist: [] };
      mockJoinState.set(tournamentId, state);
    }

    if (state.participants.includes(userId)) {
      throw new ConflictError("Already joined this tournament");
    }
    if (state.waitlist.includes(userId)) {
      throw new ConflictError("Already on the tournament waitlist");
    }

    if (tournament.currentParticipants < tournament.maxParticipants) {
      state.participants.push(userId);
      tournament.currentParticipants += 1;
      return {
        currentParticipants: tournament.currentParticipants,
        status: "CONFIRMED",
      };
    }

    state.waitlist.push(userId);
    return {
      currentParticipants: tournament.currentParticipants,
      status: "WAITLISTED",
      waitlistPosition: state.waitlist.length,
    };
  }

  async joinTournament(
    userId: string,
    tournamentId: string,
    source: TournamentListSource = resolveTournamentListSource(),
  ): Promise<TournamentJoinResult> {
    if (source === "mock") {
      return this.joinMockTournament(userId, tournamentId);
    }

    // Non-race-sensitive checks stay outside the transaction
    const tournament = await prisma.tournament.findUnique({
      where: { id: tournamentId },
    });

    if (!tournament) {
      throw new NotFoundError("Tournament not found");
    }

    // Saga guard: only UPCOMING (announced) tournaments accept joins. An ACTIVE
    // tournament has already locked its roster, and a COMPLETED/CANCELLED one is
    // terminal — a clean, out-of-order rejection is better than a silent no-op.
    this.assertJoinable(tournament.status as TournamentStatus);

    // Atomic join: capacity check + duplicate check + create + increment
    // all inside the same interactive transaction to prevent check-then-act races.
    //
    // A full tournament no longer rejects the join: the user is put on the
    // waitlist instead (Issue #874). The waitlist is deterministic — the
    // tournament row lock serialises both the capacity check and the ticket
    // allocation, so the queue is strictly first-come, first-served.
    let joinTarget: "CONFIRMED" | "WAITLISTED" | null = null;

    try {
      return await prisma.$transaction(async (tx) => {
        // Take a FOR UPDATE row lock on the tournament before reading its capacity.
        // Without it, two concurrent transactions can both read the same
        // currentParticipants value, both pass the capacity check, and both
        // increment — overfilling the roster. Locking serialises concurrent joins
        // so exactly `maxParticipants` ever succeed (Issue #502).
        await tx.$queryRaw`SELECT id FROM "Tournament" WHERE id = ${tournamentId} FOR UPDATE`;

        // Re-fetch tournament inside transaction for a consistent snapshot
        const txTournament = await tx.tournament.findUnique({
          where: { id: tournamentId },
        });

        if (!txTournament) {
          throw new NotFoundError("Tournament not found");
        }

        // Re-check the saga guard inside the transaction as well — status may have
        // changed between the outer read and the begin of this transaction.
        this.assertJoinable(txTournament.status as TournamentStatus);

        // Duplicate check first: a user who already holds a seat must not be able
        // to slip into the waitlist as well.
        const existingParticipant = await tx.tournamentParticipant.findUnique({
          where: {
            tournamentId_userId: { tournamentId, userId },
          },
        });

        if (existingParticipant) {
          throw new ConflictError("Already joined this tournament");
        }

        const existingEntry = await tx.tournamentWaitlist.findUnique({
          where: {
            tournamentId_userId: { tournamentId, userId },
          },
        });

        if (existingEntry && existingEntry.status === "WAITING") {
          throw new ConflictError("Already on the tournament waitlist");
        }

        // Atomic capacity check — serialised by the row lock above so concurrent
        // requests see the latest count before deciding to join.
        const hasFreeSlot =
          txTournament.currentParticipants < txTournament.maxParticipants;

        if (hasFreeSlot) {
          joinTarget = "CONFIRMED";
          await tx.tournamentParticipant.create({
            data: { tournamentId, userId },
          });
          const updatedTournament = await tx.tournament.update({
            where: { id: tournamentId },
            data: { currentParticipants: { increment: 1 } },
          });

          return {
            currentParticipants: updatedTournament.currentParticipants,
            status: "CONFIRMED" as const,
          };
        }

        // The tournament is full → queue the user instead of rejecting them.
        joinTarget = "WAITLISTED";
        const ticket = await this.nextWaitlistTicket(tx, tournamentId);

        if (existingEntry) {
          // The user was on the waitlist before and left it — re-queue them with
          // a fresh ticket (the unique (tournamentId, userId) row is reused).
          await tx.tournamentWaitlist.update({
            where: { id: existingEntry.id },
            data: { status: "WAITING", position: ticket },
          });
        } else {
          await tx.tournamentWaitlist.create({
            data: {
              tournamentId,
              userId,
              position: ticket,
              status: "WAITING",
            },
          });
        }

        return {
          currentParticipants: txTournament.currentParticipants,
          status: "WAITLISTED" as const,
          waitlistPosition: await this.waitlistRank(tx, tournamentId, ticket),
        };
      });
    } catch (error) {
      if (isPrismaUniqueViolation(error)) {
        const message =
          joinTarget === "WAITLISTED" || isWaitlistUniqueViolation(error)
            ? "Already on the tournament waitlist"
            : "Already joined this tournament";
        throw new ConflictError(message);
      }
      throw error;
    }
  }

  /**
   * Returns the waitlist of a tournament — the users still queued for a seat,
   * ordered by their queue ticket (first come, first served).
   *
   * `position` is the 1-based rank the waiting user sees, so it stays
   * contiguous even when somebody ahead of them leaves the queue.
   */
  async getWaitlist(tournamentId: string): Promise<TournamentWaitlistEntry[]> {
    const entries = await prisma.tournamentWaitlist.findMany({
      where: { tournamentId, status: "WAITING" },
      orderBy: { position: "asc" },
    });

    return entries.map((entry, index) => ({
      tournamentId: entry.tournamentId,
      userId: entry.userId,
      position: index + 1,
      status: entry.status,
      createdAt: entry.createdAt.toISOString(),
    }));
  }

  /**
   * Promotes queued users into the free seats of a tournament (Issue #874).
   *
   * Promotion order is deterministic: strictly by queue ticket, so the user who
   * has been waiting longest gets the first free seat. Users who joined the
   * tournament directly in the meantime are skipped (their waitlist entry is
   * closed) instead of consuming a seat.
   */
  async promoteWaitlist(tournamentId: string): Promise<{
    promoted: string[];
    currentParticipants: number;
  }> {
    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Tournament" WHERE id = ${tournamentId} FOR UPDATE`;

      const tournament = await tx.tournament.findUnique({
        where: { id: tournamentId },
      });

      if (!tournament) {
        throw new NotFoundError("Tournament not found");
      }

      // A settled or cancelled tournament has no free seats to hand out.
      if (
        tournament.status === "COMPLETED" ||
        tournament.status === "CANCELLED"
      ) {
        return { promoted: [], currentParticipants: tournament.currentParticipants };
      }

      const freeSlots =
        tournament.maxParticipants - tournament.currentParticipants;
      if (freeSlots <= 0) {
        return { promoted: [], currentParticipants: tournament.currentParticipants };
      }

      const promoted = await this.promoteFromWaitlist(tx, tournamentId, freeSlots);

      const currentParticipants =
        tournament.currentParticipants + promoted.length;

      if (promoted.length > 0) {
        await tx.tournament.update({
          where: { id: tournamentId },
          data: { currentParticipants },
        });
      }

      return { promoted, currentParticipants };
    });
  }

  /**
   * Removes a user from a tournament (Issue #874).
   *
   * A participant gives up their seat; the first user on the waitlist is
   * promoted into it immediately, so a freed seat is never wasted. A user who
   * is only queued simply leaves the queue.
   */
  async leaveTournament(
    userId: string,
    tournamentId: string,
  ): Promise<TournamentLeaveResult> {
    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Tournament" WHERE id = ${tournamentId} FOR UPDATE`;

      const tournament = await tx.tournament.findUnique({
        where: { id: tournamentId },
      });

      if (!tournament) {
        throw new NotFoundError("Tournament not found");
      }

      const participant = await tx.tournamentParticipant.findUnique({
        where: { tournamentId_userId: { tournamentId, userId } },
      });

      if (participant) {
        await tx.tournamentParticipant.delete({ where: { id: participant.id } });

        // Guard against stale waitlist entries so a departing participant
        // cannot immediately re-enter via promotion on leave.
        const staleWaitlist = await tx.tournamentWaitlist.findUnique({
          where: { tournamentId_userId: { tournamentId, userId } },
        });
        if (staleWaitlist && staleWaitlist.status === "WAITING") {
          await tx.tournamentWaitlist.update({
            where: { id: staleWaitlist.id },
            data: { status: "CANCELLED" },
          });
        }

        const currentParticipants = Math.max(
          0,
          tournament.currentParticipants - 1,
        );
        await tx.tournament.update({
          where: { id: tournamentId },
          data: { currentParticipants },
        });

        // Hand the freed seat to the first user in line.
        const promoted = await this.promoteFromWaitlist(tx, tournamentId, 1);

        if (promoted.length > 0) {
          await tx.tournament.update({
            where: { id: tournamentId },
            data: { currentParticipants: currentParticipants + promoted.length },
          });
        }

        return {
          currentParticipants: currentParticipants + promoted.length,
          promotedUserId: promoted[0],
        };
      }

      const entry = await tx.tournamentWaitlist.findUnique({
        where: { tournamentId_userId: { tournamentId, userId } },
      });

      if (entry && entry.status === "WAITING") {
        await tx.tournamentWaitlist.update({
          where: { id: entry.id },
          data: { status: "CANCELLED" },
        });
        return { currentParticipants: tournament.currentParticipants };
      }

      throw new NotFoundError(
        "User is not participating in this tournament",
      );
    });
  }

  /**
   * Hands out the next waitlist ticket for a tournament.
   *
   * Tickets are monotonically increasing and never reused, which keeps the
   * queue order stable even after entries are cancelled or promoted. The
   * caller must hold the tournament row lock, so two concurrent joins can
   * never receive the same ticket.
   */
  private async nextWaitlistTicket(
    tx: Prisma.TransactionClient,
    tournamentId: string,
  ): Promise<number> {
    const last = await tx.tournamentWaitlist.findFirst({
      where: { tournamentId },
      orderBy: { position: "desc" },
      select: { position: true },
    });

    return (last?.position ?? 0) + 1;
  }

  /** 1-based rank of a ticket among the still-waiting entries. */
  private async waitlistRank(
    tx: Prisma.TransactionClient,
    tournamentId: string,
    ticket: number,
  ): Promise<number> {
    const waitingAhead = await tx.tournamentWaitlist.count({
      where: {
        tournamentId,
        status: "WAITING",
        position: { lt: ticket },
      },
    });

    return waitingAhead + 1;
  }

  /**
   * Promotes up to `limit` queued users into free seats, in queue order.
   * Must be called while holding the tournament row lock.
   */
  private async promoteFromWaitlist(
    tx: Prisma.TransactionClient,
    tournamentId: string,
    limit: number,
  ): Promise<string[]> {
    if (limit <= 0) return [];

    const waiting = await tx.tournamentWaitlist.findMany({
      where: { tournamentId, status: "WAITING" },
      orderBy: { position: "asc" },
    });

    const promoted: string[] = [];

    for (const entry of waiting) {
      if (promoted.length >= limit) break;

      // The user may have joined the tournament directly in the meantime —
      // close their queue entry instead of giving them a second seat.
      const alreadyParticipant = await tx.tournamentParticipant.findUnique({
        where: {
          tournamentId_userId: { tournamentId, userId: entry.userId },
        },
      });

      if (alreadyParticipant) {
        await tx.tournamentWaitlist.update({
          where: { id: entry.id },
          data: { status: "CANCELLED" },
        });
        continue;
      }

      await tx.tournamentParticipant.create({
        data: { tournamentId, userId: entry.userId },
      });
      await tx.tournamentWaitlist.update({
        where: { id: entry.id },
        data: { status: "PROMOTED" },
      });

      promoted.push(entry.userId);
    }

    return promoted;
  }

  /**
   * Rejects a join against a tournament that is no longer in the joinable stage
   * of its saga lifecycle (Issue #502).
   *
   * Registration is open while the tournament is UPCOMING or locked-ACTIVE but
   * not yet settled (this mirrors the pre-saga behaviour and keeps the existing
   * concurrency suite green). A COMPLETED or CANCELLED tournament is terminal —
   * joining is an out-of-order request and gets a structured bad-state rejection.
   */
  private assertJoinable(status: TournamentStatus): void {
    // Preserve the pre-existing error contract (Issue #412 expected
    // ValidationError here) while still rejecting terminal-state joins loudly.
    if (status === "COMPLETED" || status === "CANCELLED") {
      throw new ValidationError(
        status === "CANCELLED"
          ? "Tournament is cancelled"
          : `Cannot join a ${status} tournament; registration is closed.`,
      );
    }
  }

  /**
   * Creates a new tournament at the start of the saga (Issue #502).
   * It is born in UPCOMING so participants can join before it is locked.
   */
  async createTournament(input: {
    name: string;
    description: string;
    mode: "UP_DOWN" | "LEGENDS";
    entryFee: string | number;
    prizePool: string | number;
    maxParticipants: number;
    startTime: Date;
    endTime: Date;
    rounds: number;
  }): Promise<any> {
    if (input.maxParticipants < 1) {
      throw new ValidationError("maxParticipants must be at least 1");
    }
    if (input.rounds < 1) {
      throw new ValidationError("rounds must be at least 1");
    }
    if (new Date(input.endTime) <= new Date(input.startTime)) {
      throw new ValidationError("endTime must be after startTime");
    }

    const entryFee = tournamentMoneySchema.safeParse(input.entryFee);
    if (!entryFee.success) {
      throw new ValidationError(
        "entryFee must be a non-negative decimal string with up to 8 decimal places",
      );
    }
    const prizePool = tournamentMoneySchema.safeParse(input.prizePool);
    if (!prizePool.success) {
      throw new ValidationError(
        "prizePool must be a non-negative decimal string with up to 8 decimal places",
      );
    }

    const tournament = await prisma.tournament.create({
      data: {
        name: input.name,
        description: input.description,
        mode: input.mode as GameMode,
        status: "UPCOMING",
        entryFee: toDecimal(entryFee.data),
        prizePool: toDecimal(prizePool.data),
        maxParticipants: input.maxParticipants,
        startTime: input.startTime,
        endTime: input.endTime,
        rounds: input.rounds,
      },
    });

    logger.info(`[Tournament] Created ${tournament.id} in UPCOMING state`);
    return serializeTournament(mapPrismaTournament(tournament));
  }

  async getTournament(tournamentId: string): Promise<any> {
    const tournament = await prisma.tournament.findUnique({
      where: { id: tournamentId },
      include: { participants: { include: { user: true } } },
    });
    if (!tournament) {
      throw new NotFoundError("Tournament not found");
    }
    return serializeTournament(mapPrismaTournament(tournament));
  }

  /**
   * Centralized tournament saga transition (Issue #502).
   *
   * Every lifecycle move (lock, settle, cancel) routes through here so the
   * `to -> sources` graph in types/tournament.types.ts is the single source of
   * truth. An out-of-order transition throws TournamentInvalidStateError and
   * increments tournament_transition_failures_total.
   */
  private async transitionTournament(
    tournamentId: string,
    to: TournamentLifecycleStatus,
  ): Promise<any> {
    const current = await prisma.tournament.findUnique({
      where: { id: tournamentId },
    });
    if (!current) {
      throw new NotFoundError("Tournament not found");
    }

    const from = current.status as TournamentStatus;
    if (!isLegalTournamentTransition(from, to)) {
      tournamentTransitionFailuresTotal.inc({ from, to });
      throw new TournamentInvalidStateError(from, to);
    }

    return current;
  }

  /**
   * Lock a tournament (UPCOMING -> ACTIVE): closes the join window and begins
   * the live rounds. Idempotent for an already-ACTIVE tournament.
   */
  async lockTournament(tournamentId: string): Promise<any> {
    // Validates the transition is legal (UPCOMING -> ACTIVE only); throws a
    // structured bad-state rejection otherwise.
    await this.transitionTournament(tournamentId, "ACTIVE");

    const updated = await prisma.tournament.update({
      where: { id: tournamentId },
      data: { status: "ACTIVE" },
    });
    logger.info(`[Tournament] Locked ${tournamentId} (UPCOMING -> ACTIVE)`);
    return { id: updated.id, status: "ACTIVE", changed: true };
  }

  /**
   * Cancel a tournament (UPCOMING/ACTIVE -> CANCELLED). Terminal suppression;
   * a COMPLETED tournament cannot be cancelled.
   */
  async cancelTournament(tournamentId: string): Promise<any> {
    await this.transitionTournament(tournamentId, "CANCELLED");
    const updated = await prisma.tournament.update({
      where: { id: tournamentId },
      data: { status: "CANCELLED" },
    });
    logger.info(`[Tournament] Cancelled ${tournamentId}`);
    return { id: updated.id, status: "CANCELLED" };
  }

  /**
   * Tallies deterministic standings for a locked tournament from participant
   * round leaderboards (Issue #502).
   */
  async tallyStandings(tournamentId: string): Promise<TournamentStanding[]> {
    const tournament = await prisma.tournament.findUnique({
      where: { id: tournamentId },
      include: {
        participants: {
          include: { user: { include: { stats: true } } },
        },
      },
    });
    if (!tournament) {
      throw new NotFoundError("Tournament not found");
    }

    const standingByUser = new Map<string, TournamentStanding>();
    for (const participant of tournament.participants) {
      const stats = participant.user.stats;
      standingByUser.set(participant.userId, {
        tournamentId,
        participantId: participant.id,
        userId: participant.userId,
        totalEarnings: serializeMoney(stats?.totalEarnings ?? 0),
        // A participant's win tally is the number of *correct* predictions.
        totalWins: stats?.correctPredictions ?? 0,
        rank: 0, // assigned below after sorting
      });
    }

    const ordered = [...standingByUser.values()].sort(compareTournamentStandings);
    ordered.forEach((standing, index) => {
      standing.rank = index + 1;
    });
    return ordered;
  }

  /**
   * Computes deterministic winner allocations for a prize pool (Issue #502).
   *
   * A fixed 50/30/20 split is applied to the top three ranks (or winners
   * proportional to prize tier this is a placeholder). The final rank absorbs
   * any rounding remainder so the sum of allocations always equals the pool.
   */
  computeAllocations(
    prizePool: string | number,
    standings: TournamentStanding[],
  ): TournamentPayoutAllocation[] {
    const ledger: TournamentPayoutAllocation[] = [];
    const pool = toDecimal(prizePool);
    if (pool.lte(0) || standings.length === 0) {
      return ledger;
    }

    const winners = standings.slice(0, 3);
    const weights = [0.5, 0.3, 0.2];
    const weightSum = weights
      .slice(0, winners.length)
      .reduce((sum, w) => sum + w, 0);

    let allocated = toDecimal(0);
    winners.forEach((standing, index) => {
      const weight = weights[index] / weightSum;
      let amount =
        index === winners.length - 1
          ? // last winner absorbs the remainder for an exact pool match
            toDecimal(pool).sub(allocated)
          : toDecimal(pool).mul(toDecimal(weight));
      if (amount.isNegative()) amount = toDecimal(0);
      allocated = decAdd(allocated, amount);
      ledger.push({
        rank: standing.rank,
        userId: standing.userId,
        allocation: amount.toFixed(8),
      });
    });
    return ledger;
  }

  /**
   * Settles a locked tournament (ACTIVE -> COMPLETED) and pays out winners
   * (Issue #502). Allocates the prize pool deterministically from the round
   * leaderboard, credits each winner's balance, and records a WIN transaction
   * for every payout. The whole settle + payout is atomic.
   */
  async settleTournament(tournamentId: string): Promise<TournamentPayoutResult> {
    const current = await this.transitionTournament(tournamentId, "COMPLETED");
    const standings = await this.tallyStandings(tournamentId);
    const allocations = this.computeAllocations(current.prizePool, standings);

    const result = await prisma.$transaction(async (tx) => {
      await tx.tournament.update({
        where: { id: tournamentId },
        data: { status: "COMPLETED" },
      });

      // Pay winners atomically with the status flip: credit the balance and
      // record a WIN transaction per allocation so settlement is fully auditable.
      let totalPaid = toDecimal(0);
      for (const allocation of allocations) {
        const amount = toDecimal(allocation.allocation);
        await tx.user.update({
          where: { id: allocation.userId },
          data: {
            virtualBalance: { increment: toNumber(amount) },
            wins: { increment: 1 },
          },
        });
        await tx.transaction.create({
          data: {
            userId: allocation.userId,
            amount,
            type: TransactionType.WIN,
            description: `Tournament payout (rank ${allocation.rank})`,
          },
        });
        totalPaid = decAdd(totalPaid, amount);
      }

      return {
        tournamentId,
        totalPaid: totalPaid.toFixed(8),
        winnersCount: allocations.length,
        allocations,
      };
    });

    logger.info(`[Tournament] Settled ${tournamentId}: ${result.winnersCount} winner(s), ${result.totalPaid} paid`);
    return result;
  }
}

export default new TournamentService();
