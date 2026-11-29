import { sandboxDir } from './_sandbox.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initWorkspace, resetWorkspaceForTest, workspace } from '../src/core/paths.js';
import { createPathGuard } from '../src/core/path-guard.js';
import { loadPolicy } from '../src/config/load.js';
import type { Policy } from '../src/config/schema.js';
import {
  inboxAppend,
  inboxClear,
  inboxCount,
  inboxDrain,
  inboxHealthCheck,
  dedupeItems,
  inboxFilePath,
} from '../src/profile/inbox.js';
import { runConsolidation, shouldConsolidate } from '../src/profile/consolidate.js';
import { createProfileTools } from '../src/profile/person-tool.js';
import { getTurnContext } from '../src/profile/turn-context.js';
import { buildDigest, profileTopicEntries } from '../src/profile/digest.js';
import { recordPresence, summarizeRhythm } from '../src/rhythm/rhythm.js';
import { planBurn, executeBurn } from '../src/vault/burn-list.js';
import { appendAuditLine, readAuditLines } from '../src/core/audit-log.js';
import type { EnvSnapshot } from '../src/env/envpulse.js';

const NOW = Date.parse('2026-09-06T12:00:00.000Z');

let sandbox = '';
let guard: ReturnType<typeof createPathGuard>;
let paths: ReturnType<typeof workspace>;
let policy: Policy;

beforeEach(() => {
  sandbox = sandboxDir('hb-flow-');
  process.env.HEARTBEAT_DATA_DIR = path.join(sandbox, 'data');
  resetWorkspaceForTest();
  paths = initWorkspace();
  guard = createPathGuard(paths.dataDir);
  policy = loadPolicy(guard, paths.configDir, paths.settingsDir);
  appendAuditLine(path.join(paths.dataDir, 'logs', 'heartbeat.jsonl'), { event: 'test' });
});

after(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
  delete process.env.HEARTBEAT_DATA_DIR;
  resetWorkspaceForTest();
});

const inboxFile = () => inboxFilePath(paths.dataDir);

/** The fake model's delivery channel (v2.4.0): a person_write handle bound to
 *  this workspace. execute() resolves the turn context itself, so calling it
 *  inside the llm callback exercises the exact production path — tools running
 *  mid-turn against the open consolidation round. */
function personWrite(): { execute(args: unknown): Promise<unknown> } {
  return createProfileTools({ guard, dataDir: paths.dataDir, policy, getNow: () => NOW })[0] as never;
}

interface WriteResult {
  ok: boolean;
  id?: string;
  reason?: string;
}

test('profileTopicEntries: valid interest+projects only, scored by confidence then freshness', () => {
  const entry = (over: Partial<Record<string, unknown>>): never => ({
    id: 'a1',
    partition: 'interest',
    topic: 't',
    subTopic: 's',
    content: 'c',
    confidence: 0.5,
    temporal: 'stable',
    validFrom: new Date(NOW).toISOString(),
    validTo: null,
    supersededBy: null,
    evidence: [],
    createdAt: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    updateCount: 0,
    ...over,
  } as never);

  const doc = {
    version: 1,
    partitions: {
      interest: {
        entries: [
          entry({ id: 'stale', confidence: 0.9, validTo: new Date(NOW).toISOString() }), // superseded → out
          entry({ id: 'low', confidence: 0.1 }),
          entry({ id: 'high', confidence: 0.95 }),
        ],
      },
      projects: { entries: [entry({ id: 'proj', partition: 'projects', confidence: 0.8 })] },
      comm: { entries: [entry({ id: 'comm', partition: 'comm', confidence: 1 })] }, // never a topic
      psy: { entries: [] },
    },
  } as never;

  const top = profileTopicEntries(doc, 3);
  assert.deepEqual(top.map((e) => e.id), ['high', 'proj', 'low']);
  // the idle-mode fallback uses these REAL ids, so they must be stable across calls
  assert.deepEqual(profileTopicEntries(doc, 1).map((e) => e.id), ['high']);
});

test('inbox: append/count/drain/clear with note truncation and dedupe key', () => {
  inboxAppend(guard, inboxFile(), { kind: 'chat', at: new Date(NOW).toISOString(), ref: 'logs/heartbeat.jsonl#a', note: '短观察' });
  inboxAppend(guard, inboxFile(), { kind: 'chat', at: new Date(NOW).toISOString(), ref: 'logs/heartbeat.jsonl#b', note: 'x'.repeat(300) });
  const items = inboxDrain(guard, inboxFile());
  assert.equal(items.length, 2);
  assert.ok(items[1]!.note.length <= 121); // truncated + ellipsis
  assert.equal(inboxCount(guard, inboxFile()), 2);
  // dedupe by kind+ref
  const deduped = dedupeItems([...items, items[0]!]);
  assert.equal(deduped.length, 2);
  inboxClear(guard, inboxFile());
  assert.equal(inboxCount(guard, inboxFile()), 0);
});

test('H-16: inboxAppend is idempotent on kind+ref', () => {
  const a = inboxAppend(guard, inboxFile(), { kind: 'chat', at: 'x', ref: 'same', note: 'first' });
  const b = inboxAppend(guard, inboxFile(), { kind: 'chat', at: 'y', ref: 'same', note: 'second' });
  assert.equal(b?.note, 'first'); // the entry already on disk wins
  assert.equal(a?.note, 'first');
  assert.equal(inboxCount(guard, inboxFile()), 1);
});

test('inbox health check counts corrupt and duplicate lines', async () => {
  inboxAppend(guard, inboxFile(), { kind: 'chat', at: 'x', ref: 'r1', note: 'a' });
  // H-16 made inboxAppend idempotent on kind+ref, so a duplicate line can only
  // be injected by hand now — which is exactly the shape the health check is
  // there to detect (a file written by an older build, or a half-torn write).
  const { loadEncryptedText, saveEncryptedText } = await import('../src/vault/vault.js');
  const raw = loadEncryptedText(guard, inboxFile()) ?? '';
  const dup = JSON.stringify({ kind: 'chat', at: 'x', ref: 'r1', note: 'b' });
  // the corrupt line goes through the ENCRYPTED channel (file is DPAPI at rest)
  saveEncryptedText(guard, inboxFile(), raw + dup + '\n' + '{broken\n');
  const health = inboxHealthCheck(guard, inboxFile());
  assert.equal(health.total, 2);
  assert.equal(health.duplicates, 1);
  assert.equal(health.corrupt, 1);
});

test('shouldConsolidate: interval + backlog dual trigger', () => {
  const notDue = shouldConsolidate(guard, paths, policy, NOW);
  assert.equal(notDue.due, false);
  // backlog trigger
  for (let i = 0; i < policy.profile.consolidation.inboxBacklog; i++) {
    inboxAppend(guard, inboxFile(), { kind: 'chat', at: 'x', ref: `r${i}`, note: `观察${i}` });
  }
  const due = shouldConsolidate(guard, paths, policy, NOW);
  assert.equal(due.due, true);
  assert.match(due.reason, /backlog/);
});

test('consolidation (v2.4.0): person_write deliveries applied, inbox drained only on success, journal written', async () => {
  inboxAppend(guard, inboxFile(), {
    kind: 'chat', at: new Date(NOW).toISOString(), ref: 'logs/heartbeat.jsonl#k1',
    note: '他连玩三天杀戮尖塔2',
  });
  const llm = async (): Promise<string> => {
    const w = personWrite();
    const added = (await w.execute({
      op: 'ADD', partition: 'interest', topic: 'games', subTopic: 'current',
      content: '在玩《杀戮尖塔2》', temporal: 'volatile', evidenceRefs: ['o1'], why: '观察',
    })) as WriteResult;
    assert.equal(added.ok, true, 'the ADD must land against the open turn');
    await w.execute({ op: 'NOOP', why: '无其他变化' });
    return '已用 person_write 交单';
  };
  const run = await runConsolidation(guard, paths, policy, llm, NOW);
  assert.equal(run.ran, true);
  // v2.4.0 semantic: applied counts WRITES; the NOOP was a delivered verdict,
  // not a write (the JSON pipeline counted both).
  assert.equal(run.applied, 1);
  assert.equal(inboxCount(guard, inboxFile()), 0); // drained after success
  const digest = buildDigest(guard, paths, policy, {});
  assert.match(digest.topic, /杀戮尖塔2/);
});

test('consolidation (v2.4.0): zero person_write deliveries leave the inbox intact (§3.7, consolidation_empty)', async () => {
  inboxAppend(guard, inboxFile(), { kind: 'screen', at: 'x', ref: 'logs/heartbeat.jsonl#k2', note: '观察' });
  const badLlm = async (): Promise<string> => '我想了想，这轮没什么值得记的。（纯文字结论，没有调用工具）';
  const run = await runConsolidation(guard, paths, policy, badLlm, NOW);
  assert.equal(run.ran, false);
  assert.match(run.reason, /no person_write delivery/);
  assert.equal(inboxCount(guard, inboxFile()), 1); // preserved for retry next beat
  const audit = readAuditLines<{ event: string }>(path.join(paths.dataDir, 'logs', 'heartbeat.jsonl'));
  assert.ok(audit.some((l) => l.event === 'consolidation_empty'), 'the empty round must be audited');
});

test('consolidation (v2.4.0): retry once on zero deliveries, second delivery succeeds', async () => {
  inboxAppend(guard, inboxFile(), { kind: 'chat', at: 'x', ref: 'logs/heartbeat.jsonl#retry1', note: '观察' });
  let calls = 0;
  const llm = async (prompt: string): Promise<string> => {
    calls += 1;
    if (calls === 1) return '（第一轮发呆，没交单）';
    assert.match(prompt, /你必须用 person_write 交单/, 'the retry prompt must carry the must-deliver line');
    const w = personWrite();
    await w.execute({ op: 'NOOP', why: '这轮确实没什么可写' });
    return '已补交 NOOP';
  };
  const run = await runConsolidation(guard, paths, policy, llm, NOW);
  assert.equal(run.ran, true);
  assert.equal(calls, 2);
  assert.equal(run.applied, 0); // the NOOP is a verdict, not a write
  assert.equal(inboxCount(guard, inboxFile()), 0);
});

test('consolidation (v2.4.0): per-run ops cap enforced by the tool quota', async () => {
  for (let i = 0; i < 5; i++) {
    inboxAppend(guard, inboxFile(), { kind: 'chat', at: 'x', ref: `logs/heartbeat.jsonl#cap${i}`, note: `观察${i}` });
  }
  const llm = async (): Promise<string> => {
    const w = personWrite();
    for (let i = 0; i < 20; i++) {
      await w.execute({
        op: 'ADD', partition: 'interest', topic: 'games', subTopic: 'current',
        content: `条目${i}`, evidenceRefs: ['o1'], why: 'x',
      });
    }
    return '交了一堆';
  };
  const run = await runConsolidation(guard, paths, policy, llm, NOW);
  assert.equal(run.ran, true);
  assert.equal(run.applied, policy.profile.maxOpsPerRun);
  assert.equal(run.rejected, 20 - policy.profile.maxOpsPerRun, 'over-quota calls are counted as rejected');
  const { loadProfile, profileFilePath } = await import('../src/profile/store.js');
  const doc = loadProfile(guard, profileFilePath(paths.dataDir));
  assert.equal(doc.partitions.interest!.entries.length, policy.profile.maxOpsPerRun);
});

test('HB-02: observations that arrive during the model call survive the commit', async () => {
  inboxAppend(guard, inboxFile(), {
    kind: 'chat', at: new Date(NOW).toISOString(), ref: 'logs/heartbeat.jsonl#k1', note: '第一条观察',
  });
  // The model call is minutes long and the beat keeps writing the same file
  // meanwhile. The old commit rewrote the inbox to '', so this second
  // observation — never shown to the model — was destroyed.
  const llm = async (): Promise<string> => {
    inboxAppend(guard, inboxFile(), {
      kind: 'screen', at: new Date(NOW + 1000).toISOString(), ref: 'logs/heartbeat.jsonl#k2', note: '模型思考期间到达',
    });
    const w = personWrite();
    await w.execute({
      op: 'ADD', partition: 'interest', topic: 'games', subTopic: 'current',
      content: '在玩《杀戮尖塔2》', temporal: 'volatile', evidenceRefs: ['o1'], why: '观察',
    });
    return '已交单';
  };
  const run = await runConsolidation(guard, paths, policy, llm, NOW);
  assert.equal(run.ran, true);
  assert.equal(run.applied, 1);
  const left = inboxDrain(guard, inboxFile());
  assert.equal(left.length, 1);
  assert.equal(left[0]!.ref, 'logs/heartbeat.jsonl#k2');
});

test('consolidation single-flight: second concurrent call is refused', async () => {
  inboxAppend(guard, inboxFile(), { kind: 'chat', at: 'x', ref: 'sf1', note: '观察' });
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  const slowLlm = async (): Promise<string> => {
    await gate;
    const w = personWrite();
    await w.execute({ op: 'NOOP', why: '慢慢想，这轮没变化' });
    return 'ok';
  };
  const first = runConsolidation(guard, paths, policy, slowLlm, NOW);
  const second = await runConsolidation(guard, paths, policy, async () => '[]', NOW);
  assert.equal(second.ran, false);
  assert.match(second.reason, /single-flight/);
  release();
  const firstResult = await first;
  assert.equal(firstResult.ran, true);
});

test('digest: low-activity stable entries are flagged 久未验证; budget respected', async () => {
  const { applyOpsToDoc, loadProfile, runDeterministicAging } = await import('../src/profile/store.js');
  const { profileFilePath, persistWithJournal } = await import('../src/profile/store.js');
  const { emptyProfile } = await import('../src/profile/types.js');
  const { loadProfileSchema } = await import('../src/profile/schema.js');
  const schema = loadProfileSchema(workspace()).schema!;
  const doc = emptyProfile();
  const { applyOpsToDoc: apply } = { applyOpsToDoc };
  apply(guard, paths.dataDir, doc, [
    { op: 'ADD', partition: 'comm', topic: 'expression', subTopic: 'style', content: '说话要短', confidence: 0.6, why: 'x', evidence: [{ kind: 'chat', at: '2026-01-01T00:00:00.000Z', ref: 'logs/heartbeat.jsonl#test' }] },
  ], schema, policy, Date.parse('2026-01-01T00:00:00.000Z'));
  const aged = runDeterministicAging(doc, policy, NOW); // ~250d later -> low-activity
  assert.equal(aged.lowActivityMarked, 1);
  persistWithJournal(guard, paths.dataDir, doc, { runId: 'dg', applied: [], rejected: [] });
  const saved = loadProfile(guard, profileFilePath(paths.dataDir));
  void saved;
  const digest = buildDigest(guard, paths, policy, { windowClass: 'idle' });
  assert.match(digest.tact, /久未验证/);
  assert.match(digest.tact, /窗口类别: idle/);
  assert.equal(digest.withinBudget, true);
  void inboxFile;
});

test('digest (v2.0 item 6): per-section caps stay inside the budget and drop whole entries, not slices', async () => {
  const { applyOpsToDoc, persistWithJournal } = await import('../src/profile/store.js');
  type ProfileOp = import('../src/profile/types.js').ProfileOp;
  const { emptyProfile } = await import('../src/profile/types.js');
  const { loadProfileSchema } = await import('../src/profile/schema.js');
  const schema = loadProfileSchema(workspace()).schema!;
  const doc = emptyProfile();
  const ops: ProfileOp[] = [
    { op: 'ADD', partition: 'comm', topic: 'expression', subTopic: 'style', content: '说话要短', confidence: 0.6, why: 'x', evidence: [{ kind: 'chat', at: '2026-01-01T00:00:00.000Z', ref: 'logs/heartbeat.jsonl#test' }] },
    { op: 'ADD', partition: 'interest', topic: 'games', subTopic: 'preference', content: '巨'.repeat(8000), confidence: 0.9, why: 'x', evidence: [{ kind: 'chat', at: '2026-01-01T00:00:00.000Z', ref: 'logs/heartbeat.jsonl#test' }] },
    ...Array.from({ length: 15 }, (_, i): ProfileOp => ({
      op: 'ADD', partition: 'interest', topic: 'games', subTopic: 'current',
      content: `条目${i}：` + 'x'.repeat(580), confidence: 0.5, why: 'x',
      evidence: [{ kind: 'chat', at: '2026-01-01T00:00:00.000Z', ref: 'logs/heartbeat.jsonl#test' }],
    })),
  ];
  applyOpsToDoc(guard, paths.dataDir, doc, ops, schema, policy, Date.parse('2026-01-01T00:00:00.000Z'));
  persistWithJournal(guard, paths.dataDir, doc, { runId: 'dg2', applied: [], rejected: [] });
  const digest = buildDigest(guard, paths, policy, {});
  assert.equal(digest.budgetChars, 6000);
  assert.ok(digest.totalChars <= digest.budgetChars, `total ${digest.totalChars} over budget`);
  assert.equal(digest.withinBudget, true);
  assert.ok(digest.omitted.topic > 0, 'the topic entries cannot all fit');
  // the 3000-char entry is skipped whole — never sliced mid-content
  assert.ok(!digest.topic.includes('巨'.repeat(500)), 'oversized entry must be skipped, not truncated');
  assert.match(digest.topic, /条目0/);
});

test('digest: an over-long ledger row cannot push it past the budget (低优先级 review)', async () => {
  const { appendEntry, ledgerFilePath } = await import('../src/ledger/ledger.js');
  const file = ledgerFilePath(paths.dataDir);
  // pendingOlderThan inside buildDigest reads the wall clock, so "older than 3
  // days" has to be true of the real clock, not of the frozen NOW fixture.
  const old = Date.now() - 10 * 86_400_000;
  appendEntry(guard, file, '甲'.repeat(5000), old);
  appendEntry(guard, file, '乙'.repeat(5000), old + 1000);

  const digest = buildDigest(guard, paths, policy, {});
  assert.ok(digest.topic.includes('[账本待跟进]'), 'ledger follow-ups stay reserved space');
  assert.ok(digest.totalChars <= digest.budgetChars, `total ${digest.totalChars} over budget`);
  assert.equal(digest.withinBudget, true);
  // each row is clamped and the block has a ceiling of its own
  assert.ok(!digest.topic.includes('甲'.repeat(200)), 'an oversized ledger row must be clamped');
});

test('rhythm: presence samples aggregate into a decaying histogram', () => {
  const env = (presence: string): EnvSnapshot => ({
    takenAt: new Date(NOW).toISOString(), idleSeconds: 0, presence: presence as never,
    windowClass: 'unknown', daypart: '正午', weekday: '周日', isWeekend: true, festival: null,
  });
  for (let i = 0; i < 5; i++) recordPresence(paths, env('active'), NOW + i * 1000);
  recordPresence(paths, env('away'), NOW + 6000);
  const summary = summarizeRhythm(paths);
  assert.equal(summary.daysSampled, 1);
  assert.ok(summary.peakHours.length > 0);
  const localHour = new Date(NOW).getHours();
  assert.ok(summary.peakHours[0]!.includes(`${localHour}时`));
});

test('burn: plan previews without writing; execute shreds runtime data but preserves settings', () => {
  fs.writeFileSync(path.join(paths.dataDir, 'ledger.md'), '# 账本\n', 'utf8');
  fs.writeFileSync(path.join(paths.dataDir, 'profile.json'), '{}', 'utf8');
  fs.writeFileSync(path.join(paths.settingsDir, 'policy.json'), '{}', 'utf8');
  const plan = planBurn(guard, paths, false);
  assert.equal(plan.some((p) => p.target.file === 'ledger.md' && p.exists), true);
  const result = executeBurn(guard, paths, {});
  assert.ok(result.burned.includes('ledger.md'));
  assert.equal(fs.existsSync(path.join(paths.dataDir, 'ledger.md')), false);
  assert.equal(fs.existsSync(path.join(paths.settingsDir, 'policy.json')), true); // settings preserved
  // BURN_EVENT is the only trace, in the recreated journal
  const journal = fs.readFileSync(path.join(paths.dataDir, 'profile_journal.jsonl'), 'utf8');
  assert.match(journal, /BURN_EVENT/);
  // --all removes settings too
  const all = executeBurn(guard, paths, { all: true });
  assert.ok(all.burned.includes('settings'));
  assert.equal(fs.existsSync(paths.settingsDir), false);
});

// ── M3: chat seeds from consolidation (2026-09-18 spec ⑧; v2.4.0 tool form) ──
// v2.4.0 note: a seeds-only round is NOT a delivered round — the model must
// still write profile ops or a NOOP, otherwise the run fails (§三 不收 JSON 的
// 连带). Every test below therefore carries a NOOP verdict alongside seeds.

test('spec ⑧: CHAT_SEED tool calls land in the pool (category=chat)', async () => {
  inboxAppend(guard, inboxFile(), {
    kind: 'chat', at: new Date(NOW).toISOString(), ref: 'cs1',
    note: '他说想去看新上映的那部科幻片',
  });
  const llm = async (): Promise<string> => {
    const w = personWrite();
    await w.execute({ op: 'CHAT_SEED', text: '他想看新上映的科幻片', topicHint: '科幻片' });
    await w.execute({ op: 'CHAT_SEED', text: '另一个话题' });
    await w.execute({ op: 'NOOP', why: '无画像变化' });
    return '已交单';
  };
  const run = await runConsolidation(guard, paths, policy, llm, NOW);
  assert.equal(run.ran, true);
  assert.equal(run.applied, 0); // seeds are not profile writes; only the NOOP delivered
  assert.equal(inboxCount(guard, inboxFile()), 0);
  const { loadPool, seedsFilePath } = await import('../src/seeds/pool.js');
  const db = loadPool(guard, seedsFilePath(paths.dataDir));
  const chatSeeds = db.seeds.filter((s) => s.category === 'chat' && s.status === 'active');
  assert.equal(chatSeeds.length, 2);
  assert.ok(chatSeeds.some((s) => s.text === '他想看新上映的科幻片' && s.topic === '科幻片'));
});

test('spec ⑧: blank CHAT_SEED refused; per-run cap 3 enforced across the run', async () => {
  for (let i = 0; i < 5; i++) {
    inboxAppend(guard, inboxFile(), { kind: 'chat', at: 'x', ref: `csx${i}`, note: `观察${i}` });
  }
  const llm = async (): Promise<string> => {
    const w = personWrite();
    const blank = (await w.execute({ op: 'CHAT_SEED', text: '   ' })) as WriteResult;
    assert.equal(blank.ok, false, 'blank text must be refused');
    for (const text of ['种子一', '种子二', '种子三', '种子四']) {
      // no topicHint: each seed keeps its own topic (same-topic merge would
      // collapse them and hide the cap semantics)
      await w.execute({ op: 'CHAT_SEED', text });
    }
    await w.execute({ op: 'NOOP', why: '无画像变化' });
    return '已交单';
  };
  const run = await runConsolidation(guard, paths, policy, llm, NOW);
  assert.equal(run.ran, true);
  const { loadPool, seedsFilePath } = await import('../src/seeds/pool.js');
  const db = loadPool(guard, seedsFilePath(paths.dataDir));
  const texts = db.seeds.filter((s) => s.category === 'chat').map((s) => s.text).sort();
  assert.deepEqual(texts, ['种子一', '种子三', '种子二']);
});

test('spec ⑧: same-topic chat seed merges into the existing row (addSeed semantics)', async () => {
  const { addSeed, loadPool, seedsFilePath } = await import('../src/seeds/pool.js');
  addSeed(guard, seedsFilePath(paths.dataDir), policy, { text: '旧的一句', topic: '科幻片', source: 'chat' }, NOW - 1000);
  for (let i = 0; i < policy.profile.consolidation.inboxBacklog; i++) {
    inboxAppend(guard, inboxFile(), { kind: 'chat', at: 'x', ref: `csm${i}`, note: `观察${i}` });
  }
  const llm = async (): Promise<string> => {
    const w = personWrite();
    await w.execute({ op: 'CHAT_SEED', text: '新的一句更准', topicHint: '科幻片' });
    await w.execute({ op: 'NOOP', why: '无画像变化' });
    return '已交单';
  };
  const run = await runConsolidation(guard, paths, policy, llm, NOW);
  assert.equal(run.ran, true);
  const db = loadPool(guard, seedsFilePath(paths.dataDir));
  const rows = db.seeds.filter((s) => s.category === 'chat' && s.status === 'active');
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.text, '新的一句更准');
});

test('v2.4.0: the whole tool pipeline never leaks profile content into the audit log', async () => {
  inboxAppend(guard, inboxFile(), {
    kind: 'chat', at: new Date(NOW).toISOString(), ref: 'logs/heartbeat.jsonl#pc1',
    note: '他连玩三天杀戮尖塔2',
  });
  const llm = async (): Promise<string> => {
    const w = personWrite();
    await w.execute({
      op: 'ADD', partition: 'interest', topic: 'games', subTopic: 'current',
      content: '在玩《杀戮尖塔2》', temporal: 'volatile', evidenceRefs: ['o1'], why: '观察',
    });
    return '已交单';
  };
  const run = await runConsolidation(guard, paths, policy, llm, NOW);
  assert.equal(run.ran, true);
  const auditPath = path.join(paths.dataDir, 'logs', 'heartbeat.jsonl');
  const raw = fs.readFileSync(auditPath, 'utf8');
  assert.ok(!raw.includes('杀戮尖塔'), 'heartbeat.jsonl must never carry profile content (requirement 12)');
});
