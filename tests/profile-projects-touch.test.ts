// TOUCH 端到端（批次4 · w1）：一条真实调用链从 person_write 的 TOUCH 走到
// 磁盘上的加密 projects-state.json，并在 journal 里留下可回放的权威记录。
//
// 本文件覆盖需求 §七 的 3（端到端）/ 4（七条拒绝面）/ 5（投影故障面），
// 以及 §九 钉死的 seq 语义（纯画像写入不得让水位移动）。
//
// 铁律（沿用 person-tool.test.ts）：每条拒绝用例都要断言「磁盘没变」——
// projects-state.json、profile.json、journal 三份字节全部相同。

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
import { createProfileTools } from '../src/profile/person-tool.js';
import { beginTurnContext, endTurnContext, type TurnContext } from '../src/profile/turn-context.js';
import { journalFilePath, loadProfile, profileFilePath } from '../src/profile/store.js';
import { commitOps } from '../src/profile/commit.js';
import { loadProfileSchema } from '../src/profile/schema.js';
import {
  activeUntilOf,
  applyProjectEvents,
  emptyProjectsState,
  loadProjectsState,
  MAX_TOUCHES_PER_RUN,
  PROJECTS_STATE_FILE,
  PROJECTS_TTL_DAYS,
  type ProjectsState,
} from '../src/profile/projects.js';
import type { InboxItem } from '../src/profile/types.js';

const NOW = Date.parse('2026-09-06T12:00:00.000Z');
const DAY_MS = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();

let sandbox = '';
let guard: ReturnType<typeof createPathGuard>;
let paths: WorkspacePaths;
let policy: Policy;
let schema: NonNullable<ReturnType<typeof loadProfileSchema>['schema']>;
let write: { execute(args: unknown): Promise<unknown> };

beforeEach(() => {
  sandbox = sandboxDir('hb-touch-');
  process.env.HEARTBEAT_DATA_DIR = path.join(sandbox, 'data');
  resetWorkspaceForTest();
  paths = initWorkspace();
  guard = createPathGuard(paths.dataDir);
  policy = loadPolicy(guard, paths.configDir, paths.settingsDir);
  schema = loadProfileSchema(paths).schema!;
  // evidence refs 必须解析到 dataDir 下真实存在的文件（refExists）。
  appendAuditLine(path.join(paths.dataDir, 'logs', 'heartbeat.jsonl'), { event: 'test' });
  const built = createProfileTools({ guard, dataDir: paths.dataDir, policy, getNow: () => NOW }) as {
    execute(args: unknown): Promise<unknown>;
  }[];
  write = built[0]!;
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
  op?: string;
  id?: string;
  changed?: boolean;
  reason?: string;
  hint?: string;
  message?: string;
} => v as never;

const obs = (ref: string, note: string, atMs: number, kind = 'chat'): InboxItem => ({
  kind: kind as InboxItem['kind'],
  at: iso(atMs),
  ref,
  note,
});

function startTurn(over: Partial<TurnContext> = {}): TurnContext {
  const ctx: TurnContext = {
    runId: 't-' + Math.random().toString(36).slice(2, 8),
    guard,
    dataDir: paths.dataDir,
    policy,
    now: NOW,
    schema,
    observations: new Map<string, InboxItem>([
      ['o1', obs('logs/heartbeat.jsonl#k1', '他又提起启示录项目的进度', NOW - 10 * DAY_MS)],
      ['o2', obs('logs/heartbeat.jsonl#k2', '他说启示录那单还在推', NOW - 1 * DAY_MS)],
      ['o3', obs('logs/heartbeat.jsonl#k3', '他在看启示录的草图', NOW - 1 * DAY_MS, 'screen')],
    ]),
    wrote: 0,
    noop: 0,
    seeds: 0,
    rejected: 0,
    ...over,
  };
  beginTurnContext(ctx);
  return ctx;
}

function endTurn(ctx: TurnContext): void {
  endTurnContext(ctx.runId);
}

/**
 * 造一条 projects 分区的画像条目。选的是**真实写入路径**（commitOps 的 ADD），
 * 不用手写 profile.json —— 端到端用例要的是「条目本来就在库里」这个前提，
 * 而 ADD 同时保证 id/evidence 的形状与生产一致。
 */
function seedProjectEntry(content = '启示录海报项目 MARKER-TOUCH-BODY'): string {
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

const journalLines = (): string[] => {
  if (!fs.existsSync(journalFile())) return [];
  return fs.readFileSync(journalFile(), 'utf8').trim().split('\n').filter(Boolean);
};

const audit = () => readAuditLines<Record<string, unknown>>(path.join(paths.dataDir, 'logs', 'heartbeat.jsonl'));

// ── 归约器（纯函数，live 写路径与 w2 replay 共用）────────────────────────

test('applyProjectEvents: touch 未知 id 新建空条目；已知 id 只推 lastBySource 取 max', () => {
  const state = emptyProjectsState();
  const next = applyProjectEvents(state, [
    { type: 'touch', id: 'pA', touches: [{ source: 'chat', at: iso(NOW), ref: 'r1' }] },
  ]);
  const created = next.projects.find((p) => p.id === 'pA');
  assert.ok(created);
  assert.deepEqual(created!.lastBySource, { chat: iso(NOW) });
  assert.equal(created!.lastWanderedAt, null);
  assert.equal(created!.closedAt, null);
  assert.equal(created!.closedBy, null);
  assert.deepEqual(created!.searches, []);

  const later = applyProjectEvents(next, [
    { type: 'touch', id: 'pA', touches: [{ source: 'chat', at: iso(NOW - DAY_MS), ref: 'r0' }] },
  ]);
  // 更早的时间不会把已有时间改小
  assert.equal(later.projects.find((p) => p.id === 'pA')!.lastBySource.chat, iso(NOW));
  // 纯函数：入参一个字段都不许被改
  assert.equal(next.projects.find((p) => p.id === 'pA')!.lastBySource.chat, iso(NOW));
});

test('applyProjectEvents: close/wake 幂等，已结案的 id 忽略 touch，未结案的 id 忽略 wake，id 升序', () => {
  let state: ProjectsState = emptyProjectsState();
  state = applyProjectEvents(state, [
    { type: 'touch', id: 'pb', touches: [{ source: 'chat', at: iso(NOW), ref: 'r1' }] },
    { type: 'touch', id: 'pa', touches: [{ source: 'hand', at: iso(NOW), ref: 'r2' }] },
  ]);
  assert.deepEqual(state.projects.map((p) => p.id), ['pa', 'pb'], '产出仍按 id 升序');

  state = applyProjectEvents(state, [{ type: 'close', id: 'pa', at: iso(NOW), by: 'panel' }]);
  assert.equal(state.projects.find((p) => p.id === 'pa')!.closedAt, iso(NOW));
  // 幂等：再结一次不改时间
  const again = applyProjectEvents(state, [{ type: 'close', id: 'pa', at: iso(NOW + DAY_MS), by: 'rpc' }]);
  assert.equal(again.projects.find((p) => p.id === 'pa')!.closedAt, iso(NOW));

  // 已结案的 id：touch 忽略
  const touchedClosed = applyProjectEvents(again, [
    { type: 'touch', id: 'pa', touches: [{ source: 'chat', at: iso(NOW + DAY_MS), ref: 'r3' }] },
  ]);
  assert.deepEqual(touchedClosed.projects.find((p) => p.id === 'pa')!.lastBySource, { hand: iso(NOW) });

  // wake：已结案 → 清 closedAt/closedBy；未结案 → 原样
  const woken = applyProjectEvents(touchedClosed, [{ type: 'wake', id: 'pa', at: iso(NOW + DAY_MS) }]);
  assert.equal(woken.projects.find((p) => p.id === 'pa')!.closedAt, null);
  assert.equal(woken.projects.find((p) => p.id === 'pa')!.closedBy, null);
  const wakeOpen = applyProjectEvents(woken, [{ type: 'wake', id: 'pa', at: iso(NOW + 2 * DAY_MS) }]);
  assert.deepEqual(wakeOpen, woken);

  // 不存在的 id：close / wake 都忽略
  const ghost = applyProjectEvents(woken, [
    { type: 'close', id: 'nope', at: iso(NOW), by: 'panel' },
    { type: 'wake', id: 'nope', at: iso(NOW) },
  ]);
  assert.deepEqual(ghost, woken);
});

test('applyProjectEvents: 空事件数组原样返回（同一个引用，写路径据此判断「无事件」）', () => {
  const state = emptyProjectsState();
  assert.equal(applyProjectEvents(state, []), state);
});

// ── 端到端（需求 §七.3）─────────────────────────────────────────────────

test('端到端：两次 TOUCH（相隔 10 天）→ 加密 projects-state.json 可读回、lastBySource 取较新、activeUntilOf 加 14 天', async () => {
  const id = seedProjectEntry();
  const older = NOW - 10 * DAY_MS;
  const newer = NOW - DAY_MS;

  // 第一轮：更早的观察
  let ctx = startTurn({ observations: new Map([['o1', obs('logs/heartbeat.jsonl#k1', '启示录进度', older)]]) });
  try {
    const r = result(await write.execute({ op: 'TOUCH', id, evidenceRefs: ['o1'] }));
    assert.equal(r.ok, true, r.reason);
    assert.equal(r.op, 'TOUCH');
    assert.equal(r.id, id);
    assert.equal(ctx.touches, 1);
    assert.equal(ctx.wrote, 0, 'TOUCH 不吃画像写入配额');
  } finally {
    endTurn(ctx);
  }

  // 第二轮：更新的观察
  ctx = startTurn({ observations: new Map([['o2', obs('logs/heartbeat.jsonl#k2', '启示录还在推', newer)]]) });
  try {
    const r = result(await write.execute({ op: 'TOUCH', id, evidenceRefs: ['o2'] }));
    assert.equal(r.ok, true, r.reason);
    assert.match(r.message ?? '', /活跃至/);
    assert.equal(ctx.touches, 1);
  } finally {
    endTurn(ctx);
  }

  // 投影文件：真实存在、loadProjectsState 读得回（加密容器走 vault）
  assert.ok(fs.existsSync(projectsFile()), 'projects-state.json 必须落盘');
  const loaded = loadProjectsState(guard, paths.dataDir);
  assert.equal(loaded.ok, true, loaded.reason);
  const project = loaded.state.projects.find((p) => p.id === id);
  assert.ok(project, '投影里必须有这个项目');

  // lastBySource 取较新那条（不是最后一次写入那条）
  assert.equal(project!.lastBySource.chat, iso(newer), '取较新的证据时间');

  // activeUntilOf = 较新时间 + 14 天（chat 是满 TTL）
  assert.equal(activeUntilOf(project!, guard, paths.dataDir), Date.parse(iso(newer)) + PROJECTS_TTL_DAYS * DAY_MS);
});

test('端到端：journal 同一行同时带 entries 与 projects，且 seq 恰好 +1；纯画像写入后 seq 不变', async () => {
  const id = seedProjectEntry();
  const before = loadProjectsState(guard, paths.dataDir).state.seq;

  const ctx = startTurn();
  try {
    const r = result(await write.execute({ op: 'TOUCH', id, evidenceRefs: ['o2'] }));
    assert.equal(r.ok, true, r.reason);
  } finally {
    endTurn(ctx);
  }

  const lines = journalLines();
  const last = JSON.parse(lines[lines.length - 1]!);
  assert.ok(Array.isArray(last.projects), '最后一行必须带 projects');
  assert.equal(last.projects[0].type, 'touch');
  assert.equal(last.projects[0].id, id);
  // 「同一行」：entries 键也还在这一条记录上（v2.5 不拆行）
  assert.ok('entries' in last, 'entries 与 projects 必须活在同一条 journal 记录里');
  assert.equal(last.v, 2);

  assert.equal(loadProjectsState(guard, paths.dataDir).state.seq, before + 1, '一次带项目事件的记录 → seq +1');

  // 中间夹一次纯画像写入（无 projectEvents）：水位一个字节都不许动
  const midSeq = loadProjectsState(guard, paths.dataDir).state.seq;
  const midBytes = fs.readFileSync(projectsFile());
  commitOps(guard, paths.dataDir, [
    {
      op: 'ADD',
      partition: 'interest',
      topic: 'games',
      subTopic: 'current',
      content: '在玩《杀戮尖塔2》',
      temporal: 'volatile',
      why: '观察',
      evidence: [{ kind: 'chat', at: iso(NOW), ref: 'logs/heartbeat.jsonl#k9' }],
    },
  ], { runId: 'plain-run', policy, now: NOW, schema });
  assert.equal(loadProjectsState(guard, paths.dataDir).state.seq, midSeq, '纯画像写入不动 seq');
  assert.deepEqual(fs.readFileSync(projectsFile()), midBytes, '纯画像写入一个字节都不许碰 projects-state.json');
  const plainLine = JSON.parse(journalLines().pop()!);
  assert.equal('projects' in plainLine, false, '纯画像记录不许写空 projects 键');
});

test('端到端：审计有 project_touch 行，且整份 heartbeat.jsonl 搜不到条目正文', async () => {
  const marker = 'MARKER-TOUCH-BODY';
  const id = seedProjectEntry(`启示录海报项目 ${marker}`);

  const ctx = startTurn();
  try {
    const r = result(await write.execute({ op: 'TOUCH', id, evidenceRefs: ['o2'] }));
    assert.equal(r.ok, true, r.reason);
  } finally {
    endTurn(ctx);
  }

  const raw = fs.readFileSync(path.join(paths.dataDir, 'logs', 'heartbeat.jsonl'), 'utf8');
  assert.ok(!raw.includes(marker), '审计文件里绝不能出现条目正文');

  const touchLines = audit().filter((l) => l.event === 'project_touch');
  assert.equal(touchLines.length, 1);
  const line = touchLines[0]!;
  assert.equal(line.id, id);
  assert.deepEqual(line.sources, ['chat']);
  assert.deepEqual(line.refs, ['logs/heartbeat.jsonl#k2']);
  // 键集固定：只写 ID / 来源 / evidence ref，不夹带正文
  assert.deepEqual(Object.keys(line).sort(), ['event', 'id', 'refs', 'runId', 'sources', 'ts']);
});

// ── 拒绝面（需求 §七.4，七条）────────────────────────────────────────────

async function expectRefused(
  ctx: TurnContext,
  args: Record<string, unknown>,
  reasonRe: RegExp,
): Promise<void> {
  const before = snapshot();
  const r = result(await write.execute(args));
  assert.equal(r.ok, false, `应当被拒：${JSON.stringify(args)}`);
  assert.match(r.reason ?? '', reasonRe);
  assert.deepEqual(snapshot(), before, '拒绝必须做到磁盘零变化');
}

test('拒绝面 1/7：未知 id → ok:false，磁盘不变', async () => {
  seedProjectEntry();
  const ctx = startTurn();
  try {
    await expectRefused(ctx, { op: 'TOUCH', id: 'pdoesnotexist', evidenceRefs: ['o1'] }, /TOUCH 目标不存在/);
    assert.equal(ctx.touches ?? 0, 0);
  } finally {
    endTurn(ctx);
  }
});

test('拒绝面 2/7：非 projects 分区 → ok:false，磁盘不变', async () => {
  const outcome = commitOps(guard, paths.dataDir, [
    {
      op: 'ADD',
      partition: 'interest',
      topic: 'games',
      subTopic: 'current',
      content: '在玩《杀戮尖塔2》',
      temporal: 'volatile',
      why: '观察',
      evidence: [{ kind: 'chat', at: iso(NOW), ref: 'logs/heartbeat.jsonl#k0' }],
    },
  ], { runId: 'seed-interest', policy, now: NOW, schema });
  const otherId = outcome.applied[0]!.id!;

  const ctx = startTurn();
  try {
    // 注意：TOUCH 先按 projects 分区找，找不到会说「不存在」——所以这里断言的是
    // 「只给 projects 续期」这条口径落到用户可见文案上。
    const before = snapshot();
    const r = result(await write.execute({ op: 'TOUCH', id: otherId, evidenceRefs: ['o1'] }));
    assert.equal(r.ok, false);
    assert.match(r.reason ?? '', /TOUCH 目标不存在/);
    assert.deepEqual(snapshot(), before);
  } finally {
    endTurn(ctx);
  }
});

test('拒绝面 3/7：已作废（validTo 非空）→ ok:false，磁盘不变', async () => {
  const id = seedProjectEntry();
  // 直接改盘上画像把该条目作废（INVALIDATE 走 store 需要 evidence，这里只造状态）。
  const doc = loadProfile(guard, profileFile());
  const entry = doc.partitions.projects!.entries.find((e) => e.id === id)!;
  entry.validTo = iso(NOW);
  // 明文写回：vault.saveJson 会加密，这里用 store 的写入口保持形状一致。
  const { saveJson } = await import('../src/vault/vault.js');
  saveJson(guard, profileFile(), doc);

  const ctx = startTurn();
  try {
    await expectRefused(ctx, { op: 'TOUCH', id, evidenceRefs: ['o1'] }, /TOUCH 目标已作废/);
  } finally {
    endTurn(ctx);
  }
});

test('拒绝面 4/7：已结案 → ok:false 且提示先唤醒，磁盘不变', async () => {
  const id = seedProjectEntry();
  // 走真实投影路径造出「已结案」：先 TOUCH 让条目进投影，再写一条 close 事件。
  const ctx0 = startTurn();
  try {
    assert.equal(result(await write.execute({ op: 'TOUCH', id, evidenceRefs: ['o1'] })).ok, true);
  } finally {
    endTurn(ctx0);
  }
  commitOps(guard, paths.dataDir, [], {
    runId: 'close-run',
    policy,
    now: NOW,
    schema,
    projectEvents: [{ type: 'close', id, at: iso(NOW), by: 'panel' }],
  });
  assert.equal(loadProjectsState(guard, paths.dataDir).state.projects.find((p) => p.id === id)!.closedAt, iso(NOW));

  const ctx = startTurn();
  try {
    await expectRefused(ctx, { op: 'TOUCH', id, evidenceRefs: ['o1'] }, /TOUCH 目标已结案/);
  } finally {
    endTurn(ctx);
  }
});

test('拒绝面 5/7：伪造 evidenceRef → ok:false 且 hint 列出可用编号，磁盘不变', async () => {
  const id = seedProjectEntry();
  const ctx = startTurn();
  try {
    const before = snapshot();
    const r = result(await write.execute({ op: 'TOUCH', id, evidenceRefs: ['o99'] }));
    assert.equal(r.ok, false);
    assert.match(r.hint ?? '', /o1/);
    assert.deepEqual(snapshot(), before);
  } finally {
    endTurn(ctx);
  }
});

test('拒绝面 6/7：未来时间（now+61s）→ ok:false，磁盘不变', async () => {
  const id = seedProjectEntry();
  const future = NOW + 61_000;
  const ctx = startTurn({
    observations: new Map([['o1', obs('logs/heartbeat.jsonl#k1', '未来观察', future)]]),
  });
  try {
    await expectRefused(ctx, { op: 'TOUCH', id, evidenceRefs: ['o1'] }, /TOUCH 证据时间在未来/);
  } finally {
    endTurn(ctx);
  }
});

test('拒绝面 7/7：第 4 条 TOUCH 超单轮上限 → ok:false，磁盘不变（前 3 条已落）', async () => {
  const id = seedProjectEntry();
  const ctx = startTurn();
  try {
    for (let i = 0; i < MAX_TOUCHES_PER_RUN; i++) {
      const r = result(await write.execute({ op: 'TOUCH', id, evidenceRefs: ['o2'] }));
      assert.equal(r.ok, true, `第 ${i + 1} 条应当成功：${r.reason}`);
    }
    assert.equal(ctx.touches, MAX_TOUCHES_PER_RUN);
    await expectRefused(ctx, { op: 'TOUCH', id, evidenceRefs: ['o2'] }, /本轮 TOUCH 已达上限/);
    assert.equal(ctx.touches, MAX_TOUCHES_PER_RUN, '被拒的那条不计数');
  } finally {
    endTurn(ctx);
  }
});

// ── 故障面（需求 §七.5）─────────────────────────────────────────────────

test('故障面：projects-state.json 建成目录 → TOUCH 仍 ok:true、journal 有、审计有 projects_projection_write_failed、不抛', async () => {
  const id = seedProjectEntry();
  // 目标路径先建成目录 → vault 的 renameSync 失败 → 投影写不下去。
  fs.mkdirSync(projectsFile(), { recursive: true });

  const ctx = startTurn();
  let r: ReturnType<typeof result>;
  try {
    r = result(await write.execute({ op: 'TOUCH', id, evidenceRefs: ['o2'] }));
  } finally {
    endTurn(ctx);
  }
  assert.equal(r!.ok, true, '投影失败绝不能让心跳被挡住');

  const lines = journalLines();
  const last = JSON.parse(lines[lines.length - 1]!);
  assert.equal(last.projects[0].type, 'touch', '权威记录必须已经落 journal');

  const failed = audit().filter((l) => l.event === 'projects_projection_write_failed');
  assert.equal(failed.length, 1);
  assert.deepEqual(Object.keys(failed[0]!).sort(), ['error', 'event', 'journalAppended', 'runId', 'ts']);
  assert.equal(failed[0]!.journalAppended, true);
});

// ── B6（2026-12-09）：投影是派生视图，校验与重建都必须以 journal 为权威 ──────

test('B6 验收：projects-state.json 损坏 + 已结案 → TOUCH 被拒（不因读取失败放行）', async () => {
  const id = seedProjectEntry();
  // 真实路径造出「已结案」：先 TOUCH 让条目进投影，再写一条 close 事件。
  const ctx0 = startTurn();
  try {
    assert.equal(result(await write.execute({ op: 'TOUCH', id, evidenceRefs: ['o1'] })).ok, true);
  } finally {
    endTurn(ctx0);
  }
  commitOps(guard, paths.dataDir, [], {
    runId: 'close-run',
    policy,
    now: NOW,
    schema,
    projectEvents: [{ type: 'close', id, at: iso(NOW), by: 'panel' }],
  });

  // 明文垃圾 → loadProjectsState ok:false（好的投影在盘上本来就是 KHBV2 容器）
  fs.writeFileSync(projectsFile(), 'not json', 'utf8');

  const before = snapshot();
  const ctx = startTurn();
  let r: ReturnType<typeof result>;
  try {
    r = result(await write.execute({ op: 'TOUCH', id, evidenceRefs: ['o2'] }));
  } finally {
    endTurn(ctx);
  }
  assert.equal(r!.ok, false, '已结案就是已结案，投影读不出不许当成「项目不存在」放行');
  assert.match(r!.reason ?? '', /已结案/);
  assert.deepEqual(snapshot(), before, '拒绝必须做到磁盘零变化（坏投影也不许被顺手改写）');
});

test('B6 验收：损坏投影后 close 走真实写路径 → 投影按 journal 重建，历史项目仍在、seq 不倒退', async () => {
  const id = seedProjectEntry();
  const ctx0 = startTurn();
  try {
    assert.equal(result(await write.execute({ op: 'TOUCH', id, evidenceRefs: ['o1'] })).ok, true);
  } finally {
    endTurn(ctx0);
  }
  const seqBefore = loadProjectsState(guard, paths.dataDir).state.seq;
  assert.equal(seqBefore, 1, '一次带项目事件的记录 → seq 1');

  fs.writeFileSync(projectsFile(), 'not json', 'utf8');

  const outcome = commitOps(guard, paths.dataDir, [], {
    runId: 'close-run',
    policy,
    now: NOW,
    schema,
    projectEvents: [{ type: 'close', id, at: iso(NOW), by: 'panel' }],
  });
  assert.equal(outcome.rejected.length, 0);
  assert.equal(outcome.applied.length, 0, 'close 只带项目事件');

  const loaded = loadProjectsState(guard, paths.dataDir);
  assert.equal(loaded.ok, true, loaded.reason);
  const project = loaded.state.projects.find((p) => p.id === id);
  assert.ok(project, '历史项目必须从 journal 重建回来，不能因为投影坏过就消失');
  assert.equal(project!.closedAt, iso(NOW), '本次 close 必须落在重建后的投影上');
  assert.deepEqual(project!.lastBySource, { chat: iso(NOW - 10 * DAY_MS) }, '重建必须带回历史续期时间');
  assert.equal(loaded.state.seq, seqBefore + 1, 'seq 必须续着走，不许写回 0 或 1');
  assert.ok(loaded.state.seq > 1, '高水位不许倒退');

  const rebuild = audit().filter((l) => l.event === 'projects_state_rebuild_pending');
  assert.equal(rebuild.length, 1, '重建必须留一行审计');
});
