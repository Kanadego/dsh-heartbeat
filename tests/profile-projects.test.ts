// projects-state.json（进行中项目状态数据层）的单元测试。
//
// 覆盖需求 §四「验收」的 1–10 条，重点压在三条最容易写错的地方：
//   · activeUntil 是 max（不是「第一个来源」也不是「最近来源」）；
//   · 到期只休眠、closedAt 保持 null（到期 ≠ 结案）；
//   · applyTouch 只取 max、只动 lastBySource（不给对象偷加字段）。

import { sandboxDir } from './_sandbox.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initWorkspace, resetWorkspaceForTest, workspace } from '../src/core/paths.js';
import { createPathGuard } from '../src/core/path-guard.js';
import { containerKind } from '../src/vault/vault.js';
import {
  HALF_TTL_DAYS,
  MAX_TOUCHES_PER_RUN,
  PROJECTS_STATE_FILE,
  PROJECTS_STATE_VERSION,
  PROJECTS_TTL_DAYS,
  PROJECTS_TTL_DEFAULT,
  resolveProjectsTtlDays,
  PROJECT_SOURCES,
  activeUntilOf,
  applyClose,
  applyTouch,
  applyWake,
  emptyProjectsState,
  findProject,
  isActive,
  isClosed,
  isDormant,
  loadProjectsState,
  parseProjectsState,
  saveProjectsState,
  statusOf,
  ttlDaysFor,
  type ProjectState,
  type ProjectsState,
} from '../src/profile/projects.js';

const T = Date.parse('2026-09-06T12:00:00.000Z');
const DAY = 86_400_000;
/** T + n 天 的 ISO 串。 */
const iso = (offsetDays: number): string => new Date(T + offsetDays * DAY).toISOString();

let sandbox = '';
let guard: ReturnType<typeof createPathGuard>;

beforeEach(() => {
  sandbox = sandboxDir('hb-projects-');
  process.env.HEARTBEAT_DATA_DIR = path.join(sandbox, 'data');
  resetWorkspaceForTest();
  initWorkspace();
  guard = createPathGuard(workspace().dataDir);
});

after(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
  delete process.env.HEARTBEAT_DATA_DIR;
  resetWorkspaceForTest();
});

const stateFile = (): string => path.join(workspace().dataDir, PROJECTS_STATE_FILE);

/** noUncheckedIndexedAccess 下的取元素助手：越界即断言失败。 */
function at<T>(list: readonly T[], index: number): T {
  const value = list[index];
  assert.ok(value !== undefined, `索引 ${index} 越界（长度 ${list.length}）`);
  return value;
}

function project(over: Partial<ProjectState> = {}): ProjectState {
  return {
    id: 'p1',
    lastBySource: {},
    lastWanderedAt: null,
    closedAt: null,
    closedBy: null,
    searches: [],
    ...over,
  };
}

// ---------------------------------------------------------------- 1. 形状 + roundtrip

test('emptyProjectsState: 版本、seq 归零、空项目集', () => {
  const state = emptyProjectsState();
  assert.deepEqual(state, { version: PROJECTS_STATE_VERSION, seq: 0, projects: [] });
  assert.equal(PROJECTS_STATE_VERSION, 1);
});

test('save → load roundtrip：deepEqual 一致，且按 id 升序、来源键序固定', () => {
  const state: ProjectsState = {
    version: PROJECTS_STATE_VERSION,
    seq: 7,
    projects: [
      project({ id: 'zeta', lastBySource: { browse: iso(3), chat: iso(0) } }),
      project({ id: 'alpha', lastBySource: { ledger: iso(1) }, searches: [iso(0), iso(2)] }),
    ],
  };
  saveProjectsState(guard, workspace().dataDir, state);

  const loaded = loadProjectsState(guard, workspace().dataDir);
  assert.equal(loaded.ok, true);
  assert.equal(loaded.exists, true);
  assert.equal(loaded.reason, undefined);

  // 序列化确定：projects 按 id 升序。
  assert.deepEqual(loaded.state.projects.map((p) => p.id), ['alpha', 'zeta']);
  // lastBySource 键序按 PROJECT_SOURCES 顺序。
  assert.deepEqual(Object.keys(at(loaded.state.projects, 1).lastBySource), ['chat', 'browse']);
  assert.deepEqual(loaded.state, {
    version: PROJECTS_STATE_VERSION,
    seq: 7,
    projects: [
      project({ id: 'alpha', lastBySource: { ledger: iso(1) }, searches: [iso(0), iso(2)] }),
      project({ id: 'zeta', lastBySource: { chat: iso(0), browse: iso(3) } }),
    ],
  });
  // 再存一遍再读，仍等价（幂等，不会因为键序/排序漂移）。
  saveProjectsState(guard, workspace().dataDir, loaded.state);
  assert.deepEqual(loadProjectsState(guard, workspace().dataDir).state, loaded.state);
});

// ---------------------------------------------------------------- 2. 加密

test('加密：磁盘字节不是以 {"version" 开头的明文，容器是 KHBV2，load 能拿回原值', () => {
  const state = emptyProjectsState();
  state.projects.push(project({ id: 'p1', lastBySource: { chat: iso(0) } }));
  saveProjectsState(guard, workspace().dataDir, state);

  const file = stateFile();
  const head = fs.readFileSync(file).subarray(0, 32).toString('utf8');
  assert.notEqual(head.slice(0, 10), '{"version"');
  assert.equal(fs.readFileSync(file, 'utf8').includes('"lastBySource"'), false);
  assert.equal(containerKind(file), 'v2');

  const loaded = loadProjectsState(guard, workspace().dataDir);
  assert.equal(loaded.ok, true);
  assert.deepEqual(loaded.state, state);
});

// ---------------------------------------------------------------- 3. 损坏 / 不存在

test('损坏文件（not json）：ok:false、exists:true、空态、不抛', () => {
  fs.writeFileSync(stateFile(), 'not json', 'utf8');
  const loaded = loadProjectsState(guard, workspace().dataDir);
  assert.equal(loaded.ok, false);
  assert.equal(loaded.exists, true);
  assert.deepEqual(loaded.state, emptyProjectsState());
  assert.ok(typeof loaded.reason === 'string' && loaded.reason.length > 0);
});

test('损坏容器（截断的 KHBV2）：ok:false、exists:true、空态、不抛', () => {
  fs.writeFileSync(stateFile(), Buffer.from('KHBV2\u0001truncated', 'latin1'));
  const loaded = loadProjectsState(guard, workspace().dataDir);
  assert.equal(loaded.ok, false);
  assert.equal(loaded.exists, true);
  assert.deepEqual(loaded.state, emptyProjectsState());
});

test('文件不存在：ok:true、exists:false、空态', () => {
  const loaded = loadProjectsState(guard, workspace().dataDir);
  assert.equal(loaded.ok, true);
  assert.equal(loaded.exists, false);
  assert.deepEqual(loaded.state, emptyProjectsState());
  assert.equal(loaded.reason, undefined);
});

// ---------------------------------------------------------------- 4. parse 严格性

test('未知版本：ok:false、空态、不抛', () => {
  for (const version of [0, 2, '1', null, undefined]) {
    const r = parseProjectsState({ version, seq: 5, projects: [project({ id: 'p1' })] });
    assert.equal(r.ok, false, `version=${String(version)} 应当 ok:false`);
    assert.deepEqual(r.state, emptyProjectsState());
    assert.ok(r.reason && r.reason.length > 0);
  }
});

test('坏 seq（非整数 / 负数 / 非数字）：归 0 且 ok:false，项目仍保留', () => {
  for (const seq of [-1, 1.5, '3', null, true]) {
    const r = parseProjectsState({ version: 1, seq, projects: [project({ id: 'p1' })] });
    assert.equal(r.state.seq, 0, `seq=${String(seq)} 应当归 0`);
    assert.equal(r.ok, false);
    assert.equal(r.state.projects.length, 1);
  }
  // 缺省 seq 视为 0，且不算错误
  const missing = parseProjectsState({ version: 1, projects: [] });
  assert.equal(missing.state.seq, 0);
  assert.equal(missing.ok, true);
});

test('坏条目：缺 id / 非字符串 id / 非对象条目一律丢条，且 ok 不因此变 false', () => {
  const r = parseProjectsState({
    version: 1,
    seq: 2,
    projects: [
      { lastBySource: { chat: iso(0) } },
      { id: '   ' },
      { id: 42 },
      'not-an-object',
      null,
      [1, 2],
      project({ id: 'good', lastBySource: { chat: iso(0) } }),
    ],
  });
  assert.deepEqual(r.state.projects.map((p) => p.id), ['good']);
  assert.equal(r.state.seq, 2);
  assert.equal(r.ok, true);
  assert.ok(r.reason && r.reason.length > 0);
});

test('未知来源键被丢弃，且不因此 ok:false', () => {
  const r = parseProjectsState({
    version: 1,
    seq: 1,
    projects: [{ id: 'p1', lastBySource: { chat: iso(0), telepathy: iso(1) } }],
  });
  assert.deepEqual(at(r.state.projects, 0).lastBySource, { chat: iso(0) });
  assert.equal(r.ok, true);
});

test('坏 ISO 时间：丢该键（不是整条），项目其它来源仍在', () => {
  const r = parseProjectsState({
    version: 1,
    seq: 1,
    projects: [{ id: 'p1', lastBySource: { chat: iso(0), screen: '2026-09-06' }, lastWanderedAt: 'yesterday' }],
  });
  assert.deepEqual(at(r.state.projects, 0).lastBySource, { chat: iso(0) });
  assert.equal(at(r.state.projects, 0).lastWanderedAt, null);
  assert.equal(r.ok, true);
});

test('重复 id：保留第一条并记 reason', () => {
  const r = parseProjectsState({
    version: 1,
    seq: 1,
    projects: [
      { id: 'dup', lastBySource: { chat: iso(0) } },
      { id: 'dup', lastBySource: { chat: iso(5) } },
    ],
  });
  assert.equal(r.state.projects.length, 1);
  assert.deepEqual(at(r.state.projects, 0).lastBySource, { chat: iso(0) });
  assert.ok(r.reason && r.reason.includes('重复 id'), `reason=${r.reason}`);
});

test('非对象原始输入：ok:false、空态、不抛', () => {
  for (const raw of [null, undefined, 42, 'text', [], true]) {
    const r = parseProjectsState(raw);
    assert.equal(r.ok, false);
    assert.deepEqual(r.state, emptyProjectsState());
  }
});

test('parse 幂等：规范化后再 parse 结果不变', () => {
  const once = parseProjectsState({
    version: 1,
    seq: 3,
    projects: [
      { id: 'b', lastBySource: { browse: iso(1), chat: iso(0) }, extraField: 'dropped' },
      { id: 'a', lastBySource: {} },
    ],
  });
  const twice = parseProjectsState(once.state);
  assert.deepEqual(twice.state, once.state);
  assert.equal(twice.ok, true);
  assert.equal(JSON.stringify(twice.state), JSON.stringify(once.state));
});

// ---------------------------------------------------------------- 5. activeUntil 算术

test('activeUntil：只有 chat 在 T → T+14d；只有 screen 在 T → T+7d', () => {
  assert.equal(activeUntilOf(project({ lastBySource: { chat: iso(0) } }), guard, workspace().dataDir), T + 14 * DAY);
  assert.equal(activeUntilOf(project({ lastBySource: { screen: iso(0) } }), guard, workspace().dataDir), T + 7 * DAY);
});

test('activeUntil：chat@T + screen@T+3d → T+14d（取 max 而非取哪个来源）', () => {
  // chat: T+14d；screen: T+3d+7d = T+10d。max = T+14d。
  const p = project({ lastBySource: { chat: iso(0), screen: iso(3) } });
  assert.equal(activeUntilOf(p, guard, workspace().dataDir), T + 14 * DAY);
});

test('activeUntil：chat@T + screen@T+12d → T+19d（杀死「只取第一个来源」的错实现）', () => {
  // chat: T+14d；screen: T+12d+7d = T+19d。max = T+19d。
  const p = project({ lastBySource: { chat: iso(0), screen: iso(12) } });
  assert.equal(activeUntilOf(p, guard, workspace().dataDir), T + 19 * DAY);
  // 只取第一个来源会得 T+14d，只取最近来源会得 screen 的 T+19d——两条都无法证明 max，
  // 所以再补一条「最近来源更早、但另一来源 TTL 更长」的用例。
  const q = project({ lastBySource: { chat: iso(0), screen: iso(-3) } });
  assert.equal(activeUntilOf(q, guard, workspace().dataDir), T + 14 * DAY);
});

test('activeUntil：五个来源全给 → 取最大；无来源 → 0', () => {
  const p = project({
    lastBySource: { chat: iso(0), hand: iso(1), ledger: iso(2), screen: iso(3), browse: iso(13) },
  });
  // browse: T+13d+7d = T+20d，最大。
  assert.equal(activeUntilOf(p, guard, workspace().dataDir), T + 20 * DAY);
  assert.equal(activeUntilOf(project(), guard, workspace().dataDir), 0);
  // lastWanderedAt 绝不参与
  assert.equal(activeUntilOf(project({ lastWanderedAt: iso(30) }), guard, workspace().dataDir), 0);
});

// ---------------------------------------------------------------- 6. 三态

test('三态边界：now === activeUntil → dormant；now = activeUntil-1 → active', () => {
  const p = project({ lastBySource: { chat: iso(0) } });
  const until = activeUntilOf(p, guard, workspace().dataDir);
  assert.equal(statusOf(p, until, guard, workspace().dataDir), 'dormant');
  assert.equal(isActive(p, until, guard, workspace().dataDir), false);
  assert.equal(isDormant(p, until, guard, workspace().dataDir), true);
  assert.equal(statusOf(p, until - 1, guard, workspace().dataDir), 'active');
  assert.equal(isActive(p, until - 1, guard, workspace().dataDir), true);
  assert.equal(isDormant(p, until - 1, guard, workspace().dataDir), false);
});

test('已结案优先于时间判定：closedAt 非 null → closed，即便还在 TTL 内', () => {
  const p = applyClose(project({ lastBySource: { chat: iso(0) } }), iso(1), 'panel');
  assert.equal(isClosed(p), true);
  assert.equal(statusOf(p, T + 2 * DAY, guard, workspace().dataDir), 'closed');
  assert.equal(isActive(p, T + 2 * DAY, guard, workspace().dataDir), false);
  assert.equal(isDormant(p, T + 2 * DAY, guard, workspace().dataDir), false);
});

// ---------------------------------------------------------------- 7. 到期不结案

test('到期不结案：早过期的项目 statusOf=dormant 且 closedAt 仍为 null', () => {
  const p = project({ lastBySource: { chat: iso(0) }, closedAt: null });
  const later = T + 400 * DAY;
  assert.equal(statusOf(p, later, guard, workspace().dataDir), 'dormant');
  assert.equal(p.closedAt, null);
  assert.equal(statusOf(p, later, guard, workspace().dataDir), 'dormant'); // 判定不产生副作用
  assert.equal(p.closedAt, null);
});

// ---------------------------------------------------------------- 8. applyTouch

test('applyTouch：只更新被给到的来源，其它来源时间不变', () => {
  const p = project({ lastBySource: { chat: iso(0), ledger: iso(1) } });
  const next = applyTouch(p, [{ source: 'chat', at: iso(4) }]);
  assert.deepEqual(next.lastBySource, { chat: iso(4), ledger: iso(1) });
  assert.notEqual(next, p); // 变了就返回新对象
  assert.deepEqual(p.lastBySource, { chat: iso(0), ledger: iso(1) }); // 原对象不变（纯函数）
});

test('applyTouch：更早的时间不会把已有时间改小（只取 max）', () => {
  const p = project({ lastBySource: { chat: iso(5) } });
  const next = applyTouch(p, [{ source: 'chat', at: iso(2) }]);
  assert.deepEqual(next.lastBySource, { chat: iso(5) });
  // 全部被拒时原样返回同一个对象
  assert.equal(next, p);
});

test('applyTouch：同一来源取最新；多个来源各自更新；重复给同一来源取 max', () => {
  const p = project({ lastBySource: {} });
  const next = applyTouch(p, [
    { source: 'chat', at: iso(3) },
    { source: 'chat', at: iso(2) },
    { source: 'chat', at: iso(4) },
    { source: 'screen', at: iso(1) },
  ]);
  assert.deepEqual(next.lastBySource, { chat: iso(4), screen: iso(1) });
});

test('applyTouch：不碰 closedAt / lastWanderedAt / searches，也不新增字段', () => {
  const p = project({
    lastBySource: { chat: iso(0) },
    lastWanderedAt: iso(2),
    searches: [iso(0), iso(2)],
  });
  const next = applyTouch(p, [{ source: 'hand', at: iso(6) }]);
  assert.deepEqual(Object.keys(next), Object.keys(p));
  assert.deepEqual(Object.keys(next).sort(), ['closedAt', 'closedBy', 'id', 'lastBySource', 'lastWanderedAt', 'searches']);
  assert.equal(next.closedAt, p.closedAt);
  assert.equal(next.lastWanderedAt, p.lastWanderedAt);
  assert.deepEqual(next.searches, p.searches);
  assert.equal(next.id, p.id);
});

test('applyTouch：空 touches / 未知来源 / 坏时间一律不动', () => {
  const p = project({ lastBySource: { chat: iso(0) } });
  assert.equal(applyTouch(p, []), p);
  assert.equal(applyTouch(p, [{ source: 'telepathy' as never, at: iso(9) }]), p);
  assert.equal(applyTouch(p, [{ source: 'chat', at: 'not-a-time' }]), p);
});

// ---------------------------------------------------------------- 9. applyClose / applyWake

test('applyClose：结案后 isClosed 为真、lastBySource 完好、其它字段不变', () => {
  const p = project({ lastBySource: { chat: iso(0), screen: iso(1) }, lastWanderedAt: iso(2), searches: [iso(0)] });
  const closed = applyClose(p, iso(3), 'chat-tool');
  assert.equal(isClosed(closed), true);
  assert.equal(closed.closedAt, iso(3));
  assert.equal(closed.closedBy, 'chat-tool');
  assert.deepEqual(closed.lastBySource, p.lastBySource);
  assert.deepEqual(closed.searches, p.searches);
  assert.equal(closed.lastWanderedAt, p.lastWanderedAt);
  assert.deepEqual(Object.keys(closed), Object.keys(p));
});

test('applyClose：对已结案幂等（返回等值对象且不清 lastBySource）', () => {
  const closed = applyClose(project({ lastBySource: { chat: iso(0) } }), iso(3), 'panel');
  const again = applyClose(closed, iso(4), 'rpc');
  assert.deepEqual(again, closed);
  assert.equal(again.closedAt, iso(3)); // 第一次的结案时间不被覆盖
  assert.equal(again.closedBy, 'panel');
  assert.deepEqual(again.lastBySource, { chat: iso(0) });
});

test('applyWake：清 closedAt / closedBy，保留 id、lastBySource、lastWanderedAt、searches', () => {
  const closed = applyClose(
    project({ id: 'p9', lastBySource: { chat: iso(0) }, lastWanderedAt: iso(2), searches: [iso(0), iso(2)] }),
    iso(3),
    'rpc',
  );
  const woken = applyWake(closed, iso(5));
  assert.equal(woken.closedAt, null);
  assert.equal(woken.closedBy, null);
  assert.equal(woken.id, 'p9');
  assert.deepEqual(woken.lastBySource, { chat: iso(0) });
  assert.equal(woken.lastWanderedAt, iso(2));
  assert.deepEqual(woken.searches, [iso(0), iso(2)]);
  assert.deepEqual(Object.keys(woken), Object.keys(closed));
  assert.equal(isClosed(woken), false);
});

test('applyWake：对未结案幂等（原样返回）', () => {
  const open = project({ lastBySource: { chat: iso(0) } });
  assert.equal(applyWake(open, iso(5)), open);
});

test('close → wake → close 可来回切换，且不会互相污染字段', () => {
  const base = project({ lastBySource: { chat: iso(0) }, searches: [iso(0)] });
  const closed = applyClose(base, iso(1), 'panel');
  const woken = applyWake(closed, iso(2));
  const reclosed = applyClose(woken, iso(3), 'rpc');
  assert.deepEqual(woken.lastBySource, base.lastBySource);
  assert.deepEqual(reclosed.lastBySource, base.lastBySource);
  assert.deepEqual(reclosed.searches, base.searches);
  assert.equal(reclosed.closedAt, iso(3));
  assert.equal(reclosed.closedBy, 'rpc');
});

// ---------------------------------------------------------------- 10. 常量自洽 + findProject

test('常量自洽', () => {
  assert.equal(PROJECTS_STATE_FILE, 'projects-state.json');
  assert.equal(PROJECTS_STATE_VERSION, 1);
  assert.equal(PROJECTS_TTL_DAYS, 14);
  assert.equal(HALF_TTL_DAYS, 7);
  assert.equal(MAX_TOUCHES_PER_RUN, 3);
  assert.deepEqual([...PROJECT_SOURCES], ['chat', 'hand', 'ledger', 'screen', 'browse']);
  for (const source of ['chat', 'hand', 'ledger'] as const) {
    assert.equal(ttlDaysFor(source, guard, workspace().dataDir), PROJECTS_TTL_DAYS);
  }
  for (const source of ['screen', 'browse'] as const) {
    assert.equal(ttlDaysFor(source, guard, workspace().dataDir), HALF_TTL_DAYS);
  }
});

test('findProject：命中返回该条，未命中 undefined', () => {
  const state: ProjectsState = {
    version: PROJECTS_STATE_VERSION,
    seq: 0,
    projects: [project({ id: 'a' }), project({ id: 'b' })],
  };
  assert.equal(findProject(state, 'b')?.id, 'b');
  assert.equal(findProject(state, 'nope'), undefined);
});

test('状态文件里不含正文类字段（不复制画像内容）', () => {
  const r = parseProjectsState({
    version: 1,
    seq: 0,
    projects: [{ id: 'p1', content: '正文', topic: 't', quote: 'q', lastBySource: { chat: iso(0) } }],
  });
  const keys = Object.keys(at(r.state.projects, 0));
  for (const banned of ['content', 'topic', 'quote']) assert.equal(keys.includes(banned), false);
});


// ---------------------------------------------------------------- 11. 批次5：TTL policy 可调（resolveProjectsTtlDays）

const policyFile = (): string => path.join(workspace().settingsDir, 'policy.json');

function writePolicy(v: unknown): void {
  fs.mkdirSync(workspace().settingsDir, { recursive: true });
  fs.writeFileSync(policyFile(), JSON.stringify({ profile: { projectsTtlDays: v } }), 'utf8');
}

test('resolveProjectsTtlDays：缺省回 14（PROJECTS_TTL_DEFAULT 即 PROJECTS_TTL_DAYS）', () => {
  assert.equal(PROJECTS_TTL_DEFAULT, 14);
  assert.equal(resolveProjectsTtlDays(guard, workspace().dataDir), PROJECTS_TTL_DEFAULT);
});

test('resolveProjectsTtlDays：合法 30 生效——满档来源 activeUntil 按 30 天算，半档恒 7', () => {
  writePolicy(30);
  assert.equal(resolveProjectsTtlDays(guard, workspace().dataDir), 30);
  for (const source of ['chat', 'hand', 'ledger'] as const) {
    assert.equal(ttlDaysFor(source, guard, workspace().dataDir), 30, `source=${source} 读 policy 现值`);
  }
  // screen/browse 恒半 TTL（DESIGN-NEXT §9-B4 没给面板调节项）。
  for (const source of ['screen', 'browse'] as const) {
    assert.equal(ttlDaysFor(source, guard, workspace().dataDir), HALF_TTL_DAYS, `source=${source} 恒半档`);
  }
  // activeUntilOf 跟着变 30 天。
  assert.equal(activeUntilOf(project({ lastBySource: { chat: iso(0) } }), guard, workspace().dataDir), T + 30 * DAY);
  assert.equal(activeUntilOf(project({ lastBySource: { screen: iso(0) } }), guard, workspace().dataDir), T + 7 * DAY);
});

test('resolveProjectsTtlDays：0、61、负数、非整数、字符串、布尔、null、损坏 JSON、空文件都回 14', () => {
  fs.mkdirSync(workspace().settingsDir, { recursive: true });
  for (const bad of [0, 61, -5, 14.5, 'abc', true, null]) {
    writePolicy(bad);
    assert.equal(resolveProjectsTtlDays(guard, workspace().dataDir), PROJECTS_TTL_DEFAULT, `bad=${String(bad)} 必须回默认`);
  }
  fs.writeFileSync(policyFile(), '{oops 损坏', 'utf8');
  assert.equal(resolveProjectsTtlDays(guard, workspace().dataDir), PROJECTS_TTL_DEFAULT, '损坏 JSON 回默认');
  fs.writeFileSync(policyFile(), '', 'utf8');
  assert.equal(resolveProjectsTtlDays(guard, workspace().dataDir), PROJECTS_TTL_DEFAULT, '空文件 JSON.parse 抛也回默认');
});

test('批次5 接线后：isActive/isDormant/statusOf 也随 policy 现值走', () => {
  writePolicy(30);
  const p = project({ lastBySource: { chat: iso(0) } });
  const until = activeUntilOf(p, guard, workspace().dataDir);
  assert.equal(until, T + 30 * DAY);
  assert.equal(statusOf(p, until, guard, workspace().dataDir), 'dormant');
  assert.equal(statusOf(p, until - 1, guard, workspace().dataDir), 'active');
  assert.equal(isActive(p, until - 1, guard, workspace().dataDir), true);
  assert.equal(isDormant(p, until, guard, workspace().dataDir), true);
});
