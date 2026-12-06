// replayJournal({ untilTs }) + restoreAt (v2.4.0, dev plan §二3 / §四10-11).
// The journal records every touched entry's FULL final state, so a restore is
// a replay with an upper time bound over the newest basepoint at/before the
// target — no change-log layer. These tests pin:
//   - untilTs cuts the replay mid-history (records with ts > bound excluded);
//   - NO untilTs behaves exactly like the pre-change full replay (the disk
//     view, field for field — real applyOpsToDoc write path as the baseline);
//   - restoreAt backs the current view up before writing, dry-run writes
//     nothing, and a target at/after the newest record is "restore to now".

import { sandboxDir } from './_sandbox.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initWorkspace, resetWorkspaceForTest, workspace } from '../src/core/paths.js';
import { createPathGuard } from '../src/core/path-guard.js';
import { appendAuditLine } from '../src/core/audit-log.js';
import { loadPolicy } from '../src/config/load.js';
import type { Policy } from '../src/config/schema.js';
import { loadProfileSchema, type ProfileSchema } from '../src/profile/schema.js';
import {
  applyOpsToDoc,
  loadProfile,
  persistWithJournal,
  profileFilePath,
  replayJournal,
  restoreAt,
  verifyProfile,
  journalFilePath,
} from '../src/profile/store.js';
import { snapshotProfile } from '../src/profile/snapshot.js';
import { emptyProfile, type ProfileEntry, type ProfileOp } from '../src/profile/types.js';
import { saveJson } from '../src/vault/vault.js';

let sandbox = '';
let guard: ReturnType<typeof createPathGuard>;
let policy: Policy;
let schema: ProfileSchema;

beforeEach(() => {
  sandbox = sandboxDir('hb-replay-');
  process.env.HEARTBEAT_DATA_DIR = path.join(sandbox, 'data');
  resetWorkspaceForTest();
  initWorkspace();
  guard = createPathGuard(workspace().dataDir);
  policy = loadPolicy(guard, workspace().configDir, workspace().settingsDir);
  schema = loadProfileSchema(workspace()).schema!;
  // the ref existence check needs the referenced file to exist (same as
  // profile-store.test.ts — without it every ADD is rejected as unproven)
  appendAuditLine(path.join(workspace().dataDir, 'logs', 'heartbeat.jsonl'), { event: 'test' });
});

after(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
  delete process.env.HEARTBEAT_DATA_DIR;
  resetWorkspaceForTest();
});

const T1 = '2026-01-01T10:00:00.000Z';
const T2 = '2026-01-01T11:00:00.000Z';
const T3 = '2026-01-01T12:00:00.000Z';

let entrySeq = 0;
/** Full-final-state entry as persistWithJournal writes them into v2 records. */
const entryAt = (content: string, ts: string): ProfileEntry => {
  entrySeq += 1;
  return {
    id: `e${entrySeq}`,
    partition: 'interest',
    topic: 'games',
    subTopic: 'preference',
    content,
    confidence: 0.5,
    temporal: 'stable',
    validFrom: ts,
    validTo: null,
    supersededBy: null,
    evidence: [],
    createdAt: ts,
    updatedAt: ts,
    updateCount: 0,
  };
};

const v2Line = (ts: string, entries: ProfileEntry[]): string =>
  JSON.stringify({ ts, runId: `run-${ts}`, applied: [], rejected: [], v: 2, entries });

const writeJournal = (dataDir: string, lines: string[]): void => {
  fs.writeFileSync(journalFilePath(dataDir), lines.join('\n') + '\n', 'utf8');
};

const contentsOf = (doc: ReturnType<typeof loadProfile>): string[] =>
  Object.values(doc.partitions).flatMap((p) => p.entries.map((e) => e.content)).sort();

/** The classic three-record history, one entry per record, t1 < t2 < t3. */
const writeThreeRecords = (dataDir: string): void => {
  writeJournal(dataDir, [
    v2Line(T1, [entryAt('第一条', T1)]),
    v2Line(T2, [entryAt('第二条', T2)]),
    v2Line(T3, [entryAt('第三条', T3)]),
  ]);
};

const addOp = (content: string): ProfileOp => ({
  op: 'ADD',
  partition: 'interest',
  topic: 'games',
  subTopic: 'preference',
  content,
  confidence: 0.6,
  why: '测试观察',
  evidence: [{ kind: 'chat', at: new Date().toISOString(), ref: 'logs/heartbeat.jsonl#chat-test' }],
});

// ── 完成判定 10：untilTs 传中间时刻 → 前 2 条的状态 ─────────────────────────

test('untilTs bounds the replay: three records, bound after the second → first two', () => {
  const paths = workspace();
  writeThreeRecords(paths.dataDir);

  const mid = Date.parse(T2) + 30_000;
  const asOf = replayJournal(guard, paths.dataDir, { untilTs: mid });
  assert.deepEqual(contentsOf(asOf.doc), ['第一条', '第二条']);

  const full = replayJournal(guard, paths.dataDir);
  assert.deepEqual(contentsOf(full.doc), ['第一条', '第三条', '第二条']);
});

test('untilTs before the first record and after the last record behave sanely', () => {
  const paths = workspace();
  writeThreeRecords(paths.dataDir);

  const empty = replayJournal(guard, paths.dataDir, { untilTs: Date.parse(T1) - 1000 });
  assert.deepEqual(contentsOf(empty.doc), []);

  const atLast = replayJournal(guard, paths.dataDir, { untilTs: Date.parse(T3) });
  assert.deepEqual(contentsOf(atLast.doc), ['第一条', '第三条', '第二条']);
});

// ── 不传 untilTs：与改动前的全量重放逐字段一致（真实写路径当基准）─────────────

test('no untilTs: full replay equals the materialized view field-for-field (real write path)', () => {
  const paths = workspace();
  const applyAndPersist = (doc: ReturnType<typeof emptyProfile>, ops: ProfileOp[]): void => {
    const r = applyOpsToDoc(guard, paths.dataDir, doc, ops, schema, policy, Date.now());
    assert.equal(r.rejected.length, 0, `ops must apply in this test: ${JSON.stringify(r.rejected)}`);
    persistWithJournal(guard, paths.dataDir, doc, { runId: 't', applied: r.applied, rejected: r.rejected, entries: r.entries });
  };

  // two runs, then a fold, then two more runs — the final view mixes snapshot
  // basepoint + shard + live journal, exactly the shape replay must survive.
  const doc1 = emptyProfile();
  applyAndPersist(doc1, [addOp('喜欢肉鸽卡牌')]);
  applyAndPersist(doc1, [addOp('在折腾播客')]);
  assert.equal(snapshotProfile(guard, paths.dataDir).ok, true);
  const doc2 = loadProfile(guard, profileFilePath(paths.dataDir));
  applyAndPersist(doc2, [addOp('开始看物理书')]);
  const doc3 = loadProfile(guard, profileFilePath(paths.dataDir));
  applyAndPersist(doc3, [{ op: 'UPDATE', id: doc3.partitions.interest!.entries[0]!.id, changes: { content: '喜欢肉鸽卡牌和自组' }, why: '补充细节' }]);

  const onDisk = loadProfile(guard, profileFilePath(paths.dataDir));
  const replayed = replayJournal(guard, paths.dataDir);
  assert.equal(
    JSON.stringify(replayed.doc),
    JSON.stringify(onDisk),
    'no-untilTs replay must reproduce the disk view field for field',
  );
  assert.equal(verifyProfile(guard, paths.dataDir).ok, true);
});

// ── 完成判定 11：restore 前自动生成 profile.json.before-restore-* ───────────

test('restoreAt backs up the current view (byte-identical) before writing the past', () => {
  const paths = workspace();
  writeThreeRecords(paths.dataDir);
  // give the view its full current state so the backup is non-trivial
  saveJson(guard, profileFilePath(paths.dataDir), replayJournal(guard, paths.dataDir).doc);

  const beforeRaw = fs.readFileSync(profileFilePath(paths.dataDir), 'utf8');
  const r = restoreAt(guard, paths.dataDir, new Date(Date.parse(T2) + 30_000).toISOString());

  assert.equal(r.wrote, true);
  assert.ok(r.backupPath, 'backup path must be reported');
  assert.match(path.basename(r.backupPath), /^profile\.json\.before-restore-\d{14}$/);
  assert.equal(fs.readFileSync(r.backupPath, 'utf8'), beforeRaw, 'backup must equal the pre-restore profile.json byte for byte');

  const restored = loadProfile(guard, profileFilePath(paths.dataDir));
  assert.deepEqual(contentsOf(restored), ['第一条', '第二条']);
  assert.equal(r.restoredTo, Date.parse(T2));
  // diff: one entry was added since the target instant
  assert.equal(r.diff.added, 1);
  assert.equal(r.diff.removed, 0);
});

test('dry-run computes and reports but writes NOTHING to disk', () => {
  const paths = workspace();
  writeThreeRecords(paths.dataDir);
  saveJson(guard, profileFilePath(paths.dataDir), replayJournal(guard, paths.dataDir).doc);

  const filesBefore = fs.readdirSync(paths.dataDir).sort();
  const beforeRaw = fs.readFileSync(profileFilePath(paths.dataDir), 'utf8');

  const r = restoreAt(guard, paths.dataDir, new Date(Date.parse(T2) + 30_000).toISOString(), { dryRun: true });

  assert.equal(r.wrote, false);
  assert.equal(r.backupPath, '');
  assert.deepEqual(contentsOf(loadProfile(guard, profileFilePath(paths.dataDir))), ['第一条', '第三条', '第二条'], 'view must be untouched');
  assert.equal(fs.readFileSync(profileFilePath(paths.dataDir), 'utf8'), beforeRaw);
  assert.deepEqual(fs.readdirSync(paths.dataDir).sort(), filesBefore, 'no file may appear or disappear during dry-run');
  // the preview still tells the user what WOULD change
  assert.equal(r.restoredTo, Date.parse(T2));
  assert.equal(r.diff.added, 1);
});

test('a target at/after the newest record is "restore to now": recognized, nothing written', () => {
  const paths = workspace();
  writeThreeRecords(paths.dataDir);
  saveJson(guard, profileFilePath(paths.dataDir), replayJournal(guard, paths.dataDir).doc);

  const beforeRaw = fs.readFileSync(profileFilePath(paths.dataDir), 'utf8');
  const filesBefore = fs.readdirSync(paths.dataDir).sort();

  const r = restoreAt(guard, paths.dataDir, new Date(Date.parse(T3) + 60_000).toISOString());

  assert.equal(r.wrote, false);
  assert.equal(r.backupPath, '');
  assert.equal(r.restoredTo, Date.parse(T3));
  assert.equal(r.toNow, true);
  assert.deepEqual([r.diff.added, r.diff.removed, r.diff.changed], [0, 0, 0]);
  assert.equal(fs.readFileSync(profileFilePath(paths.dataDir), 'utf8'), beforeRaw);
  assert.deepEqual(fs.readdirSync(paths.dataDir).sort(), filesBefore);
});

test('restore to NOW after a past restore actually brings the stale view back (R2)', () => {
  const paths = workspace();
  writeThreeRecords(paths.dataDir);
  saveJson(guard, profileFilePath(paths.dataDir), replayJournal(guard, paths.dataDir).doc);

  // roll the view back to T2 first — the disk now LAGS the journal
  const past = restoreAt(guard, paths.dataDir, new Date(Date.parse(T2) + 30_000).toISOString());
  assert.equal(past.wrote, true);
  assert.deepEqual(contentsOf(loadProfile(guard, profileFilePath(paths.dataDir))), ['第一条', '第二条']);

  // restore --at <after newest>: the stale view must be RESTORED to latest,
  // not told "already current" (the old self-compare would have lied here)
  const now = restoreAt(guard, paths.dataDir, new Date(Date.parse(T3) + 60_000).toISOString());
  assert.equal(now.toNow, true);
  assert.equal(now.wrote, true);
  assert.equal(now.restoredTo, Date.parse(T3));
  // removed=1: 第三条 exists at the target instant but is missing from the
  // rolled-back disk view (RestoreDiff counts from the target's perspective)
  assert.deepEqual([now.diff.added, now.diff.removed, now.diff.changed], [0, 1, 0]);
  assert.deepEqual(contentsOf(loadProfile(guard, profileFilePath(paths.dataDir))), ['第一条', '第三条', '第二条']);
  // same-second collision with the first backup gets a -N suffix, never an overwrite
  assert.match(path.basename(now.backupPath), /^profile\.json\.before-restore-\d{14}(-\d+)?$/);

  // immediately again: the view now matches → genuine no-op
  const again = restoreAt(guard, paths.dataDir, new Date(Date.parse(T3) + 60_000).toISOString());
  assert.equal(again.wrote, false);
  assert.equal(again.toNow, true);
  assert.deepEqual([again.diff.added, again.diff.removed, again.diff.changed], [0, 0, 0]);
});

test('restoreAt throws on an unparseable timestamp', () => {
  const paths = workspace();
  assert.throws(() => restoreAt(guard, paths.dataDir, 'not-a-timestamp'), /invalid ISO timestamp/);
});

test('restore before the basepoint baseline rebuilds from shard + live replay', () => {
  const paths = workspace();
  // fold t1+t2 into a snapshot (baseline T2); their raw records survive in the
  // shard, the third record stays live. A target OLDER than the basepoint's
  // baseline disqualifies the snapshot, so the state must come out of a from-
  // scratch replay of shard + live with the untilTs bound.
  writeJournal(paths.dataDir, [v2Line(T1, [entryAt('第一条', T1)]), v2Line(T2, [entryAt('第二条', T2)])]);
  assert.equal(snapshotProfile(guard, paths.dataDir).ok, true);
  writeJournal(paths.dataDir, [v2Line(T3, [entryAt('第三条', T3)])]);

  const r = restoreAt(guard, paths.dataDir, new Date(Date.parse(T1) + 30_000).toISOString());
  assert.deepEqual(contentsOf(loadProfile(guard, profileFilePath(paths.dataDir))), ['第一条']);
  assert.equal(r.restoredTo, Date.parse(T1));
});

// ── v2.5: the same replay window also carries PROJECT STATE ─────────────────
// These belong here because they pin the SHARED container (ReplayResult) and
// the restore path that this file already owns — the project-specific matrix
// (sync/repair/fold baseline) lives in profile-projects-replay.test.ts.

test('replayJournal always reports a project state; old journals replay as the empty one', () => {
  const paths = workspace();
  writeThreeRecords(paths.dataDir);

  const replayed = replayJournal(guard, paths.dataDir);
  assert.deepEqual(replayed.projects, { version: 1, seq: 0, projects: [] });
  // the field is mandatory, never undefined: callers must not have to branch
  assert.equal('projects' in replayed, true);
  // and its presence changes nothing about the profile half
  assert.deepEqual(contentsOf(replayed.doc), ['第一条', '第三条', '第二条']);
});

test('restoreAt rewinds project state with the view and reports both halves', () => {
  const paths = workspace();
  const later = '2026-01-11T10:00:00.000Z';
  const touchLine = (ts: string, events: unknown[]): string =>
    JSON.stringify({ ts, runId: 'run-' + ts, applied: [], rejected: [], v: 2, entries: [], projects: events });
  writeJournal(paths.dataDir, [
    touchLine(T1, [{ type: 'touch', id: 'proj-alpha', touches: [{ source: 'chat', at: T1, ref: 'logs/heartbeat.jsonl#chat-test' }] }]),
    touchLine(later, [{ type: 'close', id: 'proj-alpha', at: later, by: 'panel' }]),
  ]);
  saveJson(guard, profileFilePath(paths.dataDir), replayJournal(guard, paths.dataDir).doc);

  // no projection on disk yet (nothing has synced one): the restore creates it
  // from the as-of replay and there is nothing to back up.
  const r = restoreAt(guard, paths.dataDir, new Date(Date.parse(T1) + 30_000).toISOString());
  assert.equal(r.wrote, true);
  assert.equal(r.projectsWrote, true);
  assert.equal(r.projectsBackupPath, '', 'nothing on disk means nothing to preserve');

  // the as-of projection holds the project and is NOT closed yet
  const asOf = replayJournal(guard, paths.dataDir, { untilTs: Date.parse(T1) + 30_000 });
  assert.equal(asOf.projects.seq, 1);
  assert.equal(asOf.projects.projects[0]!.closedAt, null);
});
