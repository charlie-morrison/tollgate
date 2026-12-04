import { test } from 'node:test';
import assert from 'node:assert/strict';

import { PriceBook } from '../src/epochs.mjs';
import { DEFAULT_LIMITS } from '../src/pricing.mjs';
import {
  MAX_PRICE_MESSAGE_BYTES,
  PRICE_SCHEMA,
  PriceAnnouncementError,
  encodeAnnouncement,
  tick,
} from '../src/pricing-agent.mjs';

const T = Date.UTC(2026, 11, 3, 19, 0, 0);
const S = 1_000;

/** A book whose epoch 0 window shows strong demand: 5 quotes, 4 paid. */
function busyBook() {
  const book = new PriceBook();
  for (let i = 0; i < 5; i++) book.recordQuote(0, T);
  for (let i = 0; i < 4; i++) book.recordPaid(0, T);
  return book;
}

function fakeClock(start) {
  let t = start;
  const clock = () => t;
  clock.advance = (ms) => {
    t += ms;
  };
  return clock;
}

function recordingPublisher({ consensusDelayMs = 3 * S, clock, fail = null } = {}) {
  const sent = [];
  const publish = async (message) => {
    sent.push(message);
    if (fail) throw fail;
    return { sequenceNumber: sent.length, consensusAt: clock() + consensusDelayMs };
  };
  return { sent, publish };
}

test('holds, and publishes nothing, when the policy says hold', async () => {
  const clock = fakeClock(T);
  const book = new PriceBook();
  const pub = recordingPublisher({ clock });
  const r = await tick({ book, clock, publish: pub.publish });
  assert.equal(r.action, 'hold');
  assert.equal(r.reason, 'small-sample');
  assert.equal(pub.sent.length, 0);
  assert.equal(book.view(T).next, null);
});

test('a change is announced on the ledger before it takes effect', async () => {
  const clock = fakeClock(T);
  const book = busyBook();
  const pub = recordingPublisher({ clock });
  const r = await tick({ book, clock, publish: pub.publish });

  assert.equal(r.action, 'announced');
  assert.equal(pub.sent.length, 1);
  const m = pub.sent[0];
  assert.equal(m.schema, PRICE_SCHEMA);
  assert.equal(m.source, 'gateway', 'a live window is labelled as one');
  assert.equal(m.epoch, 1);
  assert.equal(m.factorBps, 11_000);
  assert.equal(m.previousFactorBps, 10_000);
  assert.equal(m.effectiveAt, new Date(T + 30 * S).toISOString());
  assert.deepEqual(m.window, { quotes: 5, paid: 4 });
  assert.equal(m.reason, 'demand-high');
  assert.ok(r.receipt.consensusAt < T + 30 * S);

  // Pending, not live: the old price still quotes until the announced instant.
  assert.equal(book.current(T + 29 * S).factorBps, 10_000);
  assert.equal(book.current(T + 30 * S).factorBps, 11_000);
});

test('the published window and limits reproduce the decision', async () => {
  // The point of publishing them: a stranger re-runs the policy and gets our answer.
  const { nextFactor } = await import('../src/pricing.mjs');
  const clock = fakeClock(T);
  const pub = recordingPublisher({ clock });
  await tick({ book: busyBook(), clock, publish: pub.publish, limits: { maxStepBps: 700 } });
  const m = pub.sent[0];
  const replay = nextFactor({ factorBps: m.previousFactorBps, window: m.window, limits: m.limits });
  assert.equal(replay.factorBps, m.factorBps);
  assert.equal(replay.reason, m.reason);
});

test('a failed publication withdraws the change: no record, no change', async () => {
  const clock = fakeClock(T);
  const book = busyBook();
  const pub = recordingPublisher({ clock, fail: new Error('INSUFFICIENT_PAYER_BALANCE') });
  const r = await tick({ book, clock, publish: pub.publish });
  assert.equal(r.action, 'withdrawn');
  assert.match(r.reason, /INSUFFICIENT_PAYER_BALANCE/);
  assert.equal(book.view(T).next, null);
  assert.equal(book.current(T + 60 * S).factorBps, 10_000, 'the price never moved');
});

test('consensus at or after the effective instant withdraws the change', async () => {
  const clock = fakeClock(T);
  const book = busyBook();
  const pub = recordingPublisher({ clock, consensusDelayMs: 30 * S });
  const r = await tick({ book, clock, publish: pub.publish });
  assert.equal(r.action, 'withdrawn');
  assert.match(r.reason, /not before/);
  assert.equal(book.current(T + 60 * S).factorBps, 10_000);
});

test('a publisher that never answers is cut off before the notice runs out', { timeout: 5_000 }, async () => {
  const book = busyBook();
  const clock = () => Date.now();
  const started = Date.now();
  const r = await tick({
    book,
    clock,
    publish: () => new Promise(() => {}),
    // Wall-clock test, so room for a loaded machine: the price book, not this timer, is
    // what keeps an unrecorded change from applying (see the starved-loop tests below).
    noticeMs: 2_000,
    publishTimeoutMs: 100,
  });
  assert.equal(r.action, 'withdrawn');
  assert.match(r.reason, /not confirmed within 100 ms/);
  assert.ok(Date.now() - started < 2_000);
  assert.equal(book.view(Date.now()).next, null);
});

test('a receipt without a consensus time is not proof of announcement', async () => {
  const clock = fakeClock(T);
  const book = busyBook();
  const r = await tick({ book, clock, publish: async () => ({ sequenceNumber: 7 }) });
  assert.equal(r.action, 'withdrawn');
  assert.match(r.reason, /no consensus timestamp/);
});

test('a scripted window says so on the ledger, and the label is checked', async () => {
  const clock = fakeClock(T);
  const pub = recordingPublisher({ clock });
  await tick({ book: busyBook(), clock, publish: pub.publish, source: 'scripted-demo' });
  assert.equal(pub.sent[0].source, 'scripted-demo');
  for (const bad of ['', 'Gateway', 'x'.repeat(40), 7, 'a b']) {
    await assert.rejects(
      tick({ book: busyBook(), clock, publish: pub.publish, source: bad }),
      /source must be/,
    );
  }
});

test('one change at a time: a pending epoch holds the next tick', async () => {
  const clock = fakeClock(T);
  const book = busyBook();
  const pub = recordingPublisher({ clock });
  await tick({ book, clock, publish: pub.publish });
  clock.advance(5 * S);
  const r = await tick({ book, clock, publish: pub.publish });
  assert.equal(r.action, 'hold');
  assert.equal(r.reason, 'already-pending');
  assert.equal(pub.sent.length, 1);
});

test('after a switch the new epoch starts with an empty window', async () => {
  const clock = fakeClock(T);
  const book = busyBook();
  const pub = recordingPublisher({ clock });
  await tick({ book, clock, publish: pub.publish });
  clock.advance(31 * S);
  const r = await tick({ book, clock, publish: pub.publish });
  assert.equal(r.action, 'hold');
  assert.equal(r.reason, 'small-sample');
  assert.deepEqual(r.window, { quotes: 0, paid: 0 });
});

test('the agent refuses to run without somewhere to announce, or with no notice', async () => {
  const book = busyBook();
  await assert.rejects(tick({ book }), /nowhere to announce/);
  await assert.rejects(tick({ book, publish: async () => ({}), noticeMs: 0 }), /noticeMs/);
  await assert.rejects(
    tick({ book, publish: async () => ({}), noticeMs: 1_000, publishTimeoutMs: 1_000 }),
    /shorter than the notice/,
  );
  await assert.rejects(
    tick({ book, publish: async () => ({}), limits: { minFactorBps: 6_000 } }),
    /settlement fee/,
  );
});

test('an announcement stays one consensus message, limits included', () => {
  const m = {
    schema: PRICE_SCHEMA,
    epoch: 999_999,
    factorBps: 30_000,
    previousEpoch: 999_998,
    previousFactorBps: 29_000,
    effectiveAt: new Date(T).toISOString(),
    source: 'scripted-demo-xxxxxxxxxxxxxxxxxx',
    reason: 'demand-high',
    window: { quotes: 9_999_999, paid: 9_999_999 },
    conversionBps: 10_000,
    limits: { ...DEFAULT_LIMITS },
    policy: 'tollgate src/pricing.mjs nextFactor',
  };
  assert.ok(encodeAnnouncement(m).length <= MAX_PRICE_MESSAGE_BYTES);
  assert.throws(() => encodeAnnouncement({ ...m, pad: 'x'.repeat(900) }), PriceAnnouncementError);
});

test('a publication confirmed after the announced instant cannot have applied the price early', async () => {
  // A starved event loop: the publisher answers, with a consensus time AFTER the announced
  // instant, and by then the clock is past it too. The old code had to throw here, because
  // the change was already live without a record. Now it was never live.
  const clock = fakeClock(T);
  const book = busyBook();
  const r = await tick({
    book,
    clock,
    publish: async () => {
      clock.advance(45 * S);
      return { sequenceNumber: 1, consensusAt: T + 40 * S };
    },
    publishTimeoutMs: 60 * S, // timers are not trusted here; the book is
    noticeMs: 90 * S,
  });
  assert.equal(r.action, 'announced', 'consensus at T+40 s is before the instant T+90 s');

  const late = busyBook();
  const clock2 = fakeClock(T);
  const r2 = await tick({
    book: late,
    clock: clock2,
    publish: async () => {
      clock2.advance(45 * S);
      return { sequenceNumber: 1, consensusAt: T + 44 * S };
    },
  });
  assert.equal(r2.action, 'withdrawn');
  assert.equal(late.current(clock2()).factorBps, 10_000, 'never applied, even for a moment');
  assert.equal(late.hasPending(clock2()), false);
});

test('between announcing and the record, buyers are still quoted the old price only', async () => {
  const clock = fakeClock(T);
  const book = busyBook();
  let seenDuring;
  await tick({
    book,
    clock,
    publish: async () => {
      seenDuring = book.view(clock());
      return { sequenceNumber: 1, consensusAt: T + 3 * S };
    },
  });
  assert.equal(seenDuring.next, null, 'not shown as coming before it is on the record');
  assert.equal(book.view(T).next.factorBps, 11_000, 'shown once confirmed');
});
