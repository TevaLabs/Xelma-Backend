import logger from './logger';

export const SHUTDOWN_TIMEOUT_MS = 10000;

export type ShutdownStepReporter = (step: string) => void;
export type ShutdownCleanup = (reportStep: ShutdownStepReporter) => Promise<void> | void;

export function getShutdownTimeoutMs(): number {
  const raw = Number(process.env.SHUTDOWN_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : SHUTDOWN_TIMEOUT_MS;
}

export interface ShutdownOptions {
  timeoutMs?: number;
  exit?: (code: number) => void;
}

/**
 * Runs cleanup bounded by SHUTDOWN_TIMEOUT_MS, logs the step that hung on
 * timeout, and exits non-zero on timeout or cleanup failure.
 */
export async function shutdown(
  cleanup: ShutdownCleanup,
  options: ShutdownOptions = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? getShutdownTimeoutMs();
  const exit = options.exit ?? ((code: number) => process.exit(code));
  let currentStep = 'cleanup';
  const reportStep: ShutdownStepReporter = (step) => {
    currentStep = step;
  };

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<{ timedOut: true }>((resolve) => {
    // Not unref'd: the watchdog must keep the process alive long enough to exit non-zero.
    timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
  });

  const cleanupOutcome = Promise.resolve()
    .then(() => cleanup(reportStep))
    .then(
      () => ({ timedOut: false as const }),
      (error: unknown) => ({ timedOut: false as const, error }),
    );

  const outcome = await Promise.race([cleanupOutcome, timeout]);
  if (timer) clearTimeout(timer);

  if (outcome.timedOut) {
    logger.error(`Graceful shutdown timed out after ${timeoutMs}ms; hung step: ${currentStep}`, {
      step: currentStep,
      timeoutMs,
    });
    exit(1);
    return;
  }

  if ('error' in outcome && outcome.error) {
    logger.error('Graceful shutdown failed', {
      step: currentStep,
      error: outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
    });
    exit(1);
    return;
  }

  exit(0);
}
