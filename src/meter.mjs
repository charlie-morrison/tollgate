/**
 * The meter: the single pricing authority.
 *
 * Both the 402 quote and the payment check call `priceFor` over the same parsed request.
 * There is deliberately no second path that computes a price — two paths drift, and a
 * gateway whose quote and charge disagree fails in a way nobody can debug from outside.
 *
 * Amounts are tinybar, as BigInt. Money is not a float.
 */

import { applyFactor, NEUTRAL_FACTOR_BPS } from './factor.mjs';

/** Thrown for a request that cannot be priced. Never defaulted around. */
export class InvalidRequestError extends Error {
  constructor(message, { param = null } = {}) {
    super(message);
    this.name = 'InvalidRequestError';
    this.param = param;
  }
}

/**
 * Published fee schedule.
 *
 * `base` sits above the measured cost of settling a native HBAR transfer — 129,394
 * tinybar median over 100 successful CRYPTOTRANSFERs on testnet, measured 2026-09-04 with
 * tools/measure-settlement-fee.mjs — with headroom, so the smallest billable request is
 * still above water. Pricing the floor at cost means every minimum call is a small loss.
 */
export const SCHEDULE = Object.freeze({
  currency: 'tinybar',
  base: 200_000n,
  perRecord: 20_000n,
  perRecordDetailed: 30_000n,
  maxRecords: 100,
  measuredSettlementFee: 129_394n,
  measuredAt: '2026-09-04',
});

/**
 * Parse and validate the billable parameters of a request.
 *
 * Every rejection here is loud. A silent default — treating `records=abc` as 1 — bills
 * somebody for a request they did not make, and they have no way to discover it happened.
 *
 * @param {URLSearchParams} params
 * @returns {{records: number, detail: 'summary'|'full'}}
 */
export function parseRequest(params) {
  const rawRecords = params.get('records');
  const rawDetail = params.get('detail');

  let records = 1;
  if (rawRecords !== null) {
    if (!/^\d+$/.test(rawRecords)) {
      throw new InvalidRequestError(
        `records must be a whole number, got ${JSON.stringify(rawRecords)}`,
        { param: 'records' },
      );
    }
    records = Number(rawRecords);
    if (records < 1 || records > SCHEDULE.maxRecords) {
      throw new InvalidRequestError(
        `records must be between 1 and ${SCHEDULE.maxRecords}, got ${records}`,
        { param: 'records' },
      );
    }
  }

  let detail = 'summary';
  if (rawDetail !== null) {
    if (rawDetail !== 'summary' && rawDetail !== 'full') {
      throw new InvalidRequestError(
        `detail must be "summary" or "full", got ${JSON.stringify(rawDetail)}`,
        { param: 'detail' },
      );
    }
    detail = rawDetail;
  }

  return { records, detail };
}

/**
 * The pricing epoch a quote is made under. Epoch 0 at factor 10_000 is the published
 * schedule exactly as it stood before the pricing agent existed.
 */
export const BASE_EPOCH = Object.freeze({ epoch: 0, factorBps: NEUTRAL_FACTOR_BPS });

function checkEpoch(pricing) {
  if (
    !pricing ||
    !Number.isSafeInteger(pricing.epoch) ||
    pricing.epoch < 0 ||
    !Number.isSafeInteger(pricing.factorBps) ||
    pricing.factorBps <= 0
  ) {
    throw new TypeError(`not a pricing epoch: ${JSON.stringify(pricing)}`);
  }
  return pricing;
}

/**
 * Price a parsed request, in tinybar, under a pricing epoch.
 *
 * The epoch's factor scales the whole schedule amount and rounds up (see pricing.mjs).
 * Called without an epoch it prices at the base schedule, so every caller that predates
 * the agent keeps the exact prices it was tested against.
 *
 * @param {{records: number, detail: 'summary'|'full'}} request
 * @param {{epoch: number, factorBps: number}} [pricing]
 * @returns {bigint}
 */
export function priceFor(request, pricing = BASE_EPOCH) {
  const { factorBps } = checkEpoch(pricing);
  const { records, detail } = request;
  if (!Number.isInteger(records) || records < 1 || records > SCHEDULE.maxRecords) {
    throw new InvalidRequestError(`unpriceable record count: ${records}`, { param: 'records' });
  }
  if (detail !== 'summary' && detail !== 'full') {
    throw new InvalidRequestError(`unpriceable detail level: ${detail}`, { param: 'detail' });
  }

  const perUnit = detail === 'full' ? SCHEDULE.perRecord + SCHEDULE.perRecordDetailed
                                    : SCHEDULE.perRecord;
  return applyFactor(SCHEDULE.base + perUnit * BigInt(records), factorBps);
}

/** Convenience: parse and price in one step, for the request-handling path. */
export function meter(params, pricing = BASE_EPOCH) {
  const request = parseRequest(params);
  return { request, price: priceFor(request, pricing) };
}

/**
 * The schedule as an agent can consume it, so a caller can budget before spending and
 * can reproduce any quote we give. A price nobody can predict is not a price, it is a bill.
 */
export function publishedSchedule(pricing) {
  const schedule = {
    currency: SCHEDULE.currency,
    base: SCHEDULE.base.toString(),
    perRecord: SCHEDULE.perRecord.toString(),
    perRecordDetailSurcharge: SCHEDULE.perRecordDetailed.toString(),
    maxRecords: SCHEDULE.maxRecords,
    formula: 'base + records * (perRecord + (detail=full ? perRecordDetailSurcharge : 0))',
  };
  if (pricing === undefined) return schedule;

  // Under an epoch the formula a buyer must reproduce changes, so it is restated in
  // full rather than left for the buyer to infer from an extra field.
  const { epoch, factorBps } = checkEpoch(pricing);
  return {
    ...schedule,
    epoch,
    factorBps,
    formula:
      'ceil((base + records * (perRecord + (detail=full ? perRecordDetailSurcharge : 0)))' +
      ' * factorBps / 10000)',
  };
}
