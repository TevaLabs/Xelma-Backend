/**
 * Shared graceful-shutdown plumbing for both entrypoints (`src/index.ts` and
 * `src/server.ts`).
 *
 * The full backend and the hackathon server start different background work,
 * but closing down must release the same process-level resources: Socket.IO
 * timers/clients, the background schedulers, the HTTP listener, and Prisma.
 * Keeping that sequence in one place stops the two entrypoints from drifting
 * apart and leaking handles on SIGINT/SIGTERM.
 */
import { Server as HttpServer } from 'http';
import { closeWebSocket } from '../socket';
import schedulerService from '../services/scheduler.service';
import roundSchedulerService from '../services/round-scheduler.service';
import oracleService from '../services/oracle.service';
import priceOracle from '../services/oracle';
import { prisma } from '../lib/prisma';
import logger from './logger';

export interface ServerHandle {
  httpServer: HttpServer;
  cleanup: () => Promise<void>;
}

export interface ShutdownOptions {
  /**
   * Entrypoint-specific cleanup that must run before the shared shutdown
   * sequence (e.g. clearing the full backend's price broadcast interval or
   * stopping the hackathon memory-housekeeping loop).
   */
  beforeCleanup?: () => void;
  /**
   * Stop the full-backend background workers (price oracle polling, round
   * scheduler, oracle settlement loop). The hackathon entrypoint never starts
   * them, but calling `stop()` is a safe no-op, so both entrypoints run the
   * same sequence. Default: true.
   */
  stopBackgroundServices?: boolean;
}

/**
 * Builds an idempotent cleanup function for an HTTP server.
 *
 * Calling the returned function more than once (for example when both SIGINT
 * and SIGTERM arrive during shutdown) reuses the same in-flight promise.
 */
export function createShutdown(
  httpServer: HttpServer,
  options: ShutdownOptions = {},
): () => Promise<void> {
  let pending: Promise<void> | null = null;

  const runShutdown = async (): Promise<void> => {
    try {
      options.beforeCleanup?.();

      // Clears Socket.IO's stale-connection and token-expiry intervals and
      // force-disconnects clients so the HTTP server can close.
      closeWebSocket();

      if (options.stopBackgroundServices !== false) {
        priceOracle.stopPolling();
        roundSchedulerService.stop();
        oracleService.stop();
      }
      schedulerService.stop();

      // Ensure we don't hang on HTTP keep-alive connections.
      httpServer.closeAllConnections();
      if (httpServer.listening) {
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      }
    } finally {
      await prisma.$disconnect();
    }
  };

  return () => {
    if (!pending) {
      pending = runShutdown();
    }
    return pending;
  };
}

/** Minimal emitter surface needed to install signal handlers (process or test doubles). */
export interface SignalTarget {
  on(signal: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void): unknown;
  off(signal: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void): unknown;
}

export interface ShutdownSignalOptions {
  /** Signals that trigger graceful shutdown. Default: SIGINT and SIGTERM. */
  signals?: NodeJS.Signals[];
  /** Where to register listeners. Default: `process`. */
  signalSource?: SignalTarget;
  /** Called once cleanup settles. Default: `process.exit`. */
  exit?: (code: number) => void;
}

/**
 * Registers SIGINT/SIGTERM handlers that run `cleanup` and then exit.
 * Returns an uninstall function (used by tests and embedders).
 */
export function installShutdownHandlers(
  cleanup: () => Promise<void>,
  options: ShutdownSignalOptions = {},
): () => void {
  const signals = options.signals ?? ['SIGINT', 'SIGTERM'];
  const signalSource = options.signalSource ?? process;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  let shuttingDown = false;

  const handleSignal = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down gracefully...`);
    cleanup()
      .then(() => {
        console.log('Shutdown complete');
        exit(0);
      })
      .catch((error: unknown) => {
        logger.error('Graceful shutdown failed', {
          error: error instanceof Error ? error.message : String(error),
        });
        exit(1);
      });
  };

  for (const signal of signals) {
    signalSource.on(signal, handleSignal);
  }

  return () => {
    for (const signal of signals) {
      signalSource.off(signal, handleSignal);
    }
  };
}
