// projects 工具测试（批次5 s1，DESIGN-NEXT §8 批次5 第211行 / §9-B7 第285行）。
//
// 装配沿用 person-tool.test.ts / profile-projects-touch.test.ts 的手法：假 deps
// 直调（exec 不带 session = 直调放行路径）、sandboxDir 沙箱、真实写入路径造
// 夹具（commitOps 的 ADD + projectEvents touch，不手写 profile.json）。
// 铁律：每条拒绝用例都要断言磁盘没变；审计只写 id/by，绝不写正文。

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
import { buildProjectsTool, isProjectsCompanionSession, type ProjectsToolDeps } from '../src/profile/projects-tool.js';
import { commitOps } from '../src/profile/commit.js';
import { journalFilePath, loadProfile, profileFilePath, replayJournal } from '../src/profile/store.js';
import { loadProfileSchema } from '../src/profile/schema.js';
import { loadProjectsState, statusOf, PROJECTS_STATE_FILE, PROJECTS_TTL_DAYS } from '../src/profile/projects.js';
import { addBinding } from '../src/core/bindings.js';
import { createProfileTools } from '../src/profile/person-tool.js';
import { beginTurnContext, endTurnContext, type TurnContext } from '../src/profile/turn-context.js';

function endTurn(ctx: TurnContext): void {
  endTurnContext(ctx.runId);
}
import { writeBeatState } from '../src/core/orchestrator/home/beat-state.js';
import { apply } from '../src/index.js';
import { resetRuntimeForTest } from '../src/core/runtime.js';
import { saveJson } from '../src/vault/vault.js';
import type { InboxItem } from '../src/profile/types.js';

const NOW = Date.parse('2026-09-06T12:00:00.000Z');
const DAY_MS = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();

let sandbox = '';
let guard: ReturnType<typeof createPathGuard>;
let paths: WorkspacePaths;
let policy: Policy;
let schema: NonNullable<ReturnType<typeof loadProfileSchema>['schema']>;
let now = NOW;
let tool: { execute(args: unknown, exec?: unknown): Promise<unknown> };
let deps: ProjectsToolDeps;

beforeEach(() => {
  sandbox = sandboxDir('hb-projects-tool-');
  process.env.HEARTBEAT_DATA_DIR = path.join(sandbox, 'data');
  resetWorkspaceForTest();
  paths = initWorkspace();
  guard = createPathGuard(paths.dataDir);
  policy = loadPolicy(guard, paths.configDir, paths.settingsDir);
  schema = loadProfileSchema(paths).schema!;
  // evidence refs 必须解析到 dataDir 下真实存在的文件（refExists）。
  appendAuditLine(path.join(paths.dataDir, 'logs', 'heartbeat.jsonl'), { event: 'test' });
  now = NOW;
  deps = { guard, dataDir: paths.dataDir, policy, getNow: () => now };
  tool = buildProjectsTool(deps) as { execute(args: unknown, exec?: unknown): Promise<unknown> };
});

after(() => {
  // sandboxDir 自带进程退出清理；这里只是让单文件跑完就地收尾。
  resetWorkspaceForTest();
  delete process.env.HEARTBEAT_DATA_DIR;
});

const projectsFile = () => path.join(paths.dataDir, PROJECTS_STATE_FILE);
const profileFile = () => profileFilePath(paths.dataDir);
const journalFile = () => journalFilePath(paths.dataDir);

interface Bytes {
  profile: string;
  journal: string;
  projects: string;
}
function snapshot(): Bytes {
  const r = (file: string): string => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
  return { profile: r(profileFile()), journal: r(journalFile()), projects: r(projectsFile()) };
}

const result = (v: unknown): {
  ok: boolean;
  changed?: boolean;
  reason?: string;
  hint?: string;
  message?: string;
  rows?: Record<string, unknown>[];
  counts?: { active: number; dormant: number; closed: number };
} => v as never;

/**
 * 造一条 projects 分区的画像条目（真实写入路径 commitOps 的 ADD，与
 * profile-projects-touch.test.ts 的 seedProjectEntry 同款）。
 */
function seedProjectEntry(content = '启示录海报项目 MARKER-PROJECTS-BODY'): string {
  const outcome = commitOps(guard, paths.dataDir, [
    {
      op: 'ADD',
      partition: 'projects',
      topic: 'active_work',
      subTopic: 'ongoing',
      content,
      temporal: 'volatile',
      why: '种子：项目还在推进',
      evidence: [{ kind: 'chat', at: iso(NOW - 30 * DAY_MS), ref: 'logs/heartbeat.jsonl#k0' }],
    },
  ], { runId: 'seed-run', policy, now: NOW - 30 * DAY_MS, schema });
  assert.equal(outcome.applied.length, 1, '种子条目必须写成功');
  const id = outcome.applied[0]!.id;
  assert.ok(id, 'ADD 必须分配 id');
  return id!;
}

/** 让条目进投影（真实路径：commitOps 只带 projectEvents 的 touch）。 */
function touchProject(id: string, atMs = NOW): void {
  const outcome = commitOps(guard, paths.dataDir, [], {
    runId: 'seed-touch',
    policy,
    now: atMs,
    schema,
    projectEvents: [{ type: 'touch', id, touches: [{ source: 'chat', at: iso(atMs), ref: 'logs/heartbeat.jsonl#k1' }] }],
  });
  assert.equal(outcome.rejected.length, 0, 'touch 夹具必须成功');
}

/** 把盘上画像条目作废（INVALIDATE 走 store 需要 evidence，这里只造状态）。 */
function invalidateEntry(id: string): void {
  const doc = loadProfile(guard, profileFile());
  const entry = doc.partitions.projects!.entries.find((e) => e.id === id)!;
  entry.validTo = iso(NOW);
  saveJson(guard, profileFile(), doc);
}

const audit = () => readAuditLines<Record<string, unknown>>(path.join(paths.dataDir, 'logs', 'heartbeat.jsonl'));

const journalLines = (): string[] => {
  if (!fs.existsSync(journalFile())) return [];
  return fs.readFileSync(journalFile(), 'utf8').trim().split('\n').filter(Boolean);
};

// ── 一、list ──────────────────────────────────────────────────────────────

test('list: 空态回空行与全 0 计数', async () => {
  const r = result(await tool.execute({ action: 'list' }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.rows, []);
  assert.deepEqual(r.counts, { active: 0, dormant: 0, closed: 0 });
});

test('list: 一条 active（TOUCH 制造）带画像字段与 activeUntil', async () => {
  const id = seedProjectEntry();
  touchProject(id);
  const r = result(await tool.execute({ action: 'list' }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.counts, { active: 1, dormant: 0, closed: 0 });
  assert.equal(r.rows!.length, 1);
  const row = r.rows![0]!;
  assert.equal(row.id, id);
  assert.equal(row.status, 'active');
  assert.equal(row.topic, 'active_work');
  assert.equal(row.subTopic, 'ongoing');
  assert.equal(row.content, '启示录海报项目 MARKER-PROJECTS-BODY');
  assert.equal(row.closedAt, null);
  assert.equal(row.closedBy, null);
  // chat 来源满 TTL：NOW + 14 天
  assert.equal(row.activeUntil, NOW + PROJECTS_TTL_DAYS * DAY_MS);
});

test('list: 拨过 TTL 后同一项目变 dormant（休眠行必须回）', async () => {
  const id = seedProjectEntry();
  touchProject(id);
  now = NOW + (PROJECTS_TTL_DAYS + 1) * DAY_MS;
  const r = result(await tool.execute({ action: 'list' }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.counts, { active: 0, dormant: 1, closed: 0 });
  assert.equal(r.rows!.length, 1, '休眠可被 TOUCH 唤回，面板要看得见它');
  assert.equal(r.rows![0]!.status, 'dormant');
});

test('list: closed 默认不带；includeClosed=true 带上且 content 也回', async () => {
  const id = seedProjectEntry();
  touchProject(id);
  assert.equal(result(await tool.execute({ action: 'close', id })).ok, true);

  const plain = result(await tool.execute({ action: 'list' }));
  assert.deepEqual(plain.counts, { active: 0, dormant: 0, closed: 1 });
  assert.deepEqual(plain.rows, [], '默认不回已结案的行');

  const withClosed = result(await tool.execute({ action: 'list', includeClosed: true }));
  assert.equal(withClosed.rows!.length, 1);
  const row = withClosed.rows![0]!;
  assert.equal(row.status, 'closed');
  assert.equal(row.content, '启示录海报项目 MARKER-PROJECTS-BODY', '面板要靠 content 确认结案对象没找错');
  assert.equal(row.closedBy, 'chat-tool');
  assert.ok(String(row.closedAt).length > 0);
});

test('list: limit 钳制（默认 20；0 视为默认；负数视为默认；超上限压到 50）', async () => {
  for (const content of ['项目甲', '项目乙', '项目丙']) {
    const id = seedProjectEntry(content);
    touchProject(id);
  }
  const all = result(await tool.execute({ action: 'list' }));
  assert.equal(all.rows!.length, 3);

  const limited = result(await tool.execute({ action: 'list', limit: 2 }));
  assert.equal(limited.rows!.length, 2);

  for (const bad of [0, -3, 999, 'NaNish']) {
    const r = result(await tool.execute({ action: 'list', limit: bad }));
    assert.equal(r.rows!.length, 3, `limit=${String(bad)} 应回默认/钳到全量`);
  }
});

// ── 二、close ────────────────────────────────────────────────────────────

test('close: 缺 id → ok:false，磁盘不变', async () => {
  const before = snapshot();
  const r = result(await tool.execute({ action: 'close' }));
  assert.equal(r.ok, false);
  assert.match(r.reason ?? '', /close 需要 id/);
  assert.deepEqual(snapshot(), before);
});

test('close: 画像 entry 不存在 → ok:false，磁盘不变', async () => {
  const before = snapshot();
  const r = result(await tool.execute({ action: 'close', id: 'pNoSuchEntry' }));
  assert.equal(r.ok, false);
  assert.match(r.reason ?? '', /close 目标不存在/);
  assert.deepEqual(snapshot(), before);
});

test('close: 从未 TOUCH 过的 id（projects-state 无行）→ ok:false，不写 journal/审计，list 仍无该行', async () => {
  // 只有画像条目，没有 TOUCH —— projects-state 里没有这一行。
  const id = seedProjectEntry();
  const before = snapshot();
  const journalBefore = journalLines();
  const auditCloseBefore = audit().filter((l) => l.event === 'project_close').length;

  const r = result(await tool.execute({ action: 'close', id }));
  assert.equal(r.ok, false, '从未 TOUCH 的 id 不能报假成功');
  assert.match(r.reason ?? '', /project_not_tracked/, 'reason 必须点名 project_not_tracked');
  assert.match(r.reason ?? '', new RegExp(id), 'reason 必须带上 id');

  // 拒绝即不落盘：journal / profile / projects-state 一个字节都不动。
  assert.deepEqual(snapshot(), before, '拒绝的 close 不得写 journal / 投影');
  // 事件链（journal 是权威）里没有该 id 的 close。
  assert.deepEqual(journalLines(), journalBefore, 'journal 不得追加任何行');
  assert.ok(
    !journalLines().some((line) => line.includes('"type":"close"') && line.includes(id)),
    'journal 不得出现该 id 的 close 事件',
  );
  // 审计不得落 project_close。
  assert.equal(audit().filter((l) => l.event === 'project_close').length, auditCloseBefore, '审计不得落 project_close');

  // list（含已结案）仍然没有这一行：投影没有被凭空造出来。
  const listed = result(await tool.execute({ action: 'list', includeClosed: true }));
  assert.equal(listed.ok, true);
  assert.ok(!(listed.rows ?? []).some((row) => row.id === id), 'list 不得出现从未 TOUCH 的 id');
});

test('close: validTo 非空（作废条目）→ ok:false，磁盘不变', async () => {
  const id = seedProjectEntry();
  touchProject(id);
  invalidateEntry(id);
  const before = snapshot();
  const r = result(await tool.execute({ action: 'close', id }));
  assert.equal(r.ok, false);
  assert.match(r.reason ?? '', /close 目标已作废/);
  assert.deepEqual(snapshot(), before);
});

test('close: 正常结案 → journal 可回放出 closedAt/by=chat-tool，审计只写 id 与 by', async () => {
  const id = seedProjectEntry();
  touchProject(id);
  const before = snapshot();
  now = NOW + DAY_MS;
  const r = result(await tool.execute({ action: 'close', id }));
  assert.equal(r.ok, true);
  assert.equal(r.changed, true);
  assert.match(r.message ?? '', /已结案/);

  // journal（权威）里能回放出 closedAt 与 by
  const replayed = replayJournal(guard, paths.dataDir);
  const project = replayed.projects.projects.find((p) => p.id === id);
  assert.ok(project, '回放必须出该 id');
  assert.equal(project!.closedAt, iso(NOW + DAY_MS));
  assert.equal(project!.closedBy, 'chat-tool');

  // 投影也跟上了
  const disk = loadProjectsState(guard, paths.dataDir);
  assert.equal(disk.state.projects.find((p) => p.id === id)!.closedAt, iso(NOW + DAY_MS));

  // 审计：一行 project_close，只写 id/by（绝不写 topic/content）
  const lines = audit().filter((l) => l.event === 'project_close');
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.id, id);
  assert.equal(lines[0]!.by, 'chat-tool');
  const rawAudit = fs.readFileSync(path.join(paths.dataDir, 'logs', 'heartbeat.jsonl'), 'utf8');
  assert.ok(!rawAudit.includes('MARKER-PROJECTS-BODY'), '审计绝不写项目正文');
  assert.ok(!rawAudit.includes('启示录海报项目'), '审计绝不写项目 topic/content');

  // 画像条目本身一个字段都没动（结案状态只住投影）
  const doc = loadProfile(guard, profileFile());
  const entry = doc.partitions.projects!.entries.find((e) => e.id === id)!;
  assert.equal(entry.validTo, null);
  assert.equal(entry.content, '启示录海报项目 MARKER-PROJECTS-BODY');
  void before;
});

test('close: 同一笔提交只有一行 journal、projects 键恰好一条事件、无空数组噪音', async () => {
  const id = seedProjectEntry();
  touchProject(id);
  const before = journalLines().length;
  assert.equal(result(await tool.execute({ action: 'close', id })).ok, true);
  const lines = journalLines();
  assert.equal(lines.length, before + 1, 'close 只追加一行 journal');
  const rec = JSON.parse(lines[lines.length - 1]!) as { runId?: string; projects?: unknown[] };
  assert.equal(rec.runId, 'projects-tool');
  assert.ok(Array.isArray(rec.projects) && rec.projects.length === 1, 'projects 键非空且只有一条');
  assert.equal((rec.projects![0] as { type: string }).type, 'close');
  assert.ok(!lines[lines.length - 1]!.includes('"projects":[]'), '不得有 projects 空数组噪音（commit.ts:125-127）');
});

test('close: 已结案的 id 重复 close → 幂等成功 changed:false，不再写事件', async () => {
  const id = seedProjectEntry();
  touchProject(id);
  assert.equal(result(await tool.execute({ action: 'close', id })).ok, true);
  const before = snapshot();
  const r = result(await tool.execute({ action: 'close', id }));
  assert.equal(r.ok, true);
  assert.equal(r.changed, false);
  assert.match(r.message ?? '', /已结案，无需重复操作/);
  assert.deepEqual(snapshot(), before, '幂等 close 不写任何东西');
});

test('close: 结案后 TOUCH 该 id 被拒（跨模块守卫，person-tool 侧已有）', async () => {
  const id = seedProjectEntry();
  touchProject(id);
  assert.equal(result(await tool.execute({ action: 'close', id })).ok, true);

  const built = createProfileTools({ guard, dataDir: paths.dataDir, policy, getNow: () => now }) as {
    execute(args: unknown, exec?: unknown): Promise<unknown>;
  }[];
  const write = built[0]!;
  const obs = (ref: string, note: string, atMs: number, kind = 'chat'): InboxItem => ({
    kind: kind as InboxItem['kind'],
    at: iso(atMs),
    ref,
    note,
  });
  const ctx: TurnContext = {
    runId: 't-cross',
    guard,
    dataDir: paths.dataDir,
    policy,
    now,
    schema,
    observations: new Map<string, InboxItem>([
      ['o1', obs('logs/heartbeat.jsonl#k1', '他又提起启示录项目', NOW - DAY_MS)],
    ]),
    wrote: 0,
    noop: 0,
    seeds: 0,
    rejected: 0,
  };
  beginTurnContext(ctx);
  try {
    const tr = result(await write.execute({ op: 'TOUCH', id, evidenceRefs: ['o1'] }));
    assert.equal(tr.ok, false);
    assert.match(tr.reason ?? '', /TOUCH 目标已结案/);
  } finally {
    endTurn(ctx);
  }
});

// ── 三、wake ─────────────────────────────────────────────────────────────

test('wake: 缺 id → ok:false', async () => {
  const r = result(await tool.execute({ action: 'wake' }));
  assert.equal(r.ok, false);
  assert.match(r.reason ?? '', /wake 需要 id/);
});

test('wake: active → 幂等 ok/changed:false，磁盘不变', async () => {
  const id = seedProjectEntry();
  touchProject(id);
  const before = snapshot();
  const r = result(await tool.execute({ action: 'wake', id }));
  assert.equal(r.ok, true, '活跃项目唤醒是幂等 ok，不是失败');
  assert.equal(r.changed, false);
  assert.match(r.message ?? '', /正活跃，无需续期/);
  assert.deepEqual(snapshot(), before, '活跃项目 wake 不写任何东西');
});

test('wake: dormant → 写 hand 来源 TOUCH 续期，statusOf 变 active 且 lastBySource.hand 更新', async () => {
  const id = seedProjectEntry();
  touchProject(id, NOW); // chat 来源：NOW + 14d 到期
  const wakeAt = NOW + (PROJECTS_TTL_DAYS + 1) * DAY_MS;
  now = wakeAt;
  const dormant = result(await tool.execute({ action: 'list' }));
  assert.equal(dormant.rows![0]!.status, 'dormant', '前提：拨过 TTL');

  const r = result(await tool.execute({ action: 'wake', id }));
  assert.equal(r.ok, true);
  assert.equal(r.changed, true);
  assert.match(r.message ?? '', /已续期/);

  // journal（权威）：一条 touch，来源 hand、时间取代码时间（getNow）、ref=chat-tool。
  const replayed = replayJournal(guard, paths.dataDir);
  const project = replayed.projects.projects.find((p) => p.id === id)!;
  assert.equal(project.lastBySource.hand, iso(wakeAt), 'hand 来源必须落 wake 时的代码时间');
  assert.equal(project.lastBySource.chat, iso(NOW), '其它来源不动');
  assert.equal(project.closedAt, null);

  // 投影跟上：lastBySource.hand 更新、statusOf 回到 active。
  const disk = loadProjectsState(guard, paths.dataDir);
  const row = disk.state.projects.find((p) => p.id === id)!;
  assert.equal(row.lastBySource.hand, iso(wakeAt));
  assert.equal(statusOf(row, wakeAt, guard, paths.dataDir), 'active');
  const list = result(await tool.execute({ action: 'list' }));
  assert.equal(list.rows![0]!.status, 'active');

  // 审计：project_refresh 一行，只写 id/by，绝不写正文。
  const lines = audit().filter((l) => l.event === 'project_refresh');
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.id, id);
  assert.equal(lines[0]!.by, 'chat-tool');
  const rawAudit = fs.readFileSync(path.join(paths.dataDir, 'logs', 'heartbeat.jsonl'), 'utf8');
  assert.ok(!rawAudit.includes('MARKER-PROJECTS-BODY'), '续期审计绝不写项目正文');
});

test('wake: 投影里没有的 id 也按未结案拒绝，磁盘不变', async () => {
  const id = seedProjectEntry(); // 画像有条目，但从未 TOUCH → 投影里没有
  const before = snapshot();
  const r = result(await tool.execute({ action: 'wake', id }));
  assert.equal(r.ok, false);
  assert.match(r.reason ?? '', /该项目未结案，无需唤醒/);
  assert.deepEqual(snapshot(), before);
});

test('wake: closed → active（journal 有 wake 事件、投影 closedAt 清空、statusOf 回 active）', async () => {
  const id = seedProjectEntry();
  touchProject(id, NOW); // chat 来源 TOUCH 时间还在 TTL 内
  now = NOW + DAY_MS;
  assert.equal(result(await tool.execute({ action: 'close', id })).ok, true);
  const closedAt = iso(NOW + DAY_MS);
  now = NOW + 2 * DAY_MS;
  const r = result(await tool.execute({ action: 'wake', id }));
  assert.equal(r.ok, true);
  assert.equal(r.changed, true);
  assert.match(r.message ?? '', /已唤醒/);

  // journal（权威）有 wake 事件
  const replayed = replayJournal(guard, paths.dataDir);
  const project = replayed.projects.projects.find((p) => p.id === id);
  assert.equal(project!.closedAt, null, '回放后 closedAt 清空');
  assert.equal(project!.closedBy, null);
  // 投影同
  const disk = loadProjectsState(guard, paths.dataDir);
  assert.equal(disk.state.projects.find((p) => p.id === id)!.closedAt, null);
  // statusOf 回 active（TOUCH 时间 NOW 还在 TTL 内：NOW + 14d > now）
  assert.equal(disk.state.projects.find((p) => p.id === id)!.closedAt, null);
  const list = result(await tool.execute({ action: 'list' }));
  assert.equal(list.rows![0]!.status, 'active');

  // 审计一行 project_wake，只写 id/by
  const lines = audit().filter((l) => l.event === 'project_wake');
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.id, id);
  assert.equal(lines[0]!.by, 'chat-tool');
  void closedAt;
});

// ── 四、门禁（P0-3）：bindings 目标会话，不是引擎室 ─────────────────────
//
// 规格来源 DESIGN-NEXT §9-B7/B9：结案/唤醒属于陪伴会话（bindings.json 的
// observe/deliver 目标），引擎室（homeSessionId）不得结案或唤醒。旧用例
// 直接构造 home 会话，把错误门禁钉成了正确——这里按真实 bindings fixture
// （settings/bindings.json 的真实写入函数 addBinding）改写。

function gateTool(seen: (string | null)[] = []) {
  return buildProjectsTool({
    ...deps,
    isCompanionSession: (session) => isProjectsCompanionSession(guard, paths, session),
    onBlocked: (sessionId) => { seen.push(sessionId); },
  }) as { execute(args: unknown, exec?: unknown): Promise<unknown> };
}

test('门禁: bindings.json 里的目标会话（deliver 或 observe）放行', async () => {
  addBinding(guard, paths.settingsDir, 'sess-companion', { deliver: true });
  addBinding(guard, paths.settingsDir, 'sess-observe', { deliver: false, observe: true });
  const seen: (string | null)[] = [];
  const gated = gateTool(seen);

  const deliver = result(await gated.execute({ action: 'list' }, { agent: { session: { id: 'sess-companion' } } }));
  assert.equal(deliver.ok, true, 'deliver 目标会话必须可用');
  const observe = result(await gated.execute({ action: 'list' }, { agent: { session: { id: 'sess-observe' } } }));
  assert.equal(observe.ok, true, 'observe 目标会话也必须可用');
  assert.deepEqual(seen, []);
});

test('门禁: 未绑定的会话 → 拒绝且 onBlocked 被调', async () => {
  const blocked: (string | null)[] = [];
  const gated = gateTool(blocked);
  const r = result(await gated.execute({ action: 'list' }, { agent: { session: { id: 'sess-unbound' } } }));
  assert.equal(r.ok, false);
  assert.match(r.reason ?? '', /只在陪伴主会话可用/);
  assert.deepEqual(blocked, ['sess-unbound']);
});

test('门禁: home 会话即使被绑定（extraTools 场景）也一律拒绝——homeSessionId 硬约束', async () => {
  writeBeatState(guard, paths, { sessionId: 'sess-home' });
  // 故意把引擎室也写进 bindings：绑定不是放行条件，硬约束优先。
  addBinding(guard, paths.settingsDir, 'sess-home', { deliver: true, observe: true });
  const blocked: (string | null)[] = [];
  const gated = gateTool(blocked);
  const r = result(await gated.execute({ action: 'list' }, { agent: { session: { id: 'sess-home' } } }));
  assert.equal(r.ok, false, '引擎室不得结案/唤醒，哪怕被 extraTools 塞进 projects');
  assert.match(r.reason ?? '', /只在陪伴主会话可用/);
  assert.deepEqual(blocked, ['sess-home'], 'home 会话被拒也要审计');
});

test('门禁: 绑定会话但标成子代理 → 拒绝', async () => {
  addBinding(guard, paths.settingsDir, 'sess-companion', { deliver: true });
  const seen: (string | null)[] = [];
  const gated = gateTool(seen);
  const bad = result(await gated.execute({ action: 'list' }, {
    agent: { session: { id: 'sess-companion', header: { origin: 'subagent' } } },
  }));
  assert.equal(bad.ok, false);
  assert.match(bad.reason ?? '', /只在陪伴主会话可用/);
  assert.deepEqual(seen, ['sess-companion']);
});

test('门禁: session 缺失（直调/测试）→ 放行', async () => {
  const r = result(await tool.execute({ action: 'list' }));
  assert.equal(r.ok, true, '本文件全部用例都是无 exec 直调，能到这里就是放行');
  // 显式再钉一次：deps 带 isCompanionSession 但 exec 无 session
  const gated = buildProjectsTool({
    ...deps,
    isCompanionSession: () => false,
  }) as { execute(args: unknown, exec?: unknown): Promise<unknown> };
  const r2 = result(await gated.execute({ action: 'list' }));
  assert.equal(r2.ok, true);
});

test('门禁判定函数：undefined / 未绑定 / 绑定 / 子代理 / home 五路', () => {
  assert.equal(isProjectsCompanionSession(guard, paths, undefined), false);
  assert.equal(isProjectsCompanionSession(guard, paths, { id: 'sess-anything' }), false, 'beat 未出、也无绑定');
  addBinding(guard, paths.settingsDir, 'sess-anything', { deliver: true });
  assert.equal(isProjectsCompanionSession(guard, paths, { id: 'sess-anything' }), true);
  assert.equal(
    isProjectsCompanionSession(guard, paths, { id: 'sess-anything', header: { origin: 'subagent' } } as { id?: string }),
    false,
    '绑定会话也要排除子代理',
  );
  writeBeatState(guard, paths, { sessionId: 'sess-home' });
  addBinding(guard, paths.settingsDir, 'sess-home', { deliver: true });
  assert.equal(isProjectsCompanionSession(guard, paths, { id: 'sess-home' }), false, 'home 绑定也拒绝');
});

test('源码守卫：index.ts 的 when 必须走绑定判定，projects-tool 的允许条件必须来自 bindings', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const indexSrc = fs.readFileSync(path.join(repoRoot, 'src', 'index.ts'), 'utf8');
  const start = indexSrc.indexOf("registerGlobalTool(\n      'projects'");
  assert.ok(start > 0, 'index.ts 的 projects 注册块必须存在');
  // 注册块的 when 是 `(context) => projectsAllowed(...)`；判定本身在紧邻的
  // projectsAllowed 定义里。两处一起看，才算守住「when 走绑定判定」。
  const allowedStart = indexSrc.lastIndexOf('const projectsAllowed', start);
  assert.ok(allowedStart > 0, 'projectsAllowed 定义必须存在');
  const head = indexSrc.slice(allowedStart, start + 1200);
  assert.match(head, /isProjectsCompanionSession\(guard, paths, session\)/, 'when 必须走陪伴会话判定');
  assert.match(head, /\(context\) => projectsAllowed\(/, 'when 必须调用 projectsAllowed');
  assert.doesNotMatch(head, /isProjectsHomeSession/);
  assert.doesNotMatch(head, /homeSessionId/, 'when 不得把 homeSessionId 当允许条件');

  const toolSrc = fs.readFileSync(path.join(repoRoot, 'src', 'profile', 'projects-tool.ts'), 'utf8');
  const fnStart = toolSrc.indexOf('export function isProjectsCompanionSession');
  assert.ok(fnStart > 0, '门禁函数必须存在');
  const fnEnd = toolSrc.indexOf('\n}', fnStart);
  assert.ok(fnEnd > fnStart);
  const fnBody = toolSrc.slice(fnStart, fnEnd + 2);
  assert.match(fnBody, /loadBindings\(guard, paths\.settingsDir\)\.bindings/, '允许条件必须来自 bindings.json');
  assert.match(fnBody, /b\.observe \|\| b\.deliver|b\.deliver \|\| b\.observe/, 'observe/deliver 任一为 true');
  assert.match(fnBody, /if \(session\.id === homeSessionId\(guard, paths\)\) return false;/, 'home 只能是硬拒绝');
  assert.doesNotMatch(fnBody, /return !!session\?\.id/, '不许退回旧的 home-only 允许式');
});

// ── 五、未知 action ──────────────────────────────────────────────────────

test('未知 action → ok:false', async () => {
  const before = snapshot();
  const r = result(await tool.execute({ action: 'purge' }));
  assert.equal(r.ok, false);
  assert.match(r.reason ?? '', /未知 action/);
  assert.deepEqual(snapshot(), before);
});

// ── 六、注册接线行为：删掉 index.ts 的 projects 注册块必须红 ────────────────
//
// Rework attempt 2（评审打回）：上一版的源码文本守卫在「整段注册块被注释掉」
// 时仍然通过（文本还在）。这里用最小 fake ctx 真跑一次 apply()，从宿主
// register 的 options.when 与工具 execute 两条路径验证：projects 确实被注册，
// 且 when / execute 共用同一套「陪伴会话」判定。
// 变异判据：注释掉 src/index.ts 的 registerGlobalTool('projects', ...) 整块
// → 本用例第一句 assert 变红（见提交 note 的 M5）。

test('注册接线：apply() 真的注册 projects，when 与 execute 都按陪伴会话门禁（删注册块必须红）', async () => {
  const homeId = 'sess-home-reg-wiring';
  const companionId = 'sess-companion-reg-wiring';
  writeBeatState(guard, paths, { sessionId: homeId });
  addBinding(guard, paths.settingsDir, companionId, { deliver: true });

  interface RegisteredTool {
    def: { name?: string; execute?: (args: unknown, exec?: unknown) => Promise<unknown> };
    options?: { when?: (context: unknown) => boolean };
  }
  const registered: RegisteredTool[] = [];
  const injected: Array<{ services: string[]; callback: (scoped: unknown) => void }> = [];
  const hostTools = {
    schemas: () => [] as Array<{ name?: string }>,
    register(def: RegisteredTool['def'], options?: RegisteredTool['options']) {
      registered.push({ def, options });
      return () => {};
    },
  };
  const fakeCtx = {
    get: () => undefined,
    inject(services: string[], callback: (scoped: unknown) => void) {
      injected.push({ services, callback });
    },
    on: () => () => {},
    effect: () => () => {},
    logger: {
      info() { throw new Error('stop the scheduler: no beat timer in tests'); },
      warn() { /* quiet */ },
      error() { /* quiet */ },
      debug() { /* quiet */ },
    },
  };
  try {
    assert.throws(
      () => apply(fakeCtx as never, { dataDir: paths.dataDir, installPreset: false }),
      /stop the scheduler/,
      'apply 必须在起调度器前停住（注册块都在它前面）',
    );
    for (const { services, callback } of injected) {
      if (services.length === 1 && services[0] === 'tools') callback({ tools: hostTools });
    }
    const projects = registered.find((r) => r.def.name === 'projects');
    assert.ok(projects, 'apply() 必须注册 projects 工具——删掉 index.ts 的注册块这里必须红');
    const when = projects.options?.when;
    assert.equal(typeof when, 'function', 'projects 注册必须带 when 门禁');
    const gated = when as (context: unknown) => boolean;
    assert.equal(gated({ agent: { session: { id: companionId } } }), true, 'bindings 目标（陪伴会话）必须放行');
    assert.equal(gated({ agent: { session: { id: homeId } } }), false, '引擎室必须拒绝（hard reject）');
    assert.equal(gated({ agent: { session: { id: 'sess-sub', header: { origin: 'subagent' } } } }), false, '子代理必须拒绝');
    assert.equal(gated({ agent: {} }), false, '无会话必须拒绝');

    const companionRun = await projects.def.execute!(
      { action: 'list' },
      { agent: { session: { id: companionId } } },
    ) as { ok?: boolean };
    assert.equal(companionRun.ok, true, '陪伴会话执行期必须放行');
    const homeRun = await projects.def.execute!(
      { action: 'list' },
      { agent: { session: { id: homeId } } },
    ) as { ok?: boolean; reason?: string };
    assert.equal(homeRun.ok, false, '引擎室执行期必须拒绝（deps.isCompanionSession 同一把锁）');
    assert.match(homeRun.reason ?? '', /只在陪伴主会话可用/);
  } finally {
    resetRuntimeForTest();
  }
});
