/**
 * The buyer's side of a priced market: what an agent should check before it signs, when it
 * should wait, and how it confirms afterwards that it paid what it agreed to.
 *
 * Pure functions, no key, no network. tools/buyer-agent.mjs does the I/O and the signing.
 *
 * Three rules, each one a reason to refuse:
 *
 *   1. The quote must be reproducible. The buyer recomputes the 402 amount from what
 *      /schedule publishes (the formula and the epoch's factor), with its own arithmetic
 *      rather than the gateway's code. A seller whose 402 disagrees with its own published
 *      schedule is not paid.
 *   2. A price above the base schedule must be on the public record. The gateway announces
 *      every change on HCS before it applies; the buyer pays a raised price only if the
 *      latest change in effect on the topic names exactly that factor and reached consensus
 *      before it applied. At or below the base schedule there is nothing to check: that
 *      price was published before any agent existed.
 *   3. Spend is capped per call and per budget, in tinybar, before any signature exists.
 *
 * And one decision: if the record shows a cheaper price coming before the buyer needs the
 * data, it waits for it; if it shows a dearer one coming, it buys now.
 */

export const BASE_FACTOR_BPS = 10_000;
export const PRICE_SCHEMA = 'tollgate.price.v1';
export const SETTLEMENT_MEMO = 'x402 tollgate';

export class BuyerRefusal extends Error {
  constructor(reason, message, detail = {}) {
    super(message);
    this.name = 'BuyerRefusal';
    this.reason = reason;
    this.detail = detail;
  }
}

function big(value, field) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === 'string' && /^\d+$/.test(value)) return BigInt(value);
  throw new BuyerRefusal('unreadable-schedule', `${field} is not a whole number: ${JSON.stringify(value)}`);
}

/**
 * The price of one request, in tinybar, from the published schedule alone:
 * ceil((base + records * (perRecord + (full ? surcharge : 0))) * factorBps / 10000).
 */
export function expectedPrice(schedule, { records, detail }, factorBps) {
  if (!schedule || schedule.currency !== 'tinybar') {
    throw new BuyerRefusal('unreadable-schedule', 'schedule is missing or not priced in tinybar');
  }
  if (!Number.isInteger(records) || records < 1 || records > Number(schedule.maxRecords)) {
    throw new BuyerRefusal('bad-request', `records must be 1..${schedule.maxRecords}, got ${records}`);
  }
  if (detail !== 'summary' && detail !== 'full') {
    throw new BuyerRefusal('bad-request', `detail must be summary or full, got ${detail}`);
  }
  if (!Number.isSafeInteger(factorBps) || factorBps <= 0) {
    throw new BuyerRefusal('unreadable-schedule', `factorBps must be a positive integer, got ${factorBps}`);
  }
  const perUnit =
    big(schedule.perRecord, 'perRecord') +
    (detail === 'full' ? big(schedule.perRecordDetailSurcharge, 'perRecordDetailSurcharge') : 0n);
  const raw = big(schedule.base, 'base') + perUnit * BigInt(records);
  const scaled = raw * BigInt(factorBps);
  return (scaled + 9_999n) / 10_000n;
}

/** Rule 1: the 402 amount must equal the published price under the current epoch. */
export function checkQuote({ amount, schedule, view, request }) {
  const factorBps = view?.current?.factorBps ?? schedule?.factorBps ?? BASE_FACTOR_BPS;
  const expected = expectedPrice(schedule, request, factorBps);
  const quoted = big(amount, 'quoted amount');
  if (quoted !== expected) {
    throw new BuyerRefusal(
      'quote-mismatch',
      `the 402 asks ${quoted} tinybar, the published schedule gives ${expected} at factor ${factorBps}`,
      { quoted: quoted.toString(), expected: expected.toString(), factorBps },
    );
  }
  return { amount: quoted, factorBps };
}

/** Decode the price topic's messages. Anything that is not a price announcement is ignored here. */
export function decodeAnnouncements(messages) {
  const out = [];
  for (const m of messages ?? []) {
    let body;
    try {
      body = JSON.parse(Buffer.from(String(m.message ?? ''), 'base64').toString('utf8'));
    } catch {
      continue;
    }
    if (body?.schema !== PRICE_SCHEMA) continue;
    const effectiveAt = Date.parse(body.effectiveAt);
    const consensusMs = Number(String(m.consensus_timestamp ?? '').split('.')[0]) * 1000;
    if (!Number.isFinite(effectiveAt) || !Number.isFinite(consensusMs)) continue;
    if (!Number.isSafeInteger(body.factorBps)) continue;
    out.push({
      sequence: m.sequence_number,
      consensusAt: m.consensus_timestamp,
      consensusMs,
      effectiveAtMs: effectiveAt,
      factorBps: body.factorBps,
      source: body.source ?? null,
    });
  }
  return out;
}

/**
 * Rule 2: a factor above base is paid only if it is the latest change in effect on the
 * public record, and that record reached consensus before the change applied.
 *
 * An announcement whose consensus came after its own effective instant does not count: it
 * is a record written after the fact, which is exactly what the rule exists to refuse.
 */
export function checkAnnounced({ factorBps, messages, now }) {
  if (factorBps <= BASE_FACTOR_BPS) {
    return { needed: false, factorBps };
  }
  const inEffect = decodeAnnouncements(messages)
    .filter((a) => a.consensusMs < a.effectiveAtMs && a.effectiveAtMs <= now)
    .sort((a, b) => a.effectiveAtMs - b.effectiveAtMs || a.consensusMs - b.consensusMs);
  const latest = inEffect.at(-1);
  if (!latest) {
    throw new BuyerRefusal(
      'unannounced-price',
      `factor ${factorBps} is above the base schedule and no change in effect is on the price topic`,
      { factorBps },
    );
  }
  if (latest.factorBps !== factorBps) {
    throw new BuyerRefusal(
      'unannounced-price',
      `the gateway charges factor ${factorBps}, the latest change in effect on the topic says ${latest.factorBps}`,
      { factorBps, announced: latest.factorBps, sequence: latest.sequence },
    );
  }
  return { needed: true, factorBps, sequence: latest.sequence, consensusAt: latest.consensusAt };
}

/**
 * Rule 3 and the timing decision.
 *
 * @returns {{action: 'buy'|'wait', reason: string, amount: bigint, until?: number, saves?: bigint}}
 */
export function planPurchase({ amount, schedule, view, request, now, needBy, maxPerCall, budgetLeft }) {
  const price = big(amount, 'quoted amount');
  if (price > big(maxPerCall, 'maxPerCall')) {
    throw new BuyerRefusal('over-cap', `${price} tinybar is above the per-call cap ${maxPerCall}`);
  }
  if (price > big(budgetLeft, 'budgetLeft')) {
    throw new BuyerRefusal('over-budget', `${price} tinybar is above the budget left ${budgetLeft}`);
  }

  const next = view?.next;
  if (!next) return { action: 'buy', reason: 'no-change-announced', amount: price };

  const effectiveAt = Date.parse(next.effectiveAt);
  if (!Number.isFinite(effectiveAt)) {
    throw new BuyerRefusal('unreadable-schedule', `next.effectiveAt is not a date: ${next.effectiveAt}`);
  }
  const nextPrice = expectedPrice(schedule, request, next.factorBps);

  if (nextPrice > price) {
    return { action: 'buy', reason: 'before-announced-rise', amount: price, nextPrice };
  }
  if (nextPrice < price && effectiveAt <= needBy && effectiveAt > now) {
    return {
      action: 'wait',
      reason: 'announced-drop-before-deadline',
      amount: price,
      until: effectiveAt,
      nextPrice,
      saves: price - nextPrice,
    };
  }
  return { action: 'buy', reason: nextPrice < price ? 'drop-after-deadline' : 'no-price-change', amount: price };
}

/**
 * After paying: the settlement the gateway names must be on the ledger, successful, credit
 * the payee exactly the agreed amount, debit the buyer at least that much, and carry the
 * x402 memo. Returns every check, so a failure says which one.
 */
export function verifySettlement(record, { payer, payTo, amount, memo = SETTLEMENT_MEMO }) {
  const want = big(amount, 'amount');
  const net = (account) => {
    let n = 0n;
    for (const t of record?.transfers ?? []) if (t.account === account) n += BigInt(t.amount);
    return n;
  };
  const gotMemo = record?.memo_base64 ? Buffer.from(record.memo_base64, 'base64').toString('utf8') : '';
  const checks = [
    { check: 'on-ledger', ok: Boolean(record) },
    { check: 'result SUCCESS', ok: record?.result === 'SUCCESS', got: record?.result ?? null },
    { check: `payee ${payTo} credited ${want}`, ok: net(payTo) === want, got: net(payTo).toString() },
    { check: `buyer ${payer} debited at least ${want}`, ok: -net(payer) >= want, got: net(payer).toString() },
    { check: `memo "${memo}"`, ok: gotMemo === memo, got: gotMemo },
  ];
  return { ok: checks.every((c) => c.ok), checks, consensusAt: record?.consensus_timestamp ?? null };
}
