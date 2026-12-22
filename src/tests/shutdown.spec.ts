import {
   createApp,
   startServer,
   isApiOnlyMode,
   shutdown,
   getShutdownTimeoutMs,
   SHUTDOWN_TIMEOUT_MS,
} from '../index';
import { createServer, Server as HttpServer } from 'http';
import { closeWebSocket } from '../socket';
import logger from '../utils/logger';

// Mock dependencies that would otherwise attempt real connections or polling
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

describe('Graceful Shutdown', () => {
   let originalEnv: NodeJS.ProcessEnv;

   beforeEach(() => {
      originalEnv = process.env;
      process.env = { ...originalEnv, PORT: '0' }; // Use random port for tests
   });

   afterEach(() => {
      process.env = originalEnv;
      jest.clearAllMocks();
   });

   it('should start the server and clean up all resources cleanly', async () => {
      const app = createApp();
      const { httpServer, cleanup } = await startServer(app);

      expect(httpServer).toBeInstanceOf(HttpServer);
      expect(httpServer.listening).toBe(true);

      // Perform cleanup
      await cleanup();

      // Ensure the HTTP server is closed
      expect(httpServer.listening).toBe(false);

      // We should check that no open handles remain, but Jest handles that
      // via --detectOpenHandles if needed. This test exiting cleanly 
      // is the primary validation that our intervals are cleared.
   });

   it('exits non-zero and logs the hung step when cleanup never resolves', async () => {
      const exit = jest.fn();
      const startedAt = Date.now();

      await shutdown(
         (reportStep) => {
            reportStep('prisma.$disconnect');
            return new Promise<void>(() => {});
         },
         { timeoutMs: 20, exit },
      );

      expect(Date.now() - startedAt).toBeLessThan(1000);
      expect(exit).toHaveBeenCalledWith(1);
      expect(logger.error).toHaveBeenCalledWith(
         expect.stringContaining('prisma.$disconnect'),
         expect.objectContaining({ step: 'prisma.$disconnect', timeoutMs: 20 }),
      );
   });

   it('exits zero when cleanup finishes within the timeout', async () => {
      const exit = jest.fn();
      const cleanup = jest.fn().mockResolvedValue(undefined);

      await shutdown(cleanup, { timeoutMs: 100, exit });

      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledWith(0);
      expect(logger.error).not.toHaveBeenCalled();
   });

   it('exits non-zero when cleanup rejects', async () => {
      const exit = jest.fn();

      await shutdown(async () => {
         throw new Error('disconnect failed');
      }, { timeoutMs: 100, exit });

      expect(exit).toHaveBeenCalledWith(1);
      expect(logger.error).toHaveBeenCalledWith(
         'Graceful shutdown failed',
         expect.objectContaining({ error: 'disconnect failed' }),
      );
   });

   it('defaults SHUTDOWN_TIMEOUT_MS to 10000 and honors the env override', () => {
      const original = process.env.SHUTDOWN_TIMEOUT_MS;
      try {
         delete process.env.SHUTDOWN_TIMEOUT_MS;
         expect(SHUTDOWN_TIMEOUT_MS).toBe(10000);
         expect(getShutdownTimeoutMs()).toBe(10000);

         process.env.SHUTDOWN_TIMEOUT_MS = '250';
         expect(getShutdownTimeoutMs()).toBe(250);

         process.env.SHUTDOWN_TIMEOUT_MS = 'not-a-number';
         expect(getShutdownTimeoutMs()).toBe(10000);
      } finally {
         if (original === undefined) delete process.env.SHUTDOWN_TIMEOUT_MS;
         else process.env.SHUTDOWN_TIMEOUT_MS = original;
      }
   });
});
