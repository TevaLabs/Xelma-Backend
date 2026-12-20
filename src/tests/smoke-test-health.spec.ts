import { describe, expect, it, afterAll, beforeAll } from '@jest/globals';
import http from 'http';
import { execFile } from 'child_process';
import path from 'path';

describe('Smoke test script health check (Issue #897)', () => {
  let server: http.Server;
  let serverPort: number;
  let lastRequestedPath = '';

  beforeAll((done) => {
    server = http.createServer((req, res) => {
      lastRequestedPath = req.url || '';
      if (req.url === '/api/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: { status: 'healthy', uptime: 42 } }));
      } else if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'healthy', uptime: 10 }));
      } else if (req.url === '/health-unhealthy') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: { status: 'unhealthy', uptime: 10 } }));
      } else if (req.url === '/api/rounds') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { rounds: [] } }));
      } else if (req.url === '/api/price') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ asset: 'XLM', price_usd: '0.2891' }));
      } else if (req.url === '/api/prices') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: { BTC: 90000, ETH: 3000, XLM: 0.2891 } }));
      } else if (req.url === '/api/leaderboard') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: { leaderboard: [] }, meta: { pagination: { limit: 100, offset: 0, total: 0, hasNextPage: false } } }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });

    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as any;
      serverPort = address.port;
      done();
    });
  });

  afterAll((done) => {
    server.close(done);
  });

  it('probes default /health when HEALTHCHECK_PATH is unset', (done) => {
    const smokeScript = path.resolve(__dirname, '../../scripts/smoke-test.js');
    execFile(
      process.execPath,
      [smokeScript, `http://127.0.0.1:${serverPort}`],
      {
        env: {
          ...process.env,
          SMOKE_SOCKET: 'false',
          SMOKE_RETRIES: '1',
          SMOKE_TIMEOUT_MS: '2000',
        },
      },
      (error, stdout, stderr) => {
        expect(error).toBeNull();
        expect(stdout).toContain('PASS  GET /health');
        expect(stdout).toContain('Smoke test PASSED');
        done();
      }
    );
  });

  it('respects HEALTHCHECK_PATH and handles enveloped hackathon health responses', (done) => {
    const smokeScript = path.resolve(__dirname, '../../scripts/smoke-test.js');
    execFile(
      process.execPath,
      [smokeScript, `http://127.0.0.1:${serverPort}`],
      {
        env: {
          ...process.env,
          HEALTHCHECK_PATH: '/api/health',
          SMOKE_SOCKET: 'false',
          SMOKE_RETRIES: '1',
          SMOKE_TIMEOUT_MS: '2000',
        },
      },
      (error, stdout, stderr) => {
        expect(error).toBeNull();
        expect(stdout).toContain('PASS  GET /api/health');
        expect(stdout).toContain('status=healthy');
        expect(stdout).toContain('Smoke test PASSED');
        done();
      }
    );
  });

  it('accepts HTTP 503 with status=unhealthy payload as a valid health response (#1115)', (done) => {
    const smokeScript = path.resolve(__dirname, '../../scripts/smoke-test.js');
    execFile(
      process.execPath,
      [smokeScript, `http://127.0.0.1:${serverPort}`],
      {
        env: {
          ...process.env,
          HEALTHCHECK_PATH: '/health-unhealthy',
          SMOKE_SOCKET: 'false',
          SMOKE_RETRIES: '1',
          SMOKE_TIMEOUT_MS: '2000',
        },
      },
      (error, stdout) => {
        expect(error).toBeNull();
        expect(stdout).toContain('GET /health-unhealthy');
        expect(stdout).toContain('status=unhealthy');
        done();
      }
    );
  });

  it('SMOKE_PROFILE=hackathon uses /api/health, checks /api/prices and /api/leaderboard, and skips DB-backed /api/rounds (#1136)', (done) => {
    const requestedPaths: string[] = [];
    const hackathonServer = http.createServer((req, res) => {
      requestedPaths.push(req.url || '');
      if (req.url === '/api/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: { status: 'healthy', uptime: 12 } }));
      } else if (req.url === '/api/prices') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: { BTC: 90000, ETH: 3000, XLM: 0.25 } }));
      } else if (req.url === '/api/leaderboard') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, data: { leaderboard: [{ rank: 1 }] }, meta: { pagination: { limit: 100, offset: 0, total: 1, hasNextPage: false } } }));
      } else {
        // DB-backed /api/rounds and legacy /api/price are unavailable on mock hackathon server
        res.writeHead(404);
        res.end();
      }
    });

    hackathonServer.listen(0, '127.0.0.1', () => {
      const { port } = hackathonServer.address() as any;
      const smokeScript = path.resolve(__dirname, '../../scripts/smoke-test.js');
      execFile(
        process.execPath,
        [smokeScript, `http://127.0.0.1:${port}`],
        {
          env: {
            ...process.env,
            SMOKE_PROFILE: 'hackathon',
            SMOKE_RETRIES: '1',
            SMOKE_TIMEOUT_MS: '2000',
          },
        },
        (error, stdout) => {
          hackathonServer.close(() => {
            expect(error).toBeNull();
            expect(stdout).toContain('Profile: hackathon');
            expect(stdout).toContain('PASS  GET /api/health');
            expect(stdout).toContain('PASS  GET /api/prices');
            expect(stdout).toContain('PASS  GET /api/leaderboard');
            expect(stdout).toContain('Smoke test PASSED');
            expect(requestedPaths).not.toContain('/health');
            expect(requestedPaths).not.toContain('/api/rounds');
            expect(requestedPaths).not.toContain('/api/price');
            done();
          });
        },
      );
    });
  });

  it('rejects unknown SMOKE_PROFILE values with non-zero exit', (done) => {
    const smokeScript = path.resolve(__dirname, '../../scripts/smoke-test.js');
    execFile(
      process.execPath,
      [smokeScript, `http://127.0.0.1:${serverPort}`],
      {
        env: {
          ...process.env,
          SMOKE_PROFILE: 'invalid-profile',
        },
      },
      (error, _stdout, stderr) => {
        expect(error).not.toBeNull();
        expect(stderr).toContain('Invalid SMOKE_PROFILE');
        done();
      },
    );
  });
});
