// node --test tests/queue.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { planChunks, totalLabels, readStatus, sizeForPrinter, staleRecent, backupClash } from '../js/queue.js';

const brief = (c) => c.map((x) => [x.mono, x.copies, x.first, x.last]);

test('one send per label, copies grouped in tens', () => {
  const items = [{ mono: 'a' }, { mono: 'b', copies: 23 }, { mono: 'c', copies: 2 }];
  assert.equal(totalLabels(items), 26);
  assert.deepEqual(brief(planChunks(items)), [['a', 1, 1, 1], ['b', 10, 2, 11], ['b', 10, 12, 21], ['b', 3, 22, 24], ['c', 2, 25, 26]]);
});

test('carrying on from any label prints exactly the rest', () => {
  const items = [{ mono: 'a', copies: 3 }, { mono: 'b' }, { mono: 'c', copies: 14 }];
  for (let from = 1; from <= 18; from++) {
    const c = planChunks(items, from);
    assert.equal(c.reduce((n, x) => n + x.copies, 0), 18 - from + 1);
    assert.equal(c[0].first, from);
    assert.equal(c.at(-1).last, 18);
  }
  assert.deepEqual(planChunks(items, 19), []);
});

test('printer answers', () => {
  assert.deepEqual(readStatus(0), { ok: true, text: 'ready' });
  assert.equal(readStatus(0x20).ok, true);
  for (const b of [1, 2, 4, 5, 8, 0x10, 0x80]) assert.equal(readStatus(b).ok, false);
});

test('small labels get exact sizes, big ones stay as they were', () => {
  assert.deepEqual(sizeForPrinter({ w: 50.8, h: 25.4 }), { w: '50.80', h: '25.40' });
  assert.deepEqual(sizeForPrinter({ w: 50.8, h: 25.4 }, false), { w: '51', h: '25' });
  assert.deepEqual(sizeForPrinter({ w: 101.6, h: 152.4 }), { w: '102', h: '152' });
  assert.deepEqual(sizeForPrinter({ w: 60, h: 40 }), { w: '60', h: '40' });
});

test('recent prints go after 7 days, and after 20', () => {
  const now = 1e12, day = 864e5;
  const list = [{ id: 'old', at: now - 7 * day - 1 }, { id: 'edge', at: now - 7 * day + 1000 }];
  assert.deepEqual(staleRecent(list, now), ['old']);
  assert.deepEqual(staleRecent(Array.from({ length: 22 }, (_, i) => ({ id: i, at: now - i })), now), [20, 21]);
});

test('a backup only clashes where the phone has the newer copy', () => {
  const have = [{ id: 1, updated: 50 }, { id: 2, updated: 10 }];
  assert.deepEqual(backupClash(have, [{ id: 1, updated: 40 }, { id: 2, updated: 20 }, { id: 3, updated: 1 }]).map((p) => p.id), [1]);
});
