-- Migrate hackathon money columns from DOUBLE PRECISION to DECIMAL(20,8)
-- to eliminate IEEE-754 floating-point drift (Issue #1118).

ALTER TABLE "hackathon_rounds"
  ALTER COLUMN "start_price" TYPE DECIMAL(20,8) USING "start_price"::DECIMAL(20,8),
  ALTER COLUMN "pool_up" TYPE DECIMAL(20,8) USING "pool_up"::DECIMAL(20,8),
  ALTER COLUMN "pool_down" TYPE DECIMAL(20,8) USING "pool_down"::DECIMAL(20,8),
  ALTER COLUMN "total_pool" TYPE DECIMAL(20,8) USING "total_pool"::DECIMAL(20,8);

ALTER TABLE "hackathon_bets"
  ALTER COLUMN "amount" TYPE DECIMAL(20,8) USING "amount"::DECIMAL(20,8),
  ALTER COLUMN "predicted_price" TYPE DECIMAL(20,8) USING "predicted_price"::DECIMAL(20,8);

ALTER TABLE "MockPlatformStat"
  ALTER COLUMN "totalVxlmDistributed" TYPE DECIMAL(20,8) USING "totalVxlmDistributed"::DECIMAL(20,8);

