import { Decimal } from '@prisma/client/runtime/library';
import { prisma } from '../lib/prisma';
import {
  toDecimal,
  decAdd,
  decEq,
  serializeMoney,
  ZERO_MONEY,
} from '../utils/decimal.util';
import { calculatePayout } from '../utils/payout.util';
import { parseRoundPriceRanges } from '../utils/price-range.util';
import { UserPriceRange } from '../types/round.types';

export interface SimulationPredictionResult {
  won: boolean | null;
  payout: string;
  amount: string;
  side?: 'UP' | 'DOWN' | null;
}

export interface SimulationResult {
  roundId: string;
  simulatedPrice: string;
  mode: string;
  startPrice: string;
  winningSide: 'UP' | 'DOWN' | null;
  winningRange: { min: number; max: number } | null;
  predictions: SimulationPredictionResult[];
  summary: {
    totalPredictions: number;
    winners: number;
    losers: number;
    refunded: number;
    totalPayout: string;
  };
}

class SimulationService {
  async simulateRound(
    roundId: string,
    finalPrice: number | string | Decimal,
  ): Promise<SimulationResult | null> {
    const round = await prisma.round.findUnique({
      where: { id: roundId },
      include: { predictions: true },
    });
    if (!round) return null;
    return this.simulate(round, finalPrice);
  }

  simulate(
    round: {
      id: string;
      mode: string;
      startPrice: Decimal | number | string;
      poolUp: Decimal | number | string;
      poolDown: Decimal | number | string;
      priceRanges?: unknown;
      predictions: Array<{
        side?: string | null;
        amount: Decimal | number | string;
        priceRange?: unknown;
      }>;
    },
    finalPrice: number | string | Decimal,
  ): SimulationResult {
    const finalPriceDec = toDecimal(finalPrice);
    const startPriceDec = toDecimal(round.startPrice);

    if (round.mode === 'UP_DOWN') {
      return this.simulateUpDown(round, finalPriceDec, startPriceDec);
    }

    return this.simulateLegends(round, finalPriceDec, startPriceDec);
  }

  private simulateUpDown(
    round: {
      id: string;
      startPrice: Decimal | number | string;
      poolUp: Decimal | number | string;
      poolDown: Decimal | number | string;
      predictions: Array<{
        side?: string | null;
        amount: Decimal | number | string;
      }>;
    },
    finalPriceDec: Decimal,
    startPriceDec: Decimal,
  ): SimulationResult {
    const priceWentUp = finalPriceDec.gt(startPriceDec);
    const priceWentDown = finalPriceDec.lt(startPriceDec);
    const priceUnchanged = finalPriceDec.eq(startPriceDec);

    const winningSide: 'UP' | 'DOWN' | null = priceWentUp
      ? 'UP'
      : priceWentDown
        ? 'DOWN'
        : null;

    if (priceUnchanged) {
      let totalPayoutDec = toDecimal(0);
      const predictions: SimulationPredictionResult[] = round.predictions.map(
        p => {
          const amountDec = toDecimal(p.amount);
          totalPayoutDec = decAdd(totalPayoutDec, amountDec);
          const amountStr = serializeMoney(amountDec);
          return {
            won: null,
            payout: amountStr,
            amount: amountStr,
            side: (p.side ?? null) as 'UP' | 'DOWN' | null,
          };
        },
      );

      return {
        roundId: round.id,
        simulatedPrice: serializeMoney(finalPriceDec),
        mode: 'UP_DOWN',
        startPrice: serializeMoney(startPriceDec),
        winningSide: null,
        winningRange: null,
        predictions,
        summary: {
          totalPredictions: predictions.length,
          winners: 0,
          losers: 0,
          refunded: predictions.length,
          totalPayout: serializeMoney(totalPayoutDec),
        },
      };
    }

    const winningPool = toDecimal(
      winningSide === 'UP' ? round.poolUp : round.poolDown,
    );
    const losingPool = toDecimal(
      winningSide === 'UP' ? round.poolDown : round.poolUp,
    );

    if (decEq(winningPool, 0)) {
      const predictions: SimulationPredictionResult[] = round.predictions.map(
        p => ({
          won: false,
          payout: ZERO_MONEY,
          amount: serializeMoney(toDecimal(p.amount)),
          side: (p.side ?? null) as 'UP' | 'DOWN' | null,
        }),
      );

      return {
        roundId: round.id,
        simulatedPrice: serializeMoney(finalPriceDec),
        mode: 'UP_DOWN',
        startPrice: serializeMoney(startPriceDec),
        winningSide,
        winningRange: null,
        predictions,
        summary: {
          totalPredictions: predictions.length,
          winners: 0,
          losers: predictions.length,
          refunded: 0,
          totalPayout: ZERO_MONEY,
        },
      };
    }

    let totalPayoutDec = toDecimal(0);
    let winners = 0;
    let losers = 0;

    const predictions: SimulationPredictionResult[] = round.predictions.map(
      p => {
        const amountDec = toDecimal(p.amount);
        const amountStr = serializeMoney(amountDec);
        if (p.side === winningSide) {
          winners++;
          const payout = calculatePayout(amountDec, winningPool, losingPool);
          totalPayoutDec = decAdd(totalPayoutDec, payout);
          return {
            won: true,
            payout: serializeMoney(payout),
            amount: amountStr,
            side: (p.side ?? null) as 'UP' | 'DOWN' | null,
          };
        }
        losers++;
        return {
          won: false,
          payout: ZERO_MONEY,
          amount: amountStr,
          side: (p.side ?? null) as 'UP' | 'DOWN' | null,
        };
      },
    );

    return {
      roundId: round.id,
      simulatedPrice: serializeMoney(finalPriceDec),
      mode: 'UP_DOWN',
      startPrice: serializeMoney(startPriceDec),
      winningSide,
      winningRange: null,
      predictions,
      summary: {
        totalPredictions: predictions.length,
        winners,
        losers,
        refunded: 0,
        totalPayout: serializeMoney(totalPayoutDec),
      },
    };
  }

  private simulateLegends(
    round: {
      id: string;
      startPrice: Decimal | number | string;
      poolUp: Decimal | number | string;
      poolDown: Decimal | number | string;
      priceRanges?: unknown;
      predictions: Array<{
        side?: string | null;
        amount: Decimal | number | string;
        priceRange?: unknown;
      }>;
    },
    finalPriceDec: Decimal,
    startPriceDec: Decimal,
  ): SimulationResult {
    const priceRanges = parseRoundPriceRanges(round.priceRanges);
    const sortedRanges = [...priceRanges].sort((a, b) => a.min - b.min);

    const winningRange = sortedRanges.find((range, index) => {
      const isLast = index === sortedRanges.length - 1;
      const min = toDecimal(range.min);
      const max = toDecimal(range.max);
      return isLast
        ? finalPriceDec.gte(min) && finalPriceDec.lte(max)
        : finalPriceDec.gte(min) && finalPriceDec.lt(max);
    });

    if (!winningRange) {
      let totalPayoutDec = toDecimal(0);
      const predictions: SimulationPredictionResult[] = round.predictions.map(
        p => {
          const amountDec = toDecimal(p.amount);
          totalPayoutDec = decAdd(totalPayoutDec, amountDec);
          const amountStr = serializeMoney(amountDec);
          return {
            won: null,
            payout: amountStr,
            amount: amountStr,
            side: (p.side ?? null) as 'UP' | 'DOWN' | null,
          };
        },
      );

      return {
        roundId: round.id,
        simulatedPrice: serializeMoney(finalPriceDec),
        mode: 'LEGENDS',
        startPrice: serializeMoney(startPriceDec),
        winningSide: null,
        winningRange: null,
        predictions,
        summary: {
          totalPredictions: predictions.length,
          winners: 0,
          losers: 0,
          refunded: predictions.length,
          totalPayout: serializeMoney(totalPayoutDec),
        },
      };
    }

    const totalPool = sortedRanges.reduce(
      (sum, r) => decAdd(sum, r.pool),
      toDecimal(0),
    );
    const decWinningPool = toDecimal(winningRange.pool);
    const decLosingPool = totalPool.sub(decWinningPool);

    if (decEq(decWinningPool, 0)) {
      const predictions: SimulationPredictionResult[] = round.predictions.map(
        p => ({
          won: false,
          payout: ZERO_MONEY,
          amount: serializeMoney(toDecimal(p.amount)),
          side: (p.side ?? null) as 'UP' | 'DOWN' | null,
        }),
      );

      return {
        roundId: round.id,
        simulatedPrice: serializeMoney(finalPriceDec),
        mode: 'LEGENDS',
        startPrice: serializeMoney(startPriceDec),
        winningSide: null,
        winningRange: { min: winningRange.min, max: winningRange.max },
        predictions,
        summary: {
          totalPredictions: predictions.length,
          winners: 0,
          losers: predictions.length,
          refunded: 0,
          totalPayout: ZERO_MONEY,
        },
      };
    }

    let totalPayoutDec = toDecimal(0);
    let winners = 0;
    let losers = 0;

    const predictions: SimulationPredictionResult[] = round.predictions.map(
      p => {
        const amountDec = toDecimal(p.amount);
        const amountStr = serializeMoney(amountDec);
        const predictionRange = p.priceRange as UserPriceRange | undefined;
        if (
          predictionRange &&
          toDecimal(predictionRange.min).eq(toDecimal(winningRange.min)) &&
          toDecimal(predictionRange.max).eq(toDecimal(winningRange.max))
        ) {
          winners++;
          const payout = calculatePayout(
            amountDec,
            decWinningPool,
            decLosingPool,
          );
          totalPayoutDec = decAdd(totalPayoutDec, payout);
          return {
            won: true,
            payout: serializeMoney(payout),
            amount: amountStr,
            side: (p.side ?? null) as 'UP' | 'DOWN' | null,
          };
        }
        losers++;
        return {
          won: false,
          payout: ZERO_MONEY,
          amount: amountStr,
          side: (p.side ?? null) as 'UP' | 'DOWN' | null,
        };
      },
    );

    return {
      roundId: round.id,
      simulatedPrice: serializeMoney(finalPriceDec),
      mode: 'LEGENDS',
      startPrice: serializeMoney(startPriceDec),
      winningSide: null,
      winningRange: { min: winningRange.min, max: winningRange.max },
      predictions,
      summary: {
        totalPredictions: predictions.length,
        winners,
        losers,
        refunded: 0,
        totalPayout: serializeMoney(totalPayoutDec),
      },
    };
  }
}

export default new SimulationService();
