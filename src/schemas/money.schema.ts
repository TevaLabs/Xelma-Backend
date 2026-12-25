import { z } from "zod";
import { MONEY_SCALE, toDecimal } from "../utils/decimal.util";

/**
 * Shared money-field validation.
 *
 * Stake amounts arrive as JSON numbers, tournament entryFee/prizePool as
 * decimal strings (or numbers). Both must be positive decimals that fit the
 * Decimal(20, 8) columns they land in, and both should fail the same way at
 * the schema layer instead of relying on service checks further down.
 */

/** Plain decimal notation only: no sign, exponent, hex or whitespace. */
const DECIMAL_STRING = /^[0-9]+(\.[0-9]+)?$/;

/** True when the value is a finite decimal greater than zero. */
export function isPositiveDecimal(value: number | string): boolean {
  if (typeof value === "string" && !DECIMAL_STRING.test(value)) return false;
  try {
    const decimal = toDecimal(value);
    return decimal.isFinite() && decimal.gt(0);
  } catch {
    return false;
  }
}

/** Prisma stores money as Decimal(20, 8), so inputs may use at most 8 dp. */
export function fitsMoneyScale(value: number | string): boolean {
  try {
    return toDecimal(value).decimalPlaces() <= MONEY_SCALE;
  } catch {
    return false;
  }
}

export function moneyScaleMessage(field: string): string {
  return `${field} must have at most ${MONEY_SCALE} decimal places`;
}

/**
 * Positive decimal for fields that accept a string or a number
 * (tournament entryFee, prizePool). The original value is kept as sent.
 */
export function positiveDecimalSchema(field: string) {
  return z
    .union([z.number(), z.string()], {
      message: `${field} must be a positive number`,
    })
    .refine(isPositiveDecimal, {
      message: `${field} must be a positive number`,
    })
    .refine(fitsMoneyScale, { message: moneyScaleMessage(field) });
}

/**
 * Positive decimal for numeric stake fields. Callers add their own cap and
 * scale refines so existing error ordering stays put.
 */
export function positiveDecimalNumberSchema(
  requiredMessage: string,
  invalidMessage: string,
) {
  return z
    .number({ message: requiredMessage })
    .refine(isPositiveDecimal, { message: invalidMessage });
}
