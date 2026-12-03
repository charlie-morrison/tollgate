/**
 * One real pricing-agent tick on Hedera testnet, then a keyless check of what landed.
 *
 *   HEDERA_OPERATOR_ID=0.0.x HEDERA_OPERATOR_KEY=<ecdsa hex> \
 *     node tools/price-announce-testnet.mjs --quotes 5 --paid 4 [--topic 0.0.y]
 *
 * Without --topic it creates the price topic first. Unlike the receipt topic, this one
 * HAS a submit key (the operator's): a price announcement is a claim made by the
 * gateway, and a topic anybody can write to would let anybody announce our prices. It
 * has NO admin key, so the history cannot be edited or deleted, including by us.
 *
 * The window here is scripted, not counted by a live gateway, and the announcement says
 * so (`source: "scripted-demo"`). Real windows come from the handler's counters.
 *
 * After the tick the script reads the message back from the mirror node with no key and
 * checks three things a stranger would: the bytes are what we published, consensus came
 * before the effective instant, and re-running the policy on the published window gives
 * the published factor.
 */

import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';

import { Client, PrivateKey, AccountId, TopicCreateTransaction } from '@hashgraph/sdk';

import { PriceBook } from '../src/epochs.mjs';
import { nextFactor } from '../src/pricing.mjs';
import { tick, hcsPublisher } from '../src/pricing-agent.mjs';

const MIRROR = 'https://testnet.mirrornode.hedera.com';

const { values } = parseArgs({
  options: {
    quotes: { type: 'string', default: '5' },
    paid: { type: 'string', default: '4' },
    topic: { type: 'string' },
    'notice-ms': { type: 'string', default: '30000' },
  },
});

const operatorId = process.env.HEDERA_OPERATOR_ID;
const operatorKey = process.env.HEDERA_OPERATOR_KEY;
if (!operatorId || !operatorKey) {
  console.error('set HEDERA_OPERATOR_ID and HEDERA_OPERATOR_KEY');
  process.exit(2);
}
const quotes = Number(values.quotes);
const paid = Number(values.paid);
const noticeMs = Number(values['notice-ms']);

async function createPriceTopic() {
  const key = PrivateKey.fromStringECDSA(operatorKey);
  const client = Client.forTestnet().setOperator(AccountId.fromString(operatorId), key);
  try {
    const tx = await new TopicCreateTransaction()
      .setTopicMemo('Tollgate — price announcements (tollgate.price.v1)')
      .setSubmitKey(key.publicKey)
      .execute(client);
    const rx = await tx.getReceipt(client);
    return rx.topicId.toString();
  } finally {
    client.close();
  }
}

async function readBack(topicId, seq) {
  const url = `${MIRROR}/api/v1/topics/${topicId}/messages/${seq}`;
  // The mirror lags consensus by a few seconds; a single read right after writing would
  // report a false "missing".
  for (let attempt = 0; attempt < 15; attempt++) {
    const res = await fetch(url);
    if (res.ok) return { url, body: await res.json() };
    if (res.status !== 404) throw new Error(`mirror ${res.status} for ${url}`);
    await new Promise((r) => setTimeout(r, 2_000));
  }
  throw new Error(`message ${seq} not on the mirror after 30 s: ${url}`);
}

const topicId = values.topic ?? (await createPriceTopic());

const book = new PriceBook();
const t0 = Date.now();
for (let i = 0; i < quotes; i++) book.recordQuote(0, t0);
for (let i = 0; i < paid; i++) book.recordPaid(0, t0);

const result = await tick({
  book,
  publish: hcsPublisher({ topicId, operatorId, operatorKey }),
  noticeMs,
  source: 'scripted-demo',
});

if (result.action !== 'announced') {
  console.log(JSON.stringify({ topicId, action: result.action, reason: result.reason }, null, 2));
  process.exit(result.action === 'hold' ? 0 : 1);
}

const { url, body } = await readBack(topicId, result.receipt.sequenceNumber);
const onLedger = JSON.parse(Buffer.from(body.message, 'base64').toString('utf8'));
const consensusMs = Math.round(Number(body.consensus_timestamp) * 1000);

assert.deepEqual(onLedger, result.message, 'the mirror holds exactly what we published');
assert.ok(consensusMs < Date.parse(onLedger.effectiveAt), 'announced before it took effect');
assert.equal(body.payer_account_id, operatorId, 'written by the operator');
const replay = nextFactor({
  factorBps: onLedger.previousFactorBps,
  window: onLedger.window,
  limits: onLedger.limits,
});
assert.equal(replay.factorBps, onLedger.factorBps, 'the published window reproduces the factor');

console.log(
  JSON.stringify(
    {
      topicId,
      sequenceNumber: result.receipt.sequenceNumber,
      transactionId: result.receipt.transactionId,
      consensusAt: body.consensus_timestamp,
      effectiveAt: onLedger.effectiveAt,
      noticeLeftMs: Date.parse(onLedger.effectiveAt) - consensusMs,
      epoch: onLedger.epoch,
      factorBps: onLedger.factorBps,
      reason: onLedger.reason,
      source: onLedger.source,
      checks: ['bytes match', 'consensus before effect', 'payer is operator', 'policy replay'],
      readItYourself: url,
      hashscan: `https://hashscan.io/testnet/topic/${topicId}`,
    },
    null,
    2,
  ),
);
