import { sandboxDir } from './_sandbox.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initWorkspace, resetWorkspaceForTest, workspace } from '../src/core/paths.js';
import { createPathGuard } from '../src/core/path-guard.js';
import { loadPolicy } from '../src/config/load.js';
import type { Policy } from '../src/config/schema.js';
import { loadProfileSchema, type ProfileSchema } from '../src/profile/schema.js';
import {
  applyOpsToDoc,
  loadProfile,
  persistWithJournal,
  rebuildProfile,
  runDeterministicAging,
  verifyProfile,
  journalFilePath,
  profileFilePath,
  wipeProfile,
} from '../src/profile/store.js';
import { emptyProfile, type ProfileOp } from '../src/profile/types.js';
import { loadProjectsState, PROJECTS_STATE_FILE } from '../src/profile/projects.js';
import { appendAuditLine, readAuditLines } from '../src/core/audit-log.js';

const NOW = Date.parse('2026-09-06T12:00:00.000Z');
const DAY = 86_400_000;

let sandbox = '';
let guard: ReturnType<typeof createPathGuard>;
let policy: Policy;
let schema: ProfileSchema;

const ev = (kind: 'chat' | 'screen' | 'browse' = 'chat', atMs = NOW) => ({
  kind, at: new Date(atMs).toISOString(), ref: `logs/heartbeat.jsonl#${kind}-test`,
});

beforeEach(() => {
  sandbox = sandboxDir('hb-profile-');
  process.env.HEARTBEAT_DATA_DIR = path.join(sandbox, 'data');
  resetWorkspaceForTest();
  initWorkspace();
  guard = createPathGuard(workspace().dataDir);
  policy = loadPolicy(guard, workspace().configDir, workspace().settingsDir);
  schema = loadProfileSchema(workspace()).schema!;
  // the ref existence check needs the referenced file to exist
  appendAuditLine(path.join(workspace().dataDir, 'logs', 'heartbeat.jsonl'), { event: 'test' });
});

after(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
  delete process.env.HEARTBEAT_DATA_DIR;
  resetWorkspaceForTest();
});

const addOp = (over: Partial<Extract<ProfileOp, { op: 'ADD' }>> = {}): ProfileOp => ({
  op: 'ADD',
  partition: 'interest',
  topic: 'games',
  subTopic: 'preference',
  content: '喜欢肉鸽卡牌',
  confidence: 0.6,
  why: '多次观察到',
  evidence: [ev('chat')],
  ...over,
});

test('ADD happy path: within schema, evidence resolves, confidence capped by kind', () => {
  const doc = emptyProfile();
  const r = applyOpsToDoc(guard, workspace().dataDir, doc, [addOp()], schema, policy, NOW);
  assert.equal(r.applied.length, 1);
  const entry = doc.partitions.interest!.entries[0]!;
  assert.equal(entry.temporal, 'stable'); // preference sub_topic: stable only
  assert.equal(entry.confidence, 0.6);
  assert.match(entry.id, /^p/);
});

test('ADD rejected: unlisted topic/sub_topic (charter boundary)', () => {
  const doc = emptyProfile();
  const r = applyOpsToDoc(guard, workspace().dataDir, doc, [
    addOp({ topic: 'crypto' }),
    addOp({ subTopic: 'unknown_sub' }),
  ], schema, policy, NOW);
  assert.equal(r.applied.length, 0);
  assert.equal(r.rejected.length, 2);
});

test('ADD rejected: no evidence or dangling ref (axiom 1)', () => {
  const doc = emptyProfile();
  const r1 = applyOpsToDoc(guard, workspace().dataDir, doc, [addOp({ evidence: [] })], schema, policy, NOW);
  assert.match(r1.rejected[0]!.reason, /evidence/);
  const r2 = applyOpsToDoc(guard, workspace().dataDir, doc, [
    addOp({ evidence: [{ kind: 'chat', at: new Date(NOW).toISOString(), ref: 'logs/no-such-file.jsonl#x' }] }),
  ], schema, policy, NOW);
  assert.match(r2.rejected[0]!.reason, /does not resolve/);
});

test('ADD confidence capped: screen source cannot exceed 0.4', () => {
  const doc = emptyProfile();
  const r = applyOpsToDoc(guard, workspace().dataDir, doc, [
    addOp({ confidence: 0.9, evidence: [ev('screen')] }),
  ], schema, policy, NOW);
  assert.equal(doc.partitions.interest!.entries[0]!.confidence, 0.4);
  void r;
});

test('ADD to psy is gated by policy.profile.psyEnabled', () => {
  const doc = emptyProfile();
  const r = applyOpsToDoc(guard, workspace().dataDir, doc, [
    addOp({ partition: 'psy', topic: 'baseline', subTopic: 'stress' }),
  ], schema, policy, NOW);
  assert.match(r.rejected[0]!.reason, /psy/);
});

test('UPDATE confidence upgrade needs a second confirming observation', () => {
  const doc = emptyProfile();
  applyOpsToDoc(guard, workspace().dataDir, doc, [addOp()], schema, policy, NOW);
  const id = doc.partitions.interest!.entries[0]!.id;
  const r1 = applyOpsToDoc(guard, workspace().dataDir, doc, [
    { op: 'UPDATE', id, changes: { confidence: 0.8 }, why: '想升级' },
  ], schema, policy, NOW + 1);
  assert.match(r1.rejected[0]!.reason, /second confirming/);
  const r2 = applyOpsToDoc(guard, workspace().dataDir, doc, [
    { op: 'UPDATE', id, changes: { confidence: 0.6 }, why: '维持' },
  ], schema, policy, NOW + 1);
  assert.equal(r2.applied.length, 1);
});

test('INVALIDATE ownership: volatile is code-owned; stable needs newer contradicting evidence', () => {
  const doc = emptyProfile();
  applyOpsToDoc(guard, workspace().dataDir, doc, [
    addOp({ subTopic: 'current', temporal: 'volatile' }),
    addOp(),
  ], schema, policy, NOW);
  const volatileId = doc.partitions.interest!.entries[0]!.id;
  const stableId = doc.partitions.interest!.entries[1]!.id;
  const r1 = applyOpsToDoc(guard, workspace().dataDir, doc, [
    { op: 'INVALIDATE', id: volatileId, why: '过期了吧' },
  ], schema, policy, NOW + 1);
  assert.match(r1.rejected[0]!.reason, /code-owned/);
  const r2 = applyOpsToDoc(guard, workspace().dataDir, doc, [
    { op: 'INVALIDATE', id: stableId, why: '不玩了' },
  ], schema, policy, NOW + 1);
  assert.match(r2.rejected[0]!.reason, /newer contradicting/);
  const r3 = applyOpsToDoc(guard, workspace().dataDir, doc, [
    { op: 'INVALIDATE', id: stableId, why: '他明确说不喜欢了', evidence: [ev('chat', NOW + 2 * DAY)] },
  ], schema, policy, NOW + 2 * DAY);
  assert.equal(r3.applied.length, 1);
  assert.ok(doc.partitions.interest!.entries[1]!.validTo);
});

test('deterministic aging: volatile expires at 14d, stable marked low-activity at 180d', () => {
  const doc = emptyProfile();
  applyOpsToDoc(guard, workspace().dataDir, doc, [
    addOp({ subTopic: 'current', temporal: 'volatile' }),
    addOp(),
  ], schema, policy, NOW);
  const aged = runDeterministicAging(doc, policy, NOW + 15 * DAY);
  assert.equal(aged.volatileExpired, 1);
  assert.equal(aged.lowActivityMarked, 0);
  const aged2 = runDeterministicAging(doc, policy, NOW + 181 * DAY);
  assert.equal(aged2.lowActivityMarked, 1);
  assert.equal(doc.partitions.interest!.entries[1]!.lowActivity, true);
  // stable was NOT time-killed even after 181 days
  assert.equal(doc.partitions.interest!.entries[1]!.validTo, null);
});

test('partition cap rejects ADD when full', () => {
  const tiny: Policy = { ...policy, profile: { ...policy.profile, partitionCap: 1 } };
  const doc = emptyProfile();
  const r1 = applyOpsToDoc(guard, workspace().dataDir, doc, [addOp()], schema, tiny, NOW);
  assert.equal(r1.applied.length, 1);
  const r2 = applyOpsToDoc(guard, workspace().dataDir, doc, [
    addOp({ topic: 'anime_manga', content: '另一条' }),
  ], schema, tiny, NOW + 1);
  assert.match(r2.rejected[0]!.reason, /at cap/);
});

test('journal + verify: consistent after apply+persist; detect tampering', () => {
  const doc = emptyProfile();
  const r = applyOpsToDoc(guard, workspace().dataDir, doc, [addOp()], schema, policy, NOW);
  persistWithJournal(guard, workspace().dataDir, doc, { runId: 't1', applied: r.applied, rejected: r.rejected });
  const v1 = verifyProfile(guard, workspace().dataDir);
  assert.equal(v1.ok, true);
  // tamper with the materialized view
  const disk = loadProfile(guard, profileFilePath(workspace().dataDir));
  disk.partitions.interest!.entries[0]!.content = '被篡改的内容';
  fs.writeFileSync(profileFilePath(workspace().dataDir), JSON.stringify(disk), 'utf8');
  const v2 = verifyProfile(guard, workspace().dataDir);
  assert.equal(v2.ok, false);
  assert.ok(v2.firstDivergence);
});

test('rebuild: journal is authoritative; --check diffs without writing', () => {
  const doc = emptyProfile();
  const r = applyOpsToDoc(guard, workspace().dataDir, doc, [addOp()], schema, policy, NOW);
  persistWithJournal(guard, workspace().dataDir, doc, { runId: 't2', applied: r.applied, rejected: r.rejected });
  // tamper
  const disk = loadProfile(guard, profileFilePath(workspace().dataDir));
  disk.partitions.interest!.entries = [];
  fs.writeFileSync(profileFilePath(workspace().dataDir), JSON.stringify(disk), 'utf8');
  const check = rebuildProfile(guard, workspace().dataDir, { check: true });
  assert.equal(check.ok, false);
  assert.equal(check.wrote, false);
  const real = rebuildProfile(guard, workspace().dataDir, {});
  assert.equal(real.ok, true);
  assert.equal(real.wrote, true);
  const restored = loadProfile(guard, profileFilePath(workspace().dataDir));
  assert.equal(restored.partitions.interest!.entries[0]!.content, '喜欢肉鸽卡牌');
  // the rebuilt view carries the journal-assigned id (UPDATE/INVALIDATE stay resolvable)
  assert.match(restored.partitions.interest!.entries[0]!.id, /^p/);
  void journalFilePath;
});

test('rebuild tolerates a torn journal tail and reports it explicitly', () => {
  const doc = emptyProfile();
  const r = applyOpsToDoc(guard, workspace().dataDir, doc, [addOp()], schema, policy, NOW);
  persistWithJournal(guard, workspace().dataDir, doc, { runId: 't3', applied: r.applied, rejected: r.rejected });
  const journalPath = journalFilePath(workspace().dataDir);
  fs.writeFileSync(journalPath, fs.readFileSync(journalPath, 'utf8') + '{"ts":"2026-09-06T12:0', 'utf8');
  const report = rebuildProfile(guard, workspace().dataDir, {});
  assert.equal(report.ok, true);
  assert.equal(report.truncatedTail > 0, true);
  assert.ok(fs.readFileSync(path.join(workspace().dataDir, 'logs', 'rebuild-report.txt'), 'utf8').includes('truncated'));
});

test('H-17: a broken user schema falls back to the factory copy instead of throwing', () => {
  const userPath = path.join(workspace().settingsDir, 'profile-schema.json');
  fs.mkdirSync(path.dirname(userPath), { recursive: true });
  fs.writeFileSync(userPath, '{ "partitions": ', 'utf8');
  const loaded = loadProfileSchema(workspace());
  assert.equal(loaded.source, 'factory');
  assert.ok(loaded.schema);
  assert.match(loaded.fallbackReason!, /user profile-schema\.json unusable/);
});

test('H-17: an unusable factory schema yields no schema and still records ADDs', (t) => {
  // configDir points at the REPO's config/, not a sandbox copy — whatever this
  // test writes here outlives the test and would break every later run.
  const factoryPath = path.join(workspace().configDir, 'profile-schema.json');
  const backup = fs.readFileSync(factoryPath, 'utf8');
  t.after(() => { fs.writeFileSync(factoryPath, backup, 'utf8'); });
  fs.writeFileSync(factoryPath, 'not json', 'utf8');
  const loaded = loadProfileSchema(workspace());
  assert.equal(loaded.source, 'none');
  assert.equal(loaded.schema, undefined);
  // with no whitelist left, the partition set is the only boundary — ADDs land
  const doc = emptyProfile();
  const r = applyOpsToDoc(guard, workspace().dataDir, doc, [addOp()], undefined, policy, NOW);
  assert.equal(r.applied.length, 1);
  assert.equal(doc.partitions.interest!.entries.length, 1);
});
test('HB-21 v2.4.0: wipe also removes the dated snapshot archives and pre-restore backups', () => {
  const dataDir = workspace().dataDir;
  // the two v2.4.0 patterns: dated snapshot archives (restore basepoints) and
  // the pre-restore backups restoreAt writes (plain + `-N` suffix variant)
  fs.writeFileSync(path.join(dataDir, 'profile_snapshot.1795939006099.json'), '{"version":1}', 'utf8');
  fs.writeFileSync(path.join(dataDir, 'profile.json.before-restore-20261129080028'), 'x', 'utf8');
  fs.writeFileSync(path.join(dataDir, 'profile.json.before-restore-20261129080028-1'), 'x', 'utf8');
  // control group: names that look profile-ish but must survive a wipe —
  // settings, weekly reports, audit logs, seeds, and a bare profile.txt
  fs.mkdirSync(path.join(dataDir, 'settings'), { recursive: true });
  const keepSettings = path.join(dataDir, 'settings', 'policy.json');
  fs.writeFileSync(keepSettings, '{}', 'utf8');
  fs.mkdirSync(path.join(dataDir, 'weekly'), { recursive: true });
  const keepWeekly = path.join(dataDir, 'weekly', 'report.md');
  fs.writeFileSync(keepWeekly, '# w', 'utf8');
  const keepLogs = path.join(dataDir, 'logs', 'heartbeat.jsonl'); // created by beforeEach
  const keepSeeds = path.join(dataDir, 'seeds.jsonl');
  fs.writeFileSync(keepSeeds, '', 'utf8');
  const keepBare = path.join(dataDir, 'profile.txt');
  fs.writeFileSync(keepBare, 'not a profile doc', 'utf8');

  const removed = wipeProfile(guard, dataDir);
  // each new pattern has at least one file ONLY it matches, so deleting that
  // single regex turns its assertion red:
  //   - drop /^profile_snapshot\.\d+\.json$/     → the snapshot archive survives
  //   - drop /^profile\.json\.before-restore-\d{14}(-\d+)?$/ → both backups survive
  //     (the plain one pins the 14-digit run, the `-1` one pins the `(-\d+)?` branch)
  assert.ok(removed.includes('profile_snapshot.1795939006099.json'));
  assert.ok(removed.includes('profile.json.before-restore-20261129080028'));
  assert.ok(removed.includes('profile.json.before-restore-20261129080028-1'));
  assert.equal(fs.existsSync(path.join(dataDir, 'profile_snapshot.1795939006099.json')), false);
  assert.equal(fs.existsSync(path.join(dataDir, 'profile.json.before-restore-20261129080028')), false);
  assert.equal(fs.existsSync(path.join(dataDir, 'profile.json.before-restore-20261129080028-1')), false);
  // the control group must not be mis-deleted
  assert.equal(fs.existsSync(keepSettings), true, 'settings must survive a wipe');
  assert.equal(fs.existsSync(keepWeekly), true, 'weekly reports must survive a wipe');
  assert.equal(fs.existsSync(keepLogs), true, 'audit logs must survive a wipe');
  assert.equal(fs.existsSync(keepSeeds), true, 'seeds must survive a wipe');
  assert.equal(fs.existsSync(keepBare), true, 'a bare profile.txt is not profile data');
});

test('HB-21: wipe removes everything the profile can be rebuilt from', () => {
  const dataDir = workspace().dataDir;
  // a real profile, written through the real pipeline
  const doc = emptyProfile();
  const r = applyOpsToDoc(guard, dataDir, doc, [addOp()], schema, policy, NOW);
  assert.equal(r.applied.length, 1);
  persistWithJournal(guard, dataDir, doc, { runId: 'w1', applied: r.applied, rejected: r.rejected, entries: r.entries });

  fs.writeFileSync(path.join(dataDir, 'profile_inbox.jsonl'), '', 'utf8');
  // the journal is the authority and replay reads the snapshot + archive shards
  // FIRST — leaving them behind meant the next rebuild regrew the whole profile
  fs.writeFileSync(path.join(dataDir, 'profile_snapshot.json'), '{"version":1,"baselineTs":"2026-09-01T00:00:00.000Z","recordsFolded":0,"doc":{"version":1,"partitions":{}}}', 'utf8');
  fs.writeFileSync(path.join(dataDir, 'profile_journal.archive-20261001T000000.jsonl'), '' , 'utf8');
  // migration copies (HB-07) hold the same memory, top level and nested
  fs.writeFileSync(path.join(dataDir, 'ledger.md.bak-migrate-20261017000000'), 'x', 'utf8');
  const nested = path.join(dataDir, 'weekly', 'profile.json.bak-migrate-20261017000000');
  fs.mkdirSync(path.dirname(nested), { recursive: true });
  fs.writeFileSync(nested, 'x', 'utf8');
  // settings are not profile data: wipe must not touch them
  const keep = path.join(workspace().settingsDir, 'keep.json');
  fs.mkdirSync(workspace().settingsDir, { recursive: true });
  fs.writeFileSync(keep, '{}', 'utf8');

  const removed = wipeProfile(guard, dataDir);
  assert.equal(fs.existsSync(profileFilePath(dataDir)), false);
  assert.equal(fs.existsSync(journalFilePath(dataDir)), false);
  assert.ok(removed.includes('profile.json'));
  assert.ok(removed.includes('profile_inbox.jsonl'));
  assert.ok(removed.includes('profile_journal.jsonl'));
  assert.ok(removed.includes('profile_snapshot.json'));
  assert.ok(removed.includes('profile_journal.archive-20261001T000000.jsonl'));
  assert.ok(removed.includes('ledger.md.bak-migrate-20261017000000'));
  assert.ok(removed.includes('weekly/profile.json.bak-migrate-20261017000000'));
  assert.equal(fs.existsSync(keep), true);

  // the point of the fix: a wipe followed by the ordinary repair path stays gone
  rebuildProfile(guard, dataDir, {});
  assert.equal(loadProfile(guard, profileFilePath(dataDir)).partitions.interest!.entries.length, 0);
});

// ── batch4 s2: journal-first ordering + projection failure tolerance ───────

/** Make the projection path unusable on every platform: a directory cannot be
 *  replaced by the atomic rename saveJson publishes with. Not a module mock —
 *  the real write path runs and fails on its own. */
const breakProjection = (dataDir: string): void => {
  fs.mkdirSync(profileFilePath(dataDir), { recursive: true });
};

const journalLines = (dataDir: string): string[] => {
  const file = journalFilePath(dataDir);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim() !== '');
};

test('batch4-s2: projection write failure still lands the journal and does not throw', () => {
  const dataDir = workspace().dataDir;
  const doc = emptyProfile();
  const r = applyOpsToDoc(guard, dataDir, doc, [addOp()], schema, policy, NOW);
  breakProjection(dataDir);
  assert.equal(fs.statSync(profileFilePath(dataDir)).isDirectory(), true);
  const seen: unknown[] = [];
  const outcome = persistWithJournal(guard, dataDir, doc,
    { runId: 'proj-fail', applied: r.applied, rejected: r.rejected, entries: r.entries },
    { onProjectionError: (e) => { seen.push(e); } });
  assert.equal(outcome.journalAppended, true);
  assert.equal(outcome.projectionWritten, false);
  assert.equal(seen.length, 1, 'the projection-failure sink must fire exactly once');
  const lines = journalLines(dataDir);
  assert.equal(lines.length, 1, 'exactly one journal line, and it survived a dead projection');
  const rec = JSON.parse(lines[0]!) as { v?: number; entries?: unknown[]; runId?: string };
  assert.equal(rec.runId, 'proj-fail');
  assert.equal(rec.v, 2);
  assert.equal(Array.isArray(rec.entries), true);
  assert.equal(rec.entries!.length, 1);
});

test('batch4-s2: the journal line is on disk even though the projection never got written', async () => {
  // ordering judgement: with saveJson FIRST an unreachable projection throws
  // before the append, so the journal stays empty and this assertion goes red.
  const dataDir = workspace().dataDir;
  const doc = emptyProfile();
  const r = applyOpsToDoc(guard, dataDir, doc, [addOp()], schema, policy, NOW);
  breakProjection(dataDir);
  persistWithJournal(guard, dataDir, doc,
    { runId: 'order-first', applied: r.applied, rejected: r.rejected, entries: r.entries },
    { onProjectionError: () => { /* swallowed on purpose */ } });
  const lines = journalLines(dataDir);
  assert.equal(lines.length, 1);
  const rec = JSON.parse(lines[0]!) as { runId?: string };
  assert.equal(rec.runId, 'order-first');
  // and replay from that journal alone still rebuilds the entry the view lost
  const { replayJournal } = await import('../src/profile/store.js');
  const replayed = replayJournal(guard, dataDir);
  assert.equal(replayed.doc.partitions.interest!.entries.length, 1);
});

test('batch4-s2: projection failure audits stable metadata only, never entry text', () => {
  const dataDir = workspace().dataDir;
  const marker = 'S2-PROJECTION-SECRET-MARKER-7f3c';
  const doc = emptyProfile();
  const r = applyOpsToDoc(guard, dataDir, doc, [addOp({ content: marker })], schema, policy, NOW);
  assert.equal(r.applied.length, 1);
  breakProjection(dataDir);
  persistWithJournal(guard, dataDir, doc,
    { runId: 'audit-run', applied: r.applied, rejected: r.rejected, entries: r.entries });
  const auditFile = path.join(dataDir, 'logs', 'heartbeat.jsonl');
  const lines = fs.readFileSync(auditFile, 'utf8').split('\n').filter((l) => l.trim() !== '');
  const hits = lines.map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((e) => e.event === 'profile_projection_write_failed');
  assert.equal(hits.length, 1, 'a projection failure must leave exactly one audit line');
  const entry = hits[0]!;
  assert.equal(entry.runId, 'audit-run');
  assert.equal(entry.journalAppended, true);
  assert.equal(typeof entry.error, 'string');
  assert.deepEqual(Object.keys(entry).sort(), ['error', 'event', 'journalAppended', 'runId', 'ts']);
  // no entry body and no chat text may leak into the audit trail
  assert.equal(JSON.stringify(entry).includes(marker), false);
  assert.equal(fs.readFileSync(auditFile, 'utf8').includes(marker), false);
});

test('batch4-s2: a journal append failure still throws and leaves the projection unwritten', () => {
  const dataDir = workspace().dataDir;
  const doc = emptyProfile();
  const r = applyOpsToDoc(guard, dataDir, doc, [addOp()], schema, policy, NOW);
  // the journal path is a directory: both the append and its mkdir-retry fail
  fs.mkdirSync(journalFilePath(dataDir), { recursive: true });
  assert.throws(() => persistWithJournal(guard, dataDir, doc,
    { runId: 'journal-fail', applied: r.applied, rejected: r.rejected, entries: r.entries }));
  assert.equal(fs.existsSync(profileFilePath(dataDir)), false,
    'an unreachable journal must not leave a projection behind');
});

// ── 批次4 · w1：persistWithJournal 承载项目事件并写 projects 投影 ──────────
//
// 三态返回（journalAppended / projectionWritten / projectsProjectionWritten）与
// 「无项目事件就一个字节都不碰 projects-state.json」是 w2 水位比对的前提。

const projectsPath = (dataDir: string): string => path.join(dataDir, PROJECTS_STATE_FILE);

const touchEvent = (id: string, atMs = NOW) => ({
  type: 'touch' as const,
  id,
  touches: [{ source: 'chat' as const, at: new Date(atMs).toISOString(), ref: 'logs/heartbeat.jsonl#touch' }],
});

test('batch4-w1: a record carrying projects writes the encrypted projection and returns all three flags', () => {
  const dataDir = workspace().dataDir;
  const doc = emptyProfile();
  const r = applyOpsToDoc(guard, dataDir, doc, [addOp()], schema, policy, NOW);
  const outcome = persistWithJournal(guard, dataDir, doc,
    { runId: 'proj-ok', applied: r.applied, rejected: r.rejected, entries: r.entries, projects: [touchEvent('pTouch')] });
  assert.equal(outcome.journalAppended, true);
  assert.equal(outcome.projectionWritten, true);
  assert.equal(outcome.projectsProjectionWritten, true);

  assert.equal(fs.existsSync(projectsPath(dataDir)), true, 'projects-state.json 必须落盘');
  const loaded = loadProjectsState(guard, dataDir);
  assert.equal(loaded.ok, true);
  assert.equal(loaded.state.seq, 1, '一条带项目事件的记录 → seq 1');
  assert.equal(loaded.state.projects[0]?.id, 'pTouch');
  assert.deepEqual(loaded.state.projects[0]?.lastBySource, { chat: new Date(NOW).toISOString() });
});

test('batch4-w1: verify/rebuild stay happy with a projects-carrying journal line (read path untouched)', () => {
  const dataDir = workspace().dataDir;
  const doc = emptyProfile();
  const r = applyOpsToDoc(guard, dataDir, doc, [addOp()], schema, policy, NOW);
  persistWithJournal(guard, dataDir, doc,
    { runId: 'proj-verify', applied: r.applied, rejected: r.rejected, entries: r.entries, projects: [touchEvent('pVerify')] });
  // w2 才接 replay；本单只要求「多出来的 projects 键不让既有读路径翻车」。
  assert.equal(verifyProfile(guard, dataDir).ok, true);
  assert.equal(rebuildProfile(guard, dataDir, {}).ok, true);
  assert.equal(loadProfile(guard, profileFilePath(dataDir)).partitions.interest!.entries.length, 1);
});

test('batch4-w1: a record WITHOUT projects never touches projects-state.json (not even seq)', () => {
  const dataDir = workspace().dataDir;
  // 先落一条带事件的，把 seq 推到 1 并留下文件字节
  const first = emptyProfile();
  const r1 = applyOpsToDoc(guard, dataDir, first, [addOp()], schema, policy, NOW);
  persistWithJournal(guard, dataDir, first,
    { runId: 'proj-first', applied: r1.applied, rejected: r1.rejected, entries: r1.entries, projects: [touchEvent('pKeep')] });
  const bytesBefore = fs.readFileSync(projectsPath(dataDir));

  // 再落一条纯画像记录
  const doc = loadProfile(guard, profileFilePath(dataDir));
  const r2 = applyOpsToDoc(guard, dataDir, doc, [addOp({ content: '第二条' })], schema, policy, NOW);
  const outcome = persistWithJournal(guard, dataDir, doc,
    { runId: 'proj-plain', applied: r2.applied, rejected: r2.rejected, entries: r2.entries });
  assert.equal(outcome.journalAppended, true);
  assert.equal(outcome.projectsProjectionWritten, false);
  assert.deepEqual(fs.readFileSync(projectsPath(dataDir)), bytesBefore, '字节级不变');
  assert.equal(loadProjectsState(guard, dataDir).state.seq, 1, '水位不动');
});

test('batch4-w1: a failed projects projection is swallowed and audited, journal still lands', () => {
  const dataDir = workspace().dataDir;
  const doc = emptyProfile();
  const r = applyOpsToDoc(guard, dataDir, doc, [addOp()], schema, policy, NOW);
  // 把目标路径建成目录：vault 的 renameSync 必然失败
  fs.mkdirSync(projectsPath(dataDir), { recursive: true });
  const outcome = persistWithJournal(guard, dataDir, doc,
    { runId: 'proj-fail', applied: r.applied, rejected: r.rejected, entries: r.entries, projects: [touchEvent('pFail')] });
  assert.equal(outcome.journalAppended, true);
  assert.equal(outcome.projectionWritten, true, 'profile.json 这一侧不受影响');
  assert.equal(outcome.projectsProjectionWritten, false);

  const auditFile = path.join(dataDir, 'logs', 'heartbeat.jsonl');
  const lines = readAuditLines<Record<string, unknown>>(auditFile).filter((l) => l.event === 'projects_projection_write_failed');
  assert.equal(lines.length, 1);
  assert.deepEqual(Object.keys(lines[0]!).sort(), ['error', 'event', 'journalAppended', 'runId', 'ts']);
  assert.equal(lines[0]!.journalAppended, true);
});

test('batch4-w1: an unreadable projects state restarts from empty and audits rebuild_pending', () => {
  const dataDir = workspace().dataDir;
  // 明文坏 JSON：loadProjectsState → ok:false（文件在、读不出）
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(projectsPath(dataDir), 'not json at all', 'utf8');

  const doc = emptyProfile();
  const r = applyOpsToDoc(guard, dataDir, doc, [addOp()], schema, policy, NOW);
  const outcome = persistWithJournal(guard, dataDir, doc,
    { runId: 'proj-rebuild', applied: r.applied, rejected: r.rejected, entries: r.entries, projects: [touchEvent('pRebuild')] });
  assert.equal(outcome.projectsProjectionWritten, true, '从空态重建后照常写回');
  const loaded = loadProjectsState(guard, dataDir);
  assert.equal(loaded.ok, true);
  assert.equal(loaded.state.seq, 1, '重建的基线 seq 取 0，再 +1');
  assert.equal(loaded.state.projects[0]?.id, 'pRebuild');

  const auditFile = path.join(dataDir, 'logs', 'heartbeat.jsonl');
  const pending = readAuditLines<Record<string, unknown>>(auditFile).filter((l) => l.event === 'projects_state_rebuild_pending');
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.runId, 'proj-rebuild');
});

test('batch4-s2: a healthy write reports both halves and keeps verify/rebuild happy', () => {
  const dataDir = workspace().dataDir;
  const doc = emptyProfile();
  const r = applyOpsToDoc(guard, dataDir, doc, [addOp()], schema, policy, NOW);
  const outcome = persistWithJournal(guard, dataDir, doc,
    { runId: 'healthy', applied: r.applied, rejected: r.rejected, entries: r.entries });
  assert.equal(outcome.journalAppended, true);
  assert.equal(outcome.projectionWritten, true);
  assert.equal(fs.existsSync(profileFilePath(dataDir)), true);
  assert.equal(verifyProfile(guard, dataDir).ok, true);
  const rebuilt = rebuildProfile(guard, dataDir, {});
  assert.equal(rebuilt.ok, true);
  assert.equal(loadProfile(guard, profileFilePath(dataDir)).partitions.interest!.entries.length, 1);
});

