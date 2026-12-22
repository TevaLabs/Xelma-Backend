import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import { EventEmitter } from 'events';

const mockLogInfo = jest.fn();
jest.mock('../utils/logger', () => ({
  __esModule: true,
  default: { info: (...args: any[]) => mockLogInfo(...args), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { httpLoggerMiddleware, redactHeaders, REDACTED } from '../middleware/httpLogger.middleware';

const TOKEN = 'Bearer eyJhbGciOiJIUzI1NiJ9.super-secret.signature';

function run(headers: Record<string, unknown>) {
  const req: any = { originalUrl: '/api/x?token=abc', method: 'GET', requestId: 'r1', headers };
  const res: any = Object.assign(new EventEmitter(), { statusCode: 200 });
  const next = jest.fn();
  httpLoggerMiddleware(req, res, next as any);
  res.emit('finish');
  return { req, next };
}

describe('redactHeaders (#1041)', () => {
  it('redacts credential headers in any case and keeps the rest', () => {
    const out = redactHeaders({
      Authorization: TOKEN,
      'PROXY-AUTHORIZATION': 'Basic abc',
      cookie: 'sid=1',
      'set-cookie': ['a=1'],
      'x-api-key': 'k',
      'x-auth-token': 't',
      'x-csrf-token': 'c',
      'content-type': 'application/json',
      'user-agent': 'jest',
    });
    expect(out).toEqual({
      Authorization: REDACTED,
      'PROXY-AUTHORIZATION': REDACTED,
      cookie: REDACTED,
      'set-cookie': REDACTED,
      'x-api-key': REDACTED,
      'x-auth-token': REDACTED,
      'x-csrf-token': REDACTED,
      'content-type': 'application/json',
      'user-agent': 'jest',
    });
  });

  it('does not modify the input and tolerates missing headers', () => {
    const input = { authorization: TOKEN };
    redactHeaders(input);
    expect(input.authorization).toBe(TOKEN);
    expect(redactHeaders(undefined)).toEqual({});
    expect(redactHeaders(null)).toEqual({});
  });
});

describe('httpLoggerMiddleware header logging (#1041)', () => {
  const original = process.env.LOG_HTTP_HEADERS;
  beforeEach(() => mockLogInfo.mockClear());
  afterEach(() => {
    if (original === undefined) delete process.env.LOG_HTTP_HEADERS;
    else process.env.LOG_HTTP_HEADERS = original;
  });

  it('does not log headers by default, and never the token', () => {
    delete process.env.LOG_HTTP_HEADERS;
    const { next } = run({ authorization: TOKEN });
    expect(next).toHaveBeenCalled();
    const entry = mockLogInfo.mock.calls[0][1] as Record<string, unknown>;
    expect(entry).toEqual({ requestId: 'r1', method: 'GET', path: '/api/x', status: 200, durationMs: expect.any(Number) });
    expect(JSON.stringify(mockLogInfo.mock.calls)).not.toContain('super-secret');
  });

  it('logs redacted headers when LOG_HTTP_HEADERS=true', () => {
    process.env.LOG_HTTP_HEADERS = 'true';
    const { req } = run({ authorization: TOKEN, 'x-request-id': 'abc' });
    const entry = mockLogInfo.mock.calls[0][1] as { headers: Record<string, unknown> };
    expect(entry.headers).toEqual({ authorization: REDACTED, 'x-request-id': 'abc' });
    expect(JSON.stringify(mockLogInfo.mock.calls)).not.toContain('super-secret');
    // The real request keeps its credential for the handlers.
    expect(req.headers.authorization).toBe(TOKEN);
  });
});
