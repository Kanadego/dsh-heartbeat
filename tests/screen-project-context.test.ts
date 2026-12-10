// 批次7 · s1：项目弱上下文 formatter 的行为边界（纯派生层，不接调用方）。
//
// 时间一律用固定 NOW：79/80/81 码点边界与「now 恰好等于 activeUntil」都要求
// 不随挂钟/时区摆动。dataDir 走 mkdtemp 沙箱，绝不碰真实数据目录。

import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sandboxDir } from './_sandbox.js';
import { initWorkspace, resetWorkspaceForTest } from '../src/core/paths.js';
import { createPathGuard } from '../src/core/path-guard.js';
import { profileFilePath } from '../src/profile/store.js';
import { PROJECTS_STATE_FILE, type ProjectState, type ProjectsState } from '../src/profile/projects.js';
import type { Partition, ProfileDoc, ProfileEntry } from '../src/profile/types.js';
import {
  PROJECT_CONTEXT_INSTRUCTION,
  PROJECT_CONTEXT_MAX_CHARS,
  PROJECT_CONTEXT_MAX_ITEMS,
  PROJECT_CONTEXT_MAX_NAME_CHARS,
  PROJECT_CONTEXT_TAIL,
  buildProjectContext,
  composeProjectContext,
  selectActiveProjectLabels,
} from '../src/screen/project-context.js';

const NOW = Date.parse('2026-12-07T12:00:00.000+08:00');
const DAY = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();
const cp = (value: string): number => Array.from(value).length;
/** 整行可用给名字的码点数（引导句与结尾句之外）。 */
const BODY_BUDGET = PROJECT_CONTEXT_MAX_CHARS - cp(PROJECT_CONTEXT_INSTRUCTION) - cp(PROJECT_CONTEXT_TAIL);
/** 反引号：源码里不写这个字符，免得外层模板提前收尾。 */
const TICK = '\x60';

let sandbox = '';
let guard: ReturnType<typeof createPathGuard>;
let paths: ReturnType<typeof initWorkspace>;

beforeEach(() => {
  sandbox = sandboxDir('hb-project-context-');
  process.env.HEARTBEAT_DATA_DIR = path.join(sandbox, 'data');
  resetWorkspaceForTest();
  paths = initWorkspace();
  guard = createPathGuard(paths.dataDir);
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
    topic: '项目' + id,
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

function project(id: string, over: Partial<ProjectState> = {}): ProjectState {
  return {
    id,
    // 最近一天有过 chat → 默认 14 天 TTL 下处于活跃窗口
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

function profileOf(entries: ProfileEntry[]): ProfileDoc {
  return {
    version: 1,
    partitions: {
      interest: { entries: [] },
      projects: { entries },
      comm: { entries: [] },
      psy: { entries: [] },
    },
  };
}

function writeProfile(entries: ProfileEntry[]): void {
  fs.writeFileSync(profileFilePath(paths.dataDir), JSON.stringify(profileOf(entries), null, 2), 'utf8');
}

function writeState(projects: ProjectState[]): void {
  fs.writeFileSync(path.join(paths.dataDir, PROJECTS_STATE_FILE), JSON.stringify(stateOf(projects), null, 2), 'utf8');
}

function labelsOf(entries: ProfileEntry[], state: ProjectsState): string[] {
  return selectActiveProjectLabels(entries, state, NOW, guard, paths.dataDir);
}

/** 递归快照：相对路径 + size + mtimeMs（只读性用）。 */
function snapshotTree(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      const st = fs.statSync(full);
      if (st.isDirectory()) {
        out.push(path.relative(root, full) + '/');
        walk(full);
      } else {
        out.push(path.relative(root, full) + '|' + st.size + '|' + st.mtimeMs);
      }
    }
  };
  walk(root);
  return out.sort();
}

/** UTF-16 层面查孤立代理项（劈开 emoji 会留下它）。 */
function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

// ── 常量与固定句 ───────────────────────────────────────────────────────────

test('常量名与值逐字一致（s2 直接消费，不许改名）', () => {
  assert.equal(PROJECT_CONTEXT_MAX_CHARS, 80);
  assert.equal(PROJECT_CONTEXT_MAX_ITEMS, 3);
  assert.equal(PROJECT_CONTEXT_MAX_NAME_CHARS, 24);
  assert.equal(PROJECT_CONTEXT_INSTRUCTION, '近期项目只作弱线索：');
  assert.equal(PROJECT_CONTEXT_TAIL, '。先按画面如实描述，画面不支持时不要硬套。');
});

test('composeProjectContext：空列表 → null；单条输出逐字相等', () => {
  assert.equal(composeProjectContext([]), null);

  const line = composeProjectContext(['长夜']);
  assert.equal(line, '近期项目只作弱线索：长夜。先按画面如实描述，画面不支持时不要硬套。');
  assert.equal(cp(line as string), cp(PROJECT_CONTEXT_INSTRUCTION) + 2 + cp(PROJECT_CONTEXT_TAIL));
});

// ── 整行长度 79 / 80 / 81 ─────────────────────────────────────────────────

test('整行 79/80/81 码点边界（中文 + emoji，按码点不是 UTF-16 长度）', () => {
  // BODY_BUDGET = 49：名字 48 → 79；49 → 80；50 → 81 放不下
  const at79 = '项'.repeat(BODY_BUDGET - 1);
  const at80 = '😀'.repeat(8) + '项'.repeat(BODY_BUDGET - 8);
  const at81 = '项'.repeat(BODY_BUDGET + 1);

  const line79 = composeProjectContext([at79]) as string;
  const line80 = composeProjectContext([at80]) as string;
  assert.equal(cp(line79), 79);
  assert.equal(cp(line80), 80);
  assert.equal(cp(at80), BODY_BUDGET, 'emoji 按 1 码点计');
  assert.equal(composeProjectContext([at81]), null, '81 码点放不下 → 一条都不输出，返回 null');
});

test('第 3 条：刚好放下 vs 放不下（放不下整条丢弃，不截半条）', () => {
  const a = '甲'.repeat(20);
  const b = '乙'.repeat(10);
  // 20 + 1 + 10 + 1 + 17 = 49 = 恰好用满整行预算
  const cFits = '丙'.repeat(BODY_BUDGET - 20 - 1 - 10 - 1);
  const fitLine = composeProjectContext([a, b, cFits]) as string;
  assert.equal(cp(fitLine), 80);
  assert.ok(fitLine.includes(a) && fitLine.includes(b) && fitLine.includes(cFits));

  const cOver = '丙'.repeat(BODY_BUDGET - 20 - 1 - 10 - 1 + 1);
  const shortLine = composeProjectContext([a, b, cOver]) as string;
  assert.ok(shortLine.includes(a) && shortLine.includes(b));
  assert.ok(!shortLine.includes('丙'), '第 3 条放不下 → 整条丢弃');
  assert.equal(cp(shortLine), cp(PROJECT_CONTEXT_INSTRUCTION) + 20 + 1 + 10 + cp(PROJECT_CONTEXT_TAIL));
});

test('第 4 条被丢弃；selectActiveProjectLabels 也不会超过 3 条', () => {
  const line = composeProjectContext(['A', 'B', 'C', 'D']) as string;
  assert.equal(line, PROJECT_CONTEXT_INSTRUCTION + 'A、B、C' + PROJECT_CONTEXT_TAIL);
  assert.ok(!line.includes('D'));

  const ids = ['p1', 'p2', 'p3', 'p4'];
  const entries = ids.map((id) => entry(id, { content: id }));
  const state = stateOf(ids.map((id) => project(id)));
  assert.deepEqual(labelsOf(entries, state), ['p1', 'p2', 'p3']);
});

test('3 条 24 码点名字合计放不下：按顺序能放几条放几条（24+1+24=49 恰好满行）', () => {
  // 整行预算 49 码点：两条 24 码点名字 + 分隔符正好 49，第三条必然丢弃。
  // 这是按「拼上后超 80 就停」算出的结果；不存在把 24 码点名字再砍半条的行为。
  const first = '1'.repeat(24);
  const second = '2'.repeat(24);
  const third = '3'.repeat(24);
  const line = composeProjectContext([first, second, third]) as string;
  assert.equal(cp(line), 80);
  assert.ok(line.includes(first) && line.includes(second));
  assert.ok(!line.includes(third));
});

// ── 名字边界与回退 ─────────────────────────────────────────────────────────

test('名字边界：24 码点不动、25 → 23+…；emoji 不劈代理对', () => {
  const name24 = '甲'.repeat(24);
  const name25 = '甲'.repeat(25);
  const emoji25 = '😀'.repeat(25);
  const entries = [
    entry('p24', { content: name24 }),
    entry('p25', { content: name25 }),
    entry('pEmoji', { content: emoji25 }),
  ];
  const state = stateOf([project('p24'), project('p25'), project('pEmoji')]);
  const labels = labelsOf(entries, state);

  assert.equal(labels[0], name24);
  assert.equal(cp(labels[0] as string), 24);

  assert.equal(labels[1], '甲'.repeat(23) + '…');
  assert.equal(cp(labels[1] as string), 24);

  assert.equal(cp(labels[2] as string), 24);
  assert.ok((labels[2] as string).endsWith('…'));

  for (const label of labels) {
    assert.equal(hasLoneSurrogate(label), false, '截断不得劈开代理对：' + label);
  }
});

test('名字回退：content 首句 → subTopic → topic → 三者皆空则该条无输出', () => {
  const entries = [
    entry('a', { content: '第一句。第二句！第三句', subTopic: '副题A', topic: '主题A' }),
    entry('b', { content: '   ', subTopic: '副题B', topic: '主题B' }),
    entry('c', { content: '', subTopic: '  ', topic: '主题C' }),
    entry('d', { content: '', subTopic: '', topic: '' }),
  ];
  const state = stateOf([project('a'), project('b'), project('c'), project('d')]);
  assert.deepEqual(labelsOf(entries, state), ['第一句', '副题B', '主题C']);
});

// ── 清洗 ───────────────────────────────────────────────────────────────────

test('清洗：换行/制表/连续空格/零宽字符折叠；结果单行、花括号与反引号保留', () => {
  // content 里的换行会先按「首句」规则切开，所以换行/制表清洗走 subTopic 路径。
  const dirtySubTopic = '甲\t乙\n丙\u200B' + TICK + 'code' + TICK + '{x}';
  const labels = labelsOf([entry('x', { content: '', subTopic: dirtySubTopic })], stateOf([project('x')]));
  assert.deepEqual(labels, ['甲 乙 丙' + TICK + 'code' + TICK + '{x}']);
  assert.ok(!(labels[0] as string).includes('\n'));
  assert.ok(!(labels[0] as string).includes('\t'));
  assert.ok(!(labels[0] as string).includes('\u200B'));

  const spaces = labelsOf(
    [entry('s', { content: '', subTopic: '甲   乙\t\t丙' })],
    stateOf([project('s')]),
  );
  assert.deepEqual(spaces, ['甲 乙 丙'], '连续空白折成一个空格');

  // content 首句本身带制表/零宽 → 同样清洗，且超长仍受 24 码点限制。
  const longDirty = '长'.repeat(30) + '\u200B\t' + '尾'.repeat(10);
  const longLabel = labelsOf([entry('y', { content: longDirty })], stateOf([project('y')]))[0] as string;
  assert.equal(cp(longLabel), 24);
  assert.ok(!longLabel.includes('\u200B'));
  assert.ok(!longLabel.includes('\n'));
});

// ── 过滤五类 ───────────────────────────────────────────────────────────────

test('过滤五类：psy/comm 混入、closed、dormant、未登记 id', () => {
  const entries: ProfileEntry[] = [
    entry('ok', { content: '活跃项目' }),
    entry('psy', { partition: 'psy' as Partition, content: '心理条目' }),
    entry('comm', { partition: 'comm' as Partition, content: '沟通条目' }),
    entry('interest', { partition: 'interest' as Partition, content: '兴趣条目' }),
    entry('closed', { content: '已结案' }),
    entry('dormant', { content: '已休眠' }),
    entry('ghost', { content: '未登记' }),
  ];
  const state = stateOf([
    project('ok'),
    // psy/comm 在状态里也登记且活跃——仍必须被分区显式拒绝
    project('psy'),
    project('comm'),
    project('closed', { closedAt: iso(NOW - DAY), closedBy: 'panel' }),
    // now 恰好等于 activeUntil（14 天整）→ 休眠，isActive 用严格小于
    project('dormant', { lastBySource: { chat: iso(NOW - 14 * DAY) } }),
  ]);

  assert.deepEqual(labelsOf(entries, state), ['活跃项目']);
});

test('partition 过滤独立守护：interest（非 psy/comm）且 id 已登记活跃 → 仍被丢', () => {
  // 这条专门守护 partition !== 'projects'：id 已登记、项目活跃、名字也可派生，
  // 唯一的拒绝理由就是分区。删掉该过滤行后本用例必须转红。
  const entries = [entry('interest-active', { partition: 'interest' as Partition, content: '兴趣条目' })];
  const state = stateOf([project('interest-active')]);
  assert.deepEqual(labelsOf(entries, state), []);
});

test('无活跃项目 → null；全部结案 / 状态为空也 → null', () => {
  writeProfile([entry('p1', { content: '已结案' })]);
  writeState([project('p1', { closedAt: iso(NOW - DAY), closedBy: 'panel' })]);
  assert.equal(buildProjectContext(guard, paths, NOW), null);

  writeProfile([]);
  writeState([]);
  assert.equal(buildProjectContext(guard, paths, NOW), null);
});

// ── buildProjectContext：读盘 + fail-open + 只读 ───────────────────────────

test('buildProjectContext：读画像与状态，拼出一行', () => {
  writeProfile([
    entry('p1', { content: '长夜计划' }),
    entry('p2', { content: '工作台' }),
  ]);
  writeState([project('p1'), project('p2')]);

  const line = buildProjectContext(guard, paths, NOW);
  assert.equal(line, PROJECT_CONTEXT_INSTRUCTION + '长夜计划、工作台' + PROJECT_CONTEXT_TAIL);
});

test('fail-open：坏 JSON / ok:false / 不存在路径 / guard 抛错 → null，绝不抛', () => {
  writeProfile([entry('p1', { content: '长夜计划' })]);

  // 1) 状态文件坏 JSON → loadProjectsState ok:false → null
  fs.writeFileSync(path.join(paths.dataDir, PROJECTS_STATE_FILE), '{ not json', 'utf8');
  assert.equal(buildProjectContext(guard, paths, NOW), null);

  // 2) 版本不认识 → ok:false → null
  fs.writeFileSync(path.join(paths.dataDir, PROJECTS_STATE_FILE), JSON.stringify({ version: 99, seq: 0, projects: [] }), 'utf8');
  assert.equal(buildProjectContext(guard, paths, NOW), null);

  // 3) 画像坏 JSON → loadProfile 回空画像 → 无名字 → null
  fs.writeFileSync(profileFilePath(paths.dataDir), 'not json at all', 'utf8');
  writeState([project('p1')]);
  assert.equal(buildProjectContext(guard, paths, NOW), null);

  // 4) dataDir 不存在（仍在 guard 内）→ 空态 → null
  const missing = { ...paths, dataDir: path.join(paths.dataDir, 'no-such-subdir') };
  assert.equal(buildProjectContext(guard, missing, NOW), null);

  // 5) dataDir 落在 guard 之外 → guard.assert 抛错 → 被吞掉，仍是 null
  const outside = { ...paths, dataDir: path.join(sandbox, 'outside-guard') };
  assert.equal(buildProjectContext(guard, outside, NOW), null);
});

test('ok:false 但 projects 仍解析出活跃条目 → null（整体不可信优先于条目可用）', () => {
  // seq 类型非法 → 状态整体 ok:false，但 projects 数组仍能解析出活跃 p1。
  // 若删掉 buildProjectContext 里的 loaded.ok === false 守卫，这里会拼出一行而不是 null。
  writeProfile([entry('p1', { content: '长夜计划' })]);
  fs.writeFileSync(
    path.join(paths.dataDir, PROJECTS_STATE_FILE),
    JSON.stringify({ version: 1, seq: 'x', projects: [project('p1')] }),
    'utf8',
  );
  assert.equal(buildProjectContext(guard, paths, NOW), null);
});

test('严格只读：连续调用后 dataDir 文件列表 / size / mtime 一字不差', () => {
  writeProfile([entry('p1', { content: '长夜计划' }), entry('p2', { content: '工作台' })]);
  writeState([project('p1'), project('p2')]);

  const before = snapshotTree(paths.dataDir);
  const first = buildProjectContext(guard, paths, NOW);
  const second = buildProjectContext(guard, paths, NOW);
  const after = snapshotTree(paths.dataDir);

  assert.equal(first, second);
  assert.deepEqual(after, before, '只读：不得新增/改动 dataDir 任何文件（含 mtime）');
});
