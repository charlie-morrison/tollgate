import { test } from 'node:test';
import assert from 'node:assert/strict';

import { BASE_EPOCH, meter, priceFor, publishedSchedule } from '../src/meter.mjs';

const q = (s) => new URLSearchParams(s);
const REQUESTS = [];
for (const records of [1, 7, 42, 100]) {
  for (const detail of ['summary', 'full']) REQUESTS.push({ records, detail });
}

test('the base epoch prices exactly as the frozen schedule did', () => {
  for (const r of REQUESTS) assert.equal(priceFor(r, BASE_EPOCH), priceFor(r));
  assert.deepEqual(BASE_EPOCH, { epoch: 0, factorBps: 10_000 });
});

test('an epoch scales the whole quote and rounds up', () => {
  const e = { epoch: 4, factorBps: 11_000 };
  assert.equal(priceFor({ records: 1, detail: 'summary' }, e), 242_000n);
  // Every schedule amount is a multiple of 10,000 tinybar, so a whole-bps factor never
  // leaves a fraction here; the round-up itself is covered in pricing.test.mjs.
  assert.equal(priceFor({ records: 3, detail: 'full' }, { epoch: 1, factorBps: 7_333 }), 256_655n);
  assert.equal(
    priceFor({ records: 3, detail: 'full' }, { epoch: 1, factorBps: 7_334 }),
    256_690n,
  );
});

test('meter and priceFor agree under an epoch: still one pricing path', () => {
  const e = { epoch: 2, factorBps: 9_000 };
  const { request, price } = meter(q('records=5&detail=full'), e);
  assert.equal(price, priceFor(request, e));
});

test('the published schedule under an epoch reproduces every served price', () => {
  for (const factorBps of [7_000, 9_000, 10_000, 11_000, 13_337, 30_000]) {
    const e = { epoch: 9, factorBps };
    const s = publishedSchedule(e);
    assert.equal(s.epoch, 9);
    assert.equal(s.factorBps, factorBps);
    assert.match(s.formula, /^ceil\(/);
    for (const r of REQUESTS) {
      const raw =
        BigInt(s.base) +
        BigInt(r.records) *
          (BigInt(s.perRecord) + (r.detail === 'full' ? BigInt(s.perRecordDetailSurcharge) : 0n));
      const fromSchedule = (raw * BigInt(s.factorBps) + 9_999n) / 10_000n;
      assert.equal(fromSchedule, priceFor(r, e), `${factorBps} ${r.records}/${r.detail}`);
    }
  }
});

test('without an epoch the schedule keeps its old shape for old readers', () => {
  const s = publishedSchedule();
  assert.equal('epoch' in s, false);
  assert.equal('factorBps' in s, false);
  assert.doesNotMatch(s.formula, /ceil/);
});

test('a malformed epoch is refused, never priced at a default', () => {
  const r = { records: 1, detail: 'summary' };
  for (const bad of [null, {}, { epoch: -1, factorBps: 10_000 }, { epoch: 0, factorBps: 0 },
    { epoch: 0, factorBps: 1.5 }, { epoch: '1', factorBps: 10_000 }]) {
    assert.throws(() => priceFor(r, bad), TypeError, JSON.stringify(bad));
    assert.throws(() => publishedSchedule(bad), TypeError, JSON.stringify(bad));
  }
});
