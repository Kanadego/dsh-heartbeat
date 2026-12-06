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
import { journalFilePath, loadProfile, profileFilePath } from '../src/profile/store.js';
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
  try {
    const journalBefore = fs.existsSync(journalFile()) ? fs.readFileSync(journalFile(), 'utf8').trim().split('\n').length : 0;
    const r = result(await write.execute({ op: 'ADD', partition: 'interest', topic: 'games', subTopic: 'current', content: '在玩《杀戮尖塔2》', temporal: 'volatile', evidenceRefs: ['o1'], why: '观察' }));
    assert.equal(r.ok, true);
    assert.equal(r.op, 'ADD');
    assert.match(r.id ?? '', /^p/);
    assert.equal(ctx.wrote, 1);

    const journal = fs.readFileSync(journalFile(), 'utf8').trim().split('\n');
    assert.equal(journal.length, journalBefore + 1, 'journal grew by exactly one record');
    const audit = readAuditLines<{ event: string; op: string }>(path.join(paths.dataDir, 'logs', 'heartbeat.jsonl'));
    assert.equal(audit.filter((l) => l.event === 'profile_op').length, 1);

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
  const ctx = startTurn();
  try {
    await write.execute({ op: 'ADD', partition: 'interest', topic: 'games', subTopic: 'current', content: '在玩《杀戮尖塔2》', temporal: 'volatile', evidenceRefs: ['o1'] });
    await write.execute({ op: 'ADD', partition: 'comm', topic: 'expression', subTopic: 'style', content: '说话要短', evidenceRefs: ['o2'] });
    // an invalidated (expired) volatile entry
    const { commitOps } = await import('../src/profile/commit.js');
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
    endTurn(ctx);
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
  try {
    const added = result(await write.execute({ op: 'ADD', partition: 'interest', topic: 'games', subTopic: 'preference', content: '喜欢策略游戏', temporal: 'stable', evidenceRefs: ['o1'] }));
    const id = String(added.id);
    const r = result(await write.execute({ op: 'UPDATE', id, changes: { confidence: 0.55 }, why: '第二次观察确认' }));
    assert.equal(r.ok, true);
    assert.equal(r.id, id);
    assert.equal(ctx.wrote, 2);
    const doc = loadProfile(guard, profileFile());
    const entry = doc.partitions.interest!.entries.find((e) => e.id === id)!;
    assert.equal(entry.confidence, 0.55);
    assert.equal(entry.updateCount, 1);
  } finally {
    endTurn(ctx);
  }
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
