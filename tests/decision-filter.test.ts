import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EXCLUDE_REASONS,
  STYLE_HINT_MAX_CHARS,
  deriveStyleHint,
  filterCandidates,
  parseExcludeClaims,
  type ExcludeClaim,
} from '../src/core/decision-filter.js';

const IDLE_HINT = '他这会儿闲，可以多说两句';

/** Expected line per reason code — spelled out so an un-flipped priority goes red. */
const HINT_BY_REASON: Record<ExcludeClaim['why'], string> = {
  sharp: '轻一点',
  flat: '说点有分量的',
  repeat: '换个角度',
  offTopic: '换个话题',
};

function codepoints(text: string): number {
  return Array.from(text).length;
}

function assertWithinCap(hint: string | null): void {
  assert.notEqual(hint, null);
  assert.ok(codepoints(hint as string) <= STYLE_HINT_MAX_CHARS, `hint over cap: ${String(hint)}`);
}

test('EXCLUDE_REASONS: exactly the four negative codes, in order', () => {
  assert.equal(EXCLUDE_REASONS.length, 4);
  assert.deepEqual([...EXCLUDE_REASONS], ['offTopic', 'repeat', 'sharp', 'flat']);
});

test('STYLE_HINT_MAX_CHARS: 15 codepoints', () => {
  assert.equal(STYLE_HINT_MAX_CHARS, 15);
});

// ---------------------------------------------------------------- parse

test('parseExcludeClaims: keeps a well formed claim', () => {
  const claims = parseExcludeClaims([{ id: 's1', why: 'repeat' }]);
  assert.deepEqual(claims, [{ id: 's1', why: 'repeat' }]);
  assert.equal(claims[0]?.why, 'repeat');
});

test('parseExcludeClaims: non-array input yields []', () => {
  for (const raw of [null, undefined, {}, 'x', 42, true, () => []] as unknown[]) {
    assert.deepEqual(parseExcludeClaims(raw), []);
  }
});

test('parseExcludeClaims: unknown code voids that entry, never throws', () => {
  assert.deepEqual(parseExcludeClaims([{ id: 's1', why: 'tooHeavy' }]), []);
});

test('parseExcludeClaims: mixed array keeps only the known code', () => {
  const claims = parseExcludeClaims([
    { id: 's1', why: 'sharp' },
    { id: 's2', why: 'thin' },
  ]);
  assert.deepEqual(claims, [{ id: 's1', why: 'sharp' }]);
});

test('parseExcludeClaims: id must be a non-empty string after trim', () => {
  const raw = [
    { id: 7, why: 'repeat' },
    { id: '', why: 'repeat' },
    { id: '   ', why: 'repeat' },
    { id: null, why: 'repeat' },
    { why: 'repeat' },
    { id: ['s1'], why: 'repeat' },
    { id: '  s9  ', why: 'repeat' },
  ];
  assert.deepEqual(parseExcludeClaims(raw), [{ id: 's9', why: 'repeat' }]);
});

test('parseExcludeClaims: why must be a string member, no coercion', () => {
  const raw = [
    { id: 's1', why: 1 },
    { id: 's2', why: null },
    { id: 's3' },
    { id: 's4', why: 'flat' },
  ];
  assert.deepEqual(parseExcludeClaims(raw), [{ id: 's4', why: 'flat' }]);
});

test('parseExcludeClaims: duplicate id keeps the first occurrence only', () => {
  const claims = parseExcludeClaims([
    { id: 's1', why: 'sharp' },
    { id: 's1', why: 'repeat' },
    { id: 's2', why: 'flat' },
    { id: ' s1 ', why: 'offTopic' },
  ]);
  assert.deepEqual(claims, [
    { id: 's1', why: 'sharp' },
    { id: 's2', why: 'flat' },
  ]);
});

test('parseExcludeClaims: matching is exact, case matters', () => {
  const claims = parseExcludeClaims([
    { id: 's1', why: 'REPEAT' },
    { id: 's2', why: 'Repeat' },
    { id: 's3', why: 'repeat' },
  ]);
  assert.deepEqual(claims, [{ id: 's3', why: 'repeat' }]);
});

test('parseExcludeClaims: null / string elements are skipped, others survive', () => {
  const claims = parseExcludeClaims([
    null,
    's1',
    42,
    undefined,
    ['s2', 'repeat'],
    { id: 's3', why: 'offTopic' },
  ]);
  assert.deepEqual(claims, [{ id: 's3', why: 'offTopic' }]);
});

test('parseExcludeClaims: empty array stays empty, never throws on odd shapes', () => {
  assert.deepEqual(parseExcludeClaims([]), []);
  assert.deepEqual(parseExcludeClaims([{}]), []);
  const weird: unknown = { length: 1, 0: { id: 's1', why: 'repeat' } };
  assert.deepEqual(parseExcludeClaims(weird), []);
});

// --------------------------------------------------------------- filter

const candidates = [{ id: 's3' }, { id: 's1' }, { id: 's2' }];

test('filterCandidates: keeps original candidate order in both buckets', () => {
  const claims: ExcludeClaim[] = [
    { id: 's2', why: 'repeat' },
    { id: 's1', why: 'sharp' },
  ];
  const { kept, dropped } = filterCandidates(candidates, claims);
  assert.deepEqual(kept.map((c) => c.id), ['s3']);
  assert.deepEqual(dropped.map((c) => c.id), ['s1', 's2']);
});

test('filterCandidates: empty claims drop nothing', () => {
  const { kept, dropped } = filterCandidates(candidates, []);
  assert.deepEqual(kept.map((c) => c.id), ['s3', 's1', 's2']);
  assert.deepEqual(dropped, []);
});

test('filterCandidates: claim ids absent from the candidates are ignored', () => {
  const claims: ExcludeClaim[] = [
    { id: 's9', why: 'flat' },
    { id: 's3', why: 'offTopic' },
  ];
  const { kept, dropped } = filterCandidates(candidates, claims);
  assert.deepEqual(kept.map((c) => c.id), ['s1', 's2']);
  assert.deepEqual(dropped.map((c) => c.id), ['s3']);
});

test('filterCandidates: does not mutate the input array or its items', () => {
  const input = [{ id: 's3' }, { id: 's1' }];
  const snapshot = [...input];
  const firstItem = input[0];
  const claims: ExcludeClaim[] = [{ id: 's1', why: 'sharp' }];
  const claimsSnapshot = [...claims];

  const { kept, dropped } = filterCandidates(input, claims);

  assert.notEqual(kept, input);
  assert.notEqual(dropped, input);
  assert.equal(input.length, 2);
  assert.deepEqual(input, snapshot);
  assert.strictEqual(input[0], firstItem);
  assert.strictEqual(kept[0], input[0]);
  assert.strictEqual(dropped[0], input[1]);
  assert.deepEqual(claims, claimsSnapshot);
});

test('filterCandidates: everything dropped leaves kept empty', () => {
  const claims: ExcludeClaim[] = [
    { id: 's3', why: 'flat' },
    { id: 's1', why: 'flat' },
    { id: 's2', why: 'flat' },
  ];
  const { kept, dropped } = filterCandidates(candidates, claims);
  assert.deepEqual(kept, []);
  assert.deepEqual(dropped.map((c) => c.id), ['s3', 's1', 's2']);
});

// ---------------------------------------------------------------- hints

for (const why of EXCLUDE_REASONS) {
  test(`deriveStyleHint: ${why} outranks idle`, () => {
    const hint = deriveStyleHint({ claims: [{ id: 's1', why }], idle: true });
    assert.equal(hint, HINT_BY_REASON[why]);
    assert.notEqual(hint, IDLE_HINT);
    assertWithinCap(hint);
  });
}

test('deriveStyleHint: idle is only the fallback when no claim matches', () => {
  assert.equal(deriveStyleHint({ claims: [], idle: true }), IDLE_HINT);
  const unknownOnly = deriveStyleHint({
    claims: [{ id: 's1', why: 'tooHeavy' } as unknown as ExcludeClaim],
    idle: true,
  });
  assert.equal(unknownOnly, IDLE_HINT);
  assertWithinCap(unknownOnly);
});

test('deriveStyleHint: single reason codes map to their own line', () => {
  const flat = deriveStyleHint({ claims: [{ id: 's1', why: 'flat' }] });
  const repeat = deriveStyleHint({ claims: [{ id: 's1', why: 'repeat' }] });
  const offTopic = deriveStyleHint({ claims: [{ id: 's1', why: 'offTopic' }] });
  assert.equal(flat, '说点有分量的');
  assert.equal(repeat, '换个角度');
  assert.equal(offTopic, '换个话题');
  assertWithinCap(flat);
  assertWithinCap(repeat);
  assertWithinCap(offTopic);
});

test('deriveStyleHint: sharp outranks repeat', () => {
  const hint = deriveStyleHint({
    claims: [
      { id: 's1', why: 'repeat' },
      { id: 's2', why: 'sharp' },
    ],
  });
  assert.equal(hint, '轻一点');
  assertWithinCap(hint);
});

test('deriveStyleHint: flat outranks repeat and offTopic', () => {
  const hint = deriveStyleHint({
    claims: [
      { id: 's1', why: 'offTopic' },
      { id: 's2', why: 'repeat' },
      { id: 's3', why: 'flat' },
    ],
  });
  assert.equal(hint, '说点有分量的');
  assertWithinCap(hint);
});

/** Every adjacent pair in the documented chain, each tested in BOTH claim orders. */
const PRECEDENCE_PAIRS: Array<[ExcludeClaim['why'], ExcludeClaim['why']]> = [
  ['sharp', 'flat'],
  ['sharp', 'repeat'],
  ['flat', 'repeat'],
  ['repeat', 'offTopic'],
];

for (const [winner, loser] of PRECEDENCE_PAIRS) {
  for (const order of ['winner first', 'winner last'] as const) {
    test(`deriveStyleHint: ${winner} outranks ${loser} (${order})`, () => {
      const claims: ExcludeClaim[] =
        order === 'winner first'
          ? [{ id: 's1', why: winner }, { id: 's2', why: loser }]
          : [{ id: 's1', why: loser }, { id: 's2', why: winner }];
      const hint = deriveStyleHint({ claims });
      assert.equal(hint, HINT_BY_REASON[winner]);
      assertWithinCap(hint);
    });
  }
}

test('deriveStyleHint: idle is a strict boolean, never a truthy value', () => {
  for (const idle of ['true', 1, {}, []] as unknown[]) {
    assert.equal(deriveStyleHint({ claims: [], idle: idle as boolean }), null);
  }
});

test('deriveStyleHint: repeat outranks offTopic', () => {
  const hint = deriveStyleHint({
    claims: [
      { id: 's1', why: 'offTopic' },
      { id: 's2', why: 'repeat' },
    ],
  });
  assert.equal(hint, '换个角度');
  assertWithinCap(hint);
});

test('deriveStyleHint: idle false is not idle', () => {
  assert.equal(deriveStyleHint({ claims: [], idle: false }), null);
  assert.equal(deriveStyleHint({ claims: [], idle: true }), IDLE_HINT);
});

test('deriveStyleHint: empty claims without idle returns null, never the empty string', () => {
  const hint = deriveStyleHint({ claims: [] });
  assert.equal(hint, null);
  assert.notEqual(hint, '');
});

test('deriveStyleHint: unknown codes in claims never produce a line', () => {
  const hint = deriveStyleHint({
    claims: [{ id: 's1', why: 'tooHeavy' } as unknown as ExcludeClaim],
  });
  assert.equal(hint, null);
});

test('deriveStyleHint: every possible hint fits the codepoint cap', () => {
  const all: ExcludeClaim[] = EXCLUDE_REASONS.map((why, i) => ({ id: `s${i}`, why }));
  for (const why of EXCLUDE_REASONS) {
    assertWithinCap(deriveStyleHint({ claims: [{ id: 's1', why }] }));
  }
  assertWithinCap(deriveStyleHint({ claims: all }));
  assertWithinCap(deriveStyleHint({ claims: [], idle: true }));
  assert.ok(codepoints(IDLE_HINT) <= STYLE_HINT_MAX_CHARS);
});
