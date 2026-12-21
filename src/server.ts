/**
 * Hackathon server (`npm run dev:hackathon`).
 *
 * Chooses the mode and owns the process lifecycle; all HTTP wiring comes from
 * `src/app-factory.ts` via `src/app.ts`.
 */
import dotenv from 'dotenv';
import { createServer } from 'http';
import { Application } from 'express';

dotenv.config();

import { assertPreflightOrExit } from './config/preflight';
import config from './config';
import {
  formatResolvedSorobanConfigForLog,
  resolveSorobanEnvVars,
} from './config/env';
import app from './app';
import logger from './utils/logger';
import { initializeSocket } from './socket';
import memoryHousekeepingService from './services/memory-housekeeping.service';
import {
  createShutdown,
  installShutdownHandlers,
  ServerHandle,
} from './utils/graceful-shutdown';

export async function startServer(application: Application = app): Promise<ServerHandle> {
  assertPreflightOrExit();
  logger.info(
    'Soroban configuration resolved',
    formatResolvedSorobanConfigForLog(resolveSorobanEnvVars(), {
      rpcUrl: config.soroban.rpcUrl,
      network: config.soroban.network,
    }),
  );

  const port = process.env.PORT || 3001;
  const httpServer = createServer(application);

  if (config.app.socketDemoMode) {
    logger.info(
      'Socket demo mode enabled (SOCKET_DEMO_MODE / mock data store): price and round rooms work without Prisma chat',
    );
  }

  await initializeSocket(httpServer);

  // Start lightweight in-memory retention loop to prune expired auth challenges
  // and idempotency keys without running the full production scheduler.
  memoryHousekeepingService.start();

  // Same shared cleanup as the full entrypoint: Socket.IO timers, scheduler /
  // oracle stops, HTTP close, and Prisma disconnect. Services the hackathon
  // server never started treat stop() as a no-op.
  const cleanup = createShutdown(httpServer, {
    beforeCleanup: () => memoryHousekeepingService.stop(),
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, () => {
      console.log(`Server is running on port ${port}`);
      resolve();
    });
  });

  return { httpServer, cleanup };
}

if (require.main === module) {
  startServer()
    .then(({ cleanup }) => {
      installShutdownHandlers(cleanup);
    })
    .catch((error) => {
      logger.error('Failed to start hackathon server', {
        error: error instanceof Error ? error.message : String(error),
      });
      process.exit(1);
    });
}

export default app;
