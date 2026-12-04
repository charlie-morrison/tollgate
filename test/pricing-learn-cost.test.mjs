import { test } from 'node:test';
import assert from 'node:assert/strict';

import { configFromEnv, pricingLoop } from '../src/server.mjs';
import { PriceBook } from '../src/epochs.mjs';
import { MEASURED_ANNOUNCE_COST } from '../src/pricing.mjs';

const PRICED = {
  TOLLGATE_PAY_TO: '0.0.7',
  TOLLGATE_FEE_PAYER: '0.0.9',
  HEDERA_OPERATOR_ID: '0.0.5',
  HEDERA_OPERATOR_KEY: 'k'.repeat(64),
  TOLLGATE_PRICE_TOPIC: '0.0.11717518',
};
const DEFAULT = MEASURED_ANNOUNCE_COST.tinybar;

/** A mirror consensus timestamp ("seconds.nanos") for a time in ms. */
const ts = (ms) => `${Math.floor(ms / 1000)}.${String((ms % 1000) * 1_000_000).padStart(9, '0')}`;

function fill(book, epoch, quotes, paid, at) {
  for (let i = 0; i < quotes; i++) book.recordQuote(epoch, at);
  for (let i = 0; i < paid; i++) book.recordPaid(epoch, at);
}

/**
 * A loop whose book pays for one raise under the 1,200,000 default (62 quotes / 60 paid),
 * with a fake mirror. `costs(consensusAt, call)` returns the operator's cost lines.
 */
function run({ env = {}, costs }) {
  const T = Date.UTC(2026, 11, 4, 17, 0, 0);
  let now = T;
  const book = new PriceBook();
  fill(book, 0, 62, 60, T);
  const sent = [];
  let consensusAt = null;
  const publish = async (m) => {
    sent.push(m);
    consensusAt = now + 1_234;
    return { sequenceNumber: sent.length, consensusAt };
  };
  const reads = [];
  const readCosts = async (since) => {
    reads.push(since);
    return costs(consensusAt, reads.length);
  };
  const lines = { log: [], error: [] };
  const log = { log: (...a) => lines.log.push(a.join(' ')), error: (...a) => lines.error.push(a.join(' ')) };
  const pricing = configFromEnv({ ...PRICED, ...env }).pricing;
  const loop = pricingLoop({ book, pricing, publish, readCosts, log, clock: () => now });
  return { T, book, sent, reads, lines, loop, advance: (ms) => (now += ms) };
}

const measured = (msg, query) => (at) => [
  { kind: 'hcs-message', at: ts(at), amount: BigInt(msg) },
  { kind: 'query-payment', at: ts(at + 1_400), amount: BigInt(query) },
];

test('after announcing, the loop reads what it cost from the mirror and holds to it', async () => {
  const r = run({ costs: measured(1_250_000, 210_000) });
  assert.equal((await r.loop.tickOnce()).action, 'announced');
  assert.equal(r.reads.length, 0, 'nothing to read before the first announcement');

  r.advance(31_000);
  fill(r.book, 1, 62, 60, r.T + 31_000);
  const next = await r.loop.tickOnce();
  assert.equal(r.loop.limits().announceCostTinybar, 1_460_000);
  assert.match(r.lines.log.join('\n'), /1250000 \+ 210000 = 1460000 tinybar/);
  // The read starts a second before the announcement's consensus.
  assert.equal(r.reads[0], Math.floor((r.T + 1_234) / 1000) - 1);
  // The same 60-payer demand no longer pays for a raise: 60 x 20,000 < 1,460,000.
  assert.equal(next.action, 'hold');
  assert.equal(next.reason, 'payback');
});

test('the learnt cost travels in the next announcement', async () => {
  const r = run({ costs: measured(1_250_000, 210_000) });
  await r.loop.tickOnce();
  r.advance(31_000);
  fill(r.book, 1, 80, 80, r.T + 31_000); // 80 x 20,000 = 1,600,000 pays
  assert.equal((await r.loop.tickOnce()).action, 'announced');
  assert.equal(r.sent[1].limits.announceCostTinybar, 1_460_000);
});

test('a mirror that has not caught up is asked again on the next ticks', async () => {
  const late = (at, call) => (call < 3 ? [] : measured(1_300_000, 210_000)(at));
  const r = run({ costs: late });
  await r.loop.tickOnce();
  for (let i = 0; i < 2; i++) {
    r.advance(15_000);
    await r.loop.tickOnce();
    assert.equal(r.loop.limits().announceCostTinybar, DEFAULT);
  }
  r.advance(15_000);
  await r.loop.tickOnce();
  assert.equal(r.loop.limits().announceCostTinybar, 1_510_000);
  assert.equal(r.reads.length, 3);
});

test('a message without its query payment, or a mirror that never shows it, teaches nothing', async () => {
  const onlyMsg = (at) => [{ kind: 'hcs-message', at: ts(at), amount: 1_300_000n }];
  const wrongTime = (at) => measured(1_300_000, 210_000)(at + 5_000);
  for (const costs of [onlyMsg, wrongTime, () => []]) {
    const r = run({ costs });
    await r.loop.tickOnce();
    for (let i = 0; i < 6; i++) {
      r.advance(15_000);
      await r.loop.tickOnce();
    }
    assert.equal(r.loop.limits().announceCostTinybar, DEFAULT);
    assert.equal(r.reads.length, 5, 'gives up after five reads');
    assert.match(r.lines.error.join('\n'), /not found on the mirror; not learnt/);
  }
});

test('a query payment long after the message is not taken as its own', async () => {
  const far = (at) => [
    { kind: 'hcs-message', at: ts(at), amount: 1_300_000n },
    { kind: 'query-payment', at: ts(at + 45_000), amount: 210_000n },
  ];
  const r = run({ costs: far });
  await r.loop.tickOnce();
  r.advance(15_000);
  await r.loop.tickOnce();
  assert.equal(r.loop.limits().announceCostTinybar, DEFAULT);
});

test('a cheaper record never lowers the cost in use', async () => {
  const r = run({ costs: measured(700_000, 150_000) });
  await r.loop.tickOnce();
  r.advance(15_000);
  await r.loop.tickOnce();
  assert.equal(r.reads.length, 1);
  assert.equal(r.loop.limits().announceCostTinybar, DEFAULT);
});

test('an owner who switched the rule off keeps it off, and the mirror is not asked', async () => {
  const r = run({ env: { TOLLGATE_PRICE_ANNOUNCE_COST: '0' }, costs: measured(1_250_000, 210_000) });
  assert.equal((await r.loop.tickOnce()).action, 'announced');
  r.advance(15_000);
  await r.loop.tickOnce();
  assert.equal(r.loop.limits().announceCostTinybar, 0);
  assert.equal(r.reads.length, 0);
});

test('a mirror error is loud, and the read is tried again', async () => {
  const flaky = (at, call) => {
    if (call === 1) throw new Error('mirror returned 503');
    return measured(1_250_000, 210_000)(at);
  };
  const r = run({ costs: flaky });
  await r.loop.tickOnce();
  r.advance(15_000);
  await r.loop.tickOnce();
  assert.match(r.lines.error.join('\n'), /503/);
  r.advance(15_000);
  await r.loop.tickOnce();
  assert.equal(r.loop.limits().announceCostTinybar, 1_460_000);
});

test('reading the limits cannot change them', () => {
  const r = run({ costs: () => [] });
  r.loop.limits().announceCostTinybar = 1;
  assert.equal(r.loop.limits().announceCostTinybar, DEFAULT);
});
