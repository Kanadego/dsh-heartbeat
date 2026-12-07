// 批次6 · 项目候选与搜索词派生（纯函数层 + adviseWander 接线）。
//
// 这一层只验证「派生 / 过滤 / 抽样 / 接线」的边界，不碰磁盘编排（那是 s2/s3）。
// 时间一律用固定 NOW，避免挂钟和时区导致边界用例摆动。

import { sandboxDir } from './_sandbox.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initWorkspace, resetWorkspaceForTest, workspace } from '../src/core/paths.js';
import { createPathGuard } from '../src/core/path-guard.js';
import { loadPolicy } from '../src/config/load.js';
import type { Policy } from '../src/config/schema.js';
import { saveJson } from '../src/vault/vault.js';
import { profileFilePath } from '../src/profile/store.js';
import {
  PROJECTS_STATE_FILE,
  saveProjectsState,
  type ProjectState,
  type ProjectsState,
} from '../src/profile/projects.js';
import type { ProfileDoc, ProfileEntry } from '../src/profile/types.js';
import { adviseWander, browseStatePath, emptyBrowseState, loadInterests } from '../src/browse/browse.js';
import {
  KEYWORD_MAX_CHARS,
  PROJECT_BOOST,
  PROJECT_COOLDOWN_HOURS,
  PROJECT_MAX_PER_DAY,
  PROJECT_MAX_PER_PROJECT,
  PROJECT_PICK_P,
  PROJECT_WINDOW_DAYS,
  chooseProject,
  deriveProjectKeywords,
  projectCandidates,
  type ProjectCandidate,
} from '../src/browse/project-focus.js';

// Wander windows are wall-clock; pin the zone like tests/browse.test.ts does.
process.env.TZ = 'Asia/Shanghai';

let sandbox = '';
let guard: ReturnType<typeof createPathGuard>;
let paths: ReturnType<typeof workspace>;
let policy: Policy;

const NOW = Date.parse('2026-12-07T12:00:00.000+08:00');
const NOON = new Date(NOW);
const HOUR = 3_600_000;
const DAY = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();

beforeEach(() => {
  sandbox = sandboxDir('hb-project-focus-');
  process.env.HEARTBEAT_DATA_DIR = path.join(sandbox, 'data');
  resetWorkspaceForTest();
  paths = initWorkspace();
  guard = createPathGuard(paths.dataDir);
  policy = loadPolicy(guard, paths.configDir, paths.settingsDir);
});

after(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
  delete process.env.HEARTBEAT_DATA_DIR;
  resetWorkspaceForTest();
});

// ── fixtures ───────────────────────────────────────────────────────────────

function entry(id: string, over: Partial<ProfileEntry> = {}): ProfileEntry {
  return {
    id,
    partition: 'projects',
    topic: `项目${id}`,
    subTopic: '',
    content: '',
    confidence: 0.6,
    temporal: 'stable',
    validFrom: iso(NOW - 30 * DAY),
    validTo: null,
    supersededBy: null,
    evidence: [],
    createdAt: iso(NOW - 30 * DAY),
    updatedAt: iso(NOW - 30 * DAY),
    updateCount: 1,
    ...over,
  };
}

function profileOf(projects: ProfileEntry[]): ProfileDoc {
  return {
    version: 1,
    partitions: {
      interest: { entries: [] },
      projects: { entries: projects },
      comm: { entries: [] },
      psy: { entries: [] },
    },
  };
}

function project(id: string, over: Partial<ProjectState> = {}): ProjectState {
  return {
    id,
    // recent chat touch -> active under the default 14-day TTL
    lastBySource: { chat: iso(NOW - DAY) },
    lastWanderedAt: null,
    closedAt: null,
    closedBy: null,
    searches: [],
    ...over,
  };
}

function stateOf(projects: ProjectState[]): ProjectsState {
  return { version: 1, seq: 0, projects };
}

function seed(projects: ProjectState[], entries: ProfileEntry[]): void {
  saveProjectsState(guard, paths.dataDir, stateOf(projects));
  saveJson(guard, profileFilePath(paths.dataDir), profileOf(entries));
}

function ids(result: { candidates: ProjectCandidate[] }): string[] {
  return result.candidates.map((c) => c.id);
}

// ── keyword derivation ────────────────────────────────────────────────────

test('deriveProjectKeywords: strips controls / zero-width / quotes, folds whitespace', () => {
  assert.deepEqual(
    deriveProjectKeywords({ topic: '\u0001"AI 模型"\n消息', subTopic: '', content: '' }),
    ['AI 模型 消息'],
  );
  assert.deepEqual(
    deriveProjectKeywords({ topic: 'AI\u200b模型', subTopic: '\t深度\u3000学习\t', content: '' }),
    ['AI模型', '深度 学习'],
  );
  // C1 control + zero-width + backtick
  assert.deepEqual(deriveProjectKeywords({ topic: '\u009f`脉冲`\ufeff' }), ['脉冲']);
});

test('deriveProjectKeywords: topic empty falls through to subTopic then content', () => {
  assert.deepEqual(deriveProjectKeywords({ topic: '   ', subTopic: ' 副标题 ', content: '正文' }), [
    '副标题',
    '正文',
  ]);
  assert.deepEqual(deriveProjectKeywords({ topic: '!!', subTopic: '', content: '正文' }), ['正文']);
});

test('deriveProjectKeywords: dedupes after cleaning and keeps only two words', () => {
  assert.deepEqual(
    deriveProjectKeywords({ topic: 'AI 模型', subTopic: '  AI 模型 ', content: '第三' }),
    ['AI 模型', '第三'],
  );
  assert.deepEqual(deriveProjectKeywords({ topic: '甲', subTopic: '乙', content: '丙' }), ['甲', '乙']);
});

test('deriveProjectKeywords: pure punctuation is dropped, and an all-punctuation entry yields []', () => {
  assert.deepEqual(deriveProjectKeywords({ topic: '!!!', subTopic: '——', content: '@@@' }), []);
  assert.deepEqual(deriveProjectKeywords({ topic: '#标签#', subTopic: '' }), ['标签']);
  assert.deepEqual(deriveProjectKeywords(null), []);
});

test('deriveProjectKeywords: truncates by code point and never splits a surrogate pair', () => {
  assert.equal(KEYWORD_MAX_CHARS, 20);
  const cjk25 = '一二三四五六七八九十一二三四五六七八九十一二三四五';
  const [cut] = deriveProjectKeywords({ topic: cjk25 });
  assert.equal(Array.from(cut!).length, 20);
  assert.equal(cut, '一二三四五六七八九十一二三四五六七八九十');

  // exactly 20 code points, last one an emoji -> kept whole
  const emoji20 = '一二三四五六七八九十一二三四五六七八九' + '🎮';
  const [kept] = deriveProjectKeywords({ topic: emoji20 + '尾巴' });
  assert.equal(Array.from(kept!).length, 20);
  assert.ok(kept!.endsWith('🎮'));

  // 21 code points: the emoji is dropped whole, no lone surrogate remains
  const over = '一二三四五六七八九十一二三四五六七八九' + '甲' + '🎮';
  const [trimmed] = deriveProjectKeywords({ topic: over });
  assert.equal(Array.from(trimmed!).length, 20);
  assert.ok(!/[\uD800-\uDBFF]$/.test(trimmed!));
});

// ── candidate filtering ───────────────────────────────────────────────────

test('projectCandidates: closed / dormant / invalid / missing / wrong-partition / empty-keyword are excluded', () => {
  const entries = [
    entry('p-closed'),
    entry('p-dormant'),
    entry('p-invalid', { validTo: iso(NOW - DAY) }),
    entry('p-wrong', { partition: 'interest' }),
    entry('p-active'),
    entry('p-empty', { topic: '!!!', subTopic: '——', content: '@@@' }),
  ];
  const projects = [
    project('p-closed', { closedAt: iso(NOW - DAY), closedBy: 'panel' }),
    project('p-dormant', { lastBySource: { chat: iso(NOW - 30 * DAY) } }),
    project('p-invalid'),
    project('p-missing'),
    project('p-wrong'),
    project('p-active'),
    project('p-empty'),
  ];
  seed(projects, entries);
  const result = projectCandidates(stateOf(projects), profileOf(entries), NOW, guard, paths.dataDir);
  assert.deepEqual(ids(result), ['p-active']);
  assert.deepEqual(result.daily, { used: 0, exhausted: false });
});

test('projectCandidates: 72h cooldown boundary — exactly 72h is allowed, 72h-1ms is not', () => {
  const entries = [entry('p-edge'), entry('p-inside')];
  // 72h is spelled out on purpose: importing the constant would make this test
  // pass even if the constant itself drifted.
  assert.equal(PROJECT_COOLDOWN_HOURS, 72);
  const cooldownMs = 72 * HOUR;
  const projects = [
    project('p-edge', { lastWanderedAt: iso(NOW - cooldownMs) }),
    project('p-inside', { lastWanderedAt: iso(NOW - cooldownMs + 1) }),
  ];
  seed(projects, entries);
  assert.deepEqual(ids(projectCandidates(stateOf(projects), profileOf(entries), NOW, guard, paths.dataDir)), [
    'p-edge',
  ]);
});

test('projectCandidates: 3 searches inside 14 days excluded, 2 pass, an older one does not count', () => {
  const entries = [entry('p-full'), entry('p-two'), entry('p-mixed')];
  assert.equal(PROJECT_WINDOW_DAYS, 14);
  const projects = [
    project('p-full', { searches: [iso(NOW - 4 * DAY), iso(NOW - 6 * DAY), iso(NOW - 8 * DAY)] }),
    project('p-two', { searches: [iso(NOW - 4 * DAY), iso(NOW - 6 * DAY)] }),
    project('p-mixed', {
      searches: [iso(NOW - 14 * DAY), iso(NOW - 4 * DAY), iso(NOW - 6 * DAY)],
    }),
  ];
  seed(projects, entries);
  // the 14-day-old timestamp sits exactly on the window edge -> not "inside"
  assert.deepEqual(ids(projectCandidates(stateOf(projects), profileOf(entries), NOW, guard, paths.dataDir)), [
    'p-mixed',
    'p-two',
  ]);
  assert.equal(PROJECT_MAX_PER_PROJECT, 3);
  assert.equal(PROJECT_MAX_PER_DAY, 2);
});

test('projectCandidates: daily quota counts every project\'s searches in the last rolling 24h', () => {
  // exactly 24h ago is outside the rolling day; -1h and -23h are inside -> used 2
  const twoInside = [
    project('a', { searches: [iso(NOW - HOUR)] }),
    project('b', { searches: [iso(NOW - 23 * HOUR)] }),
    project('c', { searches: [iso(NOW - DAY)] }),
  ];
  const first = projectCandidates(stateOf(twoInside), profileOf([]), NOW, guard, paths.dataDir);
  assert.deepEqual(first.daily, { used: 2, exhausted: true });

  const oneInside = [
    project('a', { searches: [iso(NOW - HOUR)] }),
    project('b', { searches: [iso(NOW - DAY)] }),
  ];
  const second = projectCandidates(stateOf(oneInside), profileOf([]), NOW, guard, paths.dataDir);
  assert.deepEqual(second.daily, { used: 1, exhausted: false });
});

test('projectCandidates: sorted by id ascending and never truncated (4 > 3)', () => {
  const entries = [entry('zz'), entry('aa'), entry('mm'), entry('bb')];
  const projects = [project('zz'), project('aa'), project('mm'), project('bb')];
  seed(projects, entries);
  const result = projectCandidates(stateOf(projects), profileOf(entries), NOW, guard, paths.dataDir);
  assert.deepEqual(ids(result), ['aa', 'bb', 'mm', 'zz']);
});

test('projectCandidates: lastWanderedAt null falls back to the newest search (72h cooldown)', () => {
  const entries = [entry('p-recent'), entry('p-old')];
  const projects = [
    // no lastWanderedAt at all: the newest search (1h ago) must still cool it
    project('p-recent', { lastWanderedAt: null, searches: [iso(NOW - HOUR)] }),
    project('p-old', { lastWanderedAt: null, searches: [iso(NOW - 5 * DAY), iso(NOW - 4 * DAY)] }),
  ];
  const result = projectCandidates(stateOf(projects), profileOf(entries), NOW, guard, paths.dataDir);
  assert.deepEqual(ids(result), ['p-old']);
  // and the candidate carries the newest search, not an epoch default
  assert.equal(result.candidates[0]!.lastWanderedMs, NOW - 4 * DAY);
});

test('projectCandidates: never searched -> lastWanderedMs is exactly 0', () => {
  const entries = [entry('p-new')];
  const projects = [project('p-new')];
  const result = projectCandidates(stateOf(projects), profileOf(entries), NOW, guard, paths.dataDir);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0]!.lastWanderedMs, 0);
});

test('projectCandidates: renewedWithin7d boundary — exactly 7d counts, 7d+1ms does not', () => {
  const entries = [entry('r-edge'), entry('r-out')];
  const projects = [
    project('r-edge', { lastBySource: { chat: iso(NOW - 7 * DAY) } }),
    project('r-out', { lastBySource: { chat: iso(NOW - 7 * DAY - 1) } }),
  ];
  const result = projectCandidates(stateOf(projects), profileOf(entries), NOW, guard, paths.dataDir);
  const byId = new Map(result.candidates.map((c) => [c.id, c]));
  assert.equal(byId.size, 2);
  assert.equal(byId.get('r-edge')!.renewedWithin7d, true);
  assert.equal(byId.get('r-out')!.renewedWithin7d, false);
});

test('projectCandidates: renewedWithin7d derives from lastBySource, not lastWanderedAt', () => {
  const entries = [entry('p-renewed'), entry('p-stale')];
  const projects = [
    // last search 10d ago, but a chat touch 3d ago -> renewed (and active)
    project('p-renewed', { lastBySource: { chat: iso(NOW - 3 * DAY) }, lastWanderedAt: iso(NOW - 10 * DAY) }),
    // only an old source -> still active (10d < 14d TTL) but not renewed
    project('p-stale', { lastBySource: { chat: iso(NOW - 10 * DAY) }, lastWanderedAt: iso(NOW - 10 * DAY) }),
  ];
  const result = projectCandidates(stateOf(projects), profileOf(entries), NOW, guard, paths.dataDir);
  const byId = new Map(result.candidates.map((c) => [c.id, c]));
  assert.equal(byId.get('p-renewed')!.renewedWithin7d, true);
  assert.equal(byId.get('p-stale')!.renewedWithin7d, false);
});

// ── effective-age sampling ───────────────────────────────────────────────

const cand = (id: string, lastWanderedMs: number, renewedWithin7d = false): ProjectCandidate => ({
  id,
  keywords: [id],
  lastWanderedMs,
  renewedWithin7d,
});

test('chooseProject: never searched (0) ranks first', () => {
  assert.equal(chooseProject([cand('b', NOW - 2 * DAY), cand('a', 0)], NOW)?.id, 'a');
});

test('chooseProject: the 7-day renewal boost lets 8d x1.5 (12d) jump a plain 10d', () => {
  assert.equal(PROJECT_BOOST, 1.5);
  assert.equal(
    chooseProject([cand('boosted', NOW - 8 * DAY, true), cand('plain', NOW - 10 * DAY)], NOW)?.id,
    'boosted',
  );
  // a plain 13d still beats the boosted 8d (12d): the boost is not an override
  assert.equal(
    chooseProject([cand('boosted', NOW - 8 * DAY, true), cand('plain', NOW - 13 * DAY)], NOW)?.id,
    'plain',
  );
});

test('chooseProject: exact ties break by id ascending, deterministically', () => {
  const input = [cand('b', 0), cand('a', 0)];
  assert.equal(chooseProject(input, NOW)?.id, 'a');
  assert.deepEqual(chooseProject(input, NOW), chooseProject(input, NOW));
});

// ── adviseWander wiring ──────────────────────────────────────────────────

function seedBranchProject(extra: ProjectState[] = []): void {
  seed([project('p1'), ...extra], [entry('p1', { topic: '射击游戏', subTopic: '独立开发' })]);
}

/** Cool every interest by writing browse.json directly: no session quota, no min-interval. */
function coolEveryInterest(): void {
  const state = emptyBrowseState();
  for (const focus of loadInterests(paths).interests ?? []) state.wander.focusHistory[focus] = NOW - HOUR;
  saveJson(guard, browseStatePath(paths), state);
}

test('adviseWander: without project state the interest path is unchanged and rng is never used', () => {
  let calls = 0;
  const advice = adviseWander(guard, paths, policy, NOON, () => {
    calls += 1;
    return 0;
  });
  assert.equal(calls, 0);
  assert.equal(advice.skipped, null);
  assert.equal(advice.branch, 'interest');
  assert.equal(advice.projectId, undefined);
  assert.match(advice.query!, /2026 最新$/);
});

test('adviseWander: rng 0 and 0.2499 take the project branch; 0.25 stays on interest; one roll each', () => {
  seedBranchProject();
  const run = (value: number) => {
    let calls = 0;
    const advice = adviseWander(guard, paths, policy, NOON, () => {
      calls += 1;
      return value;
    });
    assert.equal(calls, 1, 'exactly one roll per decision');
    return advice;
  };
  const low = run(0);
  assert.equal(low.branch, 'project');
  assert.equal(low.projectId, 'p1');
  assert.equal(low.focus, '射击游戏');
  assert.equal(low.query, '射击游戏 独立开发 最新进展');
  assert.equal(low.maxSeeds, policy.browse.maxSeedsPerVisit);
  assert.equal(low.skipped, null);

  // 0.25 and 0.2499 are literals: a drifted constant must fail this test.
  assert.equal(PROJECT_PICK_P, 0.25);
  assert.equal(run(0.2499).branch, 'project');
  assert.equal(run(0.25).branch, 'interest');
});

test('adviseWander: all interests cooling -> project backfills without rolling the dice', () => {
  seedBranchProject();
  coolEveryInterest();
  const advice = adviseWander(guard, paths, policy, NOON, () => {
    throw new Error('rng must not be called when the interest pool is empty');
  });
  assert.equal(advice.branch, 'project');
  assert.equal(advice.projectId, 'p1');
  assert.equal(advice.skipped, null);
});

test('adviseWander: all interests cooling + daily quota full -> no-focus, no invented focus', () => {
  seedBranchProject([project('p2', { searches: [iso(NOW - HOUR), iso(NOW - 2 * HOUR)] })]);
  coolEveryInterest();
  const advice = adviseWander(guard, paths, policy, NOON, () => {
    throw new Error('rng must not be called when the project branch is blocked');
  });
  assert.equal(advice.focus, null);
  assert.equal(advice.query, null);
  assert.equal(advice.skipped, 'no-focus');
  assert.equal(advice.branch, undefined);
});

test('adviseWander: one project search in 24h still leaves the daily quota open', () => {
  seedBranchProject([project('p2', { searches: [iso(NOW - HOUR)] })]);
  const advice = adviseWander(guard, paths, policy, NOON, () => 0);
  assert.equal(advice.branch, 'project');
});

test('adviseWander: ok:false state with a parseable projects array must not leak candidates', () => {
  saveJson(
    guard,
    profileFilePath(paths.dataDir),
    profileOf([entry('p1', { topic: '射击游戏', subTopic: '独立开发' })]),
  );
  // Valid JSON, parseable project row, but seq is not a non-negative integer ->
  // loadProjectsState says ok:false while the projects array is still readable.
  // Exactly the case the !loaded.ok guard exists for.
  const raw = {
    version: 1,
    seq: 'x',
    projects: [
      {
        id: 'p1',
        lastBySource: { chat: iso(NOW - 10 * DAY) },
        lastWanderedAt: null,
        closedAt: null,
        closedBy: null,
        searches: [],
      },
    ],
  };
  fs.writeFileSync(path.join(paths.dataDir, PROJECTS_STATE_FILE), JSON.stringify(raw), 'utf8');
  let calls = 0;
  const advice = adviseWander(guard, paths, policy, NOON, () => {
    calls += 1;
    return 0;
  });
  assert.equal(advice.branch, 'interest');
  assert.equal(advice.skipped, null);
  assert.equal(calls, 0, 'an unusable state must not reach the dice');
});

test('adviseWander: unreadable projects-state.json silently falls back to interest', () => {
  fs.writeFileSync(path.join(paths.dataDir, 'projects-state.json'), '{ definitely not json', 'utf8');
  let calls = 0;
  const advice = adviseWander(guard, paths, policy, NOON, () => {
    calls += 1;
    return 0;
  });
  assert.equal(advice.skipped, null);
  assert.equal(advice.branch, 'interest');
  assert.equal(advice.focus !== null, true);
  assert.equal(calls, 0);
});
