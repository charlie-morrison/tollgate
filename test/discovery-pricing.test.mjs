import test from 'node:test';
import assert from 'node:assert/strict';

import { buildDiscoveryDocument } from '../src/discovery.mjs';

const CONFIG = {
  payTo: '0.0.10181166',
  facilitator: { url: 'https://api.testnet.blocky402.com', feePayer: '0.0.7162784' },
};
const OFFER = {
  scheme: 'exact',
  network: 'hedera:testnet',
  amount: '220000',
  maxAmountRequired: '220000',
  asset: 'HBAR',
  payTo: CONFIG.payTo,
  resource: 'http://example.test/query',
  maxTimeoutSeconds: 120,
  extra: { feePayer: CONFIG.facilitator.feePayer },
};
const build = (config) =>
  buildDiscoveryDocument({ config, origin: 'http://example.test', offers: [OFFER], now: () => new Date(0) });

test('discovery: lists the price topic when a pricing agent runs, and nothing else of its config', () => {
  assert.equal(build(CONFIG).items[0].extensions.priceAnnouncements, undefined);

  const secret = '3030020100300706052b8104000a04220420' + 'ab'.repeat(32);
  const doc = build({
    ...CONFIG,
    pricing: { topicId: '0.0.11717518', operatorId: '0.0.10181137', operatorKey: secret },
  });
  const ext = doc.items[0].extensions.priceAnnouncements;
  assert.equal(ext.topicId, '0.0.11717518');
  assert.equal(ext.schema, 'tollgate.price.v1');
  assert.equal(ext.readableBy, 'anyone');
  assert.match(ext.verifyItYourself, /topics\/0\.0\.11717518\/messages/);

  // The pricing config carries the operator key. None of it but the topic may leak.
  const text = JSON.stringify(doc);
  assert.equal(text.includes(secret), false);
  assert.equal(text.includes('operatorKey'), false);
  assert.equal(text.includes('0.0.10181137'), false);
});
