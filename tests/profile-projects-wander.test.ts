// v2.5 批次6 · 项目搜索记录（wander）：纯函数边界 + 端到端一次写链 + 拒绝面。
//
// 这张单的契约只有一句：**recordProjectSearch 调用一次 = journal 恰多一行 =
// 投影 seq +1 = 重放与磁盘深度相等**。所以这里分三层钉：
//
//   1. applyWander —— 结案忽略 / 坏 ISO 忽略 / 同 at 幂等 / 乱序插入仍升序 /
//      lastWanderedAt 取 max / 不碰 lastBySource / 不改入参；
//   2. applyProjectEvents —— 未知 id 忽略；wander 与 touch/close 混批互不干扰；
//      结案后的 wander 仍被过滤；
//   3. recordProjectSearch 端到端（临时 dataDir，走 commitOps 真写链）与三条
//      负路径（项目不存在 / 已结案 / 状态文件损坏 → ok:false 且 journal 不变），
//      以及审计与 journal 都不出现关键词正文。

import { sandboxDir } from './_sandbox.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initWorkspace, resetWorkspaceForTest, type WorkspacePaths } from '../src/core/paths.js';
import { createPathGuard } from '../src/core/path-guard.js';
import { loadPolicy } from '../src/config/load.js';
import type { Policy } from '../src/config/schema.js';
import { appendAuditLine, readAuditLines } from '../src/core/audit-log.js';
import { loadProfileSchema } from '../src/profile/schema.js';
import type { ProfileSchema } from '../src/profile/schema.js';
import { commitOps } from '../src/profile/commit.js';
import { journalFilePath, replayJournal } from '../src/profile/store.js';
import {
  applyProjectEvents,
  applyWander,
  emptyProjectsState,
  loadProjectsState,
  saveProjectsState,
  PROJECTS_STATE_FILE,
  type ProjectState,
} from '../src/profile/projects.js';
import { tryParseJournalRecord } from '../src/profile/shapes.js';
import { recordProjectSearch } from '../src/profile/projects-record.js';
import type { ProfileOp, ProjectEvent } from '../src/profile/types.js';

const NOW = Date.parse('2026-03-01T10:00:00.000Z');
const T1 = '2026-03-01T10:00:00.000Z';
const T2 = '2026-03-01T11:00:00.000Z';
const T3 = '2026-03-01T12:00:00.000Z';
const T4 = '2026-03-01T13:00:00.000Z';

let sandbox = '';
let guard: ReturnType<typeof createPathGuard>;
let paths: WorkspacePaths;
let policy: Policy;
let schema: ProfileSchema;

beforeEach(() => {
  sandbox = sandboxDir('hb-wander-');
  process.env.HEARTBEAT_DATA_DIR = path.join(sandbox, 'data');
  resetWorkspaceForTest();
  paths = initWorkspace();
  guard = createPathGuard(paths.dataDir);
  policy = loadPolicy(guard, paths.configDir, paths.settingsDir);
  schema = loadProfileSchema(paths).schema!;
  // 证据 ref 必须解析到 dataDir 下真实存在的文件（store 的 refExists 守卫）。
  appendAuditLine(path.join(paths.dataDir, 'logs', 'heartbeat.jsonl'), { event: 'test' });
});

after(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
  delete process.env.HEARTBEAT_DATA_DIR;
  resetWorkspaceForTest();
});

const journalPath = (): string => journalFilePath(paths.dataDir);
const journalLines = (): string[] =>
  fs.existsSync(journalPath())
    ? fs.readFileSync(journalPath(), 'utf8').split('\n').filter((l) => l.trim() !== '')
    : [];
const auditLines = (): Record<string, unknown>[] =>
  readAuditLines<Record<string, unknown>>(path.join(paths.dataDir, 'logs', 'heartbeat.jsonl'));

const project = (over: Partial<ProjectState> = {}): ProjectState => ({
  id: 'proj-alpha',
  lastBySource: { hand: T1 },
  lastWanderedAt: null,
  closedAt: null,
  closedBy: null,
  searches: [],
  ...over,
});

const touch = (id: string, at: string): ProjectEvent => ({
  type: 'touch',
  id,
  touches: [{ source: 'hand', at, ref: 'logs/heartbeat.jsonl#chat-test' }],
});
const close = (id: string, at: string): ProjectEvent => ({ type: 'close', id, at, by: 'panel' });
const wander = (id: string, at: string): ProjectEvent => ({ type: 'wander', id, at });

/** 真写链播种：一个 touch 事件让项目条目存在（seq=1）。 */
const seedProject = (id: string, at: string = T1): void => {
  commitOps(guard, paths.dataDir, [], {
    runId: 'seed-touch',
    policy,
    now: NOW,
    schema,
    projectEvents: [touch(id, at)],
  });
};

// ───────────────────────── applyWander（纯函数） ─────────────────────────

test('applyWander: 已结案原样返回（同一个引用）', () => {
  const closed = project({ closedAt: T2, closedBy: 'panel' });
  assert.equal(applyWander(closed, T3), closed);
});

test('applyWander: 坏 ISO 原样返回（形状对但 Date.parse 不可用的也忽略）', () => {
  const p = project();
  assert.equal(applyWander(p, 'not-an-iso'), p);
  assert.equal(applyWander(p, '2026-13-01T00:00:00Z'), p); // 月 13：形状过、Date.parse 失败
  assert.equal(applyWander(p, ''), p);
  assert.equal(applyWander(p, '2026-03-01T10:00:00'), p); // 无时区：不符合 ISO_RE
});

test('applyWander: 同一 at 两次幂等（第二次返回同一引用，searches 不重复）', () => {
  const once = applyWander(project(), T2);
  assert.deepEqual(once.searches, [T2]);
  assert.equal(once.lastWanderedAt, T2);

  const twice = applyWander(once, T2);
  assert.equal(twice, once);
  assert.deepEqual(twice.searches, [T2]);
});

test('applyWander: 乱序插入仍升序，且同一毫秒的不同写法也算重复', () => {
  let p = applyWander(project(), T3);
  p = applyWander(p, T1);
  p = applyWander(p, T2);
  assert.deepEqual(p.searches, [T1, T2, T3]);

  // 同一毫秒的另一种 ISO 写法（无毫秒）幂等去重。
  const sameMs = applyWander(p, '2026-03-01T12:00:00Z');
  assert.equal(sameMs, p);
  assert.deepEqual(sameMs.searches, [T1, T2, T3]);
});

test('applyWander: lastWanderedAt 取 max（更早的时间不回退），相等保持原字符串', () => {
  const later = applyWander(project({ lastWanderedAt: T3 }), T2);
  assert.equal(later.lastWanderedAt, T3); // 只新增 searches，不回退 max
  assert.deepEqual(later.searches, [T2]);

  const equal = applyWander(project({ lastWanderedAt: '2026-03-01T12:00:00Z' }), T3);
  assert.equal(equal.lastWanderedAt, '2026-03-01T12:00:00Z'); // 相等不改写法
  assert.deepEqual(equal.searches, [T3]);
});

test('applyWander: 不碰 lastBySource / closedAt / closedBy，不改入参对象', () => {
  const p = project({ searches: [T1] });
  const snapshot = JSON.parse(JSON.stringify(p));
  const next = applyWander(p, T2);
  assert.deepEqual(p, snapshot); // 入参对象原封不动
  assert.notEqual(next.searches, p.searches); // 新数组，不共享引用
  assert.deepEqual(next.searches, [T1, T2]);
  assert.deepEqual(next.lastBySource, { hand: T1 });
  assert.equal(next.closedAt, null);
  assert.equal(next.closedBy, null);
  // R3：返回值不得新增键——键集必须与 ProjectState 声明序完全一致。
  assert.deepEqual(Object.keys(next).sort(), ['closedAt', 'closedBy', 'id', 'lastBySource', 'lastWanderedAt', 'searches']);
});

// ────────────────────── applyProjectEvents（wander 分支） ──────────────────────

test('applyProjectEvents: 未知 id 的 wander 被忽略（不新建空条目，原引用返回）', () => {
  const state = emptyProjectsState();
  assert.equal(applyProjectEvents(state, [wander('ghost', T2)]), state);
  assert.equal(state.projects.length, 0);
});

test('applyProjectEvents: wander + touch + close 混批互不干扰，结案后 wander 仍被过滤', () => {
  let state = applyProjectEvents(emptyProjectsState(), [touch('proj-alpha', T1)]);
  assert.equal(state.projects.length, 1);

  state = applyProjectEvents(state, [
    wander('proj-alpha', T2),
    touch('proj-alpha', T3),
    wander('proj-gamma', T2), // 不存在的项目：忽略
    close('proj-alpha', T4),
  ]);
  const p = state.projects.find((x) => x.id === 'proj-alpha')!;
  assert.deepEqual(p.searches, [T2]);
  assert.equal(p.lastWanderedAt, T2);
  assert.equal(p.lastBySource.hand, T3); // touch 正常推进
  assert.equal(p.closedAt, T4); // close 正常结案
  assert.equal(state.projects.length, 1); // ghost 没被硬造

  const afterClose = applyProjectEvents(state, [wander('proj-alpha', T3)]);
  assert.equal(afterClose, state); // 结案后仍忽略
});

// ────────────────────────── recordProjectSearch 端到端 ──────────────────────────

test('recordProjectSearch: journal 恰多一行、投影 seq+1、重放与磁盘深度相等', () => {
  const id = 'proj-alpha';
  seedProject(id);
  const beforeLines = journalLines();
  const beforeState = loadProjectsState(guard, paths.dataDir);
  assert.equal(beforeState.ok, true);
  assert.equal(beforeState.state.seq, 1); // touch 那条记录

  const result = recordProjectSearch(guard, paths.dataDir, id, { at: NOW + 3_600_000, runId: 'wander-1', policy, schema });
  assert.deepEqual(result, { ok: true, changed: true });

  // ① journal 恰好多一行，且这一行携带的正是 wander 事件
  const afterLines = journalLines();
  assert.equal(afterLines.length, beforeLines.length + 1);
  const rec = JSON.parse(afterLines[afterLines.length - 1]!) as {
    runId: string;
    applied: unknown[];
    projects?: ProjectEvent[];
  };
  assert.equal(rec.runId, 'wander-1');
  assert.deepEqual(rec.applied, []);
  assert.deepEqual(rec.projects, [{ type: 'wander', id, at: T2 }]);

  // ② 投影 seq +1，lastWanderedAt / searches 更新
  const disk = loadProjectsState(guard, paths.dataDir);
  assert.equal(disk.ok, true);
  assert.equal(disk.state.seq, beforeState.state.seq + 1);
  const p = disk.state.projects.find((x) => x.id === id)!;
  assert.equal(p.lastWanderedAt, T2);
  assert.deepEqual(p.searches, [T2]);

  // ③ 重放与磁盘一致（同一个 applyProjectEvents 归约）
  const replayed = replayJournal(guard, paths.dataDir).projects;
  assert.deepEqual(replayed, disk.state);
});

test('recordProjectSearch: 同一 at 重复调用仍多一行 journal，但投影幂等（changed=false）', () => {
  const id = 'proj-alpha';
  seedProject(id);
  assert.deepEqual(recordProjectSearch(guard, paths.dataDir, id, { at: NOW, runId: 'w1', policy }), {
    ok: true,
    changed: true,
  });
  const linesAfterFirst = journalLines().length;
  const stateAfterFirst = loadProjectsState(guard, paths.dataDir).state;

  assert.deepEqual(recordProjectSearch(guard, paths.dataDir, id, { at: NOW, runId: 'w2', policy }), {
    ok: true,
    changed: false,
  });
  assert.equal(journalLines().length, linesAfterFirst + 1); // 每次调用都是一条权威记录
  assert.deepEqual(loadProjectsState(guard, paths.dataDir).state, {
    ...stateAfterFirst,
    seq: stateAfterFirst.seq + 1, // 水位照走，内容不变
  });
});

// ────────────────────────────── 拒绝面 ──────────────────────────────

test('recordProjectSearch: 项目不存在 → ok:false 且 journal / 投影都不变', () => {
  seedProject('proj-alpha');
  const lines = journalLines().length;
  const state = loadProjectsState(guard, paths.dataDir).state;

  const r = recordProjectSearch(guard, paths.dataDir, 'proj-ghost', { at: NOW, runId: 'w-miss', policy });
  assert.equal(r.ok, false);
  assert.match((r as { reason: string }).reason, /不存在/);
  assert.equal(journalLines().length, lines);
  assert.deepEqual(loadProjectsState(guard, paths.dataDir).state, state);
});

test('recordProjectSearch: 已结案项目 → ok:false 且 journal / 投影都不变', () => {
  seedProject('proj-alpha');
  commitOps(guard, paths.dataDir, [], {
    runId: 'seed-close',
    policy,
    now: NOW,
    projectEvents: [close('proj-alpha', T2)],
  });
  const lines = journalLines().length;
  const state = loadProjectsState(guard, paths.dataDir).state;

  const r = recordProjectSearch(guard, paths.dataDir, 'proj-alpha', { at: NOW, runId: 'w-closed', policy });
  assert.equal(r.ok, false);
  assert.match((r as { reason: string }).reason, /已结案/);
  assert.equal(journalLines().length, lines);
  assert.deepEqual(loadProjectsState(guard, paths.dataDir).state, state);
});

test('recordProjectSearch: 状态文件损坏 → ok:false 且 journal 不变', () => {
  seedProject('proj-alpha');
  const lines = journalLines().length;
  // 明文坏 JSON：loadProjectsState → ok:false（文件在但读不出状态）
  fs.writeFileSync(path.join(paths.dataDir, PROJECTS_STATE_FILE), '{ not-json', 'utf8');

  const r = recordProjectSearch(guard, paths.dataDir, 'proj-alpha', { at: NOW, runId: 'w-corrupt', policy });
  assert.equal(r.ok, false);
  assert.match((r as { reason: string }).reason, /不可用/);
  assert.equal(journalLines().length, lines);
});

test('recordProjectSearch: 空 id / 纯空白 id 的 reason 与「项目不存在」可区分', () => {
  seedProject('proj-alpha');
  const lines = journalLines().length;

  for (const bad of ['', '   ']) {
    const r = recordProjectSearch(guard, paths.dataDir, bad, { at: NOW, runId: 'w-empty', policy });
    assert.equal(r.ok, false);
    assert.match((r as { reason: string }).reason, /^项目 id 为空/, '空 id 必须走 id 守卫，而不是落到 findProject');
  }
  // 对照：一个不存在的 id 走的是另一条文案（不是「id 为空」）。
  const missing = recordProjectSearch(guard, paths.dataDir, 'proj-ghost', { at: NOW, runId: 'w-miss', policy });
  assert.match((missing as { reason: string }).reason, /^项目不存在/);
  assert.equal(journalLines().length, lines);
});

test('recordProjectSearch: at 不是有限数 → ok:false 且 journal 不变', () => {
  seedProject('proj-alpha');
  const lines = journalLines().length;
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) {
    const r = recordProjectSearch(guard, paths.dataDir, 'proj-alpha', { at: bad, runId: 'w-bad-at', policy });
    assert.equal(r.ok, false);
    assert.match((r as { reason: string }).reason, /^搜索时间不可用/);
  }
  assert.equal(journalLines().length, lines);
});

// ───────────────────── 解析层契约（R1：shapes.ts 的 wander 守卫） ─────────────────────

test('解析层：wander.at 必须是字符串，否则整行 journal 判不可读（null）', () => {
  const base = { ts: T1, runId: 'r1', applied: [], rejected: [], v: 2, entries: [] };
  // 删掉 shapes.ts 的 typeof item.at !== 'string' 守卫，这条会变成「可读」→ 红。
  assert.equal(tryParseJournalRecord({ ...base, projects: [{ type: 'wander', id: 'p', at: 123 }] }), null);
  assert.equal(tryParseJournalRecord({ ...base, projects: [{ type: 'wander', id: 'p' }] }), null);
  // 正例：合法 wander 原样解析出来（类型清单从三种扩到四种）。
  const ok = tryParseJournalRecord({ ...base, projects: [wander('p', T2)] });
  assert.deepEqual(ok?.projects, [wander('p', T2)]);
});

// ───────────────────── 写链异常与长历史（R4 / R5） ─────────────────────

test('recordProjectSearch: journal 落盘失败向上抛（不吞、不返回 ok:true），投影不前进', () => {
  const id = 'proj-alpha';
  seedProject(id);
  const stateBefore = loadProjectsState(guard, paths.dataDir).state;
  // 把 journal 路径换成目录：appendFileSync 两次都失败（persistWithJournal 的
  // 重试也救不回来），异常必须原样冒出，而不是返回 ok:true。
  fs.rmSync(journalPath());
  fs.mkdirSync(journalPath());

  assert.throws(() => recordProjectSearch(guard, paths.dataDir, id, { at: NOW, runId: 'w-journal-fail', policy }));
  assert.equal(fs.statSync(journalPath()).isDirectory(), true); // 仍是被占位的目录
  // journal 先落失败 → 投影不该动（seq 与内容都对得上）。
  assert.deepEqual(loadProjectsState(guard, paths.dataDir).state, stateBefore);
});

test('recordProjectSearch: 长历史不裁剪（预置 8 条 → 9 条，升序保持）', () => {
  const id = 'proj-alpha';
  seedProject(id);
  const baseMs = Date.parse(T1);
  const history = Array.from({ length: 8 }, (_, i) => new Date(baseMs + (i + 1) * 86_400_000).toISOString());

  const state = loadProjectsState(guard, paths.dataDir).state;
  state.projects = state.projects.map((proj) =>
    proj.id === id ? { ...proj, lastWanderedAt: history[history.length - 1]!, searches: [...history] } : proj,
  );
  saveProjectsState(guard, paths.dataDir, state);

  const newest = new Date(Date.parse(history[history.length - 1]!) + 86_400_000).toISOString();
  const r = recordProjectSearch(guard, paths.dataDir, id, { at: Date.parse(newest), runId: 'w-long', policy });
  assert.deepEqual(r, { ok: true, changed: true });

  const after = loadProjectsState(guard, paths.dataDir).state.projects.find((x) => x.id === id)!;
  assert.equal(after.searches.length, history.length + 1); // 一条都没被裁掉
  assert.deepEqual(after.searches, [...history, newest]);
  assert.deepEqual([...after.searches].sort(), after.searches); // 升序
  assert.equal(after.lastWanderedAt, newest);
});

// ─────────────────── 审计/journal 不写正文（关键词插桩） ───────────────────

test('recordProjectSearch: journal 行与审计行都不出现正文关键词，审计只记 event/runId/id', () => {
  const KEYWORD = '超新星关键词ZXQ';
  const addOp: ProfileOp = {
    op: 'ADD',
    partition: 'interest',
    topic: 'games',
    subTopic: 'current',
    content: `在追${KEYWORD}的观测计划`,
    temporal: 'volatile',
    why: '测试观察',
    evidence: [{ kind: 'chat', at: T1, ref: 'logs/heartbeat.jsonl#wander-kw' }],
  };
  const seeded = commitOps(guard, paths.dataDir, [addOp], { runId: 'seed-entry', policy, now: NOW, schema });
  const id = seeded.applied[0]!.id!;
  assert.ok(id.startsWith('p'));

  seedProject(id, T1);
  const r = recordProjectSearch(guard, paths.dataDir, id, { at: NOW + 3_600_000, runId: 'wander-kw', policy });
  assert.deepEqual(r, { ok: true, changed: true });

  // journal：最后一行（本次 wander）不出现关键词——画像正文只在它自己那一条记录里。
  const lines = journalLines();
  const last = lines[lines.length - 1]!;
  assert.equal(last.includes(KEYWORD), false);
  const rec = JSON.parse(last) as { projects: ProjectEvent[] };
  assert.deepEqual(rec.projects, [{ type: 'wander', id, at: T2 }]);
  // 事件对象只有 type/id/at 三个键：没有多余字段可以夹带正文。
  assert.deepEqual(Object.keys(rec.projects[0]!).sort(), ['at', 'id', 'type']);

  // 审计：恰好一条 project_wander，只带 event/runId/id。
  const wanderLines = auditLines().filter((l) => l.event === 'project_wander');
  assert.equal(wanderLines.length, 1);
  assert.equal(wanderLines[0]!.runId, 'wander-kw');
  assert.equal(wanderLines[0]!.id, id);
  assert.equal(JSON.stringify(wanderLines[0]).includes(KEYWORD), false);
  assert.deepEqual(Object.keys(wanderLines[0]!).sort(), ['event', 'id', 'runId', 'ts']);
});
