import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  LedgerError,
  SETTLEMENT_MEMO,
  costLines,
  fetchTransactions,
  readLedger,
  revenueLines,
  summarize,
} from '../src/ledger.mjs';
import { handleRequest, ReplayGuard } from '../src/handler.mjs';
import { configFromEnv, ledgerSince } from '../src/server.mjs';

// Real transactions from the 2026-12-03 live run, pulled from the testnet mirror.
const LIVE = JSON.parse(readFileSync(new URL('./fixtures-ledger-live.json', import.meta.url)));
const PAYEE = '0.0.10181166';
const OPERATOR = '0.0.10181137';
const FACILITATOR = '0.0.7162784';
const memo = (s) => Buffer.from(s).toString('base64');

function settlement({ payer = FACILITATOR, m = SETTLEMENT_MEMO, result = 'SUCCESS', amount = 220_000 } = {}) {
  return {
    consensus_timestamp: '1796330000.000000001',
    transaction_id: `${payer}-1796329990-000000001`,
    name: 'CRYPTOTRANSFER',
    result,
    memo_base64: memo(m),
    transfers: [
      { account: '0.0.802', amount: 397_526 },
      { account: payer, amount: -397_526 },
      { account: PAYEE, amount },
      { account: '0.0.10319277', amount: -amount },
    ],
  };
}

test('the live run: four settlements, 902,000 tinybar of revenue', () => {
  const lines = revenueLines(LIVE.payee.transactions, { payTo: PAYEE, facilitator: FACILITATOR });
  assert.deepEqual(lines.map((l) => l.amount), [220_000n, 220_000n, 220_000n, 242_000n]);
  for (const l of lines) assert.match(l.link, /^https:\/\/hashscan\.io\/testnet\/transaction\/\d+\.\d+$/);
});

test('the live run: what the agent spent, by kind', () => {
  const lines = costLines(LIVE.operator.transactions, { operatorId: OPERATOR });
  const s = summarize({ revenue: [], costs: lines });
  assert.deepEqual(s.costs.byKind, {
    'topic-create': '39276782',
    'hcs-message': String(734_474 + 751_485),
    'query-payment': String(196_401 + 198_781),
  });
  // A query payment counts in full: the 18-tinybar node payment as well as the fee.
  const q = lines.find((l) => l.kind === 'query-payment');
  assert.equal(q.amount, 196_401n);
});

test('the live run nets out negative, and the ledger says so plainly', () => {
  const s = summarize({
    revenue: revenueLines(LIVE.payee.transactions, { payTo: PAYEE, facilitator: FACILITATOR }),
    costs: costLines(LIVE.operator.transactions, { operatorId: OPERATOR }),
  });
  assert.equal(s.revenue.tinybar, '902000');
  assert.equal(s.costs.tinybar, String(39_276_782 + 734_474 + 751_485 + 196_401 + 198_781));
  assert.equal(BigInt(s.net) < 0n, true);
  // One price announcement plus its record query costs more than four sales.
  const announce = 751_485 + 198_781;
  assert.ok(announce > 4 * 220_000);
});

test('revenue is an x402 settlement, not any transfer that lands on us', () => {
  const opts = { payTo: PAYEE, facilitator: FACILITATOR };
  assert.equal(revenueLines([settlement()], opts).length, 1);
  assert.equal(revenueLines([settlement({ payer: '0.0.4444' })], opts).length, 0, 'not via the facilitator');
  assert.equal(revenueLines([settlement({ m: 'gift' })], opts).length, 0, 'not a settlement memo');
  assert.equal(revenueLines([settlement({ result: 'INSUFFICIENT_PAYER_BALANCE' })], opts).length, 0);
  assert.equal(revenueLines([settlement({ amount: -5 })], opts).length, 0, 'money leaving is not revenue');
});

test('costs are what the operator paid for, failures included', () => {
  const failed = {
    consensus_timestamp: '1796330001.000000001',
    transaction_id: `${OPERATOR}-1796329991-000000001`,
    name: 'CONSENSUSSUBMITMESSAGE',
    result: 'INVALID_TOPIC_ID',
    entity_id: null,
    transfers: [
      { account: '0.0.802', amount: 100_000 },
      { account: OPERATOR, amount: -100_000 },
    ],
  };
  const someoneElse = { ...failed, transaction_id: '0.0.555-1796329991-000000001' };
  const lines = costLines([failed, someoneElse], { operatorId: OPERATOR });
  assert.equal(lines.length, 1, 'a transaction someone else paid for is not our cost');
  assert.equal(lines[0].amount, 100_000n);
  assert.equal(lines[0].result, 'INVALID_TOPIC_ID');
});

test('money the operator sends to an ordinary account is labelled, not hidden as a fee', () => {
  const tx = {
    consensus_timestamp: '1796330002.000000001',
    transaction_id: `${OPERATOR}-1796329992-000000001`,
    name: 'CRYPTOTRANSFER',
    result: 'SUCCESS',
    transfers: [
      { account: '0.0.802', amount: 200_000 },
      { account: OPERATOR, amount: -50_200_000 },
      { account: '0.0.10319277', amount: 50_000_000 },
    ],
  };
  const [l] = costLines([tx], { operatorId: OPERATOR });
  assert.equal(l.kind, 'transfer-out');
  assert.equal(l.amount, 50_200_000n);
});

test('an unreadable transaction id stops the ledger instead of being skipped', () => {
  assert.throws(
    () => revenueLines([{ ...settlement(), transaction_id: 'garbage' }], { payTo: PAYEE, facilitator: FACILITATOR }),
    LedgerError,
  );
});

function fakeMirror(pages) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const account = new URL(url).searchParams.get('account.id');
    const page = pages[account]?.shift();
    if (!page) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => page };
  };
  return { calls, fetchImpl };
}

test('readLedger follows the mirror pages and links every source query', async () => {
  const m = fakeMirror({
    [PAYEE]: [
      { transactions: LIVE.payee.transactions.slice(0, 2), links: { next: '/api/v1/transactions?account.id=0.0.10181166&p=2' } },
      { transactions: LIVE.payee.transactions.slice(2), links: { next: null } },
    ],
    [OPERATOR]: [{ transactions: LIVE.operator.transactions, links: { next: null } }],
  });
  const l = await readLedger({
    payTo: PAYEE,
    facilitator: FACILITATOR,
    operatorId: OPERATOR,
    since: LIVE.since,
    mirror: 'https://mirror.test',
    fetchImpl: m.fetchImpl,
  });
  assert.equal(m.calls.length, 3);
  assert.equal(l.revenue.settlements, 4);
  assert.equal(l.costsTracked, true);
  assert.equal(l.since, '2026-12-03T17:00:00.000Z');
  assert.equal(l.verifyItYourself.length, 2);
});

test('without an operator, costs are reported as untracked, not as zero', async () => {
  const m = fakeMirror({ [PAYEE]: [{ transactions: LIVE.payee.transactions, links: { next: null } }] });
  const l = await readLedger({ payTo: PAYEE, facilitator: FACILITATOR, since: LIVE.since, fetchImpl: m.fetchImpl });
  assert.equal(l.costsTracked, false);
  assert.equal(l.operatorId, null);
  assert.equal(m.calls.length, 1, 'no operator, no second query');
});

test('a ledger too long to read whole is refused, not silently truncated', async () => {
  const endless = { transactions: [], links: { next: '/api/v1/transactions?account.id=0.0.10181166&more' } };
  const fetchImpl = async () => ({ ok: true, json: async () => endless });
  await assert.rejects(
    fetchTransactions(PAYEE, { since: LIVE.since, fetchImpl, maxPages: 3 }),
    /more than 3 pages/,
  );
});

test('the window start must be epoch seconds', async () => {
  for (const bad of ['yesterday', '', '2026-12-03', 'gte:1']) {
    await assert.rejects(readLedger({ payTo: PAYEE, facilitator: FACILITATOR, since: bad }), /epoch seconds/);
  }
});

// ---------------------------------------------------------------- the /ledger endpoint


async function getLedger(config, ledger, at = Date.UTC(2026, 11, 3, 19)) {
  return handleRequest({
    method: 'GET',
    url: 'http://svc.example/ledger',
    getHeader: () => null,
    config,
    replayGuard: new ReplayGuard(),
    serve: async () => ({}),
    deps: { ledger, now: () => at },
  });
}

test('/ledger asks for our payee, the facilitator and the operator that pays our fees', async () => {
  let args;
  const cfg = configFromEnv({
    TOLLGATE_PAY_TO: PAYEE,
    TOLLGATE_FEE_PAYER: FACILITATOR,
    TOLLGATE_PRICE_TOPIC: '0.0.11717518',
    HEDERA_OPERATOR_ID: OPERATOR,
    HEDERA_OPERATOR_KEY: 'k'.repeat(64),
    TOLLGATE_LEDGER_SINCE: '2026-12-03T17:00:00Z',
  });
  const res = await getLedger(cfg, async (a) => {
    args = a;
    return { net: '-1' };
  });
  assert.equal(res.status, 200);
  assert.deepEqual(
    { payTo: args.payTo, facilitator: args.facilitator, operatorId: args.operatorId, since: args.since },
    { payTo: PAYEE, facilitator: FACILITATOR, operatorId: OPERATOR, since: LIVE.since },
  );
});

test('/ledger without a configured window reads the last 30 days', async () => {
  let args;
  const at = Date.UTC(2026, 11, 3, 19);
  const cfg = configFromEnv({ TOLLGATE_PAY_TO: PAYEE, TOLLGATE_FEE_PAYER: FACILITATOR });
  await getLedger(cfg, async (a) => ((args = a), {}), at);
  assert.equal(args.since, String((at - 30 * 24 * 3600 * 1000) / 1000));
  assert.equal(args.operatorId, null);
});

test('/ledger distinguishes "could not read" from "nothing happened"', async () => {
  const cfg = configFromEnv({ TOLLGATE_PAY_TO: PAYEE, TOLLGATE_FEE_PAYER: FACILITATOR });
  const res = await getLedger(cfg, async () => {
    throw new LedgerError('mirror returned 503 for 0.0.10181166');
  });
  assert.equal(res.status, 502);
  assert.match(res.body.detail, /503/);
});

test('the ledger window is parsed at boot, and nonsense stops the boot', () => {
  assert.equal(ledgerSince(undefined), null);
  assert.equal(ledgerSince('2026-12-03T17:00:00Z'), LIVE.since);
  assert.equal(ledgerSince(LIVE.since), LIVE.since);
  assert.throws(() => ledgerSince('last week'), /ISO date or epoch seconds/);
});
