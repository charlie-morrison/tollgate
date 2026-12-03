/**
 * Factor arithmetic shared by the meter and the pricing policy.
 *
 * Its own module so that neither of them imports the other: the meter needs to scale a
 * price, the policy needs the meter's schedule for its floor, and a two-way import
 * between them fails at load time for whichever module is imported first.
 */

export const NEUTRAL_FACTOR_BPS = 10_000;
const BPS = 10_000n;

/** Thrown for a configuration or input the policy refuses to run on. Never defaulted around. */
export class PricingConfigError extends Error {
  constructor(message, { field = null } = {}) {
    super(message);
    this.name = 'PricingConfigError';
    this.field = field;
  }
}

/** Scale an amount by a factor in basis points, rounding up. */
export function applyFactor(amount, factorBps) {
  if (typeof amount !== 'bigint' || amount < 0n) {
    throw new PricingConfigError(`amount must be a non-negative BigInt, got ${String(amount)}`);
  }
  if (!Number.isSafeInteger(factorBps) || factorBps <= 0) {
    throw new PricingConfigError(`factorBps must be a positive integer, got ${factorBps}`, {
      field: 'factorBps',
    });
  }
  const scaled = amount * BigInt(factorBps);
  return (scaled + BPS - 1n) / BPS;
}
