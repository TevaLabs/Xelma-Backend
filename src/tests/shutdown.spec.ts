import { createApp, startServer } from '../index';
import { Server as HttpServer } from 'http';
import { closeWebSocket, initializeSocket } from '../socket';
import { createServer } from 'http';

// ---------------------------------------------------------------------------
// Module-level mocks — prevent real network / DB / polling side-effects
// ---------------------------------------------------------------------------

jest.mock('../services/oracle', () => ({
   startPolling: jest.fn(),
   stopPolling: jest.fn(),
   getPriceString: jest.fn().mockReturnValue('0.123'),
}));
jest.mock('../services/scheduler.service', () => ({
   start: jest.fn(),
   stop: jest.fn(),
}));
jest.mock('../services/round-scheduler.service', () => ({
   start: jest.fn(),
   stop: jest.fn(),
}));
jest.mock('../services/oracle.service', () => ({
   start: jest.fn(),
   stop: jest.fn(),
}));
jest.mock('../services/websocket.service', () => ({
   emitPriceUpdate: jest.fn(),
   initialize: jest.fn(),
}));
jest.mock('../lib/prisma', () => ({
   prisma: {
      $disconnect: jest.fn().mockResolvedValue(undefined),
   },
}));
jest.mock('../utils/logger', () => ({
   info: jest.fn(),
   error: jest.fn(),
   warn: jest.fn(),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Spin up a bare HTTP server on port 0 (OS-assigned) for socket tests. */
function makeBareHttpServer(): HttpServer {
   return createServer();
}

// ---------------------------------------------------------------------------
// Suite 1 – Graceful shutdown (integration-level)
// ---------------------------------------------------------------------------

describe('Graceful Shutdown', () => {
   let originalEnv: NodeJS.ProcessEnv;

   beforeEach(() => {
      originalEnv = process.env;
      process.env = { ...originalEnv, PORT: '0' };
   });

   afterEach(() => {
      process.env = originalEnv;
      jest.clearAllMocks();
   });

   it('starts the server and cleans up all resources cleanly', async () => {
      const app = createApp();
      const { httpServer, cleanup } = await startServer(app);

      expect(httpServer).toBeInstanceOf(HttpServer);
      expect(httpServer.listening).toBe(true);

      await cleanup();

      expect(httpServer.listening).toBe(false);
   });
});

// ---------------------------------------------------------------------------
// Suite 2 – Socket timer lifecycle (unit-level, fake timers)
// ---------------------------------------------------------------------------

describe('Socket timer cleanup', () => {
   beforeEach(() => {
      jest.useFakeTimers();
   });

   afterEach(async () => {
      // Always close so module-level interval refs are nulled before the next test.
      closeWebSocket();
      jest.useRealTimers();
      jest.clearAllMocks();
   });

   it('registers exactly 2 intervals after initializeSocket', async () => {
      const httpServer = makeBareHttpServer();
      await new Promise<void>(resolve => httpServer.listen(0, resolve));

      await initializeSocket(httpServer);

      // Both intervals (stale-connection + token-expiry) must be registered.
      expect(jest.getTimerCount()).toBe(2);

      await new Promise<void>(resolve => httpServer.close(() => resolve()));
   });

   it('leaves 0 timers after closeWebSocket', async () => {
      const httpServer = makeBareHttpServer();
      await new Promise<void>(resolve => httpServer.listen(0, resolve));

      await initializeSocket(httpServer);
      expect(jest.getTimerCount()).toBe(2);

      closeWebSocket();

      expect(jest.getTimerCount()).toBe(0);

      await new Promise<void>(resolve => httpServer.close(() => resolve()));
   });

   it('re-initializing does not double-register timers (idempotent)', async () => {
      const httpServer = makeBareHttpServer();
      await new Promise<void>(resolve => httpServer.listen(0, resolve));

      await initializeSocket(httpServer);
      expect(jest.getTimerCount()).toBe(2);

      // Second call must replace the existing intervals, not add to them.
      await initializeSocket(httpServer);
      expect(jest.getTimerCount()).toBe(2);

      await new Promise<void>(resolve => httpServer.close(() => resolve()));
   });
});
