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
import { NEUTRAL_FACTOR_BPS, PricingConfigError, applyFactor } from './factor.mjs';

export { NEUTRAL_FACTOR_BPS, PricingConfigError, applyFactor };

const BPS = 10_000n;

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
  // What one price announcement costs, in tinybar. 0 means the caller has not said, and
  // then no change is held back for cost. The gateway always says: it passes
  // MEASURED_ANNOUNCE_COST unless the owner sets TOLLGATE_PRICE_ANNOUNCE_COST.
  announceCostTinybar: 0,
  // How many windows of the same size a change may take to pay for its announcement.
  paybackWindows: 1,
});

/**
 * The cost of one price announcement on testnet, read from the mirror: a
 * ConsensusSubmitMessage fee plus the record query that confirms it.
 *
 *   2026-12-03: 734,474 + 196,401 and 751,485 + 198,781 (dearer: 950,266)
 *   2026-12-04: 876,288 / 881,951 / 883,366 + 208,202 each (dearest: 1,091,568)
 *
 * Hedera fees are fixed in US dollars, so what they cost in tinybar follows the HBAR rate:
 * +14.9% in one day here. The 03.12 default (960,000) no longer covered the 04.12 cost,
 * which meant the agent could announce a change that did not pay back. This is the 04.12
 * figure plus about 10% for further moves, so that an error still makes the agent hold
 * rather than spend. It is a snapshot and will go stale; an owner can set
 * TOLLGATE_PRICE_ANNOUNCE_COST.
 */
export const MEASURED_ANNOUNCE_COST = Object.freeze({
  tinybar: 1_200_000,
  measuredAt: '2026-12-04',
  network: 'testnet',
  dearestMeasured: 1_091_568,
});

function isWhole(n) {
  return Number.isSafeInteger(n) && n >= 0;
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
  if (l.paybackWindows < 1) {
    throw new PricingConfigError('paybackWindows must be at least 1', { field: 'paybackWindows' });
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

/**
 * Conversion of a window in basis points, rounded down; null when nothing was quoted.
 *
 * It can exceed 10_000. A buyer who reads /schedule and pays without ever asking for a
 * 402 is a payment with no quote, and that is real demand, not a counting error.
 */
export function conversionBps({ quotes, paid }) {
  if (quotes === 0) return null;
  return Number((BigInt(paid) * BPS) / BigInt(quotes));
}

/**
 * What a move from `factorBps` to `next` can earn in one window like the one observed,
 * in tinybar, priced on the cheapest call (base x factor).
 *
 * Raising: the same paying buyers pay the difference. This assumes nobody leaves, so it
 * is the most a raise can earn; the cheapest call makes it a lower bound per call. Both
 * point the same way the gate wants: it is easier to hold than to announce.
 *
 * Lowering: the best case, in which every quote that did not pay now pays the lower
 * price, less what the buyers who were already paying stop paying. A lowering that cannot
 * pay for itself even then is not worth announcing.
 *
 * Exported so a reader of an announcement can recompute the figure it carries.
 */
export function paybackTinybar({ factorBps, next, window, schedule = SCHEDULE }) {
  const cur = applyFactor(schedule.base, factorBps);
  const nxt = applyFactor(schedule.base, next);
  const paid = BigInt(window.paid);
  if (next > factorBps) return paid * (nxt - cur);
  const unconverted = window.quotes > window.paid ? BigInt(window.quotes - window.paid) : 0n;
  return unconverted * nxt - paid * (cur - nxt);
}

/**
 * Decide the factor for the next epoch.
 *
 * A move the band asks for is still held (reason `payback`) when, at the volume of the
 * window that asked for it, it cannot pay for its own announcement within
 * `paybackWindows` windows. Nothing is lost by holding: the counters keep running under
 * the current epoch, so the same move passes on a later tick once enough buyers have
 * shown up to pay for saying it.
 *
 * @param {{factorBps: number, window: {quotes: number, paid: number}, limits?: object}} input
 * @returns {{factorBps: number, changed: boolean, reason: string, conversionBps: number|null,
 *           paybackTinybar?: string}}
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

  const { quotes, paid } = window;
  const conv = conversionBps(window);
  const hold = (reason) => ({ factorBps, changed: false, reason, conversionBps: conv });

  if (quotes < l.minSample && paid < l.minSample) return hold('small-sample');

  // paid / quotes >= hi  <=>  paid * 10000 >= hi * quotes, in integers. Raising needs
  // minSample PAYING buyers; lowering needs minSample quotes. Paying costs money and
  // asking does not, so the asymmetry is the point: anyone can spam free quotes, and the
  // most that buys them is a lower price, never below the owner floor and never below
  // the settlement fee. Pushing the price up takes real payments.
  const high = paid >= l.minSample && BigInt(paid) * BPS >= BigInt(l.hiBps) * BigInt(quotes);
  const low = quotes >= l.minSample && BigInt(paid) * BPS <= BigInt(l.loBps) * BigInt(quotes);

  // A move is announced only if it can pay for the announcement. The gain is a string
  // in the result because it is BigInt money and the result is published as JSON.
  const move = (next, reason) => {
    const gain = paybackTinybar({ factorBps, next, window });
    if (gain * BigInt(l.paybackWindows) < BigInt(l.announceCostTinybar)) {
      return { ...hold('payback'), paybackTinybar: gain.toString() };
    }
    return { factorBps: next, changed: true, reason, conversionBps: conv, paybackTinybar: gain.toString() };
  };

  if (high) {
    const next = Math.min(factorBps + l.maxStepBps, l.maxFactorBps);
    if (next === factorBps) return hold('at-max');
    return move(next, 'demand-high');
  }
  if (low) {
    const next = Math.max(factorBps - l.maxStepBps, l.minFactorBps);
    if (next === factorBps) return hold('at-min');
    return move(next, 'demand-low');
  }
  return hold('in-band');
}
