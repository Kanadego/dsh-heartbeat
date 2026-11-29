import { sandboxDir } from './_sandbox.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initWorkspace, resetWorkspaceForTest, workspace } from '../src/core/paths.js';
import { createPathGuard } from '../src/core/path-guard.js';
import { emptyProfile, type ProfileDoc } from '../src/profile/types.js';
import { persistWithJournal, replayJournal, verifyProfile, rebuildProfile, journalFilePath } from '../src/profile/store.js';
import { snapshotDue, snapshotProfile, snapshotIfDue, pruneSnapshots, resolveRetentionDays, SNAPSHOT_ARCHIVE_NAME_RE, SNAPSHOT_RETENTION_DAYS, SNAPSHOT_THRESHOLD } from '../src/profile/snapshot.js';

let sandbox = '';
let guard: ReturnType<typeof createPathGuard>;

beforeEach(() => {
  sandbox = sandboxDir('hb-snap-');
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

const addOp = (content: string) => ({
  runId: content,
  applied: [{ op: 'ADD', partition: 'interest', topic: 't', subTopic: 's', content, confidence: 0.5, temporal: 'stable', evidence: [], assignedId: content.slice(0, 4) } as never],
  rejected: [],
});

const strip = (doc: ProfileDoc): string =>
  JSON.stringify(doc.partitions, (k, v) => (['id', 'supersededBy', 'validFrom', 'createdAt', 'updatedAt', 'retiredAt'].includes(k) ? '<norm>' : v));

/** Raw v1 journal line with a CONTROLLED ts — the fold's dated archive name
 *  follows the last record's ts, which is how the versioning tests pin days. */
const rawLine = (ts: string, content: string): string =>
  JSON.stringify({
    ts,
    runId: 'r',
    applied: [{ op: 'ADD', partition: 'interest', topic: 't', subTopic: 's', content, confidence: 0.5, temporal: 'stable', evidence: [], assignedId: content.slice(0, 4) }],
    rejected: [],
  });

const writeJournal = (dataDir: string, lines: string[]): void => {
  fs.writeFileSync(journalFilePath(dataDir), lines.join('\n') + '\n', 'utf8');
};

const archiveNames = (dataDir: string): string[] => {
  try {
    return fs.readdirSync(dataDir).filter((f) => SNAPSHOT_ARCHIVE_NAME_RE.test(f)).sort();
  } catch {
    return [];
  }
};

/** 11:00 / 12:00 LOCAL of today — always the same local day, deterministic. */
const sameDayIso = (): [string, string] => {
  const d = new Date();
  const at = (h: number): string =>
    new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, 0, 0).toISOString();
  return [at(11), at(12)];
};

test('snapshot folds the journal: live empties, archive appears, replay is unchanged', () => {
  const paths = workspace();
  persistWithJournal(guard, paths.dataDir, emptyProfile(), addOp('喜欢天文摄影'));
  persistWithJournal(guard, paths.dataDir, emptyProfile(), addOp('在折腾播客'));
  const replayBefore = replayJournal(guard, paths.dataDir);
  assert.equal(replayBefore.records, 2);

  const report = snapshotProfile(guard, paths.dataDir);
  assert.equal(report.ok, true);
  assert.equal(report.folded, 2);
  assert.ok(report.archiveFile!.startsWith('profile_journal.archive-'));
  assert.equal(fs.readFileSync(journalFilePath(paths.dataDir), 'utf8'), ''); // live journal emptied

  const replayAfter = replayJournal(guard, paths.dataDir);
  assert.equal(strip(replayAfter.doc), strip(replayBefore.doc));
  // rebuild now works FROM the basepoint: disk view gets rebuilt, verify agrees
  rebuildProfile(guard, paths.dataDir);
  assert.equal(verifyProfile(guard, paths.dataDir).ok, true);
});

test('records written after a snapshot replay on top of the basepoint', () => {
  const paths = workspace();
  persistWithJournal(guard, paths.dataDir, emptyProfile(), addOp('第一条'));
  snapshotProfile(guard, paths.dataDir);
  persistWithJournal(guard, paths.dataDir, emptyProfile(), addOp('快照后新增'));
  const replayed = replayJournal(guard, paths.dataDir);
  const contents = Object.values(replayed.doc.partitions).flatMap((p) => p.entries.map((e) => e.content));
  assert.deepEqual(contents.sort(), ['快照后新增', '第一条'].sort());
});

test('two successive snapshots keep the replay consistent', () => {
  const paths = workspace();
  persistWithJournal(guard, paths.dataDir, emptyProfile(), addOp('第一批'));
  snapshotProfile(guard, paths.dataDir);
  persistWithJournal(guard, paths.dataDir, emptyProfile(), addOp('第二批'));
  snapshotProfile(guard, paths.dataDir);
  const replayed = replayJournal(guard, paths.dataDir);
  const contents = Object.values(replayed.doc.partitions).flatMap((p) => p.entries.map((e) => e.content));
  assert.deepEqual(contents.sort(), ['第二批', '第一批'].sort());
  rebuildProfile(guard, paths.dataDir);
  assert.equal(verifyProfile(guard, paths.dataDir).ok, true);
});

test('snapshotDue fires at the threshold; empty/absent journal never fires', () => {
  const paths = workspace();
  assert.equal(snapshotDue(guard, paths.dataDir).needed, false);
  const line = JSON.stringify({ ts: new Date().toISOString(), runId: 'r', applied: [], rejected: [] });
  fs.writeFileSync(journalFilePath(paths.dataDir), Array.from({ length: SNAPSHOT_THRESHOLD }, () => line).join('\n') + '\n');
  assert.equal(snapshotDue(guard, paths.dataDir).needed, true);
  assert.equal(snapshotDue(guard, paths.dataDir).lines, SNAPSHOT_THRESHOLD);
});

// ── v2.4.0 snapshot versioning (dev plan §四9) ─────────────────────────────

test('folds on two different days leave BOTH dated archives (完成判定 9a)', () => {
  const paths = workspace();
  writeJournal(paths.dataDir, [rawLine('2026-01-01T10:00:00.000Z', '元旦那批')]);
  const first = snapshotProfile(guard, paths.dataDir);
  assert.equal(first.ok, true);
  assert.equal(first.snapshotArchive, `profile_snapshot.${Date.parse('2026-01-01T10:00:00.000Z')}.json`);

  writeJournal(paths.dataDir, [rawLine('2026-01-04T10:00:00.000Z', '三天后那批')]);
  const second = snapshotProfile(guard, paths.dataDir);
  assert.equal(second.ok, true);

  const archives = archiveNames(paths.dataDir);
  assert.equal(archives.length, 2, `expected both day archives, got ${archives.join(', ')}`);
  assert.deepEqual(archives, [
    `profile_snapshot.${Date.parse('2026-01-01T10:00:00.000Z')}.json`,
    `profile_snapshot.${Date.parse('2026-01-04T10:00:00.000Z')}.json`,
  ]);
  // replay across both folds still sees every entry
  const contents = Object.values(replayJournal(guard, paths.dataDir).doc.partitions)
    .flatMap((p) => p.entries.map((e) => e.content));
  assert.deepEqual(contents.sort(), ['元旦那批', '三天后那批'].sort());
});

test('a second fold on the SAME day replaces that day\'s archive, keeping the last baseline (完成判定 9b)', () => {
  const paths = workspace();
  const [t11, t12] = sameDayIso();
  writeJournal(paths.dataDir, [rawLine(t11, '上午那批')]);
  snapshotProfile(guard, paths.dataDir);
  writeJournal(paths.dataDir, [rawLine(t12, '中午那批')]);
  snapshotProfile(guard, paths.dataDir);

  const archives = archiveNames(paths.dataDir);
  assert.equal(archives.length, 1, `same day must keep one archive, got ${archives.join(', ')}`);
  // the survivor carries the day's LAST baseline
  assert.equal(archives[0], `profile_snapshot.${Date.parse(t12)}.json`);
  const contents = Object.values(replayJournal(guard, paths.dataDir).doc.partitions)
    .flatMap((p) => p.entries.map((e) => e.content));
  assert.deepEqual(contents.sort(), ['上午那批', '中午那批'].sort());
});

test('pruneSnapshots deletes archives past retention, keeps fresh ones and the canonical (完成判定 9c)', () => {
  const paths = workspace();
  const oldTs = new Date(Date.now() - 31 * 86_400_000).toISOString();
  const freshTs = new Date(Date.now() - 5 * 86_400_000).toISOString();
  writeJournal(paths.dataDir, [rawLine(oldTs, '一个月前')]);
  snapshotProfile(guard, paths.dataDir);
  writeJournal(paths.dataDir, [rawLine(freshTs, '五天前')]);
  snapshotProfile(guard, paths.dataDir);
  assert.equal(archiveNames(paths.dataDir).length, 2);

  const removed = pruneSnapshots(guard, paths.dataDir, 30);
  assert.deepEqual(removed, [`profile_snapshot.${Date.parse(oldTs)}.json`]);
  assert.deepEqual(archiveNames(paths.dataDir), [`profile_snapshot.${Date.parse(freshTs)}.json`]);
  // canonical snapshot survives regardless of its age — it is the basepoint
  assert.ok(fs.existsSync(paths.dataDir + '/profile_snapshot.json'));

  // retention 0 prunes every archive, still never the canonical
  assert.deepEqual(pruneSnapshots(guard, paths.dataDir, 0), [`profile_snapshot.${Date.parse(freshTs)}.json`]);
  assert.equal(archiveNames(paths.dataDir).length, 0);
  assert.ok(fs.existsSync(paths.dataDir + '/profile_snapshot.json'));
});

test('snapshotIfDue folds at least once per day even below the threshold (每日至少一份)', () => {
  const paths = workspace();
  const audit = path.join(paths.dataDir, 'logs', 'heartbeat.jsonl');

  // (a) no snapshot at all + a below-threshold record → the daily rule fires
  persistWithJournal(guard, paths.dataDir, emptyProfile(), addOp('第一条'));
  assert.equal(snapshotDue(guard, paths.dataDir).needed, false);
  snapshotIfDue(guard, paths.dataDir, audit, 'test-daily');
  assert.ok(fs.existsSync(paths.dataDir + '/profile_snapshot.json'), 'daily rule should fold when no snapshot exists');
  assert.equal(fs.readFileSync(journalFilePath(paths.dataDir), 'utf8'), '');

  // (b) today's snapshot already exists → below threshold, no second fold
  persistWithJournal(guard, paths.dataDir, emptyProfile(), addOp('第二条'));
  snapshotIfDue(guard, paths.dataDir, audit, 'test-daily');
  assert.equal(fs.readFileSync(journalFilePath(paths.dataDir), 'utf8').trim().split('\n').length, 1, 'journal must stay untouched when today already has a snapshot');

  // (c) newest snapshot dated before today → folds again
  const archives = archiveNames(paths.dataDir);
  fs.rmSync(paths.dataDir + '/profile_snapshot.json', { force: true });
  fs.renameSync(
    path.join(paths.dataDir, archives[0]!),
    path.join(paths.dataDir, `profile_snapshot.${Date.now() - 2 * 86_400_000}.json`),
  );
  persistWithJournal(guard, paths.dataDir, emptyProfile(), addOp('第三条'));
  snapshotIfDue(guard, paths.dataDir, audit, 'test-daily');
  assert.ok(fs.existsSync(paths.dataDir + '/profile_snapshot.json'), 'stale latest snapshot must trigger the daily fold');
  const after = archiveNames(paths.dataDir);
  assert.equal(after.length, 2, `old archive + today's fold expected, got ${after.join(', ')}`);
});

// ── v2.4.0 rework R1：retentionDays 从用户策略层接线 ────────────────────────

test('resolveRetentionDays wires settings/policy.json profile.retentionDays into pruning (R1)', () => {
  const paths = workspace();
  const settingsFile = path.join(paths.dataDir, 'settings', 'policy.json');

  // no user layer yet → module default
  assert.equal(resolveRetentionDays(guard, paths.dataDir), SNAPSHOT_RETENTION_DAYS);

  // user layer sets 2 → next fold prunes a 31-day-old archive, keeps 1-day
  fs.mkdirSync(path.join(paths.dataDir, 'settings'), { recursive: true });
  fs.writeFileSync(settingsFile, JSON.stringify({ profile: { retentionDays: 2 } }), 'utf8');
  assert.equal(resolveRetentionDays(guard, paths.dataDir), 2);

  const oldTs = new Date(Date.now() - 31 * 86_400_000).toISOString();
  const freshTs = new Date(Date.now() - 1 * 86_400_000).toISOString();
  writeJournal(paths.dataDir, [rawLine(oldTs, '一个月前')]);
  snapshotProfile(guard, paths.dataDir);
  writeJournal(paths.dataDir, [rawLine(freshTs, '昨天')]);
  const audit = path.join(paths.dataDir, 'logs', 'heartbeat.jsonl');
  snapshotIfDue(guard, paths.dataDir, audit, 'test-r1'); // daily rule folds; prune rides the fold
  assert.deepEqual(archiveNames(paths.dataDir), [`profile_snapshot.${Date.parse(freshTs)}.json`], '31d archive must be pruned at retentionDays=2, 1d archive kept');
  assert.ok(fs.existsSync(paths.dataDir + '/profile_snapshot.json'), 'canonical must survive pruning');

  // non-number / out-of-range values fall back to the default (tolerant read)
  for (const bad of [0, -5, 9999, '10', null, true]) {
    fs.writeFileSync(settingsFile, JSON.stringify({ profile: { retentionDays: bad } }), 'utf8');
    assert.equal(resolveRetentionDays(guard, paths.dataDir), SNAPSHOT_RETENTION_DAYS, `retentionDays=${JSON.stringify(bad)} must fall back to the default`);
  }
});
