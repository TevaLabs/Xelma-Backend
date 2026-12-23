/**
 * Hackathon server (`npm run dev:hackathon`).
 *
 * Chooses the mode and owns the process lifecycle; all HTTP wiring comes from
 * `src/app-factory.ts` via `src/app.ts`.
 */
import dotenv from 'dotenv';
import { createServer } from 'http';

dotenv.config();

import { assertPreflightOrExit } from './config/preflight';
import config from './config';
import {
  formatResolvedSorobanConfigForLog,
  resolveSorobanEnvVars,
} from './config/env';
import app from './app';
import logger from './utils/logger';
import { initWebSocket, closeWebSocket } from './socket';
import memoryHousekeepingService from './services/memory-housekeeping.service';
import { shutdown } from './utils/shutdown';

assertPreflightOrExit();
logger.info(
  'Soroban configuration resolved',
  formatResolvedSorobanConfigForLog(resolveSorobanEnvVars(), {
    rpcUrl: config.soroban.rpcUrl,
    network: config.soroban.network,
  }),
);

const PORT = process.env.PORT || 3001;
const httpServer = createServer(app);

if (config.app.socketDemoMode) {
  logger.info(
    'Socket demo mode enabled (SOCKET_DEMO_MODE / mock data store): price and round rooms work without Prisma chat',
  );
}

initWebSocket(httpServer).catch(error => {
  logger.error('WebSocket initialization failed', { error: (error as Error).message });
  process.exit(1);
});

// Start lightweight in-memory retention loop to prune expired auth challenges
// and idempotency keys without running the full production scheduler.
memoryHousekeepingService.start();

httpServer.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});

const shutdownServer = () => {
  console.log('Shutting down gracefully...');
  void shutdown(async (reportStep) => {
    reportStep('memoryHousekeepingService.stop');
    memoryHousekeepingService.stop();
    reportStep('closeWebSocket');
    closeWebSocket();
    reportStep('httpServer.close');
    // Ensure we don't hang on HTTP keep-alive connections
    httpServer.closeAllConnections();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    console.log('Shutdown complete');
  });
};

process.once('SIGINT', shutdownServer);
process.once('SIGTERM', shutdownServer);
