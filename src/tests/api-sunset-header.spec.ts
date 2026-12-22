import request from 'supertest';
import { createApp } from '../app-factory';

describe('API_SUNSET_DATE deprecation header (#1054)', () => {
  const originalSunset = process.env.API_SUNSET_DATE;

  afterEach(() => {
    if (originalSunset === undefined) {
      delete process.env.API_SUNSET_DATE;
    } else {
      process.env.API_SUNSET_DATE = originalSunset;
    }
  });

  it('uses the default Sunset header when API_SUNSET_DATE is not set', async () => {
    delete process.env.API_SUNSET_DATE;
    const app = createApp({ mode: 'full' });

    const res = await request(app).get('/api/non-existent-route');
    expect(res.headers['deprecation']).toBe('true');
    expect(res.headers['sunset']).toBe('Sat, 01 Jan 2027 00:00:00 GMT');
    expect(res.headers['link']).toBe('</api/v1/non-existent-route>; rel="successor-version"');
  });

  it('uses API_SUNSET_DATE when configured', async () => {
    process.env.API_SUNSET_DATE = 'Wed, 30 Jun 2027 00:00:00 GMT';
    const app = createApp({ mode: 'full' });

    const res = await request(app).get('/api/non-existent-route');
    expect(res.headers['deprecation']).toBe('true');
    expect(res.headers['sunset']).toBe('Wed, 30 Jun 2027 00:00:00 GMT');
  });

  it('does not set Sunset header on versioned /api/v1 routes', async () => {
    process.env.API_SUNSET_DATE = 'Wed, 30 Jun 2027 00:00:00 GMT';
    const app = createApp({ mode: 'full' });

    const res = await request(app).get('/api/v1/non-existent-route');
    expect(res.headers['sunset']).toBeUndefined();
    expect(res.headers['deprecation']).toBeUndefined();
  });
});
