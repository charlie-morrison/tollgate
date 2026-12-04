import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  BuyerRefusal,
  checkAnnounced,
  checkQuote,
  decodeAnnouncements,
  expectedPrice,
  planPurchase,
  verifySettlement,
} from '../src/buyer.mjs';
import { applyFactor } from '../src/factor.mjs';
import { priceFor, publishedSchedule } from '../src/meter.mjs';

const topic = JSON.parse(readFileSync(new URL('./fixtures-price-topic-live.json', import.meta.url)));
const settled = JSON.parse(readFileSync(new URL('./fixtures-settlement-live.json', import.meta.url)));

const schedule = publishedSchedule({ epoch: 1, factorBps: 11_000 });
const req = { records: 3, detail: 'full' };
const refused = (reason) => (err) => err instanceof BuyerRefusal && err.reason === reason;

const encode = (body) => Buffer.from(JSON.stringify(body)).toString('base64');
const announcement = ({ seq, consensusSec, factorBps, effectiveAt }) => ({
  sequence_number: seq,
  consensus_timestamp: `${consensusSec}.000000001`,
  message: encode({ schema: 'tollgate.price.v1', source: 'test', factorBps, effectiveAt }),
});

test("the buyer's own arithmetic gives the gateway's price for every request shape", () => {
  // Independent code, same published formula: if these ever differ, one of them is wrong
  // and the buyer will refuse to pay, which is the safe side.
  for (const factorBps of [7_000, 9_999, 10_000, 10_001, 11_000, 13_333, 30_000]) {
    const pub = publishedSchedule({ epoch: 1, factorBps });
    for (const records of [1, 2, 3, 17, 99, 100]) {
      for (const detail of ['summary', 'full']) {
        assert.equal(
          expectedPrice(pub, { records, detail }, factorBps),
          priceFor({ records, detail }, { epoch: 1, factorBps }),
          `${records} ${detail} @${factorBps}`,
        );
      }
    }
  }
});

test('it rounds up like the gateway when the scaled amount is not whole', () => {
  // Today's schedule is all multiples of 10,000, so no factor ever leaves a remainder and
  // rounding never shows. A schedule that does not divide must still agree with applyFactor.
  const odd = { ...publishedSchedule(), base: '200001', perRecord: '20003', perRecordDetailSurcharge: '30007' };
  for (const factorBps of [7_001, 10_001, 11_000, 13_333]) {
    for (const records of [1, 2, 7]) {
      const raw = 200_001n + BigInt(records) * (20_003n + 30_007n);
      assert.equal(expectedPrice(odd, { records, detail: 'full' }, factorBps), applyFactor(raw, factorBps));
    }
  }
  assert.equal(expectedPrice(odd, { records: 1, detail: 'summary' }, 10_001), 220_027n);
});

test('a 402 that disagrees with the published schedule by one tinybar is not paid', () => {
  const view = { current: { epoch: 1, factorBps: 11_000 }, next: null };
  const exact = expectedPrice(schedule, req, 11_000);
  assert.equal(checkQuote({ amount: exact.toString(), schedule, view, request: req }).amount, exact);
  assert.throws(
    () => checkQuote({ amount: (exact + 1n).toString(), schedule, view, request: req }),
    refused('quote-mismatch'),
  );
  assert.throws(() => checkQuote({ amount: '1e6', schedule, view, request: req }), refused('unreadable-schedule'));
});

test('the live price topic carries the 11,000 factor the gateway charged on 03.12', () => {
  const decoded = decodeAnnouncements(topic.messages);
  assert.equal(decoded.length, 2);
  // After the second announcement took effect (19:04:19.126Z), 11,000 is on the record.
  const after = Date.parse('2026-12-03T19:05:00Z');
  const r = checkAnnounced({ factorBps: 11_000, messages: topic.messages, now: after });
  assert.equal(r.needed, true);
  assert.equal(r.sequence, 2);
  // 12,000 is not what the record says.
  assert.throws(
    () => checkAnnounced({ factorBps: 12_000, messages: topic.messages, now: after }),
    refused('unannounced-price'),
  );
});

test('the base schedule needs no announcement; a raise before its announced instant is refused', () => {
  assert.equal(checkAnnounced({ factorBps: 10_000, messages: [], now: 0 }).needed, false);
  assert.equal(checkAnnounced({ factorBps: 9_000, messages: [], now: 0 }).needed, false);
  // Before the first announcement on the topic took effect (18:54:51.918Z) no raise is in effect.
  assert.throws(
    () => checkAnnounced({ factorBps: 11_000, messages: topic.messages, now: Date.parse('2026-12-03T18:54:40Z') }),
    refused('unannounced-price'),
  );
  assert.throws(() => checkAnnounced({ factorBps: 11_000, messages: [], now: Date.now() }), refused('unannounced-price'));
});

test('a record written after the change applied does not count', () => {
  const late = announcement({ seq: 7, consensusSec: 1_000_010, factorBps: 11_000, effectiveAt: new Date(1_000_005_000).toISOString() });
  assert.throws(
    () => checkAnnounced({ factorBps: 11_000, messages: [late], now: 1_000_020_000 }),
    refused('unannounced-price'),
  );
});

test('the latest change in effect is the one that counts', () => {
  const up = announcement({ seq: 1, consensusSec: 100, factorBps: 11_000, effectiveAt: new Date(130_000).toISOString() });
  const down = announcement({ seq: 2, consensusSec: 200, factorBps: 10_000, effectiveAt: new Date(230_000).toISOString() });
  const upAgain = announcement({ seq: 3, consensusSec: 300, factorBps: 12_000, effectiveAt: new Date(330_000).toISOString() });
  const msgs = [upAgain, up, down];
  assert.equal(checkAnnounced({ factorBps: 11_000, messages: msgs, now: 150_000 }).sequence, 1);
  // At 250 s the record says the price went back to base; a gateway still charging 11,000 is refused.
  assert.throws(() => checkAnnounced({ factorBps: 11_000, messages: msgs, now: 250_000 }), refused('unannounced-price'));
  // 12,000 is announced but not yet in effect at 310 s.
  assert.throws(() => checkAnnounced({ factorBps: 12_000, messages: msgs, now: 310_000 }), refused('unannounced-price'));
  assert.equal(checkAnnounced({ factorBps: 12_000, messages: msgs, now: 340_000 }).sequence, 3);
  // Messages that are not price announcements are skipped, not trusted.
  const junk = { sequence_number: 9, consensus_timestamp: '400.0', message: encode({ schema: 'other', factorBps: 50_000, effectiveAt: new Date(401_000).toISOString() }) };
  assert.equal(checkAnnounced({ factorBps: 12_000, messages: [...msgs, junk], now: 500_000 }).sequence, 3);
});

test('caps are checked before anything else', () => {
  const base = { schedule, view: { current: { factorBps: 11_000 } }, request: req, now: 0, needBy: 0 };
  assert.throws(() => planPurchase({ ...base, amount: '330000', maxPerCall: '329999', budgetLeft: '9999999' }), refused('over-cap'));
  assert.throws(() => planPurchase({ ...base, amount: '330000', maxPerCall: '400000', budgetLeft: '329999' }), refused('over-budget'));
  assert.equal(planPurchase({ ...base, amount: '330000', maxPerCall: '330000', budgetLeft: '330000' }).action, 'buy');
});

test('an announced drop before the deadline is waited for; a rise is bought ahead of', () => {
  const now = Date.parse('2026-12-04T12:00:00Z');
  const at = (factorBps, effectiveAt) => ({
    schedule,
    request: req,
    now,
    maxPerCall: '1000000',
    budgetLeft: '1000000',
    amount: expectedPrice(schedule, req, 11_000).toString(),
    view: { current: { epoch: 1, factorBps: 11_000 }, next: { epoch: 2, factorBps, effectiveAt } },
  });
  const soon = '2026-12-04T12:00:30.000Z';

  const drop = planPurchase({ ...at(10_000, soon), needBy: now + 60_000 });
  assert.equal(drop.action, 'wait');
  assert.equal(drop.until, Date.parse(soon));
  assert.equal(drop.saves, expectedPrice(schedule, req, 11_000) - expectedPrice(schedule, req, 10_000));

  // Needed sooner than the drop: buy now.
  assert.equal(planPurchase({ ...at(10_000, soon), needBy: now + 10_000 }).reason, 'drop-after-deadline');

  const rise = planPurchase({ ...at(12_000, soon), needBy: now + 60_000 });
  assert.equal(rise.action, 'buy');
  assert.equal(rise.reason, 'before-announced-rise');

  assert.equal(planPurchase({ ...at(11_000, soon), needBy: now + 60_000 }).reason, 'no-price-change');
  const none = { ...at(10_000, soon), view: { current: { factorBps: 11_000 }, next: null }, needBy: now + 60_000 };
  assert.equal(planPurchase(none).reason, 'no-change-announced');
});

test('the live 242,000 settlement checks out on every line', () => {
  const r = verifySettlement(settled.record, { payer: '0.0.10319277', payTo: '0.0.10181166', amount: 242_000n });
  assert.equal(r.ok, true, JSON.stringify(r.checks));
  assert.equal(r.checks.length, 5);
});

test('a settlement that credits the payee one tinybar less, or a different payee, fails by name', () => {
  const short = verifySettlement(settled.record, { payer: '0.0.10319277', payTo: '0.0.10181166', amount: 242_001n });
  assert.equal(short.ok, false);
  assert.deepEqual(short.checks.filter((c) => !c.ok).map((c) => c.check), [
    'payee 0.0.10181166 credited 242001',
    'buyer 0.0.10319277 debited at least 242001',
  ]);
  // Exact means exact: a payee credited more than the agreed amount is a different payment.
  const over = verifySettlement(settled.record, { payer: '0.0.10319277', payTo: '0.0.10181166', amount: 241_999n });
  assert.deepEqual(over.checks.filter((c) => !c.ok).map((c) => c.check), ['payee 0.0.10181166 credited 241999']);
  const other = verifySettlement(settled.record, { payer: '0.0.10319277', payTo: '0.0.10181137', amount: 242_000n });
  assert.equal(other.ok, false);
  const failed = verifySettlement({ ...settled.record, result: 'INSUFFICIENT_PAYER_BALANCE' }, { payer: '0.0.10319277', payTo: '0.0.10181166', amount: 242_000n });
  assert.deepEqual(failed.checks.filter((c) => !c.ok).map((c) => c.check), ['result SUCCESS']);
  const noMemo = verifySettlement({ ...settled.record, memo_base64: '' }, { payer: '0.0.10319277', payTo: '0.0.10181166', amount: 242_000n });
  assert.equal(noMemo.ok, false);
  assert.equal(verifySettlement(null, { payer: 'a', payTo: 'b', amount: 1n }).ok, false);
});
