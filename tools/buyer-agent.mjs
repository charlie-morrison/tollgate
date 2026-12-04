#!/usr/bin/env node
/**
 * A buyer agent for a gateway whose price moves.
 *
 * It starts from nothing but an origin, finds the service through /.well-known/x402, and
 * for each call it needs:
 *
 *   1. reads /schedule (the formula, the current epoch, and any change on the record);
 *   2. asks for the data and gets a 402;
 *   3. refuses unless the 402 amount equals the published schedule, the payee is the one
 *      the listing named, and, for a price above base, the change is on the HCS price
 *      topic ahead of its effective instant (src/buyer.mjs);
 *   4. checks its caps, and waits if a cheaper price is announced before its deadline;
 *   5. signs exactly the quoted transfer, retries, and then checks the settlement on the
 *      mirror node: SUCCESS, payee credited exactly, memo, every check named.
 *
 *   HEDERA_ACCOUNT_ID=0.0.x HEDERA_PRIVATE_KEY=302e… node tools/buyer-agent.mjs \
 *     http://127.0.0.1:8403 [--records 3] [--detail full] [--calls 1] \
 *     [--max-tinybar 400000] [--budget 2000000] [--need-within-ms 90000] [--out run.json]
 *
 * Exit 0: every call bought and verified. 3: refused (nothing signed for that call).
 * 1: anything else, including a payment that did not verify.
 */

import { writeFileSync } from 'node:fs';
import {
  AccountId,
  Hbar,
  PrivateKey,
  Transaction,
  TransactionId,
  TransferTransaction,
} from '@hashgraph/sdk';

import {
  BASE_FACTOR_BPS,
  BuyerRefusal,
  checkAnnounced,
  checkQuote,
  planPurchase,
  verifySettlement,
} from '../src/buyer.mjs';
import { getTransaction, MIRROR_TESTNET, receiptUrl } from '../src/mirror.mjs';

const args = process.argv.slice(2);
const origin = args[0];
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i > 0 ? args[i + 1] : fallback;
};
if (!origin || !/^https?:\/\/[^/]+$/.test(origin)) {
  console.error('usage: buyer-agent.mjs <origin, e.g. http://127.0.0.1:8403> [options]');
  process.exit(2);
}
const request = { records: Number(opt('records', '3')), detail: opt('detail', 'full') };
const calls = Number(opt('calls', '1'));
const maxPerCall = BigInt(opt('max-tinybar', '400000'));
let budgetLeft = BigInt(opt('budget', '2000000'));
const needWithinMs = Number(opt('need-within-ms', '90000'));
const outPath = opt('out', null);

const ACCOUNT = process.env.HEDERA_ACCOUNT_ID;
const KEY = process.env.HEDERA_PRIVATE_KEY;
if (!ACCOUNT || !KEY) {
  console.error('HEDERA_ACCOUNT_ID and HEDERA_PRIVATE_KEY are required');
  process.exit(2);
}

const log = (...a) => console.log(`[buyer ${new Date().toISOString()}]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const getJson = async (url) => {
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res.json();
};

// Found, not told: everything below comes from the listing.
const listing = await getJson(`${origin}/.well-known/x402`);
const item = listing.items?.[0];
if (!item) throw new Error('the discovery document lists no item');
const listedOffer = (item.accepts ?? []).find((a) => a.asset === 'HBAR');
if (!listedOffer) throw new Error('the listing has no HBAR offer');
const priceTopic = item.extensions?.priceAnnouncements?.topicId ?? null;
const quoteEndpoint = item.extensions?.metered?.quoteEndpoint ?? item.resource;
log(`found ${item.serviceName} at ${quoteEndpoint}; payee ${listedOffer.payTo}; price topic ${priceTopic ?? 'none'}`);

const priceMessages = async () => {
  if (!priceTopic) return [];
  const body = await getJson(`${MIRROR_TESTNET}/api/v1/topics/${priceTopic}/messages?limit=100&order=asc`);
  return body.messages ?? [];
};

async function signTransfer(offer) {
  const amount = BigInt(offer.maxAmountRequired);
  const key = PrivateKey.fromStringECDSA(KEY);
  const tx = new TransferTransaction()
    .addHbarTransfer(AccountId.fromString(ACCOUNT), Hbar.fromTinybars(-amount))
    .addHbarTransfer(AccountId.fromString(offer.payTo), Hbar.fromTinybars(amount))
    .setTransactionMemo('x402 tollgate')
    // The facilitator pays the network fee, so the transaction id is its account.
    .setTransactionId(TransactionId.generate(AccountId.fromString(offer.extra.feePayer)))
    .setNodeAccountIds([new AccountId(3)])
    .freeze();
  const signed = Buffer.from((await tx.sign(key)).toBytes()).toString('base64');
  Transaction.fromBytes(Buffer.from(signed, 'base64')); // must round-trip before we hand it over
  return Buffer.from(
    JSON.stringify({ x402Version: 1, scheme: offer.scheme, network: offer.network, payload: { transaction: signed } }),
  ).toString('base64');
}

async function settledRecord(txId) {
  // The mirror lags consensus by a few seconds; one read right after paying is not a verdict.
  for (let i = 0; i < 12; i++) {
    const rec = await getTransaction(txId);
    if (rec) return rec;
    await sleep(2_500);
  }
  return null;
}

const run = { origin, buyer: ACCOUNT, request, caps: { maxPerCall: String(maxPerCall), budget: String(budgetLeft) }, priceTopic, calls: [] };
let exitCode = 0;

for (let n = 1; n <= calls; n++) {
  const needBy = Date.now() + needWithinMs;
  const entry = { call: n };
  run.calls.push(entry);
  try {
    let waited = false;
    for (;;) {
      const { schedule, pricing: view } = await getJson(`${origin}/schedule`);
      const url = `${quoteEndpoint}?records=${request.records}&detail=${request.detail}`;
      const cold = await fetch(url);
      if (cold.status !== 402) throw new Error(`expected 402, got ${cold.status}`);
      const offer = ((await cold.json()).accepts ?? []).find((a) => a.asset === 'HBAR');
      if (!offer) throw new Error('the 402 has no HBAR offer');
      if (offer.payTo !== listedOffer.payTo) {
        throw new BuyerRefusal('payee-mismatch', `the 402 pays ${offer.payTo}, the listing named ${listedOffer.payTo}`);
      }

      const v = view ?? { current: { epoch: schedule.epoch ?? 0, factorBps: schedule.factorBps ?? BASE_FACTOR_BPS }, next: null };
      const quote = checkQuote({ amount: offer.maxAmountRequired, schedule, view: v, request });
      entry.quoted = quote.amount.toString();
      entry.factorBps = quote.factorBps;
      const record = checkAnnounced({ factorBps: quote.factorBps, messages: await priceMessages(), now: Date.now() });
      entry.announcement = record.needed ? { topic: priceTopic, sequence: record.sequence, consensusAt: record.consensusAt } : 'base schedule, none needed';
      if (record.needed) {
        log(`call ${n}: factor ${quote.factorBps} is on HCS ${priceTopic}: seq ${record.sequence}, consensus ${record.consensusAt}`);
      }

      const plan = planPurchase({
        amount: quote.amount,
        schedule,
        view: v,
        request,
        now: Date.now(),
        needBy,
        maxPerCall,
        budgetLeft,
      });
      log(`call ${n}: quoted ${quote.amount} at factor ${quote.factorBps}; ${plan.action} (${plan.reason})`);
      if (plan.action === 'wait' && !waited) {
        entry.waited = { until: new Date(plan.until).toISOString(), saves: plan.saves.toString(), from: quote.amount.toString() };
        waited = true;
        await sleep(plan.until - Date.now() + 1_500);
        continue; // re-read everything after the switch: nothing carried over from before
      }
      entry.plan = { action: 'buy', reason: plan.reason };

      const paid = await fetch(url, { headers: { 'X-PAYMENT': await signTransfer(offer) } });
      const body = await paid.json();
      if (paid.status !== 200) throw new Error(`paid retry answered ${paid.status}: ${JSON.stringify(body).slice(0, 300)}`);
      const response = JSON.parse(Buffer.from(paid.headers.get('x-payment-response'), 'base64').toString('utf8'));
      entry.transaction = response.transaction;
      entry.pricedUnder = body.pricedUnder ?? null;

      const rec = await settledRecord(response.transaction);
      const verdict = verifySettlement(rec, { payer: ACCOUNT, payTo: offer.payTo, amount: quote.amount });
      entry.verified = verdict.ok;
      entry.checks = verdict.checks;
      entry.consensusAt = verdict.consensusAt;
      entry.mirror = receiptUrl(response.transaction);
      log(`call ${n}: settled ${response.transaction} -> ${verdict.ok ? 'VERIFIED' : 'NOT VERIFIED'}`);
      for (const c of verdict.checks) log(`   ${c.ok ? 'ok ' : 'BAD'} ${c.check}`);
      if (!verdict.ok) exitCode = 1;
      budgetLeft -= quote.amount;
      break;
    }
  } catch (err) {
    if (err instanceof BuyerRefusal) {
      entry.refused = { reason: err.reason, message: err.message };
      log(`call ${n}: REFUSED (${err.reason}) ${err.message}`);
      if (exitCode === 0) exitCode = 3;
    } else {
      entry.error = err.message;
      log(`call ${n}: ERROR ${err.message}`);
      exitCode = 1;
    }
  }
}

run.budgetLeft = budgetLeft.toString();
if (outPath) writeFileSync(outPath, `${JSON.stringify(run, null, 1)}\n`);
process.exit(exitCode);
