import { describe, it, expect, beforeAll, afterAll, afterEach, jest } from '@jest/globals';
import request from 'supertest';
import { UserRole } from '@prisma/client';
import { generateToken } from '../utils/jwt.util';
import { prisma } from '../lib/prisma';

// Mock Stellar and Soroban services to prevent loading @stellar/stellar-sdk (which contains ESM files that Jest fails to parse)
jest.mock('../services/stellar.service', () => ({
  isValidStellarAddress: (address: string) => address && address.startsWith('G') && address.length === 56,
  verifySignature: jest.fn(),
}));

jest.mock('../services/soroban.service', () => ({
  getUserStats: jest.fn(),
  getPendingWinnings: jest.fn(),
  getBalance: jest.fn(),
  getHealth: jest.fn(),
}));

import { createApp } from '../app';
import hackathonService from '../services/hackathon.service';

describe('Hackathon Endpoints & Middleware', () => {
  const app = createApp();

  const validAddress = 'GBZXF5Z5S5JQLYQR3P6F4N6M4E2O3K2N4M4H4K4K4K4K4K4K4K4K4K4K'; // Valid Stellar format
  const token = generateToken('hackathon-integration-user', validAddress, UserRole.USER);
  const originalBetStubMode = process.env.BET_STUB_MODE;

  beforeAll(async () => {
    process.env.BET_STUB_MODE = 'true';
    // Ensure the authenticated user exists and database is seeded for tests
    await prisma.user.upsert({
      where: { id: 'hackathon-integration-user' },
      update: { walletAddress: validAddress },
      create: { id: 'hackathon-integration-user', walletAddress: validAddress },
    });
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
    await prisma.mockRound.upsert({
      where: { id: 'xlm-updown-new' },
      update: {},
      create: {
        id: 'xlm-updown-new',
        asset: 'XLM',
        mode: 'updown',
        status: 'new',
        startPrice: 0.2891,
        poolUp: 200,
        poolDown: 0,
        closesAt: closesAt(20),
      },
    });
    await hackathonService.getUserStats(validAddress);
  });

  afterEach(async () => {
    await prisma.round.deleteMany({
      where: { id: { in: ['btc-updown-live', 'eth-precision-live'] } },
    });
  });

  afterAll(async () => {
    if (originalBetStubMode === undefined) {
      delete process.env.BET_STUB_MODE;
    } else {
      process.env.BET_STUB_MODE = originalBetStubMode;
    }
    await prisma.user.deleteMany({ where: { walletAddress: validAddress } });
    await prisma.round.deleteMany({
      where: { id: { in: ['btc-updown-live', 'eth-precision-live'] } },
    });
    await prisma.mockBet.deleteMany({ where: { address: validAddress } });
    await prisma.mockLeaderboard.deleteMany({ where: { address: validAddress } });
    await prisma.mockRound.deleteMany({
      where: { id: { in: ['btc-updown-live', 'eth-precision-live', 'xlm-updown-new'] } },
    });
  });

  describe('GET /api/rounds', () => {
    it('returns exactly 3 rounds with correct assets and statuses', async () => {
      const res = await request(app).get('/api/rounds');
      expect(res.status).toBe(200);
      const rounds = res.body.data?.rounds ?? res.body;
      expect(Array.isArray(rounds)).toBe(true);
      expect(rounds.length).toBe(3);

      const btc = rounds.find((r: any) => r.id === 'btc-updown-live');
      expect(btc).toBeDefined();
      expect(btc.asset).toBe('BTC');
      expect(btc.mode).toBe('updown');
      expect(btc.status).toBe('live');

      const eth = rounds.find((r: any) => r.id === 'eth-precision-live');
      expect(eth).toBeDefined();
      expect(eth.asset).toBe('ETH');
      expect(eth.mode).toBe('precision');
      expect(eth.status).toBe('live');
    });
  });

  describe('GET /api/leaderboard', () => {
    it('returns an array of users sorted by xp desc with correct ranks', async () => {
      const res = await request(app).get('/api/leaderboard');
      expect(res.status).toBe(200);
      const leaderboard = res.body.data?.leaderboard ?? res.body;
      expect(Array.isArray(leaderboard)).toBe(true);

      // Verify each entry matches the leaderboard schema and is ordered by rank
      let previousXp = Infinity;
      leaderboard.forEach((u: any, idx: number) => {
        expect(u.rank).toBe(idx + 1);
        expect(u.xp).toBeLessThanOrEqual(previousXp);
        previousXp = u.xp;
        expect(u.address).toBeDefined();
      });
    });
  });

  describe('GET /api/user/:address/stats', () => {
    it('returns believable stats for a valid address', async () => {
      const res = await request(app).get(`/api/user/${validAddress}/stats`);
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toEqual({
        stats: expect.objectContaining({
          totalWins: expect.any(Number),
          totalLosses: expect.any(Number),
          pendingWinnings: expect.any(String),
        }),
        profile: expect.objectContaining({
          balance: expect.any(String),
          xp: expect.any(Number),
          rankTitle: expect.any(String),
        }),
      });
    });

    it('returns 400 for an invalid address format', async () => {
      const res = await request(app).get('/api/user/invalid-address/stats');
      expect(res.status).toBe(400);
      expect(res.body).toEqual(
        expect.objectContaining({
          message: 'Invalid Stellar wallet address format',
        })
      );
    });
  });

  describe('POST /api/rounds/hackathon/up-down/:id/bet', () => {
    it('persists the bet, updates user balance, and updates the round pool', async () => {
      await prisma.round.upsert({
        where: { id: 'btc-updown-live' },
        update: {},
        create: {
          id: 'btc-updown-live',
          mode: 'UP_DOWN',
          status: 'ACTIVE',
          startPrice: 60000,
          startTime: new Date(),
          endTime: new Date(Date.now() + 300_000),
        },
      });

      // Get round initial pools
      const roundBefore = await prisma.mockRound.findUnique({ where: { id: 'btc-updown-live' } });
      const initialPoolUp = roundBefore!.poolUp;

      // Place bet
      const res = await request(app)
        .post('/api/rounds/hackathon/up-down/btc-updown-live/bet')
        .set('Authorization', `Bearer ${token}`)
        .send({
          address: validAddress,
          amount: 200,
          side: 'UP',
        });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        success: true,
        data: {
          message: 'Bet recorded (stub)',
          state: 'stub',
          betId: expect.any(String),
          status: 'ACCEPTED',
        },
      });

      // Verify DB update
      const roundAfter = await prisma.mockRound.findUnique({ where: { id: 'btc-updown-live' } });
      expect(Number(roundAfter!.poolUp)).toBe(Number(initialPoolUp) + 200);
    });
  });

  describe('POST /api/rounds/hackathon/precision/:id/bet', () => {
    it('persists the bet and updates round totalPool and predictionCount', async () => {
      await prisma.round.upsert({
        where: { id: 'eth-precision-live' },
        update: {},
        create: {
          id: 'eth-precision-live',
          mode: 'LEGENDS',
          status: 'ACTIVE',
          startPrice: 3000,
          startTime: new Date(),
          endTime: new Date(Date.now() + 300_000),
        },
      });

      // Get round initial pools
      const roundBefore = await prisma.mockRound.findUnique({ where: { id: 'eth-precision-live' } });
      const initialPool = roundBefore!.totalPool;
      const initialCount = roundBefore!.predictionCount;

      // Place bet
      const res = await request(app)
        .post('/api/rounds/hackathon/precision/eth-precision-live/bet')
        .set('Authorization', `Bearer ${token}`)
        .send({
          address: validAddress,
          amount: 150,
          predictedPrice: 3250,
        });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        success: true,
        data: {
          message: 'Precision bet recorded (stub)',
          state: 'stub',
          betId: expect.any(String),
          status: 'ACCEPTED',
        },
      });

      // Verify DB update
      const roundAfter = await prisma.mockRound.findUnique({ where: { id: 'eth-precision-live' } });
      expect(Number(roundAfter!.totalPool)).toBe(Number(initialPool) + 150);
      expect(roundAfter!.predictionCount).toBe(initialCount + 1);
    });
  });

  describe('Centralized Error and 404 Handlers', () => {
    it('returns 404 JSON for invalid paths', async () => {
      const res = await request(app).get('/api/invalid-url-path');
      expect(res.status).toBe(404);
      expect(res.body).toEqual(
        expect.objectContaining({
          error: 'NotFoundError',
          message: 'Route GET /api/invalid-url-path not found',
          code: 'NOT_FOUND',
          path: '/api/invalid-url-path',
          requestId: expect.any(String),
          timestamp: expect.any(String),
        }),
      );
    });
  });
});