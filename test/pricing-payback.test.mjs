import { test } from 'node:test';
import assert from 'node:assert/strict';

import { PriceBook } from '../src/epochs.mjs';
import {
  MEASURED_ANNOUNCE_COST,
  nextFactor,
  paybackTinybar,
  validateLimits,
} from '../src/pricing.mjs';
import { encodeAnnouncement, tick } from '../src/pricing-agent.mjs';

// A fixed cost for the gate's arithmetic (the 03.12 measurement, rounded up). The default
// the gateway uses moves with the HBAR rate and has its own test below.
const COST = 960_000;

const at = (factorBps, quotes, paid, limits) =>
  nextFactor({ factorBps, window: { quotes, paid }, limits });

test('the default covers the dearest announcement measured so far, with room to spare', () => {
  // Message + record query, from the mirror: 03.12 751,485 + 198,781; 04.12 883,366 + 208,202.
  const dearest = Math.max(751_485 + 198_781, 883_366 + 208_202);
  assert.equal(MEASURED_ANNOUNCE_COST.dearestMeasured, dearest);
  assert.ok(MEASURED_ANNOUNCE_COST.tinybar >= dearest * 1.05, 'headroom for the HBAR rate to move');
  const d = MEASURED_ANNOUNCE_COST.tinybar;
  assert.equal(validateLimits({ announceCostTinybar: d }).announceCostTinybar, d);
});

test('a raise that cannot pay for its own announcement is held, with the shortfall shown', () => {
  // Three payers at +20,000 each earn 60,000; saying so costs 960,000.
  const r = at(10_000, 3, 3, { announceCostTinybar: COST });
  assert.equal(r.changed, false);
  assert.equal(r.factorBps, 10_000);
  assert.equal(r.reason, 'payback');
  assert.equal(r.paybackTinybar, '60000');
});

test('the same raise passes once enough buyers have paid in the window, inclusive', () => {
  // 48 x 20,000 = 960,000: exactly the cost, so it pays back and is announced.
  assert.equal(at(10_000, 48, 47, { announceCostTinybar: COST }).reason, 'payback');
  const r = at(10_000, 48, 48, { announceCostTinybar: COST });
  assert.equal(r.reason, 'demand-high');
  assert.equal(r.factorBps, 11_000);
  assert.equal(r.paybackTinybar, '960000');
});

test('a raise is valued on paying buyers, never on quotes', () => {
  // 50 quotes, 48 paid: 96 % conversion. The gain is 48 payers, not 50 quotes.
  assert.equal(at(10_000, 50, 48, { announceCostTinybar: COST }).paybackTinybar, '960000');
  // 60 quotes, 47 paid: 78 %, still a raise, and 47 payers do not pay for it.
  assert.equal(at(10_000, 60, 47, { announceCostTinybar: COST }).reason, 'payback');
});

test('an owner who expects demand to last can allow more windows to pay back', () => {
  const two = { announceCostTinybar: COST, paybackWindows: 2 };
  assert.equal(at(10_000, 24, 24, two).reason, 'demand-high', '480,000 x 2 windows');
  assert.equal(at(10_000, 23, 23, two).reason, 'payback', '460,000 x 2 windows');
});

test('a lowering is valued at its best case, less what current payers stop paying', () => {
  // Band widened so that half-converting windows lower the price (loBps 5,000).
  const l = { loBps: 5_000, hiBps: 6_000, announceCostTinybar: 1_000_000 };
  // 12 quotes, 6 paid, 10,000 -> 9,000: 6 unpaid x 180,000 - 6 x 20,000 = 960,000.
  const r = at(10_000, 12, 6, l);
  assert.equal(r.paybackTinybar, '960000');
  assert.equal(r.reason, 'payback', 'without the payers’ loss it would read 1,080,000 and pass');
  // 1 of 10 at the default band: 9 x 180,000 - 20,000 = 1,600,000, which pays.
  assert.equal(at(10_000, 10, 1, { announceCostTinybar: COST }).reason, 'demand-low');
});

test('a lowering that loses money even in its best case is held, whatever announcing costs', () => {
  // 9 of 10 paying and a 30 % cut to the floor: 1 x 140,000 - 9 x 60,000 < 0.
  const l = { loBps: 9_000, hiBps: 10_000, maxStepBps: 5_000 };
  const r = at(10_000, 10, 9, l);
  assert.equal(r.reason, 'payback');
  assert.equal(r.paybackTinybar, '-400000');
  assert.equal(paybackTinybar({ factorBps: 10_000, next: 7_000, window: { quotes: 10, paid: 9 } }), -400_000n);
});

test('with no announcement cost given, nothing that earns is held back', () => {
  assert.equal(at(10_000, 3, 3).reason, 'demand-high');
  assert.equal(at(10_000, 10, 1).reason, 'demand-low');
});

test('payback limits are checked like the others', () => {
  assert.throws(() => validateLimits({ paybackWindows: 0 }), /paybackWindows/);
  assert.throws(() => validateLimits({ announceCostTinybar: -1 }), /whole/);
  assert.throws(() => validateLimits({ announceCostTinybar: 950_000.5 }), /whole/);
  assert.throws(() => validateLimits({ paybackWindows: '2' }), /whole/);
});

test('the agent waits on a change that does not pay, then announces it from the same epoch', async () => {
  const T = Date.UTC(2026, 11, 4, 16, 0, 0);
  const book = new PriceBook();
  const sent = [];
  const publish = async (m) => {
    sent.push(m);
    return { sequenceNumber: sent.length, consensusAt: T + 3_000 };
  };
  const limits = { announceCostTinybar: COST };
  for (let i = 0; i < 3; i++) {
    book.recordQuote(0, T);
    book.recordPaid(0, T);
  }
  const first = await tick({ book, clock: () => T, publish, limits });
  assert.equal(first.action, 'hold');
  assert.equal(first.reason, 'payback');
  assert.equal(sent.length, 0, 'nothing paid for, nothing said');

  // The window keeps counting under epoch 0 until the raise pays for itself.
  for (let i = 0; i < 45; i++) {
    book.recordQuote(0, T);
    book.recordPaid(0, T);
  }
  const second = await tick({ book, clock: () => T, publish, limits });
  assert.equal(second.action, 'announced');
  assert.equal(sent.length, 1);
  const m = sent[0];
  assert.deepEqual(m.window, { quotes: 48, paid: 48 });
  assert.equal(m.paybackTinybar, '960000');
  assert.equal(m.limits.announceCostTinybar, COST);

  // A stranger with only the message reaches the same answer, gate included.
  const replay = nextFactor({ factorBps: m.previousFactorBps, window: m.window, limits: m.limits });
  assert.equal(replay.factorBps, m.factorBps);
  assert.equal(replay.paybackTinybar, m.paybackTinybar);
  encodeAnnouncement(m); // still one consensus message with the new fields
});
