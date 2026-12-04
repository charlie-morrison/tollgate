import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  LedgerError,
  announcementLines,
  costLines,
  readLedger,
  revenueLines,
  summarize,
} from '../src/ledger.mjs';
import { handleRequest, ReplayGuard } from '../src/handler.mjs';
import { configFromEnv } from '../src/server.mjs';

// Real data, pulled from the testnet mirror: the 03.12 live run and the price topic.
const LIVE = JSON.parse(readFileSync(new URL('./fixtures-ledger-live.json', import.meta.url)));
const TOPIC = JSON.parse(readFileSync(new URL('./fixtures-price-topic-live.json', import.meta.url)));
const PAYEE = '0.0.10181166';
const OPERATOR = '0.0.10181137';
const FACILITATOR = '0.0.7162784';
const PRICE_TOPIC = '0.0.11717518';

const liveCosts = () => costLines(LIVE.operator.transactions, { operatorId: OPERATOR });
const liveRevenue = () => revenueLines(LIVE.payee.transactions, { payTo: PAYEE, facilitator: FACILITATOR });
const msg = (seq, body) => ({
  consensus_timestamp: `17963300${seq}0.000000001`,
  sequence_number: seq,
  message: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)).toString('base64'),
});

test('revenue is grouped by the amount actually paid: 3 at 220,000 and 1 at 242,000', () => {
  const s = summarize({ revenue: liveRevenue(), costs: [] });
  assert.deepEqual(s.revenue.byAmount, {
    220000: { settlements: 3, tinybar: '660000' },
    242000: { settlements: 1, tinybar: '242000' },
  });
});

test('each live price announcement carries what it cost, matched on consensus time', () => {
  const lines = announcementLines(TOPIC.messages, { topicId: PRICE_TOPIC, costs: liveCosts() });
  assert.deepEqual(
    lines.map((l) => [l.sequence, l.source, l.factorBps, l.cost]),
    [
      [1, 'scripted-demo', 11_000, 734_474n],
      [2, 'testnet-self-buyer', 11_000, 751_485n],
    ],
  );
  // Both say epoch 1 (each process starts at epoch 0), which is why nothing is grouped by it.
  for (const l of lines) {
    assert.equal(l.paybackTinybar, null, 'announced before the payback rule existed');
    assert.match(l.link, /^https:\/\/hashscan\.io\/testnet\/transaction\/\d+\.\d+$/);
  }
  const s = summarize({ revenue: liveRevenue(), costs: liveCosts(), announcements: lines });
  assert.equal(s.priceAnnouncements.count, 2);
  assert.equal(s.priceAnnouncements.costTinybar, String(734_474 + 751_485));
  // The record queries stay where they are: nothing ties one to one message.
  assert.equal(s.costs.byKind['query-payment'], String(196_401 + 198_781));
});

test('a cost that is not on our books is null, not zero', () => {
  const lines = announcementLines(TOPIC.messages, { topicId: PRICE_TOPIC, costs: [] });
  assert.deepEqual(lines.map((l) => l.cost), [null, null]);
  const s = summarize({ revenue: [], costs: [], announcements: lines });
  assert.equal(s.priceAnnouncements.lines[0].cost, null);
});

test('something on the price topic that is not a price announcement stops the ledger', () => {
  assert.throws(() => announcementLines([msg(1, 'not json')], { topicId: PRICE_TOPIC }), /not JSON/);
  assert.throws(
    () => announcementLines([msg(2, { schema: 'tollgate.receipt.v1' })], { topicId: PRICE_TOPIC }),
    LedgerError,
  );
  assert.throws(() => announcementLines([], {}), /topicId/);
});

test('the payback figure a newer announcement carries is shown as published', () => {
  const body = { schema: 'tollgate.price.v1', factorBps: 11_000, paybackTinybar: '960000', source: 'gateway' };
  const [l] = announcementLines([msg(3, body)], { topicId: PRICE_TOPIC });
  assert.equal(l.paybackTinybar, '960000');
});

function mirrorStub(routes) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const hit = Object.entries(routes).find(([k]) => url.includes(k));
    if (!hit) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => hit[1] };
  };
  return { fetchImpl, calls };
}

test('readLedger reads the price topic only when asked, and links the query that reproduces it', async () => {
  const routes = {
    [`account.id=${PAYEE}`]: { transactions: LIVE.payee.transactions, links: {} },
    [`account.id=${OPERATOR}`]: { transactions: LIVE.operator.transactions, links: {} },
    [`/topics/${PRICE_TOPIC}/messages`]: { messages: TOPIC.messages, links: { next: null } },
  };
  const a = mirrorStub(routes);
  const withTopic = await readLedger({
    payTo: PAYEE, facilitator: FACILITATOR, operatorId: OPERATOR, priceTopicId: PRICE_TOPIC,
    since: '1796317200', fetchImpl: a.fetchImpl,
  });
  assert.equal(withTopic.priceAnnouncements.count, 2);
  assert.ok(withTopic.verifyItYourself.some((u) => u.includes(`/topics/${PRICE_TOPIC}/messages?timestamp=gte:1796317200`)));

  const b = mirrorStub(routes);
  const without = await readLedger({
    payTo: PAYEE, facilitator: FACILITATOR, operatorId: OPERATOR, since: '1796317200', fetchImpl: b.fetchImpl,
  });
  assert.equal('priceAnnouncements' in without, false);
  assert.equal(b.calls.some((u) => u.includes('/topics/')), false);
});

test('a mirror failure on the price topic is a failure, not an empty list', async () => {
  const { fetchImpl } = mirrorStub({
    [`account.id=${PAYEE}`]: { transactions: [], links: {} },
    [`account.id=${OPERATOR}`]: { transactions: [], links: {} },
  });
  await assert.rejects(
    readLedger({
      payTo: PAYEE, facilitator: FACILITATOR, operatorId: OPERATOR, priceTopicId: PRICE_TOPIC,
      since: '1796317200', fetchImpl,
    }),
    /topic 0\.0\.11717518/,
  );
});

test('/ledger on a gateway with a pricing agent passes its price topic', async () => {
  const config = configFromEnv({
    TOLLGATE_PAY_TO: PAYEE,
    TOLLGATE_FEE_PAYER: FACILITATOR,
    HEDERA_OPERATOR_ID: OPERATOR,
    HEDERA_OPERATOR_KEY: 'k'.repeat(64),
    TOLLGATE_PRICE_TOPIC: PRICE_TOPIC,
  });
  let seen = null;
  const res = await handleRequest({
    method: 'GET',
    url: 'http://svc.example/ledger',
    getHeader: () => null,
    config,
    replayGuard: new ReplayGuard(),
    serve: async () => ({}),
    deps: {
      ledger: async (args) => {
        seen = args;
        return { ok: true };
      },
      now: () => Date.UTC(2026, 11, 4, 16),
    },
  });
  assert.equal(res.status, 200);
  assert.equal(seen.priceTopicId, PRICE_TOPIC);
  assert.equal(seen.operatorId, OPERATOR);

  // A gateway without a pricing agent asks for no topic.
  const plain = configFromEnv({ TOLLGATE_PAY_TO: PAYEE, TOLLGATE_FEE_PAYER: FACILITATOR });
  await handleRequest({
    method: 'GET', url: 'http://svc.example/ledger', getHeader: () => null, config: plain,
    replayGuard: new ReplayGuard(), serve: async () => ({}),
    deps: { ledger: async (args) => { seen = args; return {}; }, now: () => Date.UTC(2026, 11, 4, 16) },
  });
  assert.equal(seen.priceTopicId, null);
});
