/**
 * The socket adapter. Owns the port and nothing else.
 *
 * Every decision worth arguing about lives in `handler.mjs`, which has no socket and is
 * tested directly. This file exists to turn bytes into a call and a call back into bytes,
 * plus one thing that genuinely belongs at the transport edge: rate limiting.
 *
 * Why the limiter is here and not in the handler: the resource it protects is not ours.
 * Every payment we examine costs one call to the facilitator, and the facilitator's quota
 * is keyed to *our* IP. Without a limit, an unauthenticated stranger posting junk payment
 * headers exhausts that quota and takes the service offline for everyone — including
 * during judging. It is a property of being reachable, not a property of pricing.
 *
 * Where it sits matters as much as that it exists. It covers the verification path only.
 * `/health`, `/schedule` and the unpaid 402 quote stay free and unthrottled, because an
 * honest buyer must always be able to read the price before paying, and throttling the
 * quote breaks the protocol's own first step.
 */

import { createServer } from 'node:http';

import { handleRequest, ReplayGuard } from './handler.mjs';
import { tokenFromEnv } from './hts.mjs';
import { PriceBook } from './epochs.mjs';
import { MEASURED_ANNOUNCE_COST, validateLimits } from './pricing.mjs';
import { tick, hcsPublisher } from './pricing-agent.mjs';
import { costLines, fetchTransactions } from './ledger.mjs';

/** A per-IP token bucket. Refills continuously rather than in steps, so a caller at the limit is not punished for arriving on a boundary. */
export class RateLimiter {
  #buckets = new Map();
  #capacity;
  #windowMs;

  constructor({ capacity = 20, windowMs = 60_000 } = {}) {
    this.#capacity = capacity;
    this.#windowMs = windowMs;
  }

  /** @returns {{allowed: boolean, retryAfterSeconds: number}} */
  take(key, now = Date.now()) {
    const rate = this.#capacity / this.#windowMs;
    const bucket = this.#buckets.get(key) || { tokens: this.#capacity, at: now };
    const refilled = Math.min(this.#capacity, bucket.tokens + (now - bucket.at) * rate);

    if (refilled < 1) {
      this.#buckets.set(key, { tokens: refilled, at: now });
      return { allowed: false, retryAfterSeconds: Math.ceil((1 - refilled) / rate / 1000) };
    }
    this.#buckets.set(key, { tokens: refilled - 1, at: now });
    return { allowed: true, retryAfterSeconds: 0 };
  }

  /** Drop idle buckets so a long-lived process does not accumulate one entry per visitor. */
  sweep(now = Date.now()) {
    for (const [key, b] of this.#buckets) {
      if (now - b.at > this.#windowMs * 10) this.#buckets.delete(key);
    }
  }

  get size() {
    return this.#buckets.size;
  }
}

/**
 * The data this service actually sells: Hedera account activity, read from the public
 * mirror node. Swappable — the payment machinery does not care what is behind it.
 */
async function defaultServe(request) {
  const { MIRROR_TESTNET } = await import('./mirror.mjs');
  const account = process.env.TOLLGATE_DATA_ACCOUNT || '0.0.10181166';
  const url =
    `${MIRROR_TESTNET}/api/v1/transactions` +
    `?account.id=${encodeURIComponent(account)}&limit=${request.records}&order=desc`;

  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`mirror node returned ${res.status}`);
  const body = await res.json();

  const rows = (body.transactions || []).slice(0, request.records).map((t) => {
    const row = {
      transactionId: t.transaction_id,
      type: t.name,
      result: t.result,
      consensusAt: t.consensus_timestamp,
      chargedFee: t.charged_tx_fee,
    };
    // The buyer paid a surcharge for this; it must actually differ.
    if (request.detail === 'full') {
      row.transfers = t.transfers || [];
      row.memo = t.memo_base64 ? Buffer.from(t.memo_base64, 'base64').toString('utf8') : '';
      row.node = t.node;
    }
    return row;
  });

  return { account, source: 'hedera mirror node (public, keyless)', rows };
}

/**
 * The pricing agent's loop: one tick per interval, never two at once.
 *
 * A tick that is still publishing when the next interval fires is not doubled up: two
 * ticks reading the same window would both decide to move the price, and the second
 * would be refused by the book as already pending, after spending a consensus fee to
 * find that out. Every non-hold outcome is logged as one JSON line an operator can grep.
 */
export function pricingLoop({ book, pricing, publish, readCosts = null, log = console, clock = Date.now }) {
  let running = false;
  // The announcement cost the payback rule uses. It starts at the configured figure and
  // only ever rises to what the ledger shows an announcement of ours cost: fees are fixed
  // in USD, so their tinybar price follows the HBAR rate, and a stale figure would let the
  // agent announce changes that do not pay back. It never falls (holding more is the safe
  // error), and an owner who set 0 switched the rule off on purpose, so 0 stays 0.
  //
  // The figure is read from the mirror, like /ledger: the HCS message at the announcement's
  // consensus time plus the record-query payment our operator made right after it. The SDK
  // cannot give the second one (its query cost excludes the transfer that pays for it:
  // 19 vs 208,202 tinybar measured on 2026-12-04), so it is not taken from there.
  let limits = { ...pricing.limits };
  let toLearn = null; // { consensusAt (ms), tries }
  async function learnCost() {
    if (!toLearn || !readCosts) return;
    if (!(limits.announceCostTinybar > 0)) {
      toLearn = null;
      return;
    }
    const at = toLearn.consensusAt;
    let lines;
    try {
      lines = await readCosts(Math.floor(at / 1000) - 1);
    } catch (err) {
      lines = null;
      log.error('[tollgate] could not read our announcement cost from the mirror:', err.message);
    }
    const ms = (ts) => {
      const [sec, nanos = '0'] = String(ts).split('.');
      return Number(sec) * 1000 + Math.floor(Number(nanos.padEnd(9, '0').slice(0, 9)) / 1e6);
    };
    const msg = (lines ?? []).find((l) => l.kind === 'hcs-message' && Math.abs(ms(l.at) - at) <= 1);
    const query = msg
      ? (lines ?? []).find((l) => l.kind === 'query-payment' && ms(l.at) > at && ms(l.at) - at < 30_000)
      : null;
    if (!msg || !query) {
      toLearn.tries += 1;
      if (toLearn.tries >= 5) {
        log.error(`[tollgate] announcement cost at ${new Date(at).toISOString()} not found on the mirror; not learnt`);
        toLearn = null;
      }
      return;
    }
    toLearn = null;
    const measured = Number(BigInt(msg.amount) + BigInt(query.amount));
    if (measured > limits.announceCostTinybar) {
      log.log(
        `[tollgate] announcement cost read from the mirror: ${msg.amount} + ${query.amount} = ${measured} tinybar, ` +
          `above the ${limits.announceCostTinybar} in use; the payback rule uses ${measured} from now on`,
      );
      limits = { ...limits, announceCostTinybar: measured };
    }
  }
  async function tickOnce() {
    if (running) return { action: 'skipped', reason: 'previous tick still running' };
    running = true;
    try {
      await learnCost();
      const r = await tick({
        book,
        limits,
        clock,
        publish,
        noticeMs: pricing.noticeMs,
        source: pricing.source,
      });
      if (r.action === 'announced' && Number.isSafeInteger(r.receipt?.consensusAt)) {
        toLearn = { consensusAt: r.receipt.consensusAt, tries: 0 };
      }
      if (r.action !== 'hold') {
        log.log(
          `[tollgate] price ${r.action}: ${JSON.stringify({
            epoch: r.epoch,
            factorBps: r.factorBps ?? null,
            effectiveAt: r.effectiveAt ?? null,
            reason: r.reason ?? r.decision?.reason ?? null,
            window: r.window,
            sequenceNumber: r.receipt?.sequenceNumber ?? null,
          })}`,
        );
      }
      return r;
    } catch (err) {
      // Loud, and the loop goes on. A tick that throws has changed nothing it could not
      // undo, except in the one case the agent itself reports as a change without a
      // record ahead of it, which is exactly what this line is for.
      log.error('[tollgate] price tick failed:', err.message);
      return { action: 'error', reason: err.message };
    } finally {
      running = false;
    }
  }
  return { tickOnce, limits: () => ({ ...limits }) };
}

export function createTollgate({
  config,
  serve = defaultServe,
  replayGuard = new ReplayGuard(),
  rateLimiter = new RateLimiter(),
  priceBook = config?.pricing ? new PriceBook({ graceMs: config.pricing.graceMs }) : null,
} = {}) {
  const server = createServer(async (req, res) => {
    const origin = process.env.TOLLGATE_PUBLIC_ORIGIN || `http://${req.headers.host || 'localhost'}`;
    let url;
    try {
      url = new URL(req.url, origin);
    } catch {
      return send(res, 400, { 'Content-Type': 'application/json' }, { error: 'unparseable url' });
    }

    // Throttle the expensive path only: a request carrying a payment header is one that
    // will cost us a facilitator call.
    if (req.headers['x-payment'] !== undefined) {
      const ip = clientIp(req);
      const { allowed, retryAfterSeconds } = rateLimiter.take(ip);
      if (!allowed) {
        return send(
          res,
          429,
          { 'Content-Type': 'application/json', 'Retry-After': String(retryAfterSeconds) },
          { error: 'too many payment attempts', retryAfterSeconds },
        );
      }
    }

    try {
      const result = await handleRequest({
        method: req.method,
        url: url.toString(),
        getHeader: (name) => {
          const v = req.headers[name.toLowerCase()];
          return v === undefined ? null : Array.isArray(v) ? v[0] : v;
        },
        config,
        replayGuard,
        serve,
        priceBook,
      });
      send(res, result.status, result.headers, result.body);
    } catch (err) {
      // Never leak internals to an anonymous caller; the operator gets the detail.
      console.error('[tollgate] unhandled', err);
      send(res, 500, { 'Content-Type': 'application/json' }, { error: 'internal error' });
    }
  });

  const sweeper = setInterval(() => rateLimiter.sweep(), 60_000);
  sweeper.unref();

  if (config?.pricing && priceBook) {
    const { tickOnce } = pricingLoop({
      book: priceBook,
      pricing: config.pricing,
      publish: hcsPublisher({
        topicId: config.pricing.topicId,
        operatorId: config.pricing.operatorId,
        operatorKey: config.pricing.operatorKey,
      }),
      readCosts: async (since) =>
        costLines(await fetchTransactions(config.pricing.operatorId, { since: String(since) }), {
          operatorId: config.pricing.operatorId,
        }),
    });
    const ticker = setInterval(tickOnce, config.pricing.intervalMs);
    ticker.unref();
    server.on('close', () => clearInterval(ticker));
  }

  return server;
}

/**
 * Read the caller's address.
 *
 * `X-Forwarded-For` is honoured only when the operator has declared a trusted proxy,
 * because otherwise a header the client controls decides which bucket the client lands
 * in — which is to say, no limit at all.
 */
export function clientIp(req, { trustProxy = process.env.TOLLGATE_TRUST_PROXY === '1' } = {}) {
  if (trustProxy) {
    const fwd = req.headers['x-forwarded-for'];
    if (typeof fwd === 'string' && fwd.trim() !== '') return fwd.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

function send(res, status, headers, body) {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, { ...headers, 'Content-Length': Buffer.byteLength(payload) });
  res.end(payload);
}

/**
 * The start of the /ledger window, as epoch seconds. Absent = the handler's default (the
 * last 30 days). An unparseable value stops the boot: a ledger silently read over the
 * wrong window would report a profit for a period nobody asked about.
 */
export function ledgerSince(raw) {
  if (raw === undefined || raw === '') return null;
  const ms = /^\d{9,11}$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw);
  if (!Number.isFinite(ms)) {
    throw new Error(`TOLLGATE_LEDGER_SINCE must be an ISO date or epoch seconds, got ${JSON.stringify(raw)}`);
  }
  return String(Math.floor(ms / 1000));
}

/** Config from the environment. No secrets by construction — the server holds no key. */
export function configFromEnv(env = process.env) {
  const payTo = env.TOLLGATE_PAY_TO;
  const feePayer = env.TOLLGATE_FEE_PAYER;
  // Blocky402's testnet facilitator, taken from its own /supported response rather than
  // from a marketing page. It is the only x402 facilitator advertising hedera-testnet.
  const facilitatorUrl = env.TOLLGATE_FACILITATOR || 'https://api.testnet.blocky402.com';

  const missing = [];
  if (!payTo) missing.push('TOLLGATE_PAY_TO');
  if (!feePayer) missing.push('TOLLGATE_FEE_PAYER');
  if (missing.length) {
    // Refuse to boot rather than start with a default payee — a service that silently
    // pays a placeholder account is worse than one that does not start.
    throw new Error(`missing required environment: ${missing.join(', ')}`);
  }

  // Receipts are opt-in and split in two, because the two halves have different costs.
  // Reading needs only a topic id and stays keyless. Writing needs an operator key, which
  // is the one thing this server is proud not to have — so it is enabled only when an
  // operator is supplied explicitly, and a half-configured writer is refused rather than
  // quietly downgraded to a read-only deployment that looks like it is filing receipts.
  const topicId = env.TOLLGATE_RECEIPT_TOPIC || null;
  const operatorId = env.HEDERA_OPERATOR_ID || null;
  const operatorKey = env.HEDERA_OPERATOR_KEY || null;
  if (!!operatorId !== !!operatorKey) {
    throw new Error(
      'receipt writing needs BOTH HEDERA_OPERATOR_ID and HEDERA_OPERATOR_KEY, or neither',
    );
  }
  // The pricing agent is opt-in on the same terms. It needs the operator key because a
  // price change is announced on HCS BEFORE it applies; a pricing agent with no way to
  // announce would be a price that moves with no public record, so it is refused.
  const priceTopicId = env.TOLLGATE_PRICE_TOPIC || null;
  if (operatorId && !topicId && !priceTopicId) {
    throw new Error(
      'operator supplied without TOLLGATE_RECEIPT_TOPIC or TOLLGATE_PRICE_TOPIC: a key with no job',
    );
  }
  let pricing = null;
  if (priceTopicId) {
    if (!operatorId) {
      throw new Error(
        'TOLLGATE_PRICE_TOPIC needs HEDERA_OPERATOR_ID and HEDERA_OPERATOR_KEY: ' +
          'a price change must be announced before it applies',
      );
    }
    const whole = (name, fallback) => {
      const raw = env[name];
      if (raw === undefined || raw === '') return fallback;
      if (!/^\d+$/.test(raw)) {
        throw new Error(`${name} must be a whole number, got ${JSON.stringify(raw)}`);
      }
      return Number(raw);
    };
    // A price change costs an HCS message. The gateway knows that cost, so unless the
    // owner names another figure it holds back any change that cannot pay for its own
    // announcement (pricing.mjs paybackTinybar). 0 switches the hold off, on purpose.
    const limits = { announceCostTinybar: MEASURED_ANNOUNCE_COST.tinybar };
    for (const [name, key] of [
      ['TOLLGATE_PRICE_MIN_BPS', 'minFactorBps'],
      ['TOLLGATE_PRICE_MAX_BPS', 'maxFactorBps'],
      ['TOLLGATE_PRICE_STEP_BPS', 'maxStepBps'],
      ['TOLLGATE_PRICE_ANNOUNCE_COST', 'announceCostTinybar'],
      ['TOLLGATE_PRICE_PAYBACK_WINDOWS', 'paybackWindows'],
    ]) {
      const v = whole(name, undefined);
      if (v !== undefined) limits[key] = v;
    }
    pricing = {
      topicId: priceTopicId,
      operatorId,
      operatorKey,
      // Validated at boot: a floor below the settlement fee stops the process here, not
      // on the first tick an hour later.
      limits: { ...validateLimits(limits) },
      intervalMs: whole('TOLLGATE_PRICE_INTERVAL_MS', 60_000),
      noticeMs: whole('TOLLGATE_PRICE_NOTICE_MS', 30_000),
      graceMs: whole('TOLLGATE_PRICE_GRACE_MS', 120_000),
      // Who the counted buyers are, as written on the ledger with every change. A test
      // run whose only buyers are our own accounts must not publish its windows as
      // market demand, so the operator says so here and the announcements carry it.
      source: env.TOLLGATE_PRICE_SOURCE || 'gateway',
    };
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(pricing.source)) {
      throw new Error(
        `TOLLGATE_PRICE_SOURCE must be a short lowercase label, got ${JSON.stringify(pricing.source)}`,
      );
    }
    if (pricing.intervalMs < 1_000 || pricing.noticeMs < 1_000) {
      throw new Error(
        'TOLLGATE_PRICE_INTERVAL_MS and TOLLGATE_PRICE_NOTICE_MS must be at least 1000',
      );
    }
  }

  // The HTS token rail is optional in the same way and for the same reason: absent means
  // HBAR only, and half-configured is an error rather than a guess (tokenFromEnv throws).
  const token = tokenFromEnv(env);

  return {
    payTo,
    facilitator: { url: facilitatorUrl, feePayer },
    receipts: topicId ? { topicId, operatorId, operatorKey } : null,
    token,
    pricing,
    ledger: { since: ledgerSince(env.TOLLGATE_LEDGER_SINCE) },
  };
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const port = Number(process.env.PORT || 8403);
  const host = process.env.BIND || '127.0.0.1';
  createTollgate({ config: configFromEnv() }).listen(port, host, () => {
    console.log(`[tollgate] listening on ${host}:${port}`);
  });
}
