import { describe, it, expect, beforeAll, afterAll, beforeEach, jest } from '@jest/globals';
import hackathonService from '../services/hackathon.service';
import { prisma } from '../lib/prisma';

jest.mock('../services/stellar.service', () => ({
  isValidStellarAddress: () => true,
  verifySignature: jest.fn(),
}));

jest.mock('../services/soroban.service', () => ({
  getUserStats: jest.fn(),
  getPendingWinnings: jest.fn(),
  getHealth: jest.fn(),
}));

const TEST_ADDRESS = 'GAAAAATOMIC_BET_TEST_ADDR_000000000000000001';

describe('Hackathon Atomic Bets', () => {
  beforeAll(async () => {
    await prisma.mockBet.deleteMany({ where: { address: TEST_ADDRESS } });
    await prisma.mockLeaderboard.deleteMany({ where: { address: TEST_ADDRESS } });
    const closesAt = (minutes: number) =>
      new Date(Date.now() + minutes * 60 * 1000).toISOString();
    await prisma.mockRound.upsert({
      where: { id: 'btc-updown-live' },
      update: {},
      create: {
        id: 'btc-updown-live',
        asset: 'BTC',
        mode: 'updown',
        status: 'live',
        startPrice: 67420,
        poolUp: 2800,
        poolDown: 1400,
        closesAt: closesAt(3),
      },
    });
    await prisma.mockRound.upsert({
      where: { id: 'eth-precision-live' },
      update: {},
      create: {
        id: 'eth-precision-live',
        asset: 'ETH',
        mode: 'precision',
        status: 'live',
        startPrice: 3241,
        totalPool: 1800,
        predictionCount: 22,
        closesAt: closesAt(12),
      },
    });
  });

  beforeEach(async () => {
    await prisma.mockBet.deleteMany({ where: { address: TEST_ADDRESS } });
    await prisma.mockLeaderboard.deleteMany({ where: { address: TEST_ADDRESS } });
    await prisma.mockLeaderboard.create({
      data: {
        address: TEST_ADDRESS,
        rank: 0,
        balance: 5000,
        pendingWinnings: 0,
        totalWins: 3,
        totalLosses: 1,
        winStreak: 3,
        xp: 410,
        rankTitle: 'Rookie',
      },
    });
  });

  afterAll(async () => {
    await prisma.mockBet.deleteMany({ where: { address: TEST_ADDRESS } });
    await prisma.mockLeaderboard.deleteMany({ where: { address: TEST_ADDRESS } });
  });

  describe('happy path', () => {
    it('atomically inserts bet, deducts balance, and updates pool for UP/DOWN mode', async () => {
      const roundBefore = await prisma.mockRound.findUnique({ where: { id: 'btc-updown-live' } });
      const userBefore = await prisma.mockLeaderboard.findUnique({ where: { address: TEST_ADDRESS } });

      await hackathonService.placeBet('btc-updown-live', TEST_ADDRESS, 200, 'UP');

      const roundAfter = await prisma.mockRound.findUnique({ where: { id: 'btc-updown-live' } });
      const userAfter = await prisma.mockLeaderboard.findUnique({ where: { address: TEST_ADDRESS } });
      const bets = await prisma.mockBet.findMany({ where: { address: TEST_ADDRESS } });

      const freshBet = bets.find(b => b.roundId === 'btc-updown-live');
      expect(freshBet).toBeDefined();
      expect(Number(freshBet!.amount)).toBe(200);
      expect(freshBet!.side).toBe('UP');
      expect(userAfter!.balance).toBe(userBefore!.balance - 200);
      expect(Number(roundAfter!.poolUp)).toBe(Number(roundBefore!.poolUp!) + 200);
    });

    it('atomically inserts bet and updates totalPool for Precision mode', async () => {
      const roundBefore = await prisma.mockRound.findUnique({ where: { id: 'eth-precision-live' } });
      const userBefore = await prisma.mockLeaderboard.findUnique({ where: { address: TEST_ADDRESS } });

      await hackathonService.placeBet('eth-precision-live', TEST_ADDRESS, 150, undefined, 3250);

      const roundAfter = await prisma.mockRound.findUnique({ where: { id: 'eth-precision-live' } });
      const userAfter = await prisma.mockLeaderboard.findUnique({ where: { address: TEST_ADDRESS } });
      const bets = await prisma.mockBet.findMany({ where: { address: TEST_ADDRESS } });

      const freshBet = bets.find(b => b.roundId === 'eth-precision-live');
      expect(freshBet).toBeDefined();
      expect(Number(freshBet!.amount)).toBe(150);
      expect(Number(freshBet!.predictedPrice)).toBe(3250);
      expect(userAfter!.balance).toBe(userBefore!.balance - 150);
      expect(Number(roundAfter!.totalPool)).toBe(Number(roundBefore!.totalPool!) + 150);
      expect(roundAfter!.predictionCount).toBe(roundBefore!.predictionCount! + 1);
    });
  });

  describe('rollback on failure', () => {
    it('rolls back all changes when FK constraint is violated (non-existent round)', async () => {
      const userBefore = await prisma.mockLeaderboard.findUnique({ where: { address: TEST_ADDRESS } });
      const roundsBefore = await prisma.mockRound.findMany();

      await expect(
        hackathonService.placeBet('nonexistent-round-id', TEST_ADDRESS, 100, 'UP')
      ).rejects.toThrow();

      const userAfter = await prisma.mockLeaderboard.findUnique({ where: { address: TEST_ADDRESS } });
      const roundsAfter = await prisma.mockRound.findMany();
      const bets = await prisma.mockBet.findMany({
        where: { address: TEST_ADDRESS, roundId: 'nonexistent-round-id' },
      });

      expect(bets.length).toBe(0);
      expect(userAfter!.balance).toBe(userBefore!.balance);
      expect(roundsAfter).toEqual(roundsBefore);
    });

    it('rolls back all changes when transaction throws', async () => {
      const userBefore = await prisma.mockLeaderboard.findUnique({ where: { address: TEST_ADDRESS } });
      const roundsBefore = await prisma.mockRound.findMany();

      const txSpy = jest.spyOn(prisma, '$transaction').mockRejectedValue(new Error('Simulated transaction failure'));

      await expect(
        hackathonService.placeBet('btc-updown-live', TEST_ADDRESS, 100, 'UP')
      ).rejects.toThrow('Simulated transaction failure');

      const userAfter = await prisma.mockLeaderboard.findUnique({ where: { address: TEST_ADDRESS } });
      const roundsAfter = await prisma.mockRound.findMany();
      const bets = await prisma.mockBet.findMany({
        where: { address: TEST_ADDRESS, roundId: 'btc-updown-live' },
      });

      expect(bets.length).toBe(0);
      expect(userAfter!.balance).toBe(userBefore!.balance);
      expect(roundsAfter).toEqual(roundsBefore);

      txSpy.mockRestore();
    });
  });

  describe('concurrent bets', () => {
    it('handles concurrent bet placement without data corruption', async () => {
      const roundId = 'btc-updown-live';
      const roundBefore = await prisma.mockRound.findUnique({ where: { id: roundId } });
      const userBefore = await prisma.mockLeaderboard.findUnique({ where: { address: TEST_ADDRESS } });

      const promises = [
        hackathonService.placeBet(roundId, TEST_ADDRESS, 100, 'UP'),
        hackathonService.placeBet(roundId, TEST_ADDRESS, 200, 'DOWN'),
        hackathonService.placeBet(roundId, TEST_ADDRESS, 50, 'UP'),
      ];

      await expect(Promise.all(promises)).resolves.toEqual([undefined, undefined, undefined]);

      const userAfter = await prisma.mockLeaderboard.findUnique({ where: { address: TEST_ADDRESS } });
      const roundAfter = await prisma.mockRound.findUnique({ where: { id: roundId } });
      const bets = await prisma.mockBet.findMany({ where: { address: TEST_ADDRESS } });

      const roundBets = bets.filter(b => b.roundId === roundId);
      expect(roundBets.length).toBe(3);

      const totalBetAmount = roundBets.reduce((sum, b) => sum + Number(b.amount), 0);
      expect(userAfter!.balance).toBe(userBefore!.balance - totalBetAmount);
      expect(Number(roundAfter!.poolUp)).toBe(Number(roundBefore!.poolUp!) + 100 + 50);
      expect(Number(roundAfter!.poolDown)).toBe(Number(roundBefore!.poolDown!) + 200);
    });
  });
});
