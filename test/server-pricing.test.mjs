import { test } from 'node:test';
import assert from 'node:assert/strict';

import { configFromEnv, createTollgate, pricingLoop } from '../src/server.mjs';
import { handleRequest, ReplayGuard } from '../src/handler.mjs';
import { PriceBook } from '../src/epochs.mjs';
import { DEFAULT_LIMITS, MEASURED_ANNOUNCE_COST } from '../src/pricing.mjs';

const BASE = { TOLLGATE_PAY_TO: '0.0.7', TOLLGATE_FEE_PAYER: '0.0.9' };
const OP = { HEDERA_OPERATOR_ID: '0.0.5', HEDERA_OPERATOR_KEY: 'k'.repeat(64) };
const PRICED = { ...BASE, ...OP, TOLLGATE_PRICE_TOPIC: '0.0.11717518' };

test('no price topic, no pricing agent', () => {
  assert.equal(configFromEnv(BASE).pricing, null);
});

test('a price topic without an operator is refused: no announcement, no change', () => {
  assert.throws(
    () => configFromEnv({ ...BASE, TOLLGATE_PRICE_TOPIC: '0.0.1' }),
    /announced before it applies/,
  );
});

test('an operator key with neither receipts nor pricing to do is refused', () => {
  assert.throws(() => configFromEnv({ ...BASE, ...OP }), /a key with no job/);
});

test('pricing alone is a valid job for the operator, with safe defaults', () => {
  const cfg = configFromEnv(PRICED);
  assert.equal(cfg.receipts, null, 'pricing does not switch receipt writing on');
  assert.equal(cfg.pricing.topicId, '0.0.11717518');
  assert.deepEqual(cfg.pricing.limits, {
    ...DEFAULT_LIMITS,
    announceCostTinybar: MEASURED_ANNOUNCE_COST.tinybar, // the gateway knows what saying it costs
  });
  assert.equal(cfg.pricing.intervalMs, 60_000);
  assert.equal(cfg.pricing.noticeMs, 30_000);
  assert.equal(cfg.pricing.graceMs, 120_000);
  assert.equal(cfg.pricing.source, 'gateway');
});

test('a run whose buyers are our own accounts labels its windows, checked at boot', async () => {
  const cfg = configFromEnv({ ...PRICED, TOLLGATE_PRICE_SOURCE: 'testnet-self-buyer' });
  assert.equal(cfg.pricing.source, 'testnet-self-buyer');
  assert.throws(() => configFromEnv({ ...PRICED, TOLLGATE_PRICE_SOURCE: 'Real Demand' }), /lowercase label/);

  const at = Date.UTC(2026, 11, 3, 19);
  const sent = [];
  const { tickOnce } = pricingLoop({
    book: busyBook(at),
    pricing: cfg.pricing,
    publish: async (m) => {
      sent.push(m);
      return { sequenceNumber: 1, consensusAt: at + 1_000 };
    },
    log: quietLog(),
    clock: () => at,
  });
  assert.equal((await tickOnce()).action, 'announced');
  assert.equal(sent[0].source, 'testnet-self-buyer', 'the label reaches the ledger message');
});

test('pricing limits come from the environment and are checked at boot', () => {
  const cfg = configFromEnv({ ...PRICED, TOLLGATE_PRICE_MAX_BPS: '15000', TOLLGATE_PRICE_STEP_BPS: '500' });
  assert.equal(cfg.pricing.limits.maxFactorBps, 15_000);
  assert.equal(cfg.pricing.limits.maxStepBps, 500);
  assert.throws(() => configFromEnv({ ...PRICED, TOLLGATE_PRICE_MIN_BPS: '6000' }), /settlement fee/);
  assert.throws(() => configFromEnv({ ...PRICED, TOLLGATE_PRICE_STEP_BPS: '1.5' }), /whole number/);
  assert.throws(() => configFromEnv({ ...PRICED, TOLLGATE_PRICE_NOTICE_MS: 'soon' }), /whole number/);
  assert.throws(() => configFromEnv({ ...PRICED, TOLLGATE_PRICE_INTERVAL_MS: '10' }), /at least 1000/);
});

test('/health admits the key when it is there for pricing only', async () => {
  const cfg = configFromEnv(PRICED);
  const call = (config) =>
    handleRequest({
      method: 'GET',
      url: 'http://svc.example/health',
      getHeader: () => null,
      config,
      replayGuard: new ReplayGuard(),
      serve: async () => ({}),
      priceBook: config.pricing ? new PriceBook() : null,
      deps: { now: () => Date.UTC(2026, 11, 3) },
    });
  const priced = await call(cfg);
  assert.equal(priced.body.holdsPrivateKey, true);
  assert.deepEqual(priced.body.priceAnnouncements, { topicId: '0.0.11717518', keylessToRead: true });
  const plain = await call(configFromEnv(BASE));
  assert.equal(plain.body.holdsPrivateKey, false);
  assert.equal('priceAnnouncements' in plain.body, false);
});

function quietLog() {
  const lines = { log: [], error: [] };
  return { lines, log: (...a) => lines.log.push(a.join(' ')), error: (...a) => lines.error.push(a.join(' ')) };
}

/**
 * 62 quotes, 60 paid: enough that a one-step raise pays for its announcement under the
 * gateway's default cost (60 x 20,000 = 1,200,000).
 */
function busyBook(at) {
  const book = new PriceBook();
  for (let i = 0; i < 62; i++) book.recordQuote(0, at);
  for (let i = 0; i < 60; i++) book.recordPaid(0, at);
  return book;
}

test('the loop never runs two ticks at once', async () => {
  const at = Date.UTC(2026, 11, 3, 19);
  let release;
  let calls = 0;
  const publish = () => {
    calls += 1;
    return new Promise((r) => {
      release = () => r({ sequenceNumber: 1, consensusAt: at + 1_000 });
    });
  };
  const log = quietLog();
  const pricing = configFromEnv(PRICED).pricing;
  const { tickOnce } = pricingLoop({ book: busyBook(at), pricing, publish, log, clock: () => at });
  const first = tickOnce();
  const second = await tickOnce();
  assert.equal(second.action, 'skipped');
  await new Promise((r) => setImmediate(r));
  release();
  assert.equal((await first).action, 'announced');
  assert.equal(calls, 1);
  assert.equal(log.lines.log.length, 1);
  assert.match(log.lines.log[0], /price announced: .*"factorBps":11000/);
});

test('a tick that throws is logged loudly and the loop survives', async () => {
  const log = quietLog();
  const pricing = { ...configFromEnv(PRICED).pricing, limits: { minFactorBps: 1 } };
  const { tickOnce } = pricingLoop({
    book: new PriceBook(),
    pricing,
    publish: async () => ({}),
    log,
    clock: () => Date.UTC(2026, 11, 3),
  });
  const r = await tickOnce();
  assert.equal(r.action, 'error');
  assert.match(log.lines.error[0], /price tick failed:.*settlement fee/);
  assert.equal((await tickOnce()).action, 'error', 'still ticking');
});

test('a server with pricing configured quotes from its price book', async () => {
  const cfg = configFromEnv(PRICED);
  const book = new PriceBook();
  const server = createTollgate({ config: cfg, priceBook: book });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/schedule`);
    const body = await res.json();
    assert.deepEqual(body.pricing.current, { epoch: 0, factorBps: 10_000 });
    assert.equal(body.schedule.epoch, 0);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('the announcement cost comes from the environment, and 0 is an explicit choice', async () => {
  assert.equal(
    configFromEnv({ ...PRICED, TOLLGATE_PRICE_ANNOUNCE_COST: '1500000' }).pricing.limits.announceCostTinybar,
    1_500_000,
  );
  assert.equal(configFromEnv({ ...PRICED, TOLLGATE_PRICE_PAYBACK_WINDOWS: '3' }).pricing.limits.paybackWindows, 3);
  assert.throws(() => configFromEnv({ ...PRICED, TOLLGATE_PRICE_PAYBACK_WINDOWS: '0' }), /paybackWindows/);
  assert.throws(() => configFromEnv({ ...PRICED, TOLLGATE_PRICE_ANNOUNCE_COST: '9.5e5' }), /whole number/);

  // The 03.12 testnet window (3 quotes, 3 paid) under the default gateway: held, not said.
  const at = Date.UTC(2026, 11, 4, 16);
  const book = new PriceBook();
  for (let i = 0; i < 3; i++) {
    book.recordQuote(0, at);
    book.recordPaid(0, at);
  }
  const sent = [];
  const publish = async (m) => {
    sent.push(m);
    return { sequenceNumber: 1, consensusAt: at + 1_000 };
  };
  const held = pricingLoop({ book, pricing: configFromEnv(PRICED).pricing, publish, log: quietLog(), clock: () => at });
  const r = await held.tickOnce();
  assert.equal(r.action, 'hold');
  assert.equal(r.reason, 'payback');
  assert.equal(sent.length, 0);

  // The same window with the hold switched off is announced, as it was on 03.12.
  const off = configFromEnv({ ...PRICED, TOLLGATE_PRICE_ANNOUNCE_COST: '0' }).pricing;
  const said = pricingLoop({ book, pricing: off, publish, log: quietLog(), clock: () => at });
  assert.equal((await said.tickOnce()).action, 'announced');
  assert.equal(sent.length, 1);
});
