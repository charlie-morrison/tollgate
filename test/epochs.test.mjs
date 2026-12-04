import { test } from 'node:test';
import assert from 'node:assert/strict';

import { PriceBook, PriceBookError, DEFAULT_GRACE_MS } from '../src/epochs.mjs';
import { BASE_EPOCH } from '../src/meter.mjs';

const T = Date.UTC(2026, 11, 3, 18, 0, 0);
const S = 1_000;

function bookWithSwitch({ graceMs = DEFAULT_GRACE_MS } = {}) {
  const book = new PriceBook({ graceMs });
  book.announce({ epoch: 1, factorBps: 11_000, effectiveAt: T + 30 * S }, T);
  book.confirm(1, T);
  return book;
}

test('a new book starts at the base schedule', () => {
  const book = new PriceBook();
  assert.deepEqual(book.current(T), BASE_EPOCH);
  assert.deepEqual(book.acceptable(T), [BASE_EPOCH]);
  assert.equal(book.graceMs, 120_000);
});

test('an announced epoch is not live until its instant, and is live at it', () => {
  const book = bookWithSwitch();
  assert.equal(book.current(T + 30 * S - 1).epoch, 0);
  assert.deepEqual(book.view(T + 10 * S).next, {
    epoch: 1,
    factorBps: 11_000,
    effectiveAt: new Date(T + 30 * S).toISOString(),
  });
  assert.deepEqual(book.current(T + 30 * S), { epoch: 1, factorBps: 11_000 });
  assert.equal(book.view(T + 30 * S).next, null);
});

test('the replaced epoch is honoured for the grace window, then not', () => {
  const book = bookWithSwitch();
  const switchAt = T + 30 * S;
  assert.deepEqual(
    book.acceptable(switchAt + 1).map((e) => e.epoch),
    [1, 0],
    'current first, then the one a buyer may have just signed',
  );
  assert.deepEqual(book.acceptable(switchAt + DEFAULT_GRACE_MS - 1).map((e) => e.epoch), [1, 0]);
  assert.deepEqual(book.acceptable(switchAt + DEFAULT_GRACE_MS).map((e) => e.epoch), [1]);
});

test('grace runs from the announced switch, not from when a request noticed it', () => {
  // Nobody touches the book until 100 s after the switch. A grace measured from first
  // observation would stay open until 220 s; the published one closes at 120 s.
  const book = bookWithSwitch();
  const switchAt = T + 30 * S;
  assert.deepEqual(book.acceptable(switchAt + 100 * S).map((e) => e.epoch), [1, 0]);
  assert.deepEqual(book.acceptable(switchAt + 120 * S).map((e) => e.epoch), [1]);
  assert.equal(
    book.view(switchAt + 100 * S).stillAccepted.until,
    new Date(switchAt + 120 * S).toISOString(),
  );
});

test('a zero grace means the old price dies at the switch', () => {
  const book = bookWithSwitch({ graceMs: 0 });
  assert.deepEqual(book.acceptable(T + 30 * S).map((e) => e.epoch), [1]);
});

test('only the next epoch number can be announced, one at a time', () => {
  const book = new PriceBook();
  assert.throws(
    () => book.announce({ epoch: 2, factorBps: 11_000, effectiveAt: T + S }, T),
    /next epoch must be 1/,
  );
  book.announce({ epoch: 1, factorBps: 11_000, effectiveAt: T + S }, T);
  book.confirm(1, T);
  assert.throws(
    () => book.announce({ epoch: 2, factorBps: 12_000, effectiveAt: T + 2 * S }, T),
    /already pending/,
  );
  // After the switch, 2 is next.
  book.announce({ epoch: 2, factorBps: 12_000, effectiveAt: T + 3 * S }, T + 2 * S);
  book.confirm(2, T + 2 * S);
  assert.equal(book.current(T + 3 * S).epoch, 2);
});

test('a change already in effect when announced is refused', () => {
  const book = new PriceBook();
  assert.throws(
    () => book.announce({ epoch: 1, factorBps: 11_000, effectiveAt: T }, T),
    /in the future/,
  );
  assert.throws(
    () => book.announce({ epoch: 1, factorBps: 11_000, effectiveAt: T - 1 }, T),
    /in the future/,
  );
  assert.throws(
    () => book.announce({ epoch: 1, factorBps: 0, effectiveAt: T + S }, T),
    PriceBookError,
  );
});

test('a pending epoch can be withdrawn before it takes effect, never after', () => {
  const book = bookWithSwitch();
  book.cancel(1, T + 29 * S);
  assert.equal(book.current(T + 60 * S).epoch, 0, 'withdrawn change never happens');
  assert.equal(book.view(T + 60 * S).next, null);

  const late = bookWithSwitch();
  assert.throws(() => late.cancel(1, T + 30 * S), /not pending/);
  assert.throws(() => new PriceBook().cancel(1, T), /not pending/);
});

test('the clock is an argument, and a bad one is refused', () => {
  const book = new PriceBook();
  for (const bad of [undefined, null, 1.5, -1, '1']) {
    assert.throws(() => book.current(bad), /epoch milliseconds/);
  }
  assert.throws(() => new PriceBook({ graceMs: -1 }), /graceMs/);
  assert.throws(() => new PriceBook({ initial: { epoch: 0, factorBps: 0 } }), /factorBps/);
});

test('quotes and payments are counted per epoch, and a new epoch starts empty', () => {
  const book = bookWithSwitch();
  assert.deepEqual(book.window(0), { quotes: 0, paid: 0 });
  book.recordQuote(0, T + S);
  book.recordQuote(0, T + 2 * S);
  book.recordPaid(0, T + 3 * S);
  assert.deepEqual(book.window(0), { quotes: 2, paid: 1 });
  assert.deepEqual(book.window(1), { quotes: 0, paid: 0 });
  // After the switch, quotes count to epoch 1 and a grace payment still to epoch 0.
  assert.equal(book.recordQuote(1, T + 31 * S), true);
  assert.equal(book.recordPaid(0, T + 32 * S), true);
  assert.deepEqual(book.window(0), { quotes: 2, paid: 2 });
  assert.deepEqual(book.window(1), { quotes: 1, paid: 0 });
});

test('an epoch no longer tracked is not counted, and says so instead of throwing', () => {
  const book = bookWithSwitch();
  book.recordQuote(0, T);
  book.announce({ epoch: 2, factorBps: 12_000, effectiveAt: T + 300 * S }, T + 200 * S);
  book.confirm(2, T + 200 * S);
  // At the second switch epoch 0 is two behind: its counters are dropped.
  assert.equal(book.recordPaid(0, T + 301 * S), false);
  assert.deepEqual(book.window(0), { quotes: 0, paid: 0 });
  assert.equal(book.recordQuote(7, T + 301 * S), false, 'a future epoch is not counted either');
});

test('an unconfirmed epoch never takes effect, however late the book is read', () => {
  // The announcement has not reached the public record yet: the old price stands even
  // long after the announced instant, and is not shown to buyers as coming.
  const book = new PriceBook();
  book.announce({ epoch: 1, factorBps: 11_000, effectiveAt: T + 30 * S }, T);
  assert.equal(book.current(T + 31 * S).epoch, 0);
  assert.deepEqual(book.acceptable(T + 31 * S), [BASE_EPOCH]);
  assert.equal(book.view(T + 10 * S).next, null);
  assert.equal(book.hasPending(T + 31 * S), true);
  // So it can still be withdrawn after that instant, which is what a starved agent needs.
  book.cancel(1, T + 31 * S);
  assert.equal(book.hasPending(T + 31 * S), false);
  assert.equal(book.current(T + 60 * S).epoch, 0);
});

test('a late confirmation switches at the announced instant, grace included', () => {
  const book = new PriceBook();
  book.announce({ epoch: 1, factorBps: 11_000, effectiveAt: T + 30 * S }, T);
  assert.throws(() => book.confirm(2, T + 5 * S), /not pending/, 'a record for another epoch confirms nothing');
  assert.equal(book.current(T + 31 * S).epoch, 0);
  book.confirm(1, T + 40 * S); // record existed before T+30 s; this run only learnt it late
  assert.equal(book.current(T + 40 * S).epoch, 1);
  // Grace runs from T+30 s, the public instant, not from the confirmation.
  assert.equal(book.acceptable(T + 30 * S + 120 * S - 1).length, 2);
  assert.equal(book.acceptable(T + 30 * S + 120 * S).length, 1);
  assert.throws(() => book.confirm(1, T + 41 * S), /not pending/);
  assert.throws(() => new PriceBook().confirm(1, T), /not pending/);
});
