import request from 'supertest';
import app from '../app';

describe('Global App Error Infrastructure', () => {
  it('should return a structured JSON 404 response on unknown routes', async () => {
    const response = await request(app)
      .get('/api/v1/completely-unknown-route-endpoint')
      .expect('Content-Type', /json/)
      .expect(404);

    expect(response.body).toHaveProperty('code', 'NOT_FOUND');
    expect(response.body).toHaveProperty('error', 'NotFoundError');
    expect(response.body).toHaveProperty('path', '/api/v1/completely-unknown-route-endpoint');
    expect(response.body).toHaveProperty('message');
    expect(response.body).toHaveProperty('requestId');
    expect(response.body).toHaveProperty('timestamp');
  });
});