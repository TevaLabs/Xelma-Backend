import { Decimal } from '@prisma/client/runtime/library';
import { decAdd, decDiv, decMul, toDecimal } from './decimal.util';

/** 1 XLM = 10^7 stroops (Soroban / Stellar native unit). */
export const STROOPS_PER_XLM = 10_000_000;

/**
 * Calculates the payout for a correct prediction: stake + (stake / winningPool) * losingPool
 */
export function calculatePayout(
  stake: Decimal,
  winningPool: Decimal,
  losingPool: Decimal,
): Decimal {
  if (winningPool.isZero()) {
    return stake;
  }
  // stake + (stake / winningPool) * losingPool
  const shareOfLosingPool = decMul(decDiv(stake, winningPool), losingPool);
  return decAdd(stake, shareOfLosingPool);
}

/**
 * Converts stroops (contract i128) to an exact XLM decimal string.
 * Uses integer arithmetic so values above Number.MAX_SAFE_INTEGER
 * round-trip without precision loss.
 */
export function stroopsToXlm(stroops: bigint | number | string): string {
  let value: bigint;
  if (typeof stroops === 'bigint') {
    value = stroops;
  } else if (typeof stroops === 'number') {
    if (!Number.isFinite(stroops)) {
      throw new RangeError(`Invalid stroops value: ${stroops}`);
    }
    value = BigInt(Math.trunc(stroops));
  } else {
    const trimmed = stroops.trim();
    if (!/^-?\d+$/.test(trimmed)) {
      throw new RangeError(`Invalid stroops value: ${stroops}`);
    }
    value = BigInt(trimmed);
  }

  const negative = value < BigInt(0);
  const abs = negative ? -value : value;
  const whole = abs / BigInt(STROOPS_PER_XLM);
  const fraction = abs % BigInt(STROOPS_PER_XLM);
  const sign = negative ? '-' : '';

  if (fraction === BigInt(0)) {
    return `${sign}${whole.toString()}`;
  }

  const fractionPart = fraction
    .toString()
    .padStart(7, '0')
    .replace(/0+$/, '');
  return `${sign}${whole.toString()}.${fractionPart}`;
}

/**
 * @deprecated Lossy for values above Number.MAX_SAFE_INTEGER. Use
 * {@link stroopsToXlm} which returns an exact decimal string.
 */
export function stroopsToXlmNumber(stroops: bigint | number | string): number {
  return Number(stroopsToXlm(stroops));
}

/** Converts an XLM amount to stroops for contract calls. */
export function xlmToStroops(amount: number | string | Decimal): bigint {
  return BigInt(toDecimal(amount).mul(STROOPS_PER_XLM).toFixed(0));
}
