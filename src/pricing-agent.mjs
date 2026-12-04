/**
 * The pricing agent: one tick reads the live epoch's window, asks the policy for the next
 * factor, and if it moves, makes the change public on HCS BEFORE it can take effect.
 *
 * Order of operations, and why it is this one:
 *
 *   1. Decide with the pure policy (pricing.mjs). Same window in, same decision out.
 *   2. Put the next epoch in the price book as PENDING, effective `noticeMs` from now.
 *      From this instant every 402 tells buyers the price will move and when.
 *   3. Publish the announcement on HCS: the epoch, the factor, the instant it applies,
 *      and the window and limits that produced it, so anyone can re-run step 1.
 *   4. If the publication fails, or does not reach consensus before the change would
 *      apply, withdraw the pending epoch. A price change with no public record ahead of
 *      it does not happen.
 *
 * The publisher is injected. Tests pass a fake; `hcsPublisher` below is the real one, and
 * it is the only code in this file that touches a key.
 */

import { nextFactor, validateLimits } from './pricing.mjs';

export const PRICE_SCHEMA = 'tollgate.price.v1';
export const DEFAULT_NOTICE_MS = 30_000;
export const MAX_PRICE_MESSAGE_BYTES = 900;

export class PriceAnnouncementError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PriceAnnouncementError';
  }
}

/** The public record of one price change. Everything a reader needs to re-run the decision. */
export function buildPriceAnnouncement({
  previous,
  next,
  effectiveAt,
  decision,
  window,
  limits,
  source = 'gateway',
}) {
  return {
    schema: PRICE_SCHEMA,
    // Where the window came from. 'gateway' = counted by a live handler. Anything else
    // (a scripted demo) says so on the ledger, so scripted demand is never mistaken for
    // real buyers by someone reading the topic.
    source,
    epoch: next.epoch,
    factorBps: next.factorBps,
    previousEpoch: previous.epoch,
    previousFactorBps: previous.factorBps,
    effectiveAt: new Date(effectiveAt).toISOString(),
    reason: decision.reason,
    window: { quotes: window.quotes, paid: window.paid },
    conversionBps: decision.conversionBps,
    // What this change can earn per window of this size (pricing.mjs paybackTinybar),
    // set against limits.announceCostTinybar: the reader sees why it was worth saying.
    paybackTinybar: decision.paybackTinybar ?? null,
    limits: { ...limits },
    policy: 'tollgate src/pricing.mjs nextFactor',
  };
}

/** Encode, refusing anything that would be chunked into several consensus messages. */
export function encodeAnnouncement(message) {
  const bytes = Buffer.from(JSON.stringify(message), 'utf8');
  if (bytes.length > MAX_PRICE_MESSAGE_BYTES) {
    throw new PriceAnnouncementError(
      `announcement is ${bytes.length} bytes, over the ${MAX_PRICE_MESSAGE_BYTES}-byte limit`,
    );
  }
  return bytes;
}

function withDeadline(promise, ms) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new PriceAnnouncementError(`announcement not confirmed within ${ms} ms`)),
      ms,
    );
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/**
 * One agent tick.
 *
 * @returns {Promise<object>} what happened: `hold`, `announced`, or `withdrawn`, with the
 *          decision and window, so the caller can log a line a human can audit.
 */
export async function tick({
  book,
  limits = {},
  clock = Date.now,
  publish,
  noticeMs = DEFAULT_NOTICE_MS,
  publishTimeoutMs = Math.floor(noticeMs / 2),
  source = 'gateway',
}) {
  if (typeof source !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(source)) {
    throw new PriceAnnouncementError(`source must be a short lowercase label, got ${JSON.stringify(source)}`);
  }
  if (typeof publish !== 'function') {
    throw new PriceAnnouncementError('a pricing agent with nowhere to announce must not run');
  }
  if (!Number.isSafeInteger(noticeMs) || noticeMs <= 0) {
    throw new PriceAnnouncementError(`noticeMs must be a positive whole number, got ${noticeMs}`);
  }
  if (!(publishTimeoutMs > 0 && publishTimeoutMs < noticeMs)) {
    throw new PriceAnnouncementError(
      `publishTimeoutMs must be positive and shorter than the notice (${noticeMs} ms)`,
    );
  }
  const l = validateLimits(limits);

  const now = clock();
  const current = book.current(now);
  if (book.view(now).next) {
    return { action: 'hold', reason: 'already-pending', epoch: current.epoch };
  }

  const window = book.window(current.epoch);
  const decision = nextFactor({ factorBps: current.factorBps, window, limits: l });
  if (!decision.changed) {
    return { action: 'hold', reason: decision.reason, epoch: current.epoch, window, decision };
  }

  const effectiveAt = now + noticeMs;
  const next = book.announce(
    { epoch: current.epoch + 1, factorBps: decision.factorBps, effectiveAt },
    now,
  );
  const message = buildPriceAnnouncement({
    previous: current,
    next,
    effectiveAt,
    decision,
    window,
    limits: l,
    source,
  });

  const withdraw = (why) => {
    const t = clock();
    if (t >= effectiveAt) {
      // Cannot be withdrawn any more: the change is live. Should be unreachable, since the
      // deadline is shorter than the notice; if it is reached, say so as loudly as we can.
      throw new PriceAnnouncementError(
        `epoch ${next.epoch} took effect at ${message.effectiveAt} without a confirmed announcement (${why})`,
      );
    }
    book.cancel(next.epoch, t);
    return { action: 'withdrawn', reason: why, epoch: current.epoch, window, decision, message };
  };

  let receipt;
  try {
    receipt = await withDeadline(Promise.resolve().then(() => publish(message)), publishTimeoutMs);
  } catch (err) {
    return withdraw(err.message);
  }
  if (!Number.isSafeInteger(receipt?.consensusAt)) {
    return withdraw('publisher returned no consensus timestamp');
  }
  if (receipt.consensusAt >= effectiveAt) {
    return withdraw(
      `announcement reached consensus at ${new Date(receipt.consensusAt).toISOString()}, ` +
        `not before ${message.effectiveAt}`,
    );
  }

  return {
    action: 'announced',
    epoch: next.epoch,
    factorBps: next.factorBps,
    effectiveAt: message.effectiveAt,
    window,
    decision,
    message,
    receipt,
  };
}

/**
 * The real publisher: one HCS message per price change, with its consensus timestamp read
 * from the transaction record. The SDK is imported lazily, as in receipts.mjs, so a
 * deployment without a pricing agent never loads it and never holds a key.
 */
export function hcsPublisher({ topicId, operatorId, operatorKey, network = 'testnet' }) {
  if (!topicId || !operatorId || !operatorKey) {
    throw new PriceAnnouncementError('hcsPublisher needs topicId, operatorId and operatorKey');
  }
  return async (message) => {
    const bytes = encodeAnnouncement(message);
    const { Client, PrivateKey, AccountId, TopicMessageSubmitTransaction } = await import(
      '@hashgraph/sdk'
    );
    const client = (network === 'mainnet' ? Client.forMainnet() : Client.forTestnet()).setOperator(
      AccountId.fromString(operatorId),
      PrivateKey.fromStringECDSA(operatorKey),
    );
    try {
      const submit = await new TopicMessageSubmitTransaction()
        .setTopicId(topicId)
        .setMessage(bytes)
        .execute(client);
      const record = await submit.getRecord(client);
      return {
        topicId,
        transactionId: submit.transactionId.toString(),
        sequenceNumber: Number(record.receipt.topicSequenceNumber),
        consensusAt: record.consensusTimestamp.toDate().getTime(),
      };
    } finally {
      client.close();
    }
  };
}
