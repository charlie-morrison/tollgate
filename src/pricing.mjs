/**
 * The pricing policy: a pure function that decides the next price factor.
 *
 * It reads one observation window (quotes served, payments settled under them) and
 * returns the factor for the next epoch. It has no clock, no I/O and no randomness, so
 * the same window always produces the same decision. Anyone holding the window, which
 * the agent publishes on HCS with every change, can re-run this function and check that
 * the gateway moved its price the way it said it would.
 *
 * The factor is in basis points: 10_000 is the published schedule unchanged. It scales
 * the whole quote, and the scaled amount is rounded UP, so that the floor checked below
 * is a floor on what is actually charged and not on a value before rounding.
 *
 * Money stays in BigInt. Conversion is compared by cross-multiplication of integers,
 * never as a float: a float comparison at a threshold is a decision that can differ
 * between two machines re-running the same window.
 */

import { SCHEDULE } from './meter.mjs';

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

/**
 * Default owner limits.
 *
 * `minFactorBps` 7_000 keeps the cheapest call (base x 0.7 = 140,000 tinybar) above the
 * measured settlement fee (129,394). `hiBps` / `loBps` are conversion thresholds: 60 %
 * of quotes paid means the price sits below what buyers will pay, 20 % means above.
 * `minSample` stops one buyer from moving the price.
 */
export const DEFAULT_LIMITS = Object.freeze({
  minFactorBps: 7_000,
  maxFactorBps: 30_000,
  maxStepBps: 1_000,
  hiBps: 6_000,
  loBps: 2_000,
  minSample: 3,
});

function isWhole(n) {
  return Number.isSafeInteger(n) && n >= 0;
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

/**
 * Refuse limits that could price a call below cost, or that do not describe a band.
 *
 * The floor is independent of the owner: a configuration whose lowest factor would
 * charge the minimum call at or below the measured settlement fee is rejected here,
 * before any price is ever computed from it.
 */
export function validateLimits(limits, schedule = SCHEDULE) {
  const l = { ...DEFAULT_LIMITS, ...limits };
  for (const key of Object.keys(DEFAULT_LIMITS)) {
    if (!isWhole(l[key])) {
      throw new PricingConfigError(`${key} must be a whole number, got ${l[key]}`, { field: key });
    }
  }
  if (l.minFactorBps <= 0) {
    throw new PricingConfigError('minFactorBps must be positive', { field: 'minFactorBps' });
  }
  if (l.minFactorBps > l.maxFactorBps) {
    throw new PricingConfigError(
      `minFactorBps ${l.minFactorBps} is above maxFactorBps ${l.maxFactorBps}`,
      { field: 'minFactorBps' },
    );
  }
  if (l.maxStepBps <= 0) {
    throw new PricingConfigError('maxStepBps must be positive', { field: 'maxStepBps' });
  }
  if (l.loBps >= l.hiBps || l.hiBps > 10_000) {
    throw new PricingConfigError(
      `conversion band must satisfy loBps < hiBps <= 10000, got ${l.loBps}..${l.hiBps}`,
      { field: 'hiBps' },
    );
  }
  if (l.minSample < 1) {
    throw new PricingConfigError('minSample must be at least 1', { field: 'minSample' });
  }
  const cheapest = applyFactor(schedule.base, l.minFactorBps);
  if (cheapest <= schedule.measuredSettlementFee) {
    throw new PricingConfigError(
      `minFactorBps ${l.minFactorBps} would charge the minimum call ${cheapest} tinybar, ` +
        `at or below the measured settlement fee ${schedule.measuredSettlementFee}`,
      { field: 'minFactorBps' },
    );
  }
  return Object.freeze(l);
}

/** Conversion of a window in basis points, rounded down; null when nothing was quoted. */
export function conversionBps({ quotes, paid }) {
  if (quotes === 0) return null;
  return Number((BigInt(paid) * BPS) / BigInt(quotes));
}

/**
 * Decide the factor for the next epoch.
 *
 * @param {{factorBps: number, window: {quotes: number, paid: number}, limits?: object}} input
 * @returns {{factorBps: number, changed: boolean, reason: string, conversionBps: number|null}}
 */
export function nextFactor({ factorBps, window, limits = {} }) {
  const l = validateLimits(limits);
  if (!Number.isSafeInteger(factorBps) || factorBps < l.minFactorBps || factorBps > l.maxFactorBps) {
    throw new PricingConfigError(
      `current factor ${factorBps} is outside the owner band ${l.minFactorBps}..${l.maxFactorBps}`,
      { field: 'factorBps' },
    );
  }
  if (!window || !isWhole(window.quotes) || !isWhole(window.paid)) {
    throw new PricingConfigError('window needs whole-number quotes and paid', { field: 'window' });
  }
  if (window.paid > window.quotes) {
    // Counters are keyed by the epoch a payment was QUOTED under, so this cannot happen
    // in a correct gateway. If it does, the counting is broken and any decision is noise.
    throw new PricingConfigError(
      `paid ${window.paid} exceeds quotes ${window.quotes}: counters are miskeyed`,
      { field: 'window' },
    );
  }

  const { quotes, paid } = window;
  const conv = conversionBps(window);
  const hold = (reason) => ({ factorBps, changed: false, reason, conversionBps: conv });

  if (quotes < l.minSample) return hold('small-sample');

  // paid / quotes >= hi  <=>  paid * 10000 >= hi * quotes, in integers.
  const high = BigInt(paid) * BPS >= BigInt(l.hiBps) * BigInt(quotes) && paid >= l.minSample;
  const low = BigInt(paid) * BPS <= BigInt(l.loBps) * BigInt(quotes);

  if (high) {
    const next = Math.min(factorBps + l.maxStepBps, l.maxFactorBps);
    if (next === factorBps) return hold('at-max');
    return { factorBps: next, changed: true, reason: 'demand-high', conversionBps: conv };
  }
  if (low) {
    const next = Math.max(factorBps - l.maxStepBps, l.minFactorBps);
    if (next === factorBps) return hold('at-min');
    return { factorBps: next, changed: true, reason: 'demand-low', conversionBps: conv };
  }
  return hold('in-band');
}
