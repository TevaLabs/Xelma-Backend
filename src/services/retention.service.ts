import { prisma } from "../lib/prisma";
import logger from "../utils/logger";
import { cleanupExpiredIdempotencyKeys } from "../utils/idempotency.util";
import {
  retentionRowsDeletedTotal,
  retentionRunFailuresTotal,
} from "../metrics/application.metrics";

export const RETENTION_TABLES = {
  authChallenges: "auth_challenges",
  chatMessages: "chat_messages",
  auditLogs: "audit_logs",
  idempotencyKeys: "idempotency_keys",
  multiplayerSessions: "multiplayer_sessions",
} as const;

export type RetentionTable =
  (typeof RETENTION_TABLES)[keyof typeof RETENTION_TABLES];

interface RetentionPolicy {
  enabled: boolean;
  ttlDays: number;
  batchSize: number;
}

interface RetentionConfig {
  authChallenges: RetentionPolicy;
  chatMessages: RetentionPolicy;
  auditLogs: RetentionPolicy;
  multiplayerSessions: RetentionPolicy;
}

interface RetentionResult {
  entity: string;
  deletedCount: number;
  cutoffDate: Date;
  executionTime: number;
}

class RetentionService {
  private config: RetentionConfig;

  constructor() {
    // Load configuration from environment variables with defaults
    this.config = {
      authChallenges: {
        enabled: process.env.RETENTION_AUTH_CHALLENGES_ENABLED !== "false",
        ttlDays: parseInt(process.env.RETENTION_AUTH_CHALLENGES_TTL_DAYS || "7", 10),
        batchSize: parseInt(process.env.RETENTION_BATCH_SIZE || "1000", 10),
      },
      chatMessages: {
        enabled: process.env.RETENTION_CHAT_MESSAGES_ENABLED !== "false",
        ttlDays: parseInt(process.env.RETENTION_CHAT_MESSAGES_TTL_DAYS || "90", 10),
        batchSize: parseInt(process.env.RETENTION_BATCH_SIZE || "1000", 10),
      },
      auditLogs: {
        enabled: process.env.RETENTION_AUDIT_LOGS_ENABLED !== "false",
        ttlDays: parseInt(process.env.RETENTION_AUDIT_LOGS_TTL_DAYS || "90", 10),
        batchSize: parseInt(process.env.RETENTION_BATCH_SIZE || "1000", 10),
      },
      multiplayerSessions: {
        enabled: process.env.RETENTION_MULTIPLAYER_SESSIONS_ENABLED !== "false",
        ttlDays: parseInt(
          process.env.RETENTION_MULTIPLAYER_SESSIONS_TTL_DAYS || "30",
          10,
        ),
        batchSize: parseInt(process.env.RETENTION_BATCH_SIZE || "1000", 10),
      },
    };
  }

  /**
   * Get current retention configuration
   */
  getConfig(): RetentionConfig {
    return { ...this.config };
  }

  /**
   * Clean up expired auth challenges
   */
  async cleanupAuthChallenges(): Promise<RetentionResult> {
    const startTime = Date.now();
    const policy = this.config.authChallenges;

    if (!policy.enabled) {
      logger.info("Auth challenges retention policy is disabled");
      return {
        entity: "authChallenges",
        deletedCount: 0,
        cutoffDate: new Date(),
        executionTime: 0,
      };
    }

    try {
      const cutoffDate = new Date();
      cutoffDate.setDate(cutoffDate.getDate() - policy.ttlDays);

      logger.info(
        `Starting auth challenges cleanup (TTL: ${policy.ttlDays} days, cutoff: ${cutoffDate.toISOString()})`,
      );

      // Delete expired challenges (both by expiresAt and by createdAt for safety)
      const result = await prisma.authChallenge.deleteMany({
        where: {
          OR: [
            {
              expiresAt: {
                lt: new Date(), // Already expired by design
              },
            },
            {
              createdAt: {
                lt: cutoffDate, // Older than retention period
              },
            },
          ],
        },
      });

      const executionTime = Date.now() - startTime;
      retentionRowsDeletedTotal.inc(
        { table: RETENTION_TABLES.authChallenges },
        Math.max(0, result.count),
      );

      logger.info(
        `Auth challenges cleanup completed: Deleted ${result.count} records in ${executionTime}ms`,
      );

      return {
        entity: "authChallenges",
        deletedCount: result.count,
        cutoffDate,
        executionTime,
      };
    } catch (error) {
      retentionRunFailuresTotal.inc({ table: RETENTION_TABLES.authChallenges });
      logger.error("Failed to cleanup auth challenges:", error);
      throw error;
    }
  }

  /**
   * Clean up old chat messages
   */
  async cleanupChatMessages(): Promise<RetentionResult> {
    const startTime = Date.now();
    const policy = this.config.chatMessages;

    if (!policy.enabled) {
      logger.info("Chat messages retention policy is disabled");
      return {
        entity: "chatMessages",
        deletedCount: 0,
        cutoffDate: new Date(),
        executionTime: 0,
      };
    }

    try {
      const cutoffDate = new Date();
      cutoffDate.setDate(cutoffDate.getDate() - policy.ttlDays);

      logger.info(
        `Starting chat messages cleanup (TTL: ${policy.ttlDays} days, cutoff: ${cutoffDate.toISOString()})`,
      );

      const result = await prisma.message.deleteMany({
        where: {
          createdAt: {
            lt: cutoffDate,
          },
        },
      });

      const executionTime = Date.now() - startTime;
      retentionRowsDeletedTotal.inc(
        { table: RETENTION_TABLES.chatMessages },
        Math.max(0, result.count),
      );

      logger.info(
        `Chat messages cleanup completed: Deleted ${result.count} records in ${executionTime}ms`,
      );

      return {
        entity: "chatMessages",
        deletedCount: result.count,
        cutoffDate,
        executionTime,
      };
    } catch (error) {
      retentionRunFailuresTotal.inc({ table: RETENTION_TABLES.chatMessages });
      logger.error("Failed to cleanup chat messages:", error);
      throw error;
    }
  }

  /**
   * Clean up old audit logs
   */
  async cleanupAuditLogs(): Promise<RetentionResult> {
    const startTime = Date.now();
    const policy = this.config.auditLogs;

    if (!policy.enabled) {
      logger.info("Audit logs retention policy is disabled");
      return {
        entity: "auditLogs",
        deletedCount: 0,
        cutoffDate: new Date(),
        executionTime: 0,
      };
    }

    try {
      const cutoffDate = new Date();
      cutoffDate.setDate(cutoffDate.getDate() - policy.ttlDays);

      logger.info(
        `Starting audit logs cleanup (TTL: ${policy.ttlDays} days, cutoff: ${cutoffDate.toISOString()})`,
      );

      const result = await prisma.auditLog.deleteMany({
        where: {
          timestamp: {
            lt: cutoffDate,
          },
        },
      });

      const executionTime = Date.now() - startTime;
      retentionRowsDeletedTotal.inc(
        { table: RETENTION_TABLES.auditLogs },
        Math.max(0, result.count),
      );

      logger.info(
        `Audit logs cleanup completed: Deleted ${result.count} records in ${executionTime}ms`,
      );

      return {
        entity: "auditLogs",
        deletedCount: result.count,
        cutoffDate,
        executionTime,
      };
    } catch (error) {
      retentionRunFailuresTotal.inc({ table: RETENTION_TABLES.auditLogs });
      logger.error("Failed to cleanup audit logs:", error);
      throw error;
    }
  }

  /**
   * Clean up stale disconnected multiplayer sessions.
   * Active sessions (disconnectedAt === null) are never deleted.
   */
  async cleanupMultiplayerSessions(): Promise<RetentionResult> {
    const startTime = Date.now();
    const policy = this.config.multiplayerSessions;

    if (!policy.enabled) {
      logger.info("Multiplayer sessions retention policy is disabled");
      return {
        entity: "multiplayerSessions",
        deletedCount: 0,
        cutoffDate: new Date(),
        executionTime: 0,
      };
    }

    try {
      const cutoffDate = new Date();
      cutoffDate.setDate(cutoffDate.getDate() - policy.ttlDays);

      logger.info(
        `Starting multiplayer sessions cleanup (TTL: ${policy.ttlDays} days, cutoff: ${cutoffDate.toISOString()})`,
      );

      const result = await prisma.multiplayerSession.deleteMany({
        where: {
          disconnectedAt: {
            not: null,
            lt: cutoffDate,
          },
        },
      });

      const executionTime = Date.now() - startTime;
      retentionRowsDeletedTotal.inc(
        { table: RETENTION_TABLES.multiplayerSessions },
        Math.max(0, result.count),
      );

      logger.info(
        `Multiplayer sessions cleanup completed: Deleted ${result.count} records in ${executionTime}ms`,
      );

      return {
        entity: "multiplayerSessions",
        deletedCount: result.count,
        cutoffDate,
        executionTime,
      };
    } catch (error) {
      retentionRunFailuresTotal.inc({
        table: RETENTION_TABLES.multiplayerSessions,
      });
      logger.error("Failed to cleanup multiplayer sessions:", error);
      throw error;
    }
  }

  /**
   * Clean up expired idempotency keys
   */
  async cleanupIdempotencyKeys(): Promise<RetentionResult> {
    const startTime = Date.now();
    const cutoffDate = new Date();

    try {
      const deletedCount = await cleanupExpiredIdempotencyKeys();
      const executionTime = Date.now() - startTime;

      retentionRowsDeletedTotal.inc(
        { table: RETENTION_TABLES.idempotencyKeys },
        Math.max(0, deletedCount),
      );

      return {
        entity: "idempotencyKeys",
        deletedCount,
        cutoffDate,
        executionTime,
      };
    } catch (error) {
      retentionRunFailuresTotal.inc({
        table: RETENTION_TABLES.idempotencyKeys,
      });
      logger.error("Failed to cleanup idempotency keys:", error);
      throw error;
    }
  }

  /**
   * Run all retention policies
   */
  async runAllPolicies(): Promise<RetentionResult[]> {
    logger.info("Starting retention policy execution for all entities");

    const results: RetentionResult[] = [];

    try {
      // Run auth challenges cleanup
      const authResult = await this.cleanupAuthChallenges();
      results.push(authResult);

      // Run chat messages cleanup
      const chatResult = await this.cleanupChatMessages();
      results.push(chatResult);

      // Run audit logs cleanup
      const auditResult = await this.cleanupAuditLogs();
      results.push(auditResult);

      // Run idempotency keys cleanup
      const idempotencyResult = await this.cleanupIdempotencyKeys();
      results.push(idempotencyResult);

      // Run multiplayer sessions cleanup
      const multiplayerResult = await this.cleanupMultiplayerSessions();
      results.push(multiplayerResult);

      const totalDeleted = results.reduce((sum, r) => sum + r.deletedCount, 0);
      const totalTime = results.reduce((sum, r) => sum + r.executionTime, 0);

      logger.info(
        `Retention policy execution completed: ${totalDeleted} total records deleted in ${totalTime}ms`,
      );

      return results;
    } catch (error) {
      logger.error("Error during retention policy execution:", error);
      throw error;
    }
  }

  /**
   * Get count of records that would be deleted (dry run)
   */
  async getDeletionPreview(): Promise<{
    authChallenges: { count: number; cutoffDate: Date };
    chatMessages: { count: number; cutoffDate: Date };
    auditLogs: { count: number; cutoffDate: Date };
    multiplayerSessions: { count: number; cutoffDate: Date };
  }> {
    try {
      const authCutoff = new Date();
      authCutoff.setDate(authCutoff.getDate() - this.config.authChallenges.ttlDays);

      const chatCutoff = new Date();
      chatCutoff.setDate(chatCutoff.getDate() - this.config.chatMessages.ttlDays);

      const auditCutoff = new Date();
      auditCutoff.setDate(auditCutoff.getDate() - this.config.auditLogs.ttlDays);

      const multiplayerCutoff = new Date();
      multiplayerCutoff.setDate(
        multiplayerCutoff.getDate() - this.config.multiplayerSessions.ttlDays,
      );

      const [authCount, chatCount, auditCount, multiplayerCount] = await Promise.all([
        prisma.authChallenge.count({
          where: {
            OR: [
              { expiresAt: { lt: new Date() } },
              { createdAt: { lt: authCutoff } },
            ],
          },
        }),
        prisma.message.count({
          where: {
            createdAt: { lt: chatCutoff },
          },
        }),
        prisma.auditLog.count({
          where: {
            timestamp: { lt: auditCutoff },
          },
        }),
        prisma.multiplayerSession.count({
          where: {
            disconnectedAt: {
              not: null,
              lt: multiplayerCutoff,
            },
          },
        }),
      ]);

      return {
        authChallenges: {
          count: authCount,
          cutoffDate: authCutoff,
        },
        chatMessages: {
          count: chatCount,
          cutoffDate: chatCutoff,
        },
        auditLogs: {
          count: auditCount,
          cutoffDate: auditCutoff,
        },
        multiplayerSessions: {
          count: multiplayerCount,
          cutoffDate: multiplayerCutoff,
        },
      };
    } catch (error) {
      logger.error("Failed to get deletion preview:", error);
      throw error;
    }
  }

  /**
   * Validate retention configuration
   */
  validateConfig(): { valid: boolean; errors: string[] } {
    const errors: string[] = [];

    if (this.config.authChallenges.ttlDays < 1) {
      errors.push("Auth challenges TTL must be at least 1 day");
    }

    if (this.config.chatMessages.ttlDays < 1) {
      errors.push("Chat messages TTL must be at least 1 day");
    }

    if (this.config.auditLogs.ttlDays < 1) {
      errors.push("Audit logs TTL must be at least 1 day");
    }

    if (this.config.multiplayerSessions.ttlDays < 1) {
      errors.push("Multiplayer sessions TTL must be at least 1 day");
    }

    if (this.config.authChallenges.batchSize < 1) {
      errors.push("Batch size must be at least 1");
    }

    return {
      valid: errors.length === 0,
      errors,
    };
  }
}

export default new RetentionService();
