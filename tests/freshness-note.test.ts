// Live freshness note (2026-12-13, bilibili feedback): a seed may sit in the
// pool for up to 2 days, so the package must say how old the observation is
// instead of repeating a frozen 「刚看完」. Unknown time -> say nothing.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshnessNote, seedCandidateLine } from '../src/core/material.js';

const NOW = Date.parse('2026-12-13T12:00:00.000Z');
const ago = (ms: number): string => new Date(NOW - ms).toISOString();

test('freshnessNote: buckets by age, never inventing a moment', () => {
  assert.equal(freshnessNote(ago(60_000), NOW), '（几分钟前）');
  assert.equal(freshnessNote(ago(4 * 60_000), NOW), '（几分钟前）');
  assert.equal(freshnessNote(ago(12 * 60_000), NOW), '（约 12 分钟前）');
  assert.equal(freshnessNote(ago(59 * 60_000), NOW), '（约 59 分钟前）');
  assert.equal(freshnessNote(ago(3 * 3_600_000), NOW), '（约 3 小时前）');
  assert.equal(freshnessNote(ago(23 * 3_600_000), NOW), '（约 23 小时前）');
  assert.equal(freshnessNote(ago(2 * 86_400_000), NOW), '（约 2 天前）');
});

test('freshnessNote: unknown / malformed / future stamps yield an EMPTY note', () => {
  assert.equal(freshnessNote(undefined, NOW), '');
  assert.equal(freshnessNote('', NOW), '');
  assert.equal(freshnessNote('not-a-date', NOW), '');
  assert.equal(freshnessNote(ago(-60_000), NOW), ''); // future: claim nothing
});

test('seedCandidateLine: the candidate list carries the live note (id prefix, 50-char cap kept)', () => {
  assert.equal(
    seedCandidateLine({ id: 's219', text: '他看完了《琵琶曲现场版》', observedAt: ago(3 * 3_600_000) }, NOW),
    's219: 他看完了《琵琶曲现场版》（约 3 小时前）',
  );
  assert.equal(
    seedCandidateLine({ id: 's221', text: '《某科普长片》他看到第 12 分钟' }, NOW),
    's221: 《某科普长片》他看到第 12 分钟',
  );
  assert.equal(
    seedCandidateLine({ id: 's1', text: '长'.repeat(80), observedAt: ago(3 * 3_600_000) }, NOW),
    's1: ' + '长'.repeat(50) + '（约 3 小时前）',
  );
});

test('freshnessNote: 20 hours in the pool reads as hours, not as 「刚」', () => {
  const note = freshnessNote(ago(20 * 3_600_000), NOW);
  assert.equal(note, '（约 20 小时前）');
  assert.equal(/刚/.test(note), false);
});
