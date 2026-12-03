/**
 * The ledger: what this agent earned, what it spent, and the difference, read from the
 * public mirror node rather than from anything we keep ourselves.
 *
 * A seller that reports its own profit from its own database is asking to be believed.
 * Every number here is recomputed from transactions anyone can fetch, and every line
 * links to its transaction, so the profit claim is checkable without our cooperation.
 *
 * Two sides, two accounts, and each line is attributed by who PAID for the transaction,
 * not by who appears in it:
 *
 *   REVENUE: a successful transfer that credits our payee, submitted by the x402
 *     facilitator, carrying the settlement memo. The facilitator as payer is what makes
 *     it an x402 settlement rather than any transfer that happens to land on us.
 *   COSTS:   every transaction our operator account paid for: HCS announcements and
 *     receipts, topic creation, and the small transfers that pay for record queries.
 *     The amount is the operator's net HBAR change in that transaction, so a query
 *     payment counts in full, not just its network fee. Failed transactions count too:
 *     the network charges for them.
 *
 * The settlement fee itself is paid by the facilitator, not by us, and is not a cost of
 * this agent; it appears on the revenue line's transaction for anyone who wants it.
 *
 * Money is BigInt tinybar throughout and serialised as strings.
 */

import { MIRROR_TESTNET } from './mirror.mjs';

export const SETTLEMENT_MEMO = 'x402 tollgate';
const HASHSCAN = 'https://hashscan.io/testnet/transaction/';

export class LedgerError extends Error {
  constructor(message) {
    super(message);
    this.name = 'LedgerError';
  }
}

/** The account that paid for a transaction: the prefix of its id, e.g. 0.0.5-1796…-…. */
function payerOf(tx) {
  const id = String(tx.transaction_id ?? '');
  const m = /^(\d+\.\d+\.\d+)[-@]/.exec(id);
  if (!m) throw new LedgerError(`unreadable transaction id: ${JSON.stringify(tx.transaction_id)}`);
  return m[1];
}

function memoOf(tx) {
  return tx.memo_base64 ? Buffer.from(tx.memo_base64, 'base64').toString('utf8') : '';
}

function netFor(tx, account) {
  let net = 0n;
  for (const t of tx.transfers ?? []) {
    if (t.account === account) net += BigInt(t.amount);
  }
  return net;
}

function line(tx, extra) {
  return {
    at: tx.consensus_timestamp,
    transactionId: tx.transaction_id,
    link: `${HASHSCAN}${tx.consensus_timestamp}`,
    ...extra,
  };
}

/** Revenue lines: x402 settlements that credited `payTo`. */
export function revenueLines(transactions, { payTo, facilitator }) {
  if (!payTo || !facilitator) throw new LedgerError('revenueLines needs payTo and facilitator');
  const out = [];
  for (const tx of transactions) {
    if (tx.result !== 'SUCCESS') continue;
    if (payerOf(tx) !== facilitator) continue;
    if (memoOf(tx) !== SETTLEMENT_MEMO) continue;
    const credit = netFor(tx, payTo);
    if (credit <= 0n) continue;
    out.push(line(tx, { amount: credit }));
  }
  return out;
}

function costKind(tx, operatorId) {
  switch (tx.name) {
    case 'CONSENSUSSUBMITMESSAGE':
      return 'hcs-message';
    case 'CONSENSUSCREATETOPIC':
      return 'topic-create';
    case 'CRYPTOTRANSFER': {
      // A query is paid for with a transfer to the answering node. Node accounts on
      // Hedera are the low system range (0.0.3 upwards, below 0.0.1000); a transfer to
      // anyone else is money leaving the agent, labelled as such.
      const others = (tx.transfers ?? []).filter((t) => t.account !== operatorId && t.amount > 0);
      const toSystem = others.every((t) => {
        const num = Number(String(t.account).split('.')[2]);
        return Number.isInteger(num) && num < 1000;
      });
      return toSystem ? 'query-payment' : 'transfer-out';
    }
    default:
      return String(tx.name || 'unknown').toLowerCase();
  }
}

/** Cost lines: everything the operator account paid for. */
export function costLines(transactions, { operatorId }) {
  if (!operatorId) throw new LedgerError('costLines needs operatorId');
  const out = [];
  for (const tx of transactions) {
    if (payerOf(tx) !== operatorId) continue;
    const spent = -netFor(tx, operatorId);
    if (spent <= 0n) continue;
    out.push(
      line(tx, {
        amount: spent,
        kind: costKind(tx, operatorId),
        result: tx.result,
        ...(tx.entity_id ? { entity: tx.entity_id } : {}),
      }),
    );
  }
  return out;
}

const sum = (lines) => lines.reduce((a, l) => a + l.amount, 0n);
const str = (lines) => lines.map((l) => ({ ...l, amount: l.amount.toString() }));

/** The profit and loss over a window, with every line that produced it. */
export function summarize({ revenue, costs }) {
  const byKind = {};
  for (const l of costs) byKind[l.kind] = (byKind[l.kind] ?? 0n) + l.amount;
  const revenueTinybar = sum(revenue);
  const costTinybar = sum(costs);
  return {
    currency: 'tinybar',
    revenue: { tinybar: revenueTinybar.toString(), settlements: revenue.length },
    costs: {
      tinybar: costTinybar.toString(),
      transactions: costs.length,
      byKind: Object.fromEntries(Object.entries(byKind).map(([k, v]) => [k, v.toString()])),
    },
    net: (revenueTinybar - costTinybar).toString(),
    lines: { revenue: str(revenue), costs: str(costs) },
  };
}

/** Fetch every transaction touching `account` since `since` (seconds), oldest first. */
export async function fetchTransactions(
  account,
  { since, mirror = MIRROR_TESTNET, fetchImpl = fetch, maxPages = 10, timeoutMs = 10_000 },
) {
  let next = `/api/v1/transactions?account.id=${encodeURIComponent(account)}` +
    `&timestamp=gte:${since}&limit=100&order=asc`;
  const all = [];
  for (let page = 0; next; page++) {
    if (page >= maxPages) {
      // A partial ledger reported as complete would understate one side. Refuse instead.
      throw new LedgerError(`more than ${maxPages} pages for ${account}; narrow the window`);
    }
    const res = await fetchImpl(`${mirror}${next}`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new LedgerError(`mirror returned ${res.status} for ${account}`);
    const body = await res.json();
    all.push(...(body.transactions ?? []));
    next = body.links?.next ?? null;
  }
  return all;
}

/**
 * The whole ledger for one deployment.
 *
 * Without an operator there is nothing of ours that costs money on the ledger, and the
 * result says so explicitly rather than reporting zero costs as if they were measured.
 */
export async function readLedger({ payTo, facilitator, operatorId = null, since, mirror, fetchImpl }) {
  if (!/^\d{9,11}(\.\d{1,9})?$/.test(String(since))) {
    throw new LedgerError(`since must be epoch seconds, got ${JSON.stringify(since)}`);
  }
  const opts = { since, mirror, fetchImpl };
  const payeeTxs = await fetchTransactions(payTo, opts);
  const operatorTxs = operatorId ? await fetchTransactions(operatorId, opts) : [];
  const ledger = summarize({
    revenue: revenueLines(payeeTxs, { payTo, facilitator }),
    costs: operatorId ? costLines(operatorTxs, { operatorId }) : [],
  });
  const base = mirror ?? MIRROR_TESTNET;
  return {
    since: new Date(Number(since) * 1000).toISOString(),
    payTo,
    facilitator,
    operatorId,
    costsTracked: Boolean(operatorId),
    ...ledger,
    verifyItYourself: [
      `${base}/api/v1/transactions?account.id=${payTo}&timestamp=gte:${since}&order=asc`,
      ...(operatorId
        ? [`${base}/api/v1/transactions?account.id=${operatorId}&timestamp=gte:${since}&order=asc`]
        : []),
    ],
  };
}
