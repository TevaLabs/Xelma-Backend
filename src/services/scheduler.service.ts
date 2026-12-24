import cron, { ScheduledTask } from 'node-cron';
import resolutionService from './resolution.service';
import notificationService from './notification.service';
import retentionService from './retention.service';
import priceOracle from './oracle';
import logger from '../utils/logger';
import { toDecimalString } from '../utils/decimal.util';
import {
   isLockLostError,
   withDistributedLock,
   type LockHandle,
} from '../utils/distributed-lock';
import { prisma } from '../lib/prisma';
import { RoundLifecycleOutcome } from '../types/round.types';
import websocketService from './websocket.service';
import outboxService, {
   OutboxDispatchHandlers,
   getOutboxPollIntervalSeconds,
   collectOutboxBacklogMetrics,
} from './outbox.service';
import deadLetterQueueService, { getDlqResolvedRetentionDays } from './dead-letter-queue.service';
import reconciliationService from './reconciliation.service';
import payoutReconciliationService from './payout-reconciliation.service';
import predictionReconciliationService from './prediction-reconciliation.service';
import {
   schedulerItemsProcessedTotal,
   schedulerRunsTotal,
} from '../metrics/application.metrics';
import {
   applyAutoResolveJitter,
   getAutoResolveJitterMs,
} from './round-scheduler.service';

class SchedulerService {
   private cronTasks: ScheduledTask[] = [];

   /**
    * Notification retention window in days, controlled by NOTIFICATION_RETENTION_DAYS env var.
    * Defaults to 30 days if unset or invalid.
    */
   static getRetentionDays(): number {
      const raw = process.env.NOTIFICATION_RETENTION_DAYS;
      if (!raw) return 30;
      const parsed = parseInt(raw, 10);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 30;
   }

   /**
    * Cleanup cron expression, controlled by NOTIFICATION_CLEANUP_CRON env var.
    * Defaults to daily at 2:00 AM ("0 2 * * *").
    */
   static getCleanupCronExpression(): string {
      return process.env.NOTIFICATION_CLEANUP_CRON || '0 2 * * *';
   }

   /**
    * DLQ resolved-row cleanup cron expression.
    * Defaults to daily at 3:45 AM ("45 3 * * *").
    */
   static getDlqCleanupCronExpression(): string {
      return process.env.DLQ_CLEANUP_CRON || '45 3 * * *';
   }

   /**
    * Start the scheduler
    */
   start(): void {
      const cleanupCron = SchedulerService.getCleanupCronExpression();
      logger.info(
         `Starting notification cleanup scheduler (cron: "${cleanupCron}", retention: ${SchedulerService.getRetentionDays()} days)`
      );
      this.cronTasks.push(
         cron.schedule(cleanupCron, async () => {
            await this.cleanupOldNotifications();
         })
      );

      // Schedule retention policy execution: Run daily at 3 AM (always active)
      logger.info('Starting retention policy scheduler (daily at 3:00 AM)');
      this.cronTasks.push(
         cron.schedule('0 3 * * *', async () => {
            await this.runRetentionPolicies();
         })
      );

      // Outbox poller — runs every OUTBOX_POLL_INTERVAL_SECONDS (default 10s).
      // Dispatches PENDING outbox events written atomically with business
      // transactions (Issue #18). Runs regardless of API_ONLY mode because
      // the outbox must drain even in split-deployment setups.
      const outboxIntervalSeconds = getOutboxPollIntervalSeconds();
      const outboxCron = `*/${outboxIntervalSeconds} * * * * *`;
      logger.info(`Starting outbox poller (interval: ${outboxIntervalSeconds}s)`);
      this.cronTasks.push(
         cron.schedule(outboxCron, async () => {
            await this.pollOutbox();
         })
      );

      // Outbox cleanup — runs daily at 3:30 AM alongside retention jobs.
      logger.info('Starting outbox cleanup scheduler (daily at 3:30 AM)');
      this.cronTasks.push(
         cron.schedule('30 3 * * *', async () => {
            await this.cleanupOutbox();
         })
      );

      // DLQ cleanup — runs daily at 3:45 AM. Deletes RESOLVED rows older than
      // DLQ_RESOLVED_RETENTION_DAYS (default 7) so replayed failures don't accumulate.
      const dlqCleanupCron = SchedulerService.getDlqCleanupCronExpression();
      logger.info(
         `Starting DLQ cleanup scheduler (cron: "${dlqCleanupCron}", retention: ${getDlqResolvedRetentionDays()} days)`
      );
      this.cronTasks.push(
         cron.schedule(dlqCleanupCron, async () => {
            await this.cleanupResolvedDeadLetters();
         })
      );

      // Bet reconciliation — runs every minute to check stranded SUBMITTED bets.
      // Only runs when Soroban is configured (has admin/oracle keys).
      if (process.env.SOROBAN_ADMIN_SECRET && process.env.SOROBAN_ORACLE_SECRET) {
         logger.info('Starting bet reconciliation scheduler (interval: 60s)');
         this.cronTasks.push(
            cron.schedule('* * * * *', async () => {
               await this.reconcileBets();
            })
         );

         // Prediction reconciliation (Issue 2) — sweeps stranded PENDING/SUBMITTED
         // predictions to verify on-chain status and prevent divergence.
         logger.info('Starting prediction reconciliation scheduler (interval: 60s)');
         this.cronTasks.push(
            cron.schedule('* * * * *', async () => {
               await this.reconcilePredictions();
            })
         );
      } else {
         logger.info('Bet & prediction reconciliation scheduler disabled (Soroban keys not configured)');
      }

      // Payout reconciliation (#492) — sweeps stuck pending winnings and
      // flags claims needing manual review. Every 5 minutes by default,
      // overridable via PAYOUT_RECONCILIATION_CRON. Only runs when Soroban is
      // configured, since it reads/submits on-chain claim transactions.
      if (process.env.SOROBAN_ADMIN_SECRET && process.env.SOROBAN_ORACLE_SECRET) {
         const payoutCron = process.env.PAYOUT_RECONCILIATION_CRON || '*/5 * * * *';
         logger.info(`Starting payout reconciliation scheduler (cron: "${payoutCron}")`);
         this.cronTasks.push(
            cron.schedule(payoutCron, async () => {
               await this.reconcilePendingPayouts();
            })
         );
      } else {
         logger.info('Payout reconciliation scheduler disabled (Soroban keys not configured)');
      }

      if (process.env.AUTO_RESOLVE_ENABLED !== 'true') {
         logger.info('Auto-resolution scheduler is disabled');
         return;
      }

      const intervalSeconds = parseInt(
         process.env.AUTO_RESOLVE_INTERVAL_SECONDS || '30',
         10
      );

      // Create cron expression for interval (e.g., every 30 seconds)
      // Note: node-cron supports seconds as the first field
      const cronExpression = `*/${intervalSeconds} * * * * *`;

      logger.info(
         `Starting auto-resolution scheduler (interval: ${intervalSeconds}s, jitter: ${getAutoResolveJitterMs()}ms max)`
      );

      this.cronTasks.push(
         cron.schedule(cronExpression, async () => {
            // Spread lock attempts from every replica across the interval
            // (Issue #978). The jitter happens before acquiring the lock and
            // before any DB/oracle work, so a staggered tick costs only a
            // short timer rather than a failed leader-election round.
            await applyAutoResolveJitter();
            await this.autoResolveRounds();
         })
      );
   }

   /**
    * Stop all scheduled tasks
    */
   stop(): void {
      for (const task of this.cronTasks) {
         task.stop();
      }
      this.cronTasks = [];
      logger.info('Scheduler service stopped');
   }

   /**
    * Check for and resolve expired rounds
    * Protected by distributed lock to prevent duplicate resolution across instances
    */
   async autoResolveRounds(): Promise<void> {
      // Single-leader: the heartbeat holds the 30 s lock for the whole batch,
      // however many rounds it contains; maxHoldSeconds caps a stuck run.
      await withDistributedLock(
         'auto-resolve-rounds',
         lock => this.autoResolveRoundsInternal(lock),
         { ttlSeconds: 30, maxHoldSeconds: 600 }
      );
   }

   /**
    * Internal implementation of auto-resolve
    * Wrapped by autoResolveRounds with distributed lock
    */
   private async autoResolveRoundsInternal(lock: LockHandle): Promise<void> {
      try {
         const now = new Date();

         // Find rounds that have ended but are still active or locked (not resolved)
         // Only resolve rounds that ended at least 15 seconds ago to ensure price stability
         const bufferTime = new Date(now.getTime() - 15000);

         const expiredRounds = await prisma.round.findMany({
            where: {
               status: {
                  in: ['ACTIVE', 'LOCKED'],
               },
               endTime: {
                  lte: bufferTime,
               },
            },
         });

         if (expiredRounds.length === 0) {
            schedulerRunsTotal.inc({
               job: 'auto_resolve_rounds',
               outcome: 'no_op',
            });
            return;
         }

         logger.info(`Found ${expiredRounds.length} expired rounds to resolve`);

         // Get current price
         const currentPrice = priceOracle.getPrice();

         if (!currentPrice || currentPrice.lte(0)) {
            logger.warn(
               'Cannot auto-resolve rounds: Invalid price from oracle'
            );
            schedulerRunsTotal.inc({
               job: 'auto_resolve_rounds',
               outcome: 'skipped',
            });
            return;
         }

         if (priceOracle.isStale()) {
            logger.warn(
               'Cannot auto-resolve rounds: Oracle price data is stale'
            );
            schedulerRunsTotal.inc({
               job: 'auto_resolve_rounds',
               outcome: 'skipped',
            });
            return;
         }

         // Resolve each round
         for (const round of expiredRounds) {
            // Fail closed between rounds — a lost lock means another instance
            // may already be resolving the rest of this batch.
            lock.assertHeld();

            try {
               const result = await resolutionService.resolveRound(
                  round.id,
                  currentPrice.toString()
               );

               if (!result) {
                  logger.warn(
                     `Auto-resolution skipped for round ${round.id}: empty result`
                  );
                  schedulerItemsProcessedTotal.inc({
                     job: 'auto_resolve_rounds',
                     outcome: 'skipped',
                  });
                  continue;
               }

               if (result.outcome === RoundLifecycleOutcome.UPDATED) {
                  logger.info(
                     `Auto-resolved round ${round.id} with price ${currentPrice.toString()}`
                  );
                  schedulerItemsProcessedTotal.inc({
                     job: 'auto_resolve_rounds',
                     outcome: 'success',
                  });
               } else if (
                  result.outcome === RoundLifecycleOutcome.ALREADY_RESOLVED
               ) {
                  logger.info(`Round ${round.id} was already resolved`);
                  schedulerItemsProcessedTotal.inc({
                     job: 'auto_resolve_rounds',
                     outcome: 'no_op',
                  });
               }
            } catch (error) {
               if (isLockLostError(error)) {
                  throw error;
               }

               logger.error(`Failed to auto-resolve round ${round.id}:`, error);
               schedulerItemsProcessedTotal.inc({
                  job: 'auto_resolve_rounds',
                  outcome: 'failure',
               });
            }
         }
         schedulerRunsTotal.inc({
            job: 'auto_resolve_rounds',
            outcome: 'success',
         });
      } catch (error) {
         if (isLockLostError(error)) {
            logger.warn(
               'Aborted auto-resolution batch: distributed lock lost',
               { reason: error.reason }
            );
            schedulerRunsTotal.inc({
               job: 'auto_resolve_rounds',
               outcome: 'aborted',
            });
            return;
         }

         logger.error('Error in auto-resolution scheduler:', error);
         schedulerRunsTotal.inc({
            job: 'auto_resolve_rounds',
            outcome: 'failure',
         });
      }
   }

   /**
    * Cleanup old notifications older than NOTIFICATION_RETENTION_DAYS (default 30).
    * Protected by distributed lock to prevent duplicate cleanup across instances
    * @visibleForTesting
    */
   async cleanupOldNotifications(): Promise<void> {
      await withDistributedLock(
         'cleanup-old-notifications',
         lock => this.cleanupOldNotificationsInternal(lock),
         { ttlSeconds: 60, maxHoldSeconds: 900 }
      );
   }

   /**
    * Internal implementation of notification cleanup
    * Wrapped by cleanupOldNotifications with distributed lock
    */
   private async cleanupOldNotificationsInternal(
      lock: LockHandle
   ): Promise<void> {
      const retentionDays = SchedulerService.getRetentionDays();
      logger.info(
         `Notification cleanup started (retention: ${retentionDays} days)`
      );
      try {
         lock.assertHeld();

         const deletedCount =
            await notificationService.cleanupOldNotifications(retentionDays);
         logger.info(
            `Notification cleanup completed: deleted ${deletedCount} notification(s) older than ${retentionDays} day(s)`
         );
         schedulerItemsProcessedTotal.inc(
            { job: 'notification_cleanup', outcome: 'success' },
            deletedCount
         );
         schedulerRunsTotal.inc({
            job: 'notification_cleanup',
            outcome: 'success',
         });
      } catch (error) {
         if (isLockLostError(error)) {
            logger.warn('Aborted notification cleanup: distributed lock lost', {
               reason: error.reason,
            });
            schedulerRunsTotal.inc({
               job: 'notification_cleanup',
               outcome: 'aborted',
            });
            return;
         }

         logger.error('Error in notification cleanup scheduler:', error);
         schedulerRunsTotal.inc({
            job: 'notification_cleanup',
            outcome: 'failure',
         });
      }
   }

   /**
    * Run retention policies for challenges and chat messages
    * Protected by distributed lock to prevent duplicate cleanup across instances
    * @visibleForTesting
    */
   async runRetentionPolicies(): Promise<void> {
      // TTL trimmed from 120 s to 60 s: with the heartbeat, the TTL only sets
      // how long a crashed leader blocks the next nightly run, and a long
      // multi-table sweep no longer needs to fit inside it.
      await withDistributedLock(
         'run-retention-policies',
         lock => this.runRetentionPoliciesInternal(lock),
         { ttlSeconds: 60, maxHoldSeconds: 1800 }
      );
   }

   /**
    * Internal implementation of retention policies
    * Wrapped by runRetentionPolicies with distributed lock
    */
   private async runRetentionPoliciesInternal(lock: LockHandle): Promise<void> {
      try {
         logger.info('Starting scheduled retention policy execution');
         lock.assertHeld();
         const results = await retentionService.runAllPolicies();

         // Log summary
         const summary = results
            .map(r => `${r.entity}: ${r.deletedCount} records deleted`)
            .join(', ');

         logger.info(`Retention policy execution completed: ${summary}`);
         for (const result of results) {
            schedulerItemsProcessedTotal.inc(
               { job: 'retention_policies', outcome: 'success' },
               result.deletedCount
            );
         }
         schedulerRunsTotal.inc({
            job: 'retention_policies',
            outcome: 'success',
         });
      } catch (error) {
         if (isLockLostError(error)) {
            logger.warn('Aborted retention policies: distributed lock lost', {
               reason: error.reason,
            });
            schedulerRunsTotal.inc({
               job: 'retention_policies',
               outcome: 'aborted',
            });
            return;
         }

         logger.error('Error in retention policy scheduler:', error);
         schedulerRunsTotal.inc({
            job: 'retention_policies',
            outcome: 'failure',
         });
      }
   }

/**
     * Build the dispatch handlers used by the outbox poller.
     * Kept here (not in outbox.service) to avoid a circular import:
     * outbox.service → notification.service → (no cycle)
     * outbox.service → websocket.service → (no cycle)
     * scheduler.service already imports both, so wiring happens here.
     */
    private buildOutboxHandlers(): OutboxDispatchHandlers {
       return {
          notificationCreate: async (payload) => {
             return notificationService.createNotificationForRetry(payload);
          },
          websocketEmit: ({ eventName, room, data }) => {
             websocketService.replayEmit(eventName, { room, data });
          },
betAccepted: async (payload) => {
             websocketService.emitBetAccepted({
               roundId: payload.roundId ?? undefined,
               address: '', // Will be filled from user lookup if needed
               amount: toDecimalString(payload.amount) ?? String(payload.amount),
               side: payload.side,
               mode: payload.mode,
               state: payload.state,
               txHash: payload.txHash,
             });
           },
          betConfirmed: async (payload) => {
             websocketService.replayEmit('bet:confirmed', {
               room: 'round',
               data: { betId: payload.betId, txHash: payload.txHash, mode: payload.mode },
             });
             if (payload.roundId) {
               websocketService.replayEmit('bet:confirmed', {
                 room: `round:${payload.roundId}`,
                 data: { betId: payload.betId, txHash: payload.txHash, mode: payload.mode },
               });
             }
          },
          betResolved: async (payload) => {
             websocketService.replayEmit('bet:resolved', {
               room: `user:${payload.userId}`,
               data: { betId: payload.betId, roundId: payload.roundId, won: payload.won, payout: payload.payout },
             });
          },
          betFailed: async (payload) => {
             websocketService.replayEmit('bet:failed', {
               room: `user:${payload.userId}`,
               data: { betId: payload.betId, failureReason: payload.failureReason },
             });
          },
       };
    }

   /**
    * Poll the outbox for PENDING events and dispatch them.
    * Protected by a distributed lock so only one instance runs per interval.
    * @visibleForTesting
    */
   async pollOutbox(): Promise<void> {
      await withDistributedLock(
         'outbox-poll',
         lock => this.pollOutboxInternal(lock),
         {
            ttlSeconds: getOutboxPollIntervalSeconds() + 5,
            maxHoldSeconds: 300,
         }
      );
   }

   private async pollOutboxInternal(lock: LockHandle): Promise<void> {
      try {
         lock.assertHeld();
         const result = await outboxService.processOutbox(this.buildOutboxHandlers());
         if (result.processed > 0 || result.failed > 0 || result.reclaimed > 0) {
            logger.info('Outbox poll completed', result);
         }
      } catch (error) {
         if (isLockLostError(error)) {
            logger.warn('Aborted outbox poll: distributed lock lost', {
               reason: error.reason,
            });
            return;
         }
         logger.error('Error in outbox poller:', error);
      }

      // Refresh outbox backlog gauges after each poll (Issue #1139) so
      // /metrics exposes PENDING/PROCESSING counts and the oldest row age.
      try {
         await collectOutboxBacklogMetrics();
      } catch (error) {
         logger.warn('Failed to collect outbox backlog metrics', {
            error: error instanceof Error ? error.message : String(error),
         });
      }
   }

   /**
    * Delete old PROCESSED and FAILED outbox rows.
    * @visibleForTesting
    */
   async cleanupOutbox(): Promise<void> {
      await withDistributedLock(
         'outbox-cleanup',
         lock => this.cleanupOutboxInternal(lock),
         { ttlSeconds: 60, maxHoldSeconds: 900 }
      );
   }

private async cleanupOutboxInternal(lock: LockHandle): Promise<void> {
       try {
          lock.assertHeld();
          const count = await outboxService.cleanupProcessed();
          if (count > 0) {
             logger.info(`Outbox cleanup: removed ${count} overdue event(s)`);
          }
       } catch (error) {
          if (isLockLostError(error)) {
             logger.warn('Aborted outbox cleanup: distributed lock lost', {
                reason: error.reason,
             });
             return;
          }
          logger.error('Error in outbox cleanup scheduler:', error);
       }
    }

    /**
     * Delete old RESOLVED dead-letter rows.
     * @visibleForTesting
     */
    async cleanupResolvedDeadLetters(): Promise<void> {
       await withDistributedLock(
          'dlq-resolved-cleanup',
          lock => this.cleanupResolvedDeadLettersInternal(lock),
          { ttlSeconds: 60, maxHoldSeconds: 900 }
       );
    }

    private async cleanupResolvedDeadLettersInternal(lock: LockHandle): Promise<void> {
       const retentionDays = getDlqResolvedRetentionDays();
       try {
          lock.assertHeld();
          const count = await deadLetterQueueService.cleanupResolved(retentionDays);
          if (count > 0) {
             logger.info(`DLQ cleanup: removed ${count} resolved row(s)`);
          }
          schedulerItemsProcessedTotal.inc(
             { job: 'dlq_cleanup', outcome: 'success' },
             count
          );
          schedulerRunsTotal.inc({ job: 'dlq_cleanup', outcome: 'success' });
       } catch (error) {
          if (isLockLostError(error)) {
             logger.warn('Aborted DLQ cleanup: distributed lock lost', {
                reason: error.reason,
             });
             schedulerRunsTotal.inc({ job: 'dlq_cleanup', outcome: 'aborted' });
             return;
          }
          logger.error('Error in DLQ cleanup scheduler:', error);
          schedulerRunsTotal.inc({ job: 'dlq_cleanup', outcome: 'failure' });
       }
    }

    /**
     * Reconcile stranded SUBMITTED bets by checking their on-chain status.
     * Protected by a distributed lock so only one instance runs per interval.
     * @visibleForTesting
     */
    async reconcileBets(): Promise<void> {
       await withDistributedLock(
          'reconcile-bets',
          lock => this.reconcileBetsInternal(lock),
          { ttlSeconds: 70, maxHoldSeconds: 600 }
       );
    }

    private async reconcileBetsInternal(lock: LockHandle): Promise<void> {
       try {
          lock.assertHeld();
          const result = await reconciliationService.reconcileSubmittedBets();
          if (result.checked > 0) {
             logger.info('Bet reconciliation completed', result);
             // Increment once per checked bet
             for (let i = 0; i < result.checked; i++) {
                schedulerItemsProcessedTotal.inc({
                   job: 'bet_reconciliation',
                   outcome: 'success',
                });
             }
          }
          schedulerRunsTotal.inc({
             job: 'bet_reconciliation',
             outcome: result.errors > 0 ? 'failure' : 'success',
          });
       } catch (error) {
          if (isLockLostError(error)) {
             logger.warn('Aborted bet reconciliation: distributed lock lost', {
                reason: error.reason,
             });
             schedulerRunsTotal.inc({
                job: 'bet_reconciliation',
                outcome: 'aborted',
             });
             return;
          }

          logger.error('Error in bet reconciliation scheduler:', error);
          schedulerRunsTotal.inc({
             job: 'bet_reconciliation',
             outcome: 'failure',
          });
       }
    }

    /**
     * Reconcile stranded PENDING/SUBMITTED predictions (Issue 2).
     * Protected by a distributed lock so only one instance runs per interval.
     * @visibleForTesting
     */
    async reconcilePredictions(): Promise<void> {
       await withDistributedLock(
          'reconcile-predictions',
          lock => this.reconcilePredictionsInternal(lock),
          { ttlSeconds: 70, maxHoldSeconds: 600 }
       );
    }

    private async reconcilePredictionsInternal(lock: LockHandle): Promise<void> {
       try {
          lock.assertHeld();
          const result = await predictionReconciliationService.reconcilePredictions();
          if (result.checked > 0) {
             logger.info('Prediction reconciliation completed', result);
             for (let i = 0; i < result.checked; i++) {
                schedulerItemsProcessedTotal.inc({
                   job: 'prediction_reconciliation',
                   outcome: 'success',
                });
             }
          }
          schedulerRunsTotal.inc({
             job: 'prediction_reconciliation',
             outcome: result.errors > 0 ? 'failure' : 'success',
          });
       } catch (error) {
          if (isLockLostError(error)) {
             logger.warn('Aborted prediction reconciliation: distributed lock lost', {
                reason: error.reason,
             });
             schedulerRunsTotal.inc({
                job: 'prediction_reconciliation',
                outcome: 'aborted',
             });
             return;
          }

          logger.error('Error in prediction reconciliation scheduler:', error);
          schedulerRunsTotal.inc({
             job: 'prediction_reconciliation',
             outcome: 'failure',
          });
       }
    }

    /**
     * Sweep stuck pending winnings and reconcile claim rows (Issue #492).
     * Protected by a distributed lock so only one instance runs per interval.
     * @visibleForTesting
     */
    async reconcilePendingPayouts(): Promise<void> {
       await withDistributedLock(
          'payout-reconciliation',
          lock => this.reconcilePendingPayoutsInternal(lock),
          { ttlSeconds: 120, maxHoldSeconds: 900 }
       );
    }

    private async reconcilePendingPayoutsInternal(lock: LockHandle): Promise<void> {
       try {
          lock.assertHeld();
          const result = await payoutReconciliationService.run();
          if (result.checked > 0 || result.swept > 0) {
             logger.info('Payout reconciliation completed', result);
          }
          schedulerItemsProcessedTotal.inc(
             { job: 'payout_reconciliation', outcome: 'success' },
             result.checked
          );
          schedulerRunsTotal.inc({
             job: 'payout_reconciliation',
             outcome:
                result.flagged > 0
                   ? 'flagged'
                   : result.errors > 0
                     ? 'failure'
                     : 'success',
          });
       } catch (error) {
          if (isLockLostError(error)) {
             logger.warn('Aborted payout reconciliation: distributed lock lost', {
                reason: error.reason,
             });
             schedulerRunsTotal.inc({
                job: 'payout_reconciliation',
                outcome: 'aborted',
             });
             return;
          }

          logger.error('Error in payout reconciliation scheduler:', error);
          schedulerRunsTotal.inc({
             job: 'payout_reconciliation',
             outcome: 'failure',
          });
       }
    }
}

export default new SchedulerService();
