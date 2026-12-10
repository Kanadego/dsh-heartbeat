// person_write / person_read tool tests (v2.4.0, DEV-PLAN §三 / §四 3/4/7/8/12).
//
// Every rejection case asserts the same hard invariant: ok:false AND the
// profile (and seed pool) byte-identical — the tool must bounce a bad call
// without touching the disk. Success paths assert the journal/audit/readback
// chain (requirement 5), the quota meter, and the hint quality that makes the
// model fix its own call in one step.

import { sandboxDir } from './_sandbox.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initWorkspace, resetWorkspaceForTest, workspace, type WorkspacePaths } from '../src/core/paths.js';
import { createPathGuard } from '../src/core/path-guard.js';
import { loadPolicy } from '../src/config/load.js';
import type { Policy } from '../src/config/schema.js';
import { appendAuditLine, readAuditLines } from '../src/core/audit-log.js';
import { createProfileTools } from '../src/profile/person-tool.js';
import { beginTurnContext, endTurnContext, getTurnContext, type TurnContext } from '../src/profile/turn-context.js';
import { ARCHIVE_PREFIX, journalFilePath, loadProfile, profileFilePath, replayJournal, RESTORE_MARKER_FILE, syncProjectsState } from '../src/profile/store.js';
import { saveJson } from '../src/vault/vault.js';
import { commitOps } from '../src/profile/commit.js';
import { PROJECTS_STATE_FILE } from '../src/profile/projects.js';
import { loadProfileSchema } from '../src/profile/schema.js';
import { loadPool, seedsFilePath } from '../src/seeds/pool.js';
import { CONSOLIDATION_TURN_PREFIX } from '../src/core/orchestrator.js';
import type { InboxItem, ProfileOp } from '../src/profile/types.js';

const NOW = Date.parse('2026-09-06T12:00:00.000Z');

let sandbox = '';
let guard: ReturnType<typeof createPathGuard>;
let paths: WorkspacePaths;
let policy: Policy;
let schema: NonNullable<ReturnType<typeof loadProfileSchema>['schema']>;
let tools: { execute(args: unknown): Promise<unknown> }[];
let write: { execute(args: unknown): Promise<unknown> };
let read: { execute(args: unknown): Promise<unknown> };

beforeEach(() => {
  sandbox = sandboxDir('hb-person-');
  process.env.HEARTBEAT_DATA_DIR = path.join(sandbox, 'data');
  resetWorkspaceForTest();
  paths = initWorkspace();
  guard = createPathGuard(paths.dataDir);
  policy = loadPolicy(guard, paths.configDir, paths.settingsDir);
  schema = loadProfileSchema(paths).schema!;
  appendAuditLine(path.join(paths.dataDir, 'logs', 'heartbeat.jsonl'), { event: 'test' });
  const built = createProfileTools({ guard, dataDir: paths.dataDir, policy, getNow: () => NOW });
  tools = built as { execute(args: unknown): Promise<unknown> }[];
  write = tools[0]!;
  read = tools[1]!;
});

after(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
  delete process.env.HEARTBEAT_DATA_DIR;
  resetWorkspaceForTest();
});

const obs = (ref: string, note: string, kind = 'chat'): InboxItem => ({
  kind: kind as InboxItem['kind'],
  at: new Date(NOW).toISOString(),
  ref,
  note,
});

/** Open a turn with o1..o3; returns the context. Tests MUST end it (endTurn). */
function startTurn(over: Partial<TurnContext> = {}): TurnContext {
  const ctx: TurnContext = {
    runId: 't-' + Math.random().toString(36).slice(2, 8),
    guard,
    dataDir: paths.dataDir,
    policy,
    now: NOW,
    schema,
    observations: new Map<string, InboxItem>([
      ['o1', obs('logs/heartbeat.jsonl#k1', '他连玩三天杀戮尖塔2')],
      ['o2', obs('logs/heartbeat.jsonl#k2', '他提到想学吉他')],
      ['o3', obs('logs/heartbeat.jsonl#k3', '他说周末去爬山', 'screen')],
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

const profileFile = () => profileFilePath(paths.dataDir);
const journalFile = () => journalFilePath(paths.dataDir);
const seedsFile = () => seedsFilePath(paths.dataDir);

interface Bytes {
  profile: string;
  journal: string;
  seeds: string;
}
function snapshot(): Bytes {
  const r = (file: string): string => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
  return { profile: r(profileFile()), journal: r(journalFile()), seeds: r(seedsFile()) };
}

const journalLines = (): string[] =>
  fs.existsSync(journalFile()) ? fs.readFileSync(journalFile(), 'utf8').trim().split('\n').filter(Boolean) : [];

const projectsFile = () => path.join(paths.dataDir, PROJECTS_STATE_FILE);

/** Seed a projects entry through the real write path (ADD), so ids/evidence
 *  have production shape — same approach as profile-projects-touch.test.ts. */
function seedProjectEntry(content = 'B3 项目条 MARKER-TOUCH'): string {
  const outcome = commitOps(guard, paths.dataDir, [
    {
      op: 'ADD',
      partition: 'projects',
      topic: 'active_work',
      subTopic: 'ongoing',
      content,
      temporal: 'volatile',
      why: '种子：项目还在推进',
      evidence: [{ kind: 'chat', at: new Date(NOW).toISOString(), ref: 'logs/heartbeat.jsonl#k0' }],
    },
  ], { runId: 'seed-run', policy, now: NOW, schema });
  assert.equal(outcome.applied.length, 1, '种子条目必须写成功');
  return String(outcome.applied[0]!.id);
}

const result = (v: unknown): { ok: boolean; op?: string; id?: string; changed?: boolean; reason?: string; hint?: string; message?: string; rows?: Record<string, unknown>[] } =>
  v as never;

test('person_write: no active turn → refused, disk untouched', async () => {
  endTurnContext('never-matched'); // defensive: any leftover context from a prior test
  const before = snapshot();
  const r = result(await write.execute({ op: 'ADD', partition: 'interest', topic: 'games', subTopic: 'current', content: 'x', evidenceRefs: ['o1'] }));
  assert.equal(r.ok, false);
  assert.match(r.reason ?? '', /没有进行中的裁决轮次/);
  assert.deepEqual(snapshot(), before);
});

test('requirement 3: partition filled as a full path → refused with split hint, bytes unchanged', async () => {
  const ctx = startTurn();
  try {
    const before = snapshot();
    const r = result(await write.execute({ op: 'ADD', partition: 'projects/dsh/ongoing', topic: '', subTopic: '', content: '在做 dsh 插件', evidenceRefs: ['o1'] }));
    assert.equal(r.ok, false);
    assert.match(r.hint ?? '', /你要的是 partition=projects、topic=dsh、subTopic=ongoing 吗/);
    assert.deepEqual(snapshot(), before);
    assert.equal(ctx.wrote, 0);
  } finally {
    endTurn(ctx);
  }
});

test('requirement 3b: partition filled as a second-level name → hint lists the four partitions', async () => {
  const ctx = startTurn();
  try {
    const before = snapshot();
    const r = result(await write.execute({ op: 'ADD', partition: 'stable', topic: 'games', subTopic: 'current', content: 'x', evidenceRefs: ['o1'] }));
    assert.equal(r.ok, false);
    assert.match(r.hint ?? '', /interest \/ projects \/ comm \/ psy/);
    assert.deepEqual(snapshot(), before);
  } finally {
    endTurn(ctx);
  }
});

test('requirement 4: wrong topic → reason carries the legal topics of that partition; bytes unchanged', async () => {
  const ctx = startTurn();
  try {
    const before = snapshot();
    const r = result(await write.execute({ op: 'ADD', partition: 'interest', topic: 'food', subTopic: 'current', content: '爱吃辣', evidenceRefs: ['o1'] }));
    assert.equal(r.ok, false);
    assert.match(r.reason ?? '', /games/);
    assert.deepEqual(snapshot(), before);
  } finally {
    endTurn(ctx);
  }
});

test('wrong subTopic → reason carries the legal subTopics of that topic; bytes unchanged', async () => {
  const ctx = startTurn();
  try {
    const before = snapshot();
    const r = result(await write.execute({ op: 'ADD', partition: 'interest', topic: 'games', subTopic: 'snacks', content: '爱吃辣', evidenceRefs: ['o1'] }));
    assert.equal(r.ok, false);
    assert.match(r.reason ?? '', /current/);
    assert.match(r.reason ?? '', /preference/);
    assert.deepEqual(snapshot(), before);
  } finally {
    endTurn(ctx);
  }
});

test('requirement 7: evidenceRefs pointing at a nonexistent id → refused, hint lists available ids, bytes unchanged', async () => {
  const ctx = startTurn();
  try {
    const before = snapshot();
    const r = result(await write.execute({ op: 'ADD', partition: 'interest', topic: 'games', subTopic: 'current', content: '在玩《杀戮尖塔2》', temporal: 'volatile', evidenceRefs: ['o9'] }));
    assert.equal(r.ok, false);
    assert.match(r.hint ?? '', /o1/);
    assert.deepEqual(snapshot(), before);
  } finally {
    endTurn(ctx);
  }
});

// ── 批次4 · w1：TOUCH 的入口口径（完整端到端在 profile-projects-touch.test.ts）──
//
// 这里只钉死与 person_write 工具面有关的三件事：枚举里真的多了 TOUCH、
// NOOP/CHAT_SEED 的既有语义没被它挤掉、以及「没有活动轮次」这条最外层闸门
// 对 TOUCH 同样生效。

test('batch4-w1: TOUCH is in the op enum and a missing id gets a person_read hint', async () => {
  const ctx = startTurn();
  try {
    const before = snapshot();
    const r = result(await write.execute({ op: 'TOUCH' }));
    assert.equal(r.ok, false);
    assert.match(r.reason ?? '', /TOUCH 需要 id/);
    assert.match(r.reason ?? '', /person_read/);
    assert.deepEqual(snapshot(), before);
    assert.equal(ctx.touches ?? 0, 0);
    assert.equal(ctx.wrote, 0, 'TOUCH 失败不烧画像配额');
  } finally {
    endTurn(ctx);
  }
});

test('batch4-w1: TOUCH without an active turn is refused before anything else', async () => {
  endTurnContext('never-matched');
  const before = snapshot();
  const r = result(await write.execute({ op: 'TOUCH', id: 'pwhatever', evidenceRefs: ['o1'] }));
  assert.equal(r.ok, false);
  assert.match(r.reason ?? '', /没有进行中的裁决轮次/);
  assert.deepEqual(snapshot(), before);
});

test('batch4-w1: NOOP and CHAT_SEED keep their counters after TOUCH joined the enum', async () => {
  const ctx = startTurn();
  try {
    const noop = result(await write.execute({ op: 'NOOP' }));
    assert.equal(noop.ok, true);
    assert.equal(ctx.noop, 1);
    const seed = result(await write.execute({ op: 'CHAT_SEED', text: '他最近在折腾启示录海报' }));
    assert.equal(seed.ok, true);
    assert.equal(ctx.seeds, 1);
    assert.equal(ctx.touches ?? 0, 0, 'TOUCH 计数器不被其它 op 影响');
  } finally {
    endTurn(ctx);
  }
});

test('requirement 5: a successful write lands (journal + profile_op audit + readback)', async () => {
  const ctx = startTurn();
  const journalBefore = fs.existsSync(journalFile()) ? fs.readFileSync(journalFile(), 'utf8').trim().split('\n').length : 0;
  const auditBefore = readAuditLines<{ event: string }>(path.join(paths.dataDir, 'logs', 'heartbeat.jsonl')).filter((l) => l.event === 'profile_op').length;
  try {
    const r = result(await write.execute({ op: 'ADD', partition: 'interest', topic: 'games', subTopic: 'current', content: '在玩《杀戮尖塔2》', temporal: 'volatile', evidenceRefs: ['o1'], why: '观察' }));
    assert.equal(r.ok, true);
    assert.equal(r.op, 'ADD');
    assert.match(r.id ?? '', /^p/);
    assert.equal(ctx.wrote, 1);

    // v2.5 B3: the write is buffered — nothing hits disk until the turn closes.
    const journalMid = fs.existsSync(journalFile()) ? fs.readFileSync(journalFile(), 'utf8').trim().split('\n').length : 0;
    assert.equal(journalMid, journalBefore, 'delayed commit: journal untouched before endTurn');
    const auditMid = readAuditLines<{ event: string }>(path.join(paths.dataDir, 'logs', 'heartbeat.jsonl')).filter((l) => l.event === 'profile_op').length;
    assert.equal(auditMid, auditBefore, 'delayed commit: no profile_op audit before endTurn');

    // person_read sees it immediately — the whole point of the tool
    const view = result(await read.execute({ partition: 'interest' }));
    assert.equal(view.ok, true);
    assert.equal(view.rows?.length, 1);
    assert.equal(view.rows?.[0]?.content, '在玩《杀戮尖塔2》');
    assert.equal(view.rows?.[0]?.temporal, 'volatile');
    assert.ok(!JSON.stringify(view.rows).includes('heartbeat.jsonl#'), 'read returns fields only, never evidence refs');
  } finally {
    endTurn(ctx);
  }

  // the turn closed → the buffered write lands as exactly one journal record
  const journal = fs.readFileSync(journalFile(), 'utf8').trim().split('\n');
  assert.equal(journal.length, journalBefore + 1, 'journal grew by exactly one record');
  const audit = readAuditLines<{ event: string; op: string }>(path.join(paths.dataDir, 'logs', 'heartbeat.jsonl'));
  assert.equal(audit.filter((l) => l.event === 'profile_op').length, 1);

  // and the projection is durable on disk, not just in the turn's working copy
  const onDisk = result(await read.execute({ partition: 'interest' }));
  assert.equal(onDisk.rows?.[0]?.content, '在玩《杀戮尖塔2》');
});

test('requirement 6: three tool writes then settlement → all three survive (no clobbering)', async () => {
  const ctx = startTurn();
  try {
    await write.execute({ op: 'ADD', partition: 'interest', topic: 'games', subTopic: 'current', content: '第一条', temporal: 'volatile', evidenceRefs: ['o1'] });
    await write.execute({ op: 'ADD', partition: 'interest', topic: 'games', subTopic: 'current', content: '第二条', temporal: 'volatile', evidenceRefs: ['o1'] });
    await write.execute({ op: 'ADD', partition: 'interest', topic: 'games', subTopic: 'current', content: '第三条', temporal: 'volatile', evidenceRefs: ['o1'] });
    const { commitOps } = await import('../src/profile/commit.js');
    commitOps(guard, paths.dataDir, [], { runId: ctx.runId + '-settle', policy, now: NOW, schema }, { age: true });
    const doc = loadProfile(guard, profileFile());
    const contents = doc.partitions.interest!.entries.map((e) => e.content).sort();
    assert.deepEqual(contents, ['第一条', '第二条', '第三条'].sort());
  } finally {
    endTurn(ctx);
  }
});

test('requirement 8: over maxOpsPerRun → refused; failed calls do not burn quota', async () => {
  const tight: Policy = { ...policy, profile: { ...policy.profile, maxOpsPerRun: 2 } };
  const ctx = startTurn({ policy: tight });
  try {
    const okArgs = { op: 'ADD', partition: 'interest', topic: 'games', subTopic: 'current', temporal: 'volatile' };
    assert.equal(result(await write.execute({ ...okArgs, content: '一', evidenceRefs: ['o1'] })).ok, true);
    assert.equal(result(await write.execute({ ...okArgs, content: '二', evidenceRefs: ['o1'] })).ok, true);
    const before = snapshot();
    const third = result(await write.execute({ ...okArgs, content: '三', evidenceRefs: ['o1'] }));
    assert.equal(third.ok, false);
    assert.match(third.reason ?? '', /配额/);
    assert.deepEqual(snapshot(), before, 'the over-quota call must not touch the disk');
    // a FAILED call (bad topic) must not have burned a slot either — the
    // quota is still the same two writes, so the next valid write is refused
    // with the same reason (not "topic" — proving the meter only counts
    // successes).
    await write.execute({ ...okArgs, topic: 'food', subTopic: 'current', content: 'x', evidenceRefs: ['o1'] });
    assert.equal(ctx.wrote, 2);
    assert.equal(result(await write.execute({ ...okArgs, content: '四', evidenceRefs: ['o1'] })).ok, false, 'quota still full');
  } finally {
    endTurn(ctx);
  }
});

test('requirement 8b (M3 guard): store-level rejection → ok:false, wrote unmoved, rejected +1, quota slot preserved', async () => {
  const tight: Policy = { ...policy, profile: { ...policy.profile, maxOpsPerRun: 1 } };
  const ctx = startTurn({ policy: tight });
  try {
    // UPDATE with an unknown id: every tool-layer gate passes (id non-empty,
    // changes valid, quota unfilled) — the only thing that can bounce it is
    // commitOps inside settleProfileOp. RED criterion: move `ctx.wrote += 1`
    // above the `applied.length === 1` check → this call miscounts, the ADD
    // below hits the quota, and this test goes red.
    const r = result(await write.execute({ op: 'UPDATE', id: 'p-nonexistent', changes: { content: 'x' }, why: '测试' }));
    assert.equal(r.ok, false);
    assert.match(r.reason ?? '', /unknown or inactive entry: p-nonexistent/);
    assert.equal(ctx.wrote, 0, 'a store-rejected op must not count as a write');
    assert.equal(ctx.rejected, 1, 'the execute wrapper counts exactly one rejection');
    assert.equal(loadProfile(guard, profileFile()).partitions.interest!.entries.length, 0, 'profile content unchanged');
    // the very next valid ADD must succeed: the failed call must not have
    // burned the quota slot (maxOpsPerRun=1 leaves no room for such a leak)
    const ok = result(await write.execute({ op: 'ADD', partition: 'interest', topic: 'games', subTopic: 'current', content: '成功条', temporal: 'volatile', evidenceRefs: ['o1'] }));
    assert.equal(ok.ok, true, 'quota slot survives a store-level rejection');
    assert.equal(ctx.wrote, 1, 'the successful ADD is the one that counts');
  } finally {
    endTurn(ctx);
  }
});

test('NOOP counts as a delivered verdict without touching the disk', async () => {
  const ctx = startTurn();
  try {
    const before = snapshot();
    const r = result(await write.execute({ op: 'NOOP', why: '无变化' }));
    assert.equal(r.ok, true);
    assert.equal(r.changed, false);
    assert.equal(ctx.noop, 1);
    assert.deepEqual(snapshot(), before);
  } finally {
    endTurn(ctx);
  }
});

test('CHAT_SEED: lands in the pool with the per-run cap of 3; blank text refused', async () => {
  const ctx = startTurn();
  try {
    const before = snapshot();
    assert.equal(result(await write.execute({ op: 'CHAT_SEED', text: '   ' })).ok, false, 'blank text refused');
    assert.deepEqual(snapshot(), before, 'a refused seed must not touch the pool');
    for (const text of ['种子一', '种子二', '种子三', '种子四']) {
      // no topicHint: each seed keeps its own topic — the same-topic merge
      // would otherwise collapse them and hide the cap semantics
      const r = result(await write.execute({ op: 'CHAT_SEED', text }));
      assert.equal(r.ok, text !== '种子四', `「${text}」 ${text === '种子四' ? 'must hit the cap' : 'must land'}`);
    }
    assert.equal(ctx.seeds, 3);
    const db = loadPool(guard, seedsFile());
    const texts = db.seeds.filter((s) => s.category === 'chat' && s.status === 'active').map((s) => s.text).sort();
    assert.deepEqual(texts, ['种子一', '种子三', '种子二']);
  } finally {
    endTurn(ctx);
  }
});

test('person_read: partition / keyword / includeInvalidated / limit filters', async () => {
  // v2.5 B3: the tool buffers writes until the turn closes, so the two entries
  // are landed first and the read side is exercised in a fresh turn against disk.
  const ctx = startTurn();
  try {
    await write.execute({ op: 'ADD', partition: 'interest', topic: 'games', subTopic: 'current', content: '在玩《杀戮尖塔2》', temporal: 'volatile', evidenceRefs: ['o1'] });
    await write.execute({ op: 'ADD', partition: 'comm', topic: 'expression', subTopic: 'style', content: '说话要短', evidenceRefs: ['o2'] });
  } finally {
    endTurn(ctx);
  }
  const readCtx = startTurn();
  try {
    // an invalidated (expired) volatile entry
    const expired = loadProfile(guard, profileFile());
    const entry = expired.partitions.interest!.entries.find((e) => e.content === '在玩《杀戮尖塔2》')!;
    entry.validTo = new Date(NOW + 1000).toISOString();
    const { persistWithJournal } = await import('../src/profile/store.js');
    persistWithJournal(guard, paths.dataDir, expired, { runId: ctx.runId + '-expire', applied: [], rejected: [], entries: [entry] });

    const all = result(await read.execute({}));
    assert.equal(all.rows?.length, 1, 'default view hides the invalidated entry');
    const withDead = result(await read.execute({ includeInvalidated: true }));
    assert.equal(withDead.rows?.length, 2);
    const byPartition = result(await read.execute({ partition: 'comm' }));
    assert.equal(byPartition.rows?.length, 1);
    assert.equal(byPartition.rows?.[0]?.content, '说话要短');
    const byKeyword = result(await read.execute({ keyword: '杀戮尖塔' }));
    assert.equal(byKeyword.rows?.length, 0, 'the invalidated entry is hidden without includeInvalidated');
    const byKeywordDead = result(await read.execute({ keyword: '杀戮尖塔', includeInvalidated: true }));
    assert.equal(byKeywordDead.rows?.length, 1);
    assert.equal(byKeywordDead.rows?.[0]?.partition, 'interest');
    const capped = result(await read.execute({ limit: 999 }));
    assert.ok((capped.rows?.length ?? 0) <= 50, 'limit is capped at 50');
  } finally {
    endTurn(readCtx);
  }
});

test('turn context singleton: nested begin throws; endTurnContext only honors the owner runId', () => {
  const a = startTurn();
  assert.throws(() => beginTurnContext({ ...a, runId: 'other' }));
  endTurnContext('not-the-owner');
  assert.ok(getTurnContext(), 'a mismatched end must not clear the active turn');
  endTurn(a);
  assert.equal(getTurnContext(), undefined);
  // a second begin now works (the singleton was released)
  const b = startTurn();
  endTurn(b);
});

test('UPDATE through the tool: lands with changes and counts against the quota', async () => {
  const ctx = startTurn();
  let id = '';
  try {
    const added = result(await write.execute({ op: 'ADD', partition: 'interest', topic: 'games', subTopic: 'preference', content: '喜欢策略游戏', temporal: 'stable', evidenceRefs: ['o1'] }));
    id = String(added.id);
    const r = result(await write.execute({ op: 'UPDATE', id, changes: { confidence: 0.55 }, why: '第二次观察确认' }));
    assert.equal(r.ok, true);
    assert.equal(r.id, id);
    assert.equal(ctx.wrote, 2);
    // v2.5 B3: ADD + UPDATE are one buffered transaction — the disk still has neither.
    const midDoc = loadProfile(guard, profileFile());
    assert.equal(midDoc.partitions.interest?.entries.some((e) => e.id === id) ?? false, false, 'nothing on disk before endTurn');
  } finally {
    endTurn(ctx);
  }

  const doc = loadProfile(guard, profileFile());
  const entry = doc.partitions.interest!.entries.find((e) => e.id === id)!;
  assert.equal(entry.confidence, 0.55);
  assert.equal(entry.updateCount, 1);
});

test('B3: ADD + TOUCH in one turn land as exactly ONE journal record', async () => {
  const ctx = startTurn();
  const before = journalLines().length;
  let id = '';
  try {
    const added = result(await write.execute({ op: 'ADD', partition: 'projects', topic: 'active_work', subTopic: 'ongoing', content: 'B3 一轮事务 MARKER', temporal: 'volatile', evidenceRefs: ['o1'], why: '观察' }));
    assert.equal(added.ok, true, added.reason);
    id = String(added.id);
    const touched = result(await write.execute({ op: 'TOUCH', id, evidenceRefs: ['o1'] }));
    assert.equal(touched.ok, true, touched.reason);
    assert.equal(ctx.wrote, 1);
    assert.equal(ctx.touches, 1);
    assert.equal(journalLines().length, before, 'nothing hits the journal before the turn closes');
    // v2.5 rework R2: the success audit must not precede the durable write either.
    const auditBefore = readAuditLines<{ event: string }>(path.join(paths.dataDir, 'logs', 'heartbeat.jsonl'));
    assert.equal(auditBefore.filter((l) => l.event === 'project_touch').length, 0, 'no project_touch audit before endTurn');
  } finally {
    endTurn(ctx);
  }

  const lines = journalLines();
  assert.equal(lines.length, before + 1, 'one turn → exactly one record');
  const last = JSON.parse(lines[lines.length - 1]!) as { applied: { op: string; id?: string }[]; entries: unknown[]; projects: { type: string; id: string }[] };
  assert.equal(last.applied.filter((e) => e.op === 'ADD').length, 1);
  assert.ok(Array.isArray(last.entries) && last.entries.length === 1, 'the record carries the affected entry too');
  assert.equal(last.projects.length, 1);
  assert.equal(last.projects[0]!.type, 'touch');
  assert.equal(last.projects[0]!.id, id);

  const auditAfter = readAuditLines<{ event: string }>(path.join(paths.dataDir, 'logs', 'heartbeat.jsonl'));
  assert.equal(auditAfter.filter((l) => l.event === 'project_touch').length, 1, 'exactly one project_touch audit after the durable flush');

  // replay must reproduce BOTH halves of the transaction
  const replayed = replayJournal(guard, paths.dataDir);
  assert.ok(replayed.doc.partitions.projects?.entries.some((e) => e.id === id), 'the entry survives replay');
  const proj = replayed.projects.projects.find((p) => p.id === id);
  assert.ok(proj, 'the touch survives replay');
  assert.ok(proj!.lastBySource.chat, 'the touch source is recorded');
});

test('B3: same-turn ADD then two UPDATEs stay on one entry (no duplicate from delayed commit)', async () => {
  const ctx = startTurn();
  const before = journalLines().length;
  try {
    const added = result(await write.execute({ op: 'ADD', partition: 'interest', topic: 'games', subTopic: 'preference', content: '同轮两次改 MARKER', temporal: 'stable', evidenceRefs: ['o1'] }));
    assert.equal(added.ok, true, added.reason);
    const id = String(added.id);
    assert.equal(result(await write.execute({ op: 'UPDATE', id, changes: { content: '同轮两次改 第一版' }, why: '第一次' })).ok, true);
    assert.equal(result(await write.execute({ op: 'UPDATE', id, changes: { content: '同轮两次改 第二版' }, why: '第二次' })).ok, true);
    assert.equal(ctx.wrote, 3);
  } finally {
    endTurn(ctx);
  }
  assert.equal(journalLines().length, before + 1, 'three ops, one record');

  const doc = loadProfile(guard, profileFile());
  const entries = doc.partitions.interest!.entries.filter((e) => e.content.startsWith('同轮两次改'));
  assert.equal(entries.length, 1, 'one entry — updates must not fork a second one');
  assert.equal(entries[0]!.content, '同轮两次改 第二版');
  assert.equal(entries[0]!.updateCount, 2);
});

test('B3: a failed step mid-turn leaves no half transaction (only the good op lands)', async () => {
  const ctx = startTurn();
  const before = journalLines().length;
  try {
    const added = result(await write.execute({ op: 'ADD', partition: 'interest', topic: 'games', subTopic: 'current', content: '半截测试 MARKER', temporal: 'volatile', evidenceRefs: ['o1'] }));
    assert.equal(added.ok, true, added.reason);
    // a store-level rejection must not poison the buffered ADD
    const bad = result(await write.execute({ op: 'UPDATE', id: 'p_nope', changes: { content: 'x' }, why: '坏 id' }));
    assert.equal(bad.ok, false);
    // and a failed TOUCH must behave the same way
    const badTouch = result(await write.execute({ op: 'TOUCH', id: 'p_nope', evidenceRefs: ['o1'] }));
    assert.equal(badTouch.ok, false);
    assert.equal(ctx.wrote, 1);
    assert.equal(ctx.touches ?? 0, 0);
  } finally {
    endTurn(ctx);
  }

  const lines = journalLines();
  assert.equal(lines.length, before + 1, 'only the successful ADD lands');
  const last = JSON.parse(lines[lines.length - 1]!) as { applied: { op: string }[]; projects?: unknown[] };
  assert.equal(last.applied.filter((e) => e.op === 'ADD').length, 1);
  assert.equal(last.applied.filter((e) => e.op === 'UPDATE').length, 0);
  assert.ok(!last.projects || last.projects.length === 0, 'no project event from the failed TOUCH');

  const doc = loadProfile(guard, profileFile());
  assert.equal(doc.partitions.interest?.entries.filter((e) => e.content === '半截测试 MARKER').length, 1);
});

test('B3: an entirely failed turn writes nothing at all', async () => {
  const ctx = startTurn();
  const before = snapshot();
  try {
    const r = result(await write.execute({ op: 'UPDATE', id: 'p_nope', changes: { content: 'x' }, why: '坏 id' }));
    assert.equal(r.ok, false);
  } finally {
    endTurn(ctx);
  }
  assert.deepEqual(snapshot(), before, 'journal/profile/seeds all byte-identical');
});

test('R3-①: torn journal tail + corrupt projection → TOUCH refused with project_touch_blocked', async () => {
  const id = seedProjectEntry();
  fs.writeFileSync(projectsFile(), 'not json');
  fs.appendFileSync(journalFile(), '{"ts":"2026-09-06T12:00:00.000Z","v":2,"entries":[');
  const before = snapshot();
  const ctx = startTurn();
  try {
    const r = result(await write.execute({ op: 'TOUCH', id, evidenceRefs: ['o1'] }));
    assert.equal(r.ok, false, 'an incomplete journal must not renew anything');
    assert.match(r.reason ?? '', /journal 不完整/);
    assert.match(r.reason ?? '', /truncatedTail=1/);
  } finally {
    endTurn(ctx);
  }
  assert.deepEqual(snapshot(), before, 'a refused TOUCH writes nothing');
  const audit = readAuditLines<{ event: string; reason?: string }>(path.join(paths.dataDir, 'logs', 'heartbeat.jsonl'));
  assert.equal(audit.filter((l) => l.event === 'project_touch').length, 0, 'no success audit on a refused TOUCH');
  const blocked = audit.filter((l) => l.event === 'project_touch_blocked');
  assert.equal(blocked.length, 1);
  assert.match(blocked[0]!.reason ?? '', /journal 不完整/);
});

test('R3-②: a bad record in an archive shard also fails closed', async () => {
  const id = seedProjectEntry();
  fs.writeFileSync(projectsFile(), 'not json');
  fs.writeFileSync(path.join(paths.dataDir, `${ARCHIVE_PREFIX}20260901T000000Z.jsonl`), 'not json\n');
  const before = snapshot();
  const ctx = startTurn();
  try {
    const r = result(await write.execute({ op: 'TOUCH', id, evidenceRefs: ['o1'] }));
    assert.equal(r.ok, false, 'a bad shard record is a bad batch too');
    assert.match(r.reason ?? '', /journal 不完整/);
    assert.match(r.reason ?? '', /badRecords=1/);
  } finally {
    endTurn(ctx);
  }
  assert.deepEqual(snapshot(), before, 'a refused TOUCH writes nothing');
  const audit = readAuditLines<{ event: string }>(path.join(paths.dataDir, 'logs', 'heartbeat.jsonl'));
  assert.equal(audit.filter((l) => l.event === 'project_touch').length, 0);
  assert.equal(audit.filter((l) => l.event === 'project_touch_blocked').length, 1);
});

test('R3-③: a failed flush writes the failure audit, no success audit, no bytes move', async () => {
  const id = seedProjectEntry();
  const ctx = startTurn();
  try {
    const r = result(await write.execute({ op: 'TOUCH', id, evidenceRefs: ['o1'] }));
    assert.equal(r.ok, true, 'buffered write: the tool still reports ok');
    const before = snapshot();
    fs.chmodSync(journalFile(), 0o444);
    try {
      endTurn(ctx);
    } finally {
      fs.chmodSync(journalFile(), 0o666);
    }
    assert.deepEqual(snapshot(), before, 'journal/profile/seeds byte-identical after a failed flush');
    const audit = readAuditLines<{ event: string }>(path.join(paths.dataDir, 'logs', 'heartbeat.jsonl'));
    assert.equal(audit.filter((l) => l.event === 'project_touch').length, 0, 'no success audit when the write failed');
    assert.equal(audit.filter((l) => l.event === 'profile_turn_flush_failed').length, 1, 'the failure is audited');
  } finally {
    endTurn(ctx);
  }
});

test('R3-extra: an incomplete journal also blocks the projection write (no fake as-of state)', async () => {
  const id = seedProjectEntry();
  fs.writeFileSync(projectsFile(), 'not json');
  fs.appendFileSync(journalFile(), '{"ts":"2026-09-06T12:00:00.000Z","v":2,"entries":[');
  commitOps(guard, paths.dataDir, [], {
    runId: 'close-run',
    policy,
    now: NOW,
    schema,
    projectEvents: [{ type: 'close', id, at: new Date(NOW).toISOString(), by: 'panel' }],
  });
  // The journal line landed (authoritative), but the derived projection must NOT
  // be overwritten with a half-replayed state.
  assert.equal(fs.readFileSync(projectsFile(), 'utf8'), 'not json', 'projection untouched when replay is incomplete');
  const audit = readAuditLines<{ event: string }>(path.join(paths.dataDir, 'logs', 'heartbeat.jsonl'));
  assert.equal(audit.filter((l) => l.event === 'projects_state_rebuild_incomplete').length, 1, 'the skip is audited');
});

test('R6: restore in effect + incomplete journal → TOUCH refused (restore view is gated too)', async () => {
  const id = seedProjectEntry();
  // A restore left a view in effect up to 30 days ago; work after it continues.
  saveJson(guard, path.join(paths.dataDir, RESTORE_MARKER_FILE), {
    untilTs: NOW - 30 * 86_400_000,
    at: new Date(NOW).toISOString(),
  });
  fs.writeFileSync(projectsFile(), 'not json');
  fs.appendFileSync(journalFile(), '{"ts":"2026-09-06T12:00:00.000Z","v":2,"entries":[');
  const before = snapshot();
  const ctx = startTurn();
  try {
    const r = result(await write.execute({ op: 'TOUCH', id, evidenceRefs: ['o1'] }));
    assert.equal(r.ok, false, 'an incomplete restore view must not authorize a renewal');
    assert.match(r.reason ?? '', /journal 不完整/);
    assert.match(r.reason ?? '', /restore 视图/);
    // Both restore replays see the torn tail and BOTH are counted (1 + 1).
    assert.match(r.reason ?? '', /truncatedTail=2/);
  } finally {
    endTurn(ctx);
  }
  assert.deepEqual(snapshot(), before, 'a refused TOUCH writes nothing');
  const audit = readAuditLines<{ event: string }>(path.join(paths.dataDir, 'logs', 'heartbeat.jsonl'));
  assert.equal(audit.filter((l) => l.event === 'project_touch').length, 0);
  assert.equal(audit.filter((l) => l.event === 'project_touch_blocked').length, 1);
});

test('R6b: an unreadable archive shard is a hole, not an empty shard', async () => {
  const id = seedProjectEntry();
  fs.writeFileSync(projectsFile(), 'not json');
  // A directory named like a shard: listed by listArchiveFiles, unreadable.
  fs.mkdirSync(path.join(paths.dataDir, `${ARCHIVE_PREFIX}20260901T000000Z.jsonl`));
  const before = snapshot();
  const ctx = startTurn();
  try {
    const r = result(await write.execute({ op: 'TOUCH', id, evidenceRefs: ['o1'] }));
    assert.equal(r.ok, false, 'missing shard history must fail closed');
    assert.match(r.reason ?? '', /journal 不完整/);
    assert.match(r.reason ?? '', /unreadableShards=1/);
  } finally {
    endTurn(ctx);
  }
  assert.deepEqual(snapshot(), before, 'a refused TOUCH writes nothing');
  const audit = readAuditLines<{ event: string }>(path.join(paths.dataDir, 'logs', 'heartbeat.jsonl'));
  assert.equal(audit.filter((l) => l.event === 'project_touch').length, 0);
  assert.equal(audit.filter((l) => l.event === 'project_touch_blocked').length, 1);
});

test('R8: write path + restore in effect must not save an incomplete view', async () => {
  const id = seedProjectEntry();
  saveJson(guard, path.join(paths.dataDir, RESTORE_MARKER_FILE), {
    untilTs: NOW - 30 * 86_400_000,
    at: new Date(NOW).toISOString(),
  });
  fs.writeFileSync(projectsFile(), 'not json');
  fs.appendFileSync(journalFile(), '{"ts":"2026-09-06T12:00:00.000Z","v":2,"entries":[');
  // A real write lands the close record after the torn line — the torn line is
  // now mid-file (badRecords), and the projection rebuild must refuse to write.
  commitOps(guard, paths.dataDir, [], {
    runId: 'close-restore',
    policy,
    now: NOW,
    schema,
    projectEvents: [{ type: 'close', id, at: new Date(NOW).toISOString(), by: 'panel' }],
  });
  assert.equal(fs.readFileSync(projectsFile(), 'utf8'), 'not json', 'an incomplete restore view must never be written as a clean projection');
  const audit = readAuditLines<{ event: string; view?: string; truncatedTail?: number; badRecords?: number; unreadableShards?: number }>(path.join(paths.dataDir, 'logs', 'heartbeat.jsonl'));
  const incomplete = audit.filter((l) => l.event === 'projects_state_rebuild_incomplete');
  assert.equal(incomplete.length, 1, 'the skipped write is audited');
  assert.equal(incomplete[0]!.view, 'restore', 'the audit names the restore view');
  const counted = (incomplete[0]!.truncatedTail ?? 0) + (incomplete[0]!.badRecords ?? 0) + (incomplete[0]!.unreadableShards ?? 0);
  assert.ok(counted >= 1, 'the damaged journal is counted in the audit');
});

test('R9: maintenance sync must not heal an incomplete restore view', async () => {
  const id = seedProjectEntry();
  saveJson(guard, path.join(paths.dataDir, RESTORE_MARKER_FILE), {
    untilTs: NOW - 30 * 86_400_000,
    at: new Date(NOW).toISOString(),
  });
  fs.writeFileSync(projectsFile(), 'not json');
  fs.appendFileSync(journalFile(), '{"ts":"2026-09-06T12:00:00.000Z","v":2,"entries":[');
  void id;
  const report = syncProjectsState(guard, paths.dataDir);
  assert.equal(report.action, 'failed', 'the heal must skip an incomplete restore view');
  assert.equal(fs.readFileSync(projectsFile(), 'utf8'), 'not json', 'the projection is not overwritten');
});

test('R1 (rework attempt 2): CONSOLIDATION_TURN_PREFIX keeps all three fragments (ASI guard)', () => {
  // Adjacent string literals are NOT concatenated in JS — without the `+`,
  // ASI silently reduced the constant to its first line (measured: 38 chars),
  // dropping the NOOP rule and the no-prose rule from the model's prompt.
  assert.ok(CONSOLIDATION_TURN_PREFIX.includes('person_write'), 'the tool rule must survive');
  assert.ok(CONSOLIDATION_TURN_PREFIX.includes('NOOP'), 'the NOOP rule must survive');
  assert.ok(CONSOLIDATION_TURN_PREFIX.includes('不要用文字描述'), 'the no-prose rule must survive');
  assert.ok(CONSOLIDATION_TURN_PREFIX.length > 100, `full prefix expected, got ${CONSOLIDATION_TURN_PREFIX.length} chars`);
});
