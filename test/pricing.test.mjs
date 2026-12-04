import { test } from 'node:test';
import assert from 'node:assert/strict';

import { SCHEDULE } from '../src/meter.mjs';
import {
  DEFAULT_LIMITS,
  NEUTRAL_FACTOR_BPS,
  PricingConfigError,
  applyFactor,
  conversionBps,
  nextFactor,
  validateLimits,
} from '../src/pricing.mjs';

const at = (factorBps, quotes, paid, limits) =>
  nextFactor({ factorBps, window: { quotes, paid }, limits });

test('the neutral factor leaves an amount unchanged', () => {
  for (const a of [0n, 1n, 200_000n, 5_200_000n]) {
    assert.equal(applyFactor(a, NEUTRAL_FACTOR_BPS), a);
  }
});

test('scaling rounds up, so the floor holds on what is charged', () => {
  assert.equal(applyFactor(1n, 7_000), 1n, '0.7 tinybar is charged as 1');
  assert.equal(applyFactor(200_001n, 7_000), 140_001n, '140,000.7 rounds up');
  assert.equal(applyFactor(200_000n, 7_000), 140_000n, 'exact stays exact');
});

test('applyFactor refuses floats and non-positive factors', () => {
  assert.throws(() => applyFactor(200_000, 10_000), PricingConfigError);
  assert.throws(() => applyFactor(-1n, 10_000), PricingConfigError);
  assert.throws(() => applyFactor(1n, 0), PricingConfigError);
  assert.throws(() => applyFactor(1n, 1.5), PricingConfigError);
});

test('defaults are valid and keep the cheapest call above the settlement fee', () => {
  const l = validateLimits({});
  assert.deepEqual({ ...l }, { ...DEFAULT_LIMITS });
  assert.ok(applyFactor(SCHEDULE.base, l.minFactorBps) > SCHEDULE.measuredSettlementFee);
});

test('a floor that would charge at or below cost is refused, whoever asks', () => {
  // base 200,000 x 0.6469 = 129,380 <= fee 129,394.
  assert.throws(() => validateLimits({ minFactorBps: 6_469 }), /settlement fee/);
  // The smallest factor that clears the fee is accepted: 200,000 x 0.6470 = 129,400.
  assert.equal(validateLimits({ minFactorBps: 6_470 }).minFactorBps, 6_470);
});

test('malformed limits are refused loudly', () => {
  assert.throws(() => validateLimits({ minFactorBps: 20_000, maxFactorBps: 10_000 }), /above/);
  assert.throws(() => validateLimits({ maxStepBps: 0 }), /maxStepBps/);
  assert.throws(() => validateLimits({ loBps: 6_000, hiBps: 6_000 }), /band/);
  assert.throws(() => validateLimits({ hiBps: 10_001 }), /band/);
  assert.throws(() => validateLimits({ minSample: 0 }), /minSample/);
  assert.throws(() => validateLimits({ maxStepBps: 0.5 }), /whole/);
  assert.throws(() => validateLimits({ minSample: '3' }), /whole/);
});

test('below the sample size nothing moves, even at 100 % conversion', () => {
  const r = at(10_000, 2, 2);
  assert.deepEqual(r, { factorBps: 10_000, changed: false, reason: 'small-sample', conversionBps: 10_000 });
});

test('an empty window holds and reports no conversion', () => {
  assert.equal(at(10_000, 0, 0).reason, 'small-sample');
  assert.equal(at(10_000, 0, 0).conversionBps, null);
  assert.equal(conversionBps({ quotes: 0, paid: 0 }), null);
});

test('high conversion raises the price by exactly one step', () => {
  const r = at(10_000, 5, 4); // 80 %
  assert.deepEqual(r, {
    factorBps: 11_000, changed: true, reason: 'demand-high', conversionBps: 8_000,
    paybackTinybar: '80000', // 4 payers x (220,000 - 200,000)
  });
});

test('raising needs enough paying buyers, not just a high ratio', () => {
  // 2 of 3 is 66 %, above the band, but two payers is below minSample.
  assert.equal(at(10_000, 3, 2).reason, 'in-band');
  assert.equal(at(10_000, 3, 3).reason, 'demand-high');
});

test('low conversion lowers the price by exactly one step', () => {
  const r = at(10_000, 10, 1); // 10 %
  assert.deepEqual(r, {
    factorBps: 9_000, changed: true, reason: 'demand-low', conversionBps: 1_000,
    paybackTinybar: '1600000', // 9 unpaid x 180,000 - 1 payer x 20,000
  });
});

test('the thresholds are inclusive and exact in integers', () => {
  // 6 of 10 is exactly 60 %; 2 of 10 exactly 20 %.
  assert.equal(at(10_000, 10, 6).reason, 'demand-high');
  assert.equal(at(10_000, 10, 2).reason, 'demand-low');
  assert.equal(at(10_000, 10, 5).reason, 'in-band');
  assert.equal(at(10_000, 10, 3).reason, 'in-band');
  // A ratio a float would round across the threshold: 3 of 5 = 0.6 exactly.
  assert.equal(at(10_000, 5, 3).reason, 'demand-high');
});

test('the band clamps at both ends and says so', () => {
  assert.deepEqual(at(30_000, 5, 5), {
    factorBps: 30_000, changed: false, reason: 'at-max', conversionBps: 10_000,
  });
  assert.equal(at(29_500, 5, 5).factorBps, 30_000, 'a partial step up to the ceiling');
  assert.deepEqual(at(7_000, 10, 0), {
    factorBps: 7_000, changed: false, reason: 'at-min', conversionBps: 0,
  });
  assert.equal(at(7_400, 10, 0).factorBps, 7_000, 'a partial step down to the floor');
});

test('a current factor outside the owner band is refused, not clamped', () => {
  assert.throws(() => at(6_000, 10, 0), /outside the owner band/);
  assert.throws(() => at(31_000, 10, 10), /outside the owner band/);
});

test('buyers who pay straight from the schedule count as demand', () => {
  // An agent that reads /schedule and pays without asking for a 402 is a payment with no
  // quote. That is the strongest demand signal there is, not a counting error.
  assert.deepEqual(at(10_000, 0, 3), {
    factorBps: 11_000, changed: true, reason: 'demand-high', conversionBps: null,
    paybackTinybar: '60000',
  });
  assert.equal(at(10_000, 1, 4).conversionBps, 40_000);
  assert.equal(at(10_000, 2, 2).reason, 'small-sample', 'still below minSample on both sides');
});

test('a malformed window is refused', () => {
  assert.throws(() => at(10_000, -1, 0), /whole-number/);
  assert.throws(() => at(10_000, 1.5, 0), /whole-number/);
  assert.throws(() => nextFactor({ factorBps: 10_000 }), /whole-number/);
});

test('free quotes alone can only lower the price, and only to the floor', () => {
  // Quote spam costs nothing, so it must not be able to buy anything but the floor.
  let f = 10_000;
  for (let i = 0; i < 50; i++) f = at(f, 1_000, 0).factorBps;
  assert.equal(f, DEFAULT_LIMITS.minFactorBps);
  assert.ok(applyFactor(SCHEDULE.base, f) > SCHEDULE.measuredSettlementFee);
  // And without payers no amount of quoting raises it.
  assert.notEqual(at(10_000, 1_000_000, 2).reason, 'demand-high');
});

test('monotone: more paid out of the same quotes never lowers the factor', () => {
  for (const quotes of [3, 7, 20]) {
    let prev = -Infinity;
    for (let paid = 0; paid <= quotes; paid++) {
      const f = at(10_000, quotes, paid).factorBps;
      assert.ok(f >= prev, `quotes ${quotes} paid ${paid}`);
      prev = f;
    }
  }
});

test('deterministic: the same window gives the same decision', () => {
  const input = { factorBps: 12_000, window: { quotes: 9, paid: 7 }, limits: { maxStepBps: 500 } };
  const a = nextFactor(input);
  const b = nextFactor(structuredClone(input));
  assert.deepEqual(a, b);
  assert.equal(a.factorBps, 12_500);
});

test('owner limits apply: a smaller step, a tighter band', () => {
  const r = at(10_000, 4, 4, { maxStepBps: 250, maxFactorBps: 10_100 });
  assert.equal(r.factorBps, 10_100);
  assert.equal(r.changed, true);
});
