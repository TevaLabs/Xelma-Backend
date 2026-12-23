ALTER TYPE "OutboxEventType" ADD VALUE IF NOT EXISTS 'BET_ACCEPTED';
ALTER TYPE "OutboxEventType" ADD VALUE IF NOT EXISTS 'BET_CONFIRMED';
ALTER TYPE "OutboxEventType" ADD VALUE IF NOT EXISTS 'BET_RESOLVED';
ALTER TYPE "OutboxEventType" ADD VALUE IF NOT EXISTS 'BET_FAILED';

CREATE TYPE "BetMode" AS ENUM ('UP_DOWN', 'PRECISION');

CREATE TYPE "BetStatus" AS ENUM (
  'ACCEPTED',
  'SUBMITTED',
  'CONFIRMED',
  'RESOLVED',
  'FAILED'
);

CREATE TABLE "Bet" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "roundId" TEXT,
  "mode" "BetMode" NOT NULL,
  "side" "PredictionSide",
  "amount" DECIMAL(20,8) NOT NULL,
  "predictedPrice" DECIMAL(18,8),
  "status" "BetStatus" NOT NULL DEFAULT 'ACCEPTED',
  "txHash" TEXT,
  "failureReason" TEXT,
  "submittedAt" TIMESTAMP(3),
  "confirmedAt" TIMESTAMP(3),
  "resolvedAt" TIMESTAMP(3),
  "failedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "Bet_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Bet_txHash_key" ON "Bet"("txHash");
CREATE INDEX "Bet_userId_idx" ON "Bet"("userId");
CREATE INDEX "Bet_roundId_idx" ON "Bet"("roundId");
CREATE INDEX "Bet_status_idx" ON "Bet"("status");
CREATE INDEX "Bet_txHash_idx" ON "Bet"("txHash");
CREATE INDEX "Bet_createdAt_idx" ON "Bet"("createdAt");

ALTER TABLE "Bet"
ADD CONSTRAINT "Bet_userId_fkey"
FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Bet"
ADD CONSTRAINT "Bet_roundId_fkey"
FOREIGN KEY ("roundId") REFERENCES "Round"("id") ON DELETE SET NULL ON UPDATE CASCADE;
