/**
 * METRICS_BEARER_TOKEN is accepted as a legacy alias for METRICS_SCRAPE_TOKEN
 * so existing Prometheus jobs keep working after the public /metrics gate was
 * tightened (Issue #1113).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

describe('metrics scrape token config', () => {
  const original = { ...process.env };

  beforeEach(() => {
    jest.resetModules();
    process.env.JWT_SECRET = 'test-secret';
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/db';
    process.env.NODE_ENV = 'test';
    delete process.env.METRICS_SCRAPE_TOKEN;
    delete process.env.METRICS_BEARER_TOKEN;
  });

  afterEach(() => {
    process.env = { ...original };
  });

  it('defaults to an empty scrape token', () => {
    const config = require('../config').default;
    expect(config.app.metricsScrapeToken).toBe('');
  });

  it('uses METRICS_SCRAPE_TOKEN when set', () => {
    process.env.METRICS_SCRAPE_TOKEN = 'canonical-token';
    process.env.METRICS_BEARER_TOKEN = 'legacy-token';
    const config = require('../config').default;
    expect(config.app.metricsScrapeToken).toBe('canonical-token');
  });

  it('falls back to METRICS_BEARER_TOKEN when the canonical var is unset', () => {
    process.env.METRICS_BEARER_TOKEN = 'legacy-token';
    const config = require('../config').default;
    expect(config.app.metricsScrapeToken).toBe('legacy-token');
  });
});
