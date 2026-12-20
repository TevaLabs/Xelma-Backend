/**
 * Issue #1113: the public /metrics gate must reject anonymous scrapes once
 * enabled yet still serve Prometheus text exposition to an authenticated
 * scraper. The local/dev default remains anonymous (see metrics-auth.spec.ts).
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import request from 'supertest';
import express from 'express';

const state = { token: '', nodeEnv: 'production' as 'production' | 'test' };

jest.mock('../config', () => ({
  __esModule: true,
  default: {
    app: {
      get metricsScrapeToken() { return state.token; },
      get nodeEnv() { return state.nodeEnv; },
    },
  },
}));

jest.mock('../lib/prisma', () => ({ prisma: { user: { findUnique: jest.fn() } } }));

const { requirePublicMetricsAuth } = require('../middleware/auth.middleware');

const app = express();
app.get('/metrics', requirePublicMetricsAuth, (_req: any, res: any) => {
  res.type('text/plain').send('# HELP xelma_test_metric test\n# TYPE xelma_test_metric gauge\nxelma_test_metric 1\n');
});

describe('GET /metrics scrape gate (#1113)', () => {
  beforeEach(() => {
    state.token = '';
    state.nodeEnv = 'production';
  });

  it('rejects an unauthenticated scrape when the gate is enabled', async () => {
    state.token = 'scrape-secret';
    const res = await request(app).get('/metrics');
    expect(res.status).toBe(401);
    expect(res.text).not.toContain('xelma_test_metric');
  });

  it('returns Prometheus text exposition for an authenticated scraper', async () => {
    state.token = 'scrape-secret';
    const res = await request(app).get('/metrics').set('Authorization', 'Bearer scrape-secret');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/plain/);
    expect(res.text).toContain('xelma_test_metric 1');
  });

  it('keeps anonymous scrape available outside production with no token', async () => {
    state.token = '';
    state.nodeEnv = 'test';
    const res = await request(app).get('/metrics');
    expect(res.status).toBe(200);
    expect(res.text).toContain('xelma_test_metric 1');
  });
});
