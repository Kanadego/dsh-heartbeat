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
import { buildProjectsTool, isProjectsHomeSession, type ProjectsToolDeps } from '../src/profile/projects-tool.js';
import { commitOps } from '../src/profile/commit.js';
import { journalFilePath, loadProfile, profileFilePath, replayJournal } from '../src/profile/store.js';
import { loadProfileSchema } from '../src/profile/schema.js';
import { loadProjectsState, PROJECTS_STATE_FILE, PROJECTS_TTL_DAYS } from '../src/profile/projects.js';
import { createProfileTools } from '../src/profile/person-tool.js';
import { beginTurnContext, endTurnContext, type TurnContext } from '../src/profile/turn-context.js';

function endTurn(ctx: TurnContext): void {
  endTurnContext(ctx.runId);
}
import { writeBeatState } from '../src/core/orchestrator/home/beat-state.js';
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

test('wake: 未结案的 id → ok:false，磁盘不变', async () => {
  const id = seedProjectEntry();
  touchProject(id);
  const before = snapshot();
  const r = result(await tool.execute({ action: 'wake', id }));
  assert.equal(r.ok, false);
  assert.match(r.reason ?? '', /该项目未结案，无需唤醒/);
  assert.deepEqual(snapshot(), before);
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

// ── 四、门禁（P0-3）──────────────────────────────────────────────────────

test('门禁: session 存在但不满足（非 home 会话）→ ok:false 且 onBlocked 被调', async () => {
  const blocked: (string | null)[] = [];
  const gated = buildProjectsTool({
    ...deps,
    isHomeSession: (session) => isProjectsHomeSession(guard, paths, session),
    onBlocked: (sessionId) => { blocked.push(sessionId); },
  }) as { execute(args: unknown, exec?: unknown): Promise<unknown> };
  // 没写 beat state：homeSessionId 为 null，任何 id 都不匹配
  const r = result(await gated.execute({ action: 'list' }, { agent: { session: { id: 'sess-other' } } }));
  assert.equal(r.ok, false);
  assert.match(r.reason ?? '', /只在陪伴主会话可用/);
  assert.deepEqual(blocked, ['sess-other']);
});

test('门禁: home 会话放行；home 但子代理 → 拒绝（when 里的 isSubagentSession 一线）', async () => {
  writeBeatState(guard, paths, { sessionId: 'sess-home' });
  const seen: (string | null)[] = [];
  const gated = buildProjectsTool({
    ...deps,
    isHomeSession: (session) => isProjectsHomeSession(guard, paths, session),
    onBlocked: (sessionId) => { seen.push(sessionId); },
  }) as { execute(args: unknown, exec?: unknown): Promise<unknown> };

  // 普通 home 会话：放行
  const ok = result(await gated.execute({ action: 'list' }, { agent: { session: { id: 'sess-home' } } }));
  assert.equal(ok.ok, true);
  assert.deepEqual(seen, []);

  // header 标成子代理：拒绝（isProjectsHomeSession 的第三条支路）
  const bad = result(await gated.execute({ action: 'list' }, {
    agent: { session: { id: 'sess-home', header: { origin: 'subagent' } } },
  }));
  assert.equal(bad.ok, false);
  assert.match(bad.reason ?? '', /只在陪伴主会话可用/);
  assert.deepEqual(seen, ['sess-home']);
});

test('门禁: session 缺失（直调/测试）→ 放行', async () => {
  const r = result(await tool.execute({ action: 'list' }));
  assert.equal(r.ok, true, '本文件全部用例都是无 exec 直调，能到这里就是放行');
  // 显式再钉一次：deps 带 isHomeSession 但 exec 无 session
  const gated = buildProjectsTool({
    ...deps,
    isHomeSession: () => false,
  }) as { execute(args: unknown, exec?: unknown): Promise<unknown> };
  const r2 = result(await gated.execute({ action: 'list' }));
  assert.equal(r2.ok, true);
});

test('门禁: home 会话但 homeSessionId 为 null（beat 未出）→ 拒绝', async () => {
  // 不写 beat state；session 有 id 但 homeSessionId()===null
  assert.equal(isProjectsHomeSession(guard, paths, { id: 'sess-anything' }), false);
  assert.equal(isProjectsHomeSession(guard, paths, undefined), false);
});

// ── 五、未知 action ──────────────────────────────────────────────────────

test('未知 action → ok:false', async () => {
  const before = snapshot();
  const r = result(await tool.execute({ action: 'purge' }));
  assert.equal(r.ok, false);
  assert.match(r.reason ?? '', /未知 action/);
  assert.deepEqual(snapshot(), before);
});
