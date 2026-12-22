import request from 'supertest';
import { createApp } from '../app-factory';

describe('UUID path param validation on rounds, bets, and predictions (#1222)', () => {
  const app = createApp({ mode: 'full' });

  it('returns 400 for malformed :id on rounds and bets', async () => {
    const roundRes = await request(app).get('/api/rounds/not-a-uuid');
    expect(roundRes.status).toBe(400);

    const betRes = await request(app).get('/api/bets/not-a-uuid');
    expect(betRes.status).toBe(400);
  });

  it('returns 400 for malformed :roundId on bets reconciliation and predictions', async () => {
    const reconRes = await request(app).get('/api/bets/reconciliation/round/bad-id');
    expect(reconRes.status).toBe(400);

    const predRes = await request(app).get('/api/predictions/round/bad-id');
    expect(predRes.status).toBe(400);
  });
});
