/**
 * The request handler: one function that turns an incoming request into a response.
 *
 * Deliberately not an HTTP server. Everything decided here — what to charge, whether a
 * payment counts, what a buyer is told when the answer is "we don't know" — is decided
 * without a socket, so the properties can be tested directly rather than through a port.
 * `server.mjs` is the thin adapter that owns the socket and nothing else.
 *
 * The order of operations is the security design, and it is not the obvious one:
 *
 *   1. Meter the LIVE request. The price is derived from what is being asked for now,
 *      never from anything the buyer quoted back to us. A buyer who pays for one record
 *      and presents that receipt against a hundred is refused here, not by good manners.
 *   2. No payment? Quote, and stop. The quote is free — an honest buyer must be able to
 *      learn the price before spending, and a paywall in front of the price tag is a
 *      protocol violation dressed up as revenue protection.
 *   3. Verify before settle. Settling first means committing network resources on behalf
 *      of a payment nobody checked.
 *   4. Claim the replay key AFTER verify passes and BEFORE settle. Claiming later leaves
 *      a window where the same signed bytes are replayable if settle times out; claiming
 *      earlier lets an attacker burn a legitimate buyer's transaction with a junk verify.
 *   5. Serve only after settlement is confirmed.
 */

import { createHash } from 'node:crypto';

import { meter, priceFor, publishedSchedule, InvalidRequestError } from './meter.mjs';
import {
  buildChallenge,
  readPaymentHeader,
  PaymentHeaderError,
  SCHEME,
} from './challenge.mjs';
import {
  buildRequirements,
  verifyPayment,
  settlePayment,
  FacilitatorError,
} from './facilitator.mjs';
import { buildReceipt, readReceipts, emitReceipt } from './receipts.mjs';
import { readLedger } from './ledger.mjs';
import { tokenAmountFor, buildTokenOffer, tokenSchedule } from './hts.mjs';
import {
  buildDiscoveryDocument,
  DISCOVERY_PATH,
  REFERENCE_RESOURCE_PATH,
} from './discovery.mjs';

/**
 * Every offer this server is willing to be paid under, as server-authored requirements.
 *
 * HBAR first, then the token if one is configured. The order is fixed in code and does
 * not depend on anything in the request: a buyer selects an offer by signing a
 * transaction that satisfies it, never by telling us which one to apply.
 */
export function candidateRequirements({ config, price, resource }) {
  const base = { payTo: config.payTo, feePayer: config.facilitator.feePayer };
  const list = [buildRequirements({ config: base, price, resource })];

  if (config.token) {
    list.push(
      buildRequirements({
        config: { ...base, asset: config.token.tokenId },
        price,
        resource,
        amount: tokenAmountFor(price, config.token.tinybarPerUnit),
      }),
    );
  }
  return list;
}

/** The 402 body, carrying one offer per asset we accept. */
function challengeFor({ config, price, resource, reason, pricing, priceView }) {
  const challenge = buildChallenge({
    config,
    price,
    resource,
    schedule: publishedSchedule(pricing),
  });
  // An announced change travels with every quote, so a buyer who is about to sign
  // knows the price will move and when, instead of finding out from a rejection.
  if (priceView) challenge.pricing = priceView;
  if (config.token) {
    challenge.accepts.push(
      buildTokenOffer({ base: challenge.accepts[0], token: config.token, price }),
    );
    challenge.tokenSchedule = tokenSchedule(config.token);
  }
  return reason === undefined ? challenge : { ...challenge, reason };
}

/**
 * A replay guard with an explicit two-step claim.
 *
 * `claim` is deliberately not `has`+`add`: the check and the insert must be one
 * operation, or two concurrent requests carrying the same transaction both see "not
 * seen" and both get served.
 */
export class ReplayGuard {
  #seen = new Map();
  #ttlMs;

  constructor({ ttlMs = 60 * 60 * 1000 } = {}) {
    this.#ttlMs = ttlMs;
  }

  /** @returns {boolean} true if this caller now owns the key; false if it was taken. */
  claim(key, now = Date.now()) {
    this.#sweep(now);
    if (this.#seen.has(key)) return false;
    this.#seen.set(key, now);
    return true;
  }

  /**
   * Give a key back. Used only when settlement is *definitively* refused, so an honest
   * buyer whose payment the facilitator rejected is not locked out of retrying with a
   * corrected one. Never called on an indeterminate outcome — see below.
   */
  release(key) {
    this.#seen.delete(key);
  }

  get size() {
    return this.#seen.size;
  }

  #sweep(now) {
    if (this.#ttlMs === Infinity) return;
    for (const [key, at] of this.#seen) {
      if (now - at > this.#ttlMs) this.#seen.delete(key);
    }
  }
}

/**
 * Handle one request.
 *
 * @param {object} args
 * @param {string} args.method
 * @param {string} args.url                absolute URL of this request
 * @param {(name: string) => (string|null)} args.getHeader
 * @param {object} args.config             { payTo, facilitator: { url, feePayer } }
 * @param {ReplayGuard} args.replayGuard
 * @param {(request: object) => Promise<any>} args.serve   produces the paid-for data
 * @param {import('./epochs.mjs').PriceBook} [args.priceBook]  live pricing epochs; absent =
 *                                         the base schedule, exactly as before the agent
 * @param {object} [args.deps]             injection seam for tests
 * @returns {Promise<{status: number, headers: object, body: object}>}
 */
export async function handleRequest({
  method,
  url,
  getHeader,
  config,
  replayGuard,
  serve,
  priceBook = null,
  deps = {},
}) {
  const {
    verify = verifyPayment,
    settle = settlePayment,
    emit = emitReceipt,
    ledger = readLedger,
    fetchImpl,
    timeoutMs,
    now: clock = Date.now,
  } = deps;

  const parsed = new URL(url);

  // One reading of the clock per request, so every decision below (which epoch quotes,
  // which epochs a payment may match) is made against the same instant.
  const now = clock();
  const pricing = priceBook ? priceBook.current(now) : undefined;
  const priceView = priceBook ? priceBook.view(now) : undefined;

  if (method !== 'GET' && method !== 'HEAD') {
    return json(405, { error: 'method not allowed', allow: 'GET' }, { Allow: 'GET' });
  }

  if (parsed.pathname === '/health') {
    return json(200, {
      status: 'ok',
      // Stated plainly because it is the unusual property, and a reader of a payments
      // box should not have to infer it from the absence of code.
      //
      // It is COMPUTED, never hardcoded. Enabling receipt writing gives this process an
      // operator key, and a health endpoint that kept claiming otherwise would be lying
      // about the single property the design is built on. Note what the key can and
      // cannot do: it signs receipts and pays their sub-cent fees, and is deliberately
      // not the payee, so it can never move revenue.
      // Either job puts a key in this process: filing receipts, or announcing prices.
      holdsPrivateKey: Boolean(config.receipts?.operatorKey || config.pricing?.operatorKey),
      payTo: config.payTo,
      facilitator: config.facilitator.url,
      receipts: config.receipts?.topicId
        ? { topicId: config.receipts.topicId, writeEnabled: Boolean(config.receipts.operatorKey) }
        : null,
      schedule: publishedSchedule(pricing),
      ...(priceView ? { pricing: priceView } : {}),
      ...(config.pricing?.topicId
        ? { priceAnnouncements: { topicId: config.pricing.topicId, keylessToRead: true } }
        : {}),
    });
  }

  if (parsed.pathname === '/schedule') {
    return json(200, {
      schedule: publishedSchedule(pricing),
      ...(priceView ? { pricing: priceView } : {}),
    });
  }

  // The public settlement trail. Free and keyless, deliberately: an audit trail you have
  // to pay us to read, or that only we can read, is not much of an audit trail.
  if (parsed.pathname === '/receipts') {
    if (!config.receipts?.topicId) {
      return json(404, { error: 'receipts not enabled on this deployment' });
    }
    try {
      const trail = await readReceipts(config.receipts.topicId, { fetchImpl, timeoutMs });
      return json(200, trail);
    } catch (err) {
      // Distinguished from an empty trail on purpose: "we could not read the ledger" and
      // "the ledger says nothing happened" are opposite answers.
      return json(502, { error: 'could not read the receipt topic', detail: err.message });
    }
  }

  // Profit and loss, recomputed from the public mirror on every read. Free and keyless
  // for the same reason as /receipts: a profit figure only we can produce is a claim, and
  // one anybody can recompute from the linked transactions is a measurement.
  if (parsed.pathname === '/ledger') {
    const since =
      config.ledger?.since ?? String(Math.floor((now - 30 * 24 * 3600 * 1000) / 1000));
    try {
      const body = await ledger({
        payTo: config.payTo,
        facilitator: config.facilitator.feePayer,
        // The account that pays for our announcements and receipts, if this deployment
        // has one. Without it the ledger reports costs as untracked, not as zero.
        operatorId: config.pricing?.operatorId ?? config.receipts?.operatorId ?? null,
        // With a pricing agent, every price change it announced is on the ledger too,
        // next to what announcing it cost.
        priceTopicId: config.pricing?.topicId ?? null,
        since,
        fetchImpl,
      });
      return json(200, body);
    } catch (err) {
      // Same distinction as /receipts: "could not read" is not "nothing happened".
      return json(502, { error: 'could not read the ledger', detail: err.message });
    }
  }

  // Discovery. Free and unthrottled for the same reason the quote is: a service nobody
  // can find without being told about it is not discoverable, and a directory crawler
  // that gets a 429 concludes we are down.
  if (parsed.pathname === DISCOVERY_PATH) {
    // The reference price comes from the meter with NO parameters, which is exactly what
    // a bare `/query` is priced at. Not a constant repeated here — a constant would be
    // free to drift away from the meter, and a discovery document that misquotes is
    // worse than one that does not exist.
    const { price: referencePrice } = meter(new URLSearchParams(), pricing);
    const resource = `${parsed.origin}${REFERENCE_RESOURCE_PATH}`;
    // Built from the CHALLENGE, not from the verification requirements. The two disagree
    // about one field on purpose: the 402 advertises `asset: "HBAR"` while the facilitator
    // envelope names the same asset `0.0.0`, Hedera's id for it. A directory consumer
    // compares a listing against the 402 it gets back, so the listing has to be the 402's
    // view. Publishing the internal form would have listed an asset no buyer ever sees.
    const reference = challengeFor({ config, price: referencePrice, resource, pricing });
    return json(
      200,
      buildDiscoveryDocument({
        config: {
          ...config,
          schedule: reference.schedule,
          tokenSchedule: reference.tokenSchedule ?? null,
        },
        origin: parsed.origin,
        offers: reference.accepts,
      }),
    );
  }

  if (parsed.pathname !== '/query') {
    return json(404, {
      error: 'not found',
      endpoints: ['/query', '/schedule', '/receipts', '/ledger', '/health', DISCOVERY_PATH],
    });
  }

  // 1. Price the live request. Before any payment is examined, and before any quote is
  //    issued, so a nonsense request is refused rather than priced.
  let request;
  let price;
  try {
    ({ request, price } = meter(parsed.searchParams, pricing));
  } catch (err) {
    if (err instanceof InvalidRequestError) {
      return json(400, { error: 'invalid request', detail: err.message, param: err.param });
    }
    throw err;
  }

  const resource = `${parsed.origin}${parsed.pathname}${parsed.search}`;

  // 2. No payment: quote and stop. Free, always.
  let payment;
  try {
    payment = readPaymentHeader(getHeader('x-payment'));
  } catch (err) {
    if (!(err instanceof PaymentHeaderError)) throw err;
    // Demand, as the pricing agent reads it: a buyer was shown this epoch's price.
    if (priceBook) priceBook.recordQuote(pricing.epoch, now);
    // The reason travels with the challenge. "You sent no payment" and "you sent an empty
    // one" are different mistakes and a buyer debugging at 3am should not have to guess.
    return json(
      402,
      challengeFor({ config, price, resource, reason: err.reason, pricing, priceView }),
    );
  }

  // The terms are ours. Nothing from the buyer's envelope reaches this call except the
  // signed transaction itself, and the price is the one derived in step 1.
  //
  // With two assets on offer there is a question of which one the buyer paid in, and
  // exactly one safe answer: the server tries its OWN offers in turn and the buyer's
  // signature selects one by satisfying it. The unsafe answer — letting the envelope
  // declare its asset — is the same trust bug as letting it declare its price, one field
  // along: an attacker would name the asset whose terms suit them. So there is
  // deliberately no code path here that reads an asset from the buyer, not even as a hint
  // for ordering, because a hint that reorders a list of candidates is one refactor away
  // from being the thing that chooses.
  //
  // Pricing epochs follow the same rule. Right after a price change the previous epoch
  // stays acceptable for a short grace window, so a buyer who signed the amount we
  // quoted a moment ago is not rejected for our change. The epochs come from the price
  // book in a fixed order (current first); the buyer never names one, because a buyer who
  // could name the epoch would name the cheapest one still on record.
  const epochs = priceBook ? priceBook.acceptable(now) : [undefined];
  const candidates = [];
  for (const epoch of epochs) {
    const epochPrice = epoch === undefined ? price : priceFor(request, epoch);
    for (const requirements of candidateRequirements({ config, price: epochPrice, resource })) {
      candidates.push({ requirements, epoch, price: epochPrice });
    }
  }

  // 3. Verify against each of our own offers until one is satisfied.
  let verdict;
  let requirements;
  let matched;
  for (const candidate of candidates) {
    try {
      // eslint-disable-next-line no-await-in-loop -- ordered by design; see above
      verdict = await verify({
        baseUrl: config.facilitator.url,
        requirements: candidate.requirements,
        transaction: payment.transaction,
        fetchImpl,
        timeoutMs,
      });
    } catch (err) {
      if (err instanceof FacilitatorError) {
        // "We could not check" is not "your payment is bad". Reporting an outage as a
        // rejection tells a buyer their good payment failed, and invites them to pay
        // twice. Note this aborts rather than falling through to the next asset: an
        // outage masked by "well, try the other one" would surface as a payment
        // rejection, which is the exact confusion this branch exists to prevent.
        return json(502, {
          error: 'payment verification unavailable',
          detail: err.message,
          reason: err.reason,
          retryable: true,
        });
      }
      throw err;
    }
    requirements = candidate.requirements;
    matched = candidate;
    if (verdict.isValid) break;
  }

  if (!verdict.isValid) {
    return json(402, {
      ...challengeFor({ config, price, resource, pricing, priceView }),
      error: 'payment rejected',
      reason: verdict.invalidReason,
    });
  }

  // 4. Claim the replay key: after verify, before settle.
  const replayKey = replayKeyFor(payment.transaction);
  if (!replayGuard.claim(replayKey)) {
    return json(409, {
      error: 'payment already used',
      detail: 'each signed transaction buys exactly one response',
    });
  }

  // 5. Settle, then serve.
  let settlement;
  try {
    settlement = await settle({
      baseUrl: config.facilitator.url,
      requirements,
      transaction: payment.transaction,
      fetchImpl,
      timeoutMs,
    });
  } catch (err) {
    if (err instanceof FacilitatorError) {
      // The key is NOT released here, and that is the whole point. A settle that timed
      // out or could not be reached may still have landed on-chain; releasing the key
      // would let the same bytes be presented again and, if the first one did land,
      // charge the buyer twice. The buyer is told the outcome is unknown and given the
      // transaction to check for themselves on a ledger neither of us controls.
      return json(502, {
        error: 'settlement outcome unknown',
        detail: err.message,
        reason: err.reason,
        indeterminate: true,
        advice: 'check the mirror node before re-paying; this payment may have settled',
      });
    }
    throw err;
  }

  if (!settlement.success) {
    // A definitive refusal, so the buyer may retry with a corrected payment.
    replayGuard.release(replayKey);
    return json(402, {
      ...challengeFor({ config, price, resource, pricing, priceView }),
      error: 'settlement refused',
      reason: settlement.errorReason,
    });
  }

  // Counted at settlement, against the epoch the signature matched, before serving: the
  // money moved whether or not serving goes well.
  if (priceBook && !priceBook.recordPaid(matched.epoch.epoch, now)) {
    console.error(`[tollgate] payment under epoch ${matched.epoch.epoch} not counted: epoch no longer tracked`);
  }

  const data = await serve(request);

  // The public record, written after the buyer has what they paid for and never awaited.
  // A consensus round must not sit between a paying buyer and their data, and a failure
  // to file the paperwork must never be able to fail a request that already settled.
  if (config.receipts?.topicId && config.receipts?.operatorId && config.receipts?.operatorKey) {
    emit(
      buildReceipt({
        transactionId: settlement.transactionId,
        payer: verdict.payer ?? null,
        payee: config.payTo,
        // What ACTUALLY moved, in the asset it moved in — taken from the requirements the
        // buyer's signature satisfied, not from the tinybar price. A token payment logged
        // as tinybar would put a false number in the one record meant to be trusted.
        amount: BigInt(requirements.amount),
        asset: requirements.asset === '0.0.0' ? 'HBAR' : requirements.asset,
        resource,
      }),
      config.receipts,
      { onError: (err) => console.error('[tollgate] receipt not filed:', err.message) },
    );
  }

  return json(
    200,
    {
      request,
      charged:
        requirements.asset === '0.0.0'
          ? { amount: requirements.amount, currency: 'tinybar', asset: 'HBAR' }
          : {
              amount: requirements.amount,
              currency: 'token-unit',
              asset: requirements.asset,
              decimals: config.token?.decimals,
              meteredPriceTinybar: matched.price.toString(),
            },
      // Which epoch's price the payment matched: during a grace window it can be the
      // previous one, and a buyer reconciling their spend should not have to infer that.
      ...(matched.epoch ? { pricedUnder: { ...matched.epoch } } : {}),
      settlement: { transactionId: settlement.transactionId, payer: verdict.payer },
      data,
    },
    {
      // The x402 response header, so a client can record what it paid without parsing prose.
      'X-PAYMENT-RESPONSE': Buffer.from(
        JSON.stringify({
          success: true,
          transaction: settlement.transactionId,
          network: SCHEME.network,
          payer: verdict.payer,
        }),
      ).toString('base64'),
    },
  );
}

/**
 * The replay key.
 *
 * The signed transaction bytes are the identity of the payment: same bytes, same transfer,
 * same one purchase. Hashing rather than storing raw keeps the guard's memory bounded and
 * keeps signed payloads out of a long-lived in-process map.
 */
export function replayKeyFor(transaction) {
  return createHash('sha256').update(transaction).digest('hex');
}

function json(status, body, headers = {}) {
  return {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
    body,
  };
}
