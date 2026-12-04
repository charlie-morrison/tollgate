/**
 * The price book: which pricing epoch is live, which one is announced next, and which
 * old one is still honoured.
 *
 * The problem it exists for. A buyer asks, gets a 402 quoting epoch N, signs that amount
 * and comes back a few seconds later. If the price moved to epoch N+1 in between, the
 * handler would re-meter the request under N+1 and reject a payment that was correct
 * when it was signed. So a price change is never instantaneous:
 *
 *   - it is ANNOUNCED first, as a pending epoch with a future `effectiveAt`;
 *   - it is CONFIRMED once its public record exists (the agent calls `confirm` only
 *     after the HCS message reached consensus before `effectiveAt`). An unconfirmed
 *     epoch never takes effect, however late anyone looks: the rule "no price change
 *     without a public record ahead of it" is held by this book, not by a timer firing
 *     on time on a loaded machine;
 *   - at `effectiveAt` it becomes current, and the epoch it replaced stays acceptable
 *     for `graceMs` after that instant. The grace is measured from the announced
 *     switch time, not from whenever a request happened to notice the switch, so the
 *     window is the same for every reader of the public record.
 *
 * Every method takes `now` explicitly. Nothing here reads a clock on its own, which is
 * what makes the switch and the grace boundary testable to the millisecond.
 */

import { BASE_EPOCH } from './meter.mjs';

export const DEFAULT_GRACE_MS = 120_000;

export class PriceBookError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PriceBookError';
  }
}

function checkInstant(now) {
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new PriceBookError(`now must be epoch milliseconds, got ${now}`);
  }
  return now;
}

function freezeEpoch({ epoch, factorBps }) {
  if (!Number.isSafeInteger(epoch) || epoch < 0) {
    throw new PriceBookError(`epoch must be a whole number, got ${epoch}`);
  }
  if (!Number.isSafeInteger(factorBps) || factorBps <= 0) {
    throw new PriceBookError(`factorBps must be a positive integer, got ${factorBps}`);
  }
  return Object.freeze({ epoch, factorBps });
}

export class PriceBook {
  #current;
  #previous = null;
  #switchedAt = null;
  #pending = null;
  #graceMs;
  /** epoch number -> { quotes, paid }, kept for the current and the previous epoch only. */
  #counts = new Map();

  constructor({ initial = BASE_EPOCH, graceMs = DEFAULT_GRACE_MS } = {}) {
    if (!Number.isSafeInteger(graceMs) || graceMs < 0) {
      throw new PriceBookError(`graceMs must be a whole number of milliseconds, got ${graceMs}`);
    }
    this.#current = freezeEpoch(initial);
    this.#graceMs = graceMs;
  }

  get graceMs() {
    return this.#graceMs;
  }

  /** A confirmed pending epoch whose time has come becomes current. Idempotent. */
  #advance(now) {
    if (this.#pending?.confirmed && now >= this.#pending.effectiveAt) {
      this.#previous = this.#current;
      this.#switchedAt = this.#pending.effectiveAt;
      this.#current = freezeEpoch({ epoch: this.#pending.epoch, factorBps: this.#pending.factorBps });
      this.#pending = null;
      for (const epoch of this.#counts.keys()) {
        if (epoch < this.#previous.epoch) this.#counts.delete(epoch);
      }
    }
  }

  #bump(epoch, field, now) {
    this.#advance(checkInstant(now));
    const live =
      epoch === this.#current.epoch || (this.#previous && epoch === this.#previous.epoch);
    // Counting must never fail a request, least of all a paid one: an epoch we no longer
    // track is reported back as not counted, and the caller decides how loud to be.
    if (!live) return false;
    const c = this.#counts.get(epoch) ?? { quotes: 0, paid: 0 };
    c[field] += 1;
    this.#counts.set(epoch, c);
    return true;
  }

  /** A 402 quote was served under `epoch`. */
  recordQuote(epoch, now) {
    return this.#bump(epoch, 'quotes', now);
  }

  /**
   * A payment settled under `epoch`: the epoch whose price the buyer's signature matched,
   * which during a grace window is the previous one. Keyed that way so a change is judged
   * on the buyers who saw its price.
   */
  recordPaid(epoch, now) {
    return this.#bump(epoch, 'paid', now);
  }

  /** The observation window of one epoch, as the pricing policy reads it. */
  window(epoch) {
    const c = this.#counts.get(epoch);
    return { quotes: c?.quotes ?? 0, paid: c?.paid ?? 0 };
  }

  /** The epoch new quotes are made under. */
  current(now) {
    this.#advance(checkInstant(now));
    return this.#current;
  }

  /**
   * Epochs a payment may satisfy right now, current first.
   *
   * The handler tries these as its OWN offers, in this order, and the buyer's signature
   * selects one by matching its amount. The buyer never names an epoch: a buyer who
   * could would name the cheapest one on record.
   */
  acceptable(now) {
    this.#advance(checkInstant(now));
    const list = [this.#current];
    if (this.#previous && now < this.#switchedAt + this.#graceMs) list.push(this.#previous);
    return list;
  }

  /**
   * Announce the next epoch.
   *
   * Refused unless it is exactly the next number, nothing else is pending, and it takes
   * effect strictly in the future: a change that is already in effect when announced is
   * a change nobody was warned about.
   */
  announce({ epoch, factorBps, effectiveAt }, now) {
    this.#advance(checkInstant(now));
    if (this.#pending) {
      throw new PriceBookError(`epoch ${this.#pending.epoch} is already pending`);
    }
    if (epoch !== this.#current.epoch + 1) {
      throw new PriceBookError(`next epoch must be ${this.#current.epoch + 1}, got ${epoch}`);
    }
    if (!Number.isSafeInteger(effectiveAt) || effectiveAt <= now) {
      throw new PriceBookError(`effectiveAt must be in the future, got ${effectiveAt} at ${now}`);
    }
    const e = freezeEpoch({ epoch, factorBps });
    this.#pending = Object.freeze({ ...e, effectiveAt, confirmed: false });
    return { epoch: e.epoch, factorBps: e.factorBps, effectiveAt };
  }

  /**
   * The announcement of the pending epoch is on the public record: it may now take
   * effect at its `effectiveAt`. Confirming after that instant is allowed, because the
   * caller only confirms a record whose consensus time came before it; the switch and
   * the grace window still run from the announced instant.
   */
  confirm(epoch, now) {
    checkInstant(now);
    if (!this.#pending || this.#pending.epoch !== epoch) {
      throw new PriceBookError(`epoch ${epoch} is not pending`);
    }
    this.#pending = Object.freeze({ ...this.#pending, confirmed: true });
    this.#advance(now);
  }

  /** Whether an epoch is announced and not yet live, confirmed or not. */
  hasPending(now) {
    this.#advance(checkInstant(now));
    return this.#pending !== null;
  }

  /**
   * Withdraw a pending epoch. Used when the public announcement could not be made in
   * time: a price change with no public record must not happen. An unconfirmed epoch can
   * be withdrawn even after its `effectiveAt`, since it never took effect.
   */
  cancel(epoch, now) {
    this.#advance(checkInstant(now));
    if (!this.#pending || this.#pending.epoch !== epoch) {
      throw new PriceBookError(`epoch ${epoch} is not pending`);
    }
    this.#pending = null;
  }

  /**
   * What /schedule and the 402 tell a buyer about the price over time. Only a change that
   * is on the public record is shown as coming: an unconfirmed one may yet be withdrawn.
   */
  view(now) {
    this.#advance(checkInstant(now));
    const graceOpen = this.#previous && now < this.#switchedAt + this.#graceMs;
    const p = this.#pending?.confirmed ? this.#pending : null;
    return {
      current: { ...this.#current },
      next: p
        ? { epoch: p.epoch, factorBps: p.factorBps, effectiveAt: new Date(p.effectiveAt).toISOString() }
        : null,
      stillAccepted: graceOpen
        ? {
            ...this.#previous,
            until: new Date(this.#switchedAt + this.#graceMs).toISOString(),
          }
        : null,
    };
  }
}
