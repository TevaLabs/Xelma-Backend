/**
 * Prisma seed entrypoint.
 *
 * The seed implementation lives in `src/db/seed.ts` so it can share the
 * application's Winston logger and be unit tested. This file stays as the
 * entrypoint referenced by tooling and scripts that run `prisma/seed.ts`.
 */
import { runSeed } from '../src/db/seed';

void runSeed().then((exitCode) => {
  if (exitCode !== 0) {
    process.exit(exitCode);
  }
});
