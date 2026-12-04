import { test } from 'node:test';
import assert from 'node:assert/strict';

import { handleRequest, ReplayGuard } from '../src/handler.mjs';
import { PriceBook } from '../src/epochs.mjs';

const CONFIG = {
  payTo: '0.0.10181166',
  facilitator: { url: 'https://facilitator.example', feePayer: '0.0.7162784' },
};
const T = Date.UTC(2026, 11, 3, 18, 0, 0);
const S = 1_000;
const SWITCH = T + 30 * S;
const URL_1 = 'http://svc.example/query?records=1';

// records=1, summary: 220,000 tinybar at the base schedule, 242,000 at factor 1.1.
const OLD = '220000';
const NEW = '242000';

function encode(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64');
}

/** A book that moves from epoch 0 to epoch 1 (x1.1) at SWITCH. */
function switchingBook() {
  const book = new PriceBook();
  book.announce({ epoch: 1, factorBps: 11_000, effectiveAt: SWITCH }, T);
  book.confirm(1, T);
  return book;
}

/**
 * A facilitator stub that behaves like the real one on the only property that matters
 * here: a signed transfer satisfies requirements only if the amounts agree.
 */
function run({ at, book, signedAmount = null, url = URL_1, extra = {} }) {
  const calls = [];
  const deps = {
    now: () => at,
    verify: async ({ requirements }) => {
      calls.push(requirements.amount);
      const ok = requirements.amount === signedAmount;
      return { isValid: ok, invalidReason: ok ? null : 'amount_mismatch', payer: '0.0.9', raw: {} };
    },
    settle: async () => ({ success: true, transactionId: '0.0.7162784@1.1', errorReason: null }),
  };
  const payment =
    signedAmount === null ? null : encode({ payload: { transaction: `tx-${signedAmount}-${at}` }, ...extra });
  return handleRequest({
    method: 'GET',
    url,
    getHeader: (n) => (n === 'x-payment' ? payment : null),
    config: CONFIG,
    replayGuard: new ReplayGuard(),
    serve: async () => ({ rows: [] }),
    priceBook: book,
    deps,
  }).then((res) => ({ res, calls }));
}

test('the quote is made under the live epoch and says which one', async () => {
  const { res } = await run({ at: SWITCH + S, book: switchingBook() });
  assert.equal(res.status, 402);
  assert.equal(res.body.accepts[0].maxAmountRequired, NEW);
  assert.equal(res.body.schedule.epoch, 1);
  assert.equal(res.body.schedule.factorBps, 11_000);
});

test('an announced change travels with the quote before it happens', async () => {
  const { res } = await run({ at: T + 10 * S, book: switchingBook() });
  assert.equal(res.body.accepts[0].maxAmountRequired, OLD, 'still the old price');
  assert.deepEqual(res.body.pricing.next, {
    epoch: 1,
    factorBps: 11_000,
    effectiveAt: new Date(SWITCH).toISOString(),
  });
});

test('a buyer who signed the old price just before the switch is served', async () => {
  const { res, calls } = await run({ at: SWITCH + 20 * S, book: switchingBook(), signedAmount: OLD });
  assert.equal(res.status, 200);
  assert.deepEqual(calls, [NEW, OLD], 'our current offer first, then the one still honoured');
  assert.deepEqual(res.body.pricedUnder, { epoch: 0, factorBps: 10_000 });
  assert.equal(res.body.charged.amount, OLD);
});

test('after the grace window the old price is refused and re-quoted', async () => {
  const at = SWITCH + 120 * S;
  const { res, calls } = await run({ at, book: switchingBook(), signedAmount: OLD });
  assert.equal(res.status, 402);
  assert.equal(res.body.error, 'payment rejected');
  assert.deepEqual(calls, [NEW], 'the expired epoch is not even tried');
  assert.equal(res.body.accepts[0].maxAmountRequired, NEW, 'the rejection carries the new price');
});

test('a buyer paying the new price matches on the first offer', async () => {
  const { res, calls } = await run({ at: SWITCH + 5 * S, book: switchingBook(), signedAmount: NEW });
  assert.equal(res.status, 200);
  assert.deepEqual(calls, [NEW]);
  assert.deepEqual(res.body.pricedUnder, { epoch: 1, factorBps: 11_000 });
});

test('a buyer cannot name an epoch: an envelope claiming the old one changes nothing', async () => {
  const at = SWITCH + 200 * S;
  const { res, calls } = await run({
    at,
    book: switchingBook(),
    signedAmount: OLD,
    extra: { epoch: 0, pricing: { epoch: 0 }, accepted: { epoch: 0, amount: OLD } },
  });
  assert.equal(res.status, 402);
  assert.deepEqual(calls, [NEW]);
});

test('/schedule shows the live epoch and the one still honoured', async () => {
  const { res } = await run({
    at: SWITCH + 60 * S,
    book: switchingBook(),
    url: 'http://svc.example/schedule',
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.schedule.epoch, 1);
  assert.deepEqual(res.body.pricing.current, { epoch: 1, factorBps: 11_000 });
  assert.deepEqual(res.body.pricing.stillAccepted, {
    epoch: 0,
    factorBps: 10_000,
    until: new Date(SWITCH + 120 * S).toISOString(),
  });
});

test('discovery advertises the live price, not the base one', async () => {
  const { res } = await run({
    at: SWITCH + S,
    book: switchingBook(),
    url: 'http://svc.example/.well-known/x402',
  });
  assert.equal(res.status, 200);
  assert.ok(JSON.stringify(res.body).includes(`"${NEW}"`), 'reference offer is at the epoch price');
  assert.ok(!JSON.stringify(res.body).includes(`"${OLD}"`));
});

test('without a price book nothing about the response changes', async () => {
  const { res } = await run({ at: T, book: null });
  assert.equal(res.body.accepts[0].maxAmountRequired, OLD);
  assert.equal('pricing' in res.body, false);
  assert.equal('epoch' in res.body.schedule, false);
  const paid = await run({ at: T, book: null, signedAmount: OLD });
  assert.equal(paid.res.status, 200);
  assert.equal('pricedUnder' in paid.res.body, false);
});

test('a free quote and a settled payment are counted against the right epochs', async () => {
  const book = switchingBook();
  await run({ at: T + 10 * S, book });                         // quote under 0
  await run({ at: SWITCH + 2 * S, book });                     // quote under 1
  await run({ at: SWITCH + 3 * S, book, signedAmount: OLD });  // grace payment: epoch 0
  await run({ at: SWITCH + 4 * S, book, signedAmount: NEW });  // paid under 1
  assert.deepEqual(book.window(0), { quotes: 1, paid: 1 });
  assert.deepEqual(book.window(1), { quotes: 1, paid: 1 });
});

test('rejected payments and non-quote paths count nothing', async () => {
  const book = switchingBook();
  await run({ at: SWITCH + 200 * S, book, signedAmount: OLD });     // rejected after grace
  await run({ at: SWITCH + 200 * S, book, url: 'http://svc.example/schedule' });
  await run({ at: SWITCH + 200 * S, book, url: 'http://svc.example/query?records=abc' });
  assert.deepEqual(book.window(1), { quotes: 0, paid: 0 });
});
