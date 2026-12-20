import { readFileSync } from 'fs';
import path from 'path';
import { Request, Response } from 'express';
import { errorHandler } from '../middleware/errorHandler.middleware';
import { BackpressureError, ValidationError } from '../utils/errors';

const schema = JSON.parse(
  readFileSync(path.join(__dirname, '../../docs/error-response.schema.json'), 'utf8'),
);

function bodyFor(error: unknown): Record<string, unknown> {
  let body: unknown;
  const req = { method: 'GET', path: '/x', originalUrl: '/api/x', requestId: 'req-1' };
  const res = {
    headersSent: false,
    setHeader: () => undefined,
    status() {
      return this;
    },
    json(value: unknown) {
      body = value;
    },
  };
  errorHandler(error, req as unknown as Request, res as unknown as Response, () => undefined);
  return JSON.parse(JSON.stringify(body));
}

describe('ErrorResponse JSON Schema (#1177)', () => {
  it.each([
    ['validation error', new ValidationError('bad', [{ field: 'a', message: 'required' }])],
    ['backpressure error', new BackpressureError()],
    ['unknown error', new Error('boom')],
  ])('matches the handler output for a %s', (_name, error) => {
    const body = bodyFor(error);

    for (const key of schema.required) {
      expect(body).toHaveProperty(key);
    }
    for (const key of Object.keys(body)) {
      expect(Object.keys(schema.properties)).toContain(key);
    }
  });
});
