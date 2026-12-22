#!/usr/bin/env ts-node
/**
 * Deploy-time database migration entrypoint.
 *
 * Applies every committed Prisma migration using `prisma migrate deploy`.
 * Logging goes through the shared Winston logger so migration output has the
 * same structured format as the rest of the service.
 *
 * Usage: npm run db:migrate:script
 */
import { spawnSync } from 'child_process';
import logger from '../utils/logger';

type Spawn = typeof spawnSync;

/**
 * Runs `prisma migrate deploy`.
 *
 * @returns the process exit code: 0 on success, otherwise the child's exit
 *   code (1 when the process could not be started or was terminated).
 */
export function runMigrations(spawn: Spawn = spawnSync): number {
  logger.info('Running database migrations...');

  const result = spawn('npx', ['prisma', 'migrate', 'deploy'], {
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });

  if (result.error) {
    logger.error('Database migration failed', { error: result.error.message });
    return 1;
  }

  if (result.status !== 0) {
    const exitCode = result.status ?? 1;
    logger.error('Database migration failed', { exitCode });
    return exitCode;
  }

  logger.info('Database migrations completed successfully!');
  return 0;
}

if (require.main === module) {
  const exitCode = runMigrations();
  if (exitCode !== 0) {
    process.exit(exitCode);
  }
}
