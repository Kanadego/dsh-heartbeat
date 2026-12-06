// v2.5.0 · project-state replay, projection repair and fold baseline (DESIGN-NEXT §7 / §9-F20 / §9-F26).
//
// The journal is the authority for project state; projects-state.json is a
// derived projection with a `seq` watermark. These tests pin the three places
// where that contract is actually enforced:
//
//   1. replayJournal folds `projects` events on the SAME window as the profile
//      (snapshot baseline + baselineTs/untilTs filters) and advances seq once
//      per record that CARRIES events — the write path's exact rule;
//   2. syncProjectsState heals a stale/broken/missing projection on the
//      maintenance beat, with a cheap gate and a never-throw contract;
//   3. a fold stores the REPLAY as the baseline (never the on-disk file), and a
//      restore rolls the projection back together with the profile, backing the
//      old file up first.

import { sandboxDir } from './_sandbox.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initWorkspace, resetWorkspaceForTest, workspace } from '../src/core/paths.js';
import { createPathGuard } from '../src/core/path-guard.js';
import { appendAuditLine, readAuditLines } from '../src/core/audit-log.js';
import { loadPolicy } from '../src/config/load.js';
import type { Policy } from '../src/config/schema.js';
import { loadProfileSchema, type ProfileSchema } from '../src/profile/schema.js';
import {
  applyOpsToDoc,
  journalFilePath,
  persistWithJournal,
  profileFilePath,
  readRestoreMarker,
  readSnapshotFile,
  rebuildProfile,
  replayJournal,
  restoreAt,
  listSnapshots,
  snapshotFilePath,
  syncProjectsState,
  verifyProfile,
  wipeProfile,
} from '../src/profile/store.js';
import { snapshotProfile } from '../src/profile/snapshot.js';
import {
  applyProjectEvents,
  emptyProjectsState,
  loadProjectsState,
  saveProjectsState,
  PROJECTS_STATE_FILE,
  type ProjectsState,
} from '../src/profile/projects.js';
import { emptyProfile, type ProfileEntry, type ProfileOp, type ProjectEvent } from '../src/profile/types.js';
import { saveJson } from '../src/vault/vault.js';

let sandbox = '';
let guard: ReturnType<typeof createPathGuard>;
let policy: Policy;
let schema: ProfileSchema;

beforeEach(() => {
  sandbox = sandboxDir('hb-projreplay-');
  process.env.HEARTBEAT_DATA_DIR = path.join(sandbox, 'data');
  resetWorkspaceForTest();
  initWorkspace();
  guard = createPathGuard(workspace().dataDir);
  policy = loadPolicy(guard, workspace().configDir, workspace().settingsDir);
  schema = loadProfileSchema(workspace()).schema!;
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
const T4 = '2026-01-01T13:00:00.000Z';
const DAY = 86_400_000;

let entrySeq = 0;
/** A full-final-state entry, the shape v2 journal records carry. */
const entryAt = (content: string, ts: string): ProfileEntry => {
  entrySeq += 1;
  return {
    id: 'e' + entrySeq,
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

const touch = (id: string, at: string, source: 'chat' | 'hand' = 'chat'): ProjectEvent => ({
  type: 'touch',
  id,
  touches: [{ source, at, ref: 'logs/heartbeat.jsonl#chat-test' }],
});

const close = (id: string, at: string): ProjectEvent => ({ type: 'close', id, at, by: 'panel' });

/** One journal record; `projects` is only present when events were given — the
 *  write path omits the key entirely for plain profile writes. */
const record = (ts: string, entries: ProfileEntry[], projects?: ProjectEvent[]): string =>
  JSON.stringify({
    ts,
    runId: 'run-' + ts,
    applied: [],
    rejected: [],
    v: 2,
    entries,
    ...(projects && projects.length > 0 ? { projects } : {}),
  });

const writeJournalLines = (lines: string[]): void => {
  fs.writeFileSync(journalFilePath(workspace().dataDir), lines.join('\n') + '\n', 'utf8');
};

const projectsPath = (): string => path.join(workspace().dataDir, PROJECTS_STATE_FILE);
const auditPath = (): string => path.join(workspace().dataDir, 'logs', 'heartbeat.jsonl');

/** Fold event batches with the write path's seq rule. */
const expectedState = (batches: ProjectEvent[][], base = emptyProjectsState()): ProjectsState => {
  let state = base;
  for (const events of batches) {
    const reduced = applyProjectEvents(state, events);
    state = { ...reduced, seq: reduced.seq + 1 };
  }
  return state;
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

/** Persist one real profile record through the write path (no project events). */
const writeProfileRecord = (content: string, runId: string): void => {
  const doc = emptyProfile();
  const applied = applyOpsToDoc(guard, workspace().dataDir, doc, [addOp(content)], schema, policy, Date.now());
  assert.equal(applied.rejected.length, 0, 'ops must apply in this test: ' + JSON.stringify(applied.rejected));
  persistWithJournal(guard, workspace().dataDir, doc, {
    runId,
    applied: applied.applied,
    rejected: applied.rejected,
    entries: applied.entries,
  });
};

// ── 1. 从头重放 ────────────────────────────────────────────────────────────

test('replay from scratch folds project events exactly like the write path', () => {
  const batches: ProjectEvent[][] = [
    [touch('proj-alpha', T1)],
    [touch('proj-beta', T2), close('proj-alpha', T2)],
    [{ type: 'wake', id: 'proj-alpha', at: T3 }],
  ];
  writeJournalLines([
    record(T1, [], batches[0]!),
    record(T2, [], batches[1]!),
    record(T3, [], batches[2]!),
  ]);

  const replayed = replayJournal(guard, workspace().dataDir);
  assert.deepEqual(replayed.projects, expectedState(batches));
  assert.equal(replayed.projects.seq, 3, 'one seq tick per record that carries events');
  assert.equal(replayed.records, 3);
  assert.deepEqual(replayed.doc.partitions.interest!.entries, [], 'project-only records carry no profile entries');
});

test('plain profile records do not advance the project watermark', () => {
  writeJournalLines([
    record(T1, [entryAt('第一条', T1)]),
    record(T2, [], [touch('proj-alpha', T2)]),
    record(T3, [entryAt('第二条', T3)]),
  ]);

  const replayed = replayJournal(guard, workspace().dataDir);
  assert.equal(replayed.projects.seq, 1, 'only the record carrying events counts');
  assert.equal(replayed.records, 3);
  assert.deepEqual(replayed.projects, expectedState([[touch('proj-alpha', T2)]]));
});

// ── 2. 落后投影 → rewritten，再调 unchanged ────────────────────────────────

test('syncProjectsState rewrites a stale projection, then reports unchanged', () => {
  writeJournalLines([
    record(T1, [], [touch('proj-alpha', T1)]),
    record(T2, [], [touch('proj-beta', T2)]),
    record(T3, [], [touch('proj-alpha', T3)]),
  ]);
  // a projection that stopped at seq 0: what a lost write looks like
  saveProjectsState(guard, workspace().dataDir, { version: 1, seq: 0, projects: [] });

  const first = syncProjectsState(guard, workspace().dataDir);
  assert.equal(first.action, 'rewritten');
  assert.equal(first.seqDisk, 0);
  assert.equal(first.seqReplay, 3);

  const healed = loadProjectsState(guard, workspace().dataDir);
  assert.equal(healed.ok, true);
  assert.equal(healed.state.seq, 3);
  assert.deepEqual(healed.state, replayJournal(guard, workspace().dataDir).projects);

  const second = syncProjectsState(guard, workspace().dataDir);
  assert.equal(second.action, 'unchanged');
  assert.equal(second.seqDisk, 3);
  assert.equal(second.seqReplay, 3);

  const lines = readAuditLines<{ event?: string; action?: string }>(auditPath()).filter((l) => l.event === 'projects_state_reconciled');
  assert.deepEqual(lines.map((l) => l.action), ['rewritten', 'unchanged']);
  const raw = fs.readFileSync(auditPath(), 'utf8');
  assert.equal(raw.includes('proj-alpha'), false, 'audit must never carry project ids');
});

// ── 3. 损坏投影 → rebuilt，不抛 ────────────────────────────────────────────

test('syncProjectsState rebuilds an unreadable projection instead of throwing', () => {
  writeJournalLines([record(T1, [], [touch('proj-alpha', T1)])]);
  fs.writeFileSync(projectsPath(), 'garbage{not json', 'utf8');

  const report = syncProjectsState(guard, workspace().dataDir);
  assert.equal(report.action, 'rebuilt');
  assert.equal(report.seqDisk, undefined, 'an unreadable file has no usable watermark');
  assert.equal(report.seqReplay, 1);

  const healed = loadProjectsState(guard, workspace().dataDir);
  assert.equal(healed.ok, true);
  assert.equal(healed.state.seq, 1);
  assert.deepEqual(healed.state, replayJournal(guard, workspace().dataDir).projects);
});

// ── 4. 折叠基线取重放（盘上故意落后也取真值）──────────────────────────────

test('a fold stores the REPLAY as its baseline, not a stale on-disk projection', () => {
  const batches: ProjectEvent[][] = [[touch('proj-alpha', T1)], [touch('proj-beta', T2)]];
  writeJournalLines([record(T1, [entryAt('第一条', T1)], batches[0]!), record(T2, [], batches[1]!)]);
  // staleness on purpose: the fold must not freeze this into the restore point
  saveProjectsState(guard, workspace().dataDir, { version: 1, seq: 0, projects: [] });

  const folded = snapshotProfile(guard, workspace().dataDir);
  assert.equal(folded.ok, true);
  assert.equal(folded.projectsBaseline, true);

  const baseline = expectedState(batches);
  const snap = JSON.parse(JSON.stringify(readSnapshotFile(guard, snapshotFilePath(workspace().dataDir)))) as { projects?: unknown };
  assert.deepEqual(snap.projects, baseline, 'the baseline is the journal replay');
  assert.deepEqual(loadProjectsState(guard, workspace().dataDir).state, baseline, 'the fold heals the stale projection');

  // records written AFTER the fold replay on top of the baseline (seq inherits)
  const later: ProjectEvent[][] = [[touch('proj-alpha', T3)], [close('proj-beta', T4)]];
  writeJournalLines([record(T3, [], later[0]!), record(T4, [], later[1]!)]);
  const after = replayJournal(guard, workspace().dataDir);
  assert.deepEqual(after.projects, expectedState(later, baseline));
  assert.equal(after.projects.seq, baseline.seq + 2, 'seq continues from the folded baseline');
});

// ── 5. 恢复回滚（项目状态一起回滚 + 备份 + wipe）───────────────────────────

test('restoreAt rolls the project projection back, backs it up, and wipe removes the backup', () => {
  const later = new Date(Date.parse(T1) + 10 * DAY).toISOString();
  writeJournalLines([
    record(T1, [entryAt('第一条', T1)], [touch('proj-alpha', T1)]),
    record(later, [entryAt('第二条', later)], [close('proj-alpha', later)]),
  ]);
  saveJson(guard, profileFilePath(workspace().dataDir), replayJournal(guard, workspace().dataDir).doc);
  syncProjectsState(guard, workspace().dataDir);

  const target = new Date(Date.parse(T1) + 30_000).toISOString();
  const restored = restoreAt(guard, workspace().dataDir, target);
  assert.equal(restored.wrote, true);
  assert.equal(restored.projectsWrote, true);
  assert.ok(restored.projectsBackupPath, 'the old projection must be backed up first');
  assert.match(path.basename(restored.projectsBackupPath!), /^projects-state\.json\.before-restore-\d{14}(-\d+)?$/);
  assert.equal(fs.existsSync(restored.projectsBackupPath!), true);

  const asOf = loadProjectsState(guard, workspace().dataDir).state;
  assert.deepEqual(asOf, expectedState([[touch('proj-alpha', T1)]]), 'the projection is the as-of state');
  assert.equal(asOf.seq, 1);

  // the journal is untouched by design: verify reports the divergence, and a
  // forced sync brings the live projection back.
  assert.equal(verifyProfile(guard, workspace().dataDir).ok, false);
  const healed = syncProjectsState(guard, workspace().dataDir, { force: true });
  assert.equal(healed.action, 'rewritten');
  assert.equal(healed.seqReplay, 2);

  const removed = wipeProfile(guard, workspace().dataDir);
  assert.ok(
    removed.some((f) => /^projects-state\.json\.before-restore-\d{14}/.test(f)),
    'wipe must remove the projection backup, got ' + JSON.stringify(removed),
  );
  assert.equal(fs.existsSync(restored.projectsBackupPath!), false);
});

// ── 6. 重复回放幂等 ────────────────────────────────────────────────────────

test('replaying twice is idempotent for the project state', () => {
  writeJournalLines([record(T1, [], [touch('proj-alpha', T1)]), record(T2, [], [touch('proj-beta', T2)])]);
  const a = replayJournal(guard, workspace().dataDir);
  const b = replayJournal(guard, workspace().dataDir);
  assert.deepEqual(a.projects, b.projects);
  assert.deepEqual(a.doc, b.doc);
});

// ── 7. 无 journal → none，且 verify 仍 ok ──────────────────────────────────

test('with no journal the replay is empty, sync says none, verify stays ok', () => {
  const replayed = replayJournal(guard, workspace().dataDir);
  assert.deepEqual(replayed.projects, emptyProjectsState());
  assert.equal(replayed.projects.seq, 0);

  assert.equal(syncProjectsState(guard, workspace().dataDir).action, 'none');
  assert.equal(fs.existsSync(projectsPath()), false, 'the cheap gate must not create a file');

  writeProfileRecord('喜欢天文摄影', 'r1');
  assert.equal(verifyProfile(guard, workspace().dataDir).ok, true);
  assert.equal(fs.existsSync(projectsPath()), false, 'a plain profile write must not touch the projection');
});

// ── 8. 老数据不回归，rebuild 不造文件 ──────────────────────────────────────

test('old data: no project key in the fold, no projection from rebuild, verify stays ok', () => {
  writeProfileRecord('喜欢肉鸽卡牌', 'r1');

  const folded = snapshotProfile(guard, workspace().dataDir);
  assert.equal(folded.ok, true);
  assert.equal(folded.projectsBaseline, false);
  const snap = JSON.parse(JSON.stringify(readSnapshotFile(guard, snapshotFilePath(workspace().dataDir)))) as Record<string, unknown>;
  assert.equal('projects' in snap, false, 'empty project memory must keep the old snapshot shape');

  const rebuilt = rebuildProfile(guard, workspace().dataDir);
  assert.equal(rebuilt.ok, true);
  assert.equal(rebuilt.projectsWrote, false);
  assert.equal(fs.existsSync(projectsPath()), false, 'rebuild must not invent an empty projection');
  assert.equal(verifyProfile(guard, workspace().dataDir).ok, true);
});

// ── 9. verify 抓得到项目状态分歧 ───────────────────────────────────────────

test('verifyProfile reports a project-state divergence by id', () => {
  writeJournalLines([record(T1, [entryAt('第一条', T1)], [touch('proj-alpha', T1)])]);
  saveJson(guard, profileFilePath(workspace().dataDir), replayJournal(guard, workspace().dataDir).doc);
  // the disk projection claims a project the journal never mentions
  const drifted = expectedState([[touch('proj-alpha', T1)]]);
  saveProjectsState(guard, workspace().dataDir, {
    ...drifted,
    projects: [
      ...drifted.projects,
      { id: 'proj-ghost', lastBySource: {}, lastWanderedAt: null, closedAt: null, closedBy: null, searches: [] },
    ],
  });

  const report = verifyProfile(guard, workspace().dataDir);
  assert.equal(report.ok, false);
  assert.ok(report.firstDivergence, 'a divergence must be reported');
  assert.equal(report.firstDivergence!.id.includes('proj-ghost'), true);
  assert.match(report.firstDivergence!.id, /^\(projects/);
});

// ── 变异靶子：untilTs 必须同时作用于项目事件 ───────────────────────────────

test('untilTs bounds project events exactly like profile records', () => {
  writeJournalLines([record(T1, [], [touch('proj-alpha', T1)]), record(T2, [], [touch('proj-beta', T2)])]);

  const mid = replayJournal(guard, workspace().dataDir, { untilTs: Date.parse(T1) + 30_000 });
  assert.deepEqual(mid.projects, expectedState([[touch('proj-alpha', T1)]]));
  assert.equal(mid.projects.seq, 1);

  const full = replayJournal(guard, workspace().dataDir);
  assert.equal(full.projects.seq, 2);
});

// ── 5b. restore must SURVIVE the heal (rework R1/R2/R3) ─────────────────────
// A restore deliberately leaves the projection behind the journal. Without a
// marker the maintenance heal cannot tell that from a lost write and rewrites
// the restored view away — a restore that silently un-restores on the next
// beat. These three cases pin both halves: the restore view is protected, and
// genuine lag is still healed.

/** The restore-view scenario: touch at T1, close at T2, both halves synced to
 *  "now", then restore to T1+30s. */
const restoredScenario = (): { asOf: ProjectsState; target: string } => {
  const later = new Date(Date.parse(T1) + 10 * DAY).toISOString();
  writeJournalLines([
    record(T1, [entryAt('第一条', T1)], [touch('proj-alpha', T1)]),
    record(later, [entryAt('第二条', later)], [close('proj-alpha', later)]),
  ]);
  saveJson(guard, profileFilePath(workspace().dataDir), replayJournal(guard, workspace().dataDir).doc);
  syncProjectsState(guard, workspace().dataDir);
  const target = new Date(Date.parse(T1) + 30_000).toISOString();
  restoreAt(guard, workspace().dataDir, target);
  return { asOf: expectedState([[touch('proj-alpha', T1)]]), target };
};

/** A journal timestamp strictly after both instants the restore marker names —
 *  what a real write following a restore would carry. Spinning instead of
 *  faking a future ts keeps the case honest: the window is decided by real
 *  clock order, which is exactly what the code compares. */
const waitPastMarker = (): string => {
  const marker = readRestoreMarker(guard, workspace().dataDir);
  assert.ok(marker, 'the scenario must leave a marker');
  const bound = Math.max(marker.untilTs, marker.at ?? marker.untilTs);
  while (Date.now() <= bound) { /* spin a millisecond or two */ }
  return new Date(Date.now()).toISOString();
};

test('a restore in effect makes the ordinary heal say none instead of undoing it (R1)', () => {
  const { asOf } = restoredScenario();
  assert.deepEqual(loadProjectsState(guard, workspace().dataDir).state, asOf, 'restore wrote the as-of view');

  const synced = syncProjectsState(guard, workspace().dataDir);
  assert.equal(synced.action, 'none');
  assert.equal(synced.reason, 'restore in effect');

  // the restored view is still there: seq did not jump back to the journal's
  // watermark and the close did not reappear
  const after = loadProjectsState(guard, workspace().dataDir).state;
  assert.deepEqual(after, asOf);
  assert.equal(after.seq, 1);
  assert.equal(after.projects[0]!.closedAt, null, 'the later close must not come back');

  // and the marker confirms it, so verify's disagreement stays a known state
  const marker = readRestoreMarker(guard, workspace().dataDir);
  assert.ok(marker, 'restore must leave a marker');
  assert.equal(marker.untilTs, Date.parse(new Date(Date.parse(T1) + 30_000).toISOString()));

  const lines = readAuditLines<{ event?: string; action?: string; reason?: string }>(auditPath())
    .filter((l) => l.event === 'projects_state_reconciled');
  assert.equal(lines[lines.length - 1]!.action, 'none');
  assert.equal(lines[lines.length - 1]!.reason, 'restore in effect');
});

test('a fold is refused while a restore is in effect, and succeeds once it retires (R2/R5)', () => {
  const { asOf } = restoredScenario();
  const journalBefore = fs.readFileSync(journalFilePath(workspace().dataDir), 'utf8');
  const snapshotsBefore = listSnapshots(guard, workspace().dataDir).map((s) => s.path).sort();

  const refused = snapshotProfile(guard, workspace().dataDir);
  assert.equal(refused.ok, false);
  assert.equal((refused as { reason?: string }).reason, 'restore in effect');
  // nothing was written and nothing was folded away: the fold that would have
  // moved these records into a shard (and stamped baselineTs past them, so the
  // project events could never be replayed again) must not happen
  assert.equal(fs.readFileSync(journalFilePath(workspace().dataDir), 'utf8'), journalBefore, 'the live journal must be untouched');
  assert.deepEqual(listSnapshots(guard, workspace().dataDir).map((s) => s.path).sort(), snapshotsBefore, 'no snapshot may be added');
  assert.deepEqual(loadProjectsState(guard, workspace().dataDir).state, asOf);

  // retire the restore, then the fold is ordinary again — and the close the
  // project events carry survives it
  const newest = Date.parse(new Date(Date.parse(T1) + 10 * DAY).toISOString());
  restoreAt(guard, workspace().dataDir, new Date(newest).toISOString());
  const folded = snapshotProfile(guard, workspace().dataDir);
  assert.equal(folded.ok, true);
  const snap = readSnapshotFile(guard, snapshotFilePath(workspace().dataDir))!;
  const snapProjects = snap.projects as ProjectsState;
  assert.equal(snapProjects.projects[0]!.closedAt !== null, true, 'the close is still there after a legal fold');
  assert.equal(snapProjects.seq, 2);
});

test('the marker protects the restore only: genuine lag is still healed (R3c)', () => {
  // no restore at all — a plain lost write (projection stopped at seq 0)
  writeJournalLines([
    record(T1, [], [touch('proj-alpha', T1)]),
    record(T2, [], [touch('proj-beta', T2)]),
  ]);
  saveProjectsState(guard, workspace().dataDir, { version: 1, seq: 0, projects: [] });
  assert.equal(readRestoreMarker(guard, workspace().dataDir), null);

  const healed = syncProjectsState(guard, workspace().dataDir);
  assert.equal(healed.action, 'rewritten', 'without a restore the heal must still run');
  assert.equal(healed.seqDisk, 0);
  assert.equal(healed.seqReplay, 2);
  assert.equal(loadProjectsState(guard, workspace().dataDir).state.seq, 2);
});

test('restore --at now retires the marker, so the heal resumes (R1)', () => {
  restoredScenario();
  assert.ok(readRestoreMarker(guard, workspace().dataDir), 'armed by the past restore');

  const newest = Date.parse(new Date(Date.parse(T1) + 10 * DAY).toISOString());
  restoreAt(guard, workspace().dataDir, new Date(newest).toISOString());
  assert.equal(readRestoreMarker(guard, workspace().dataDir), null, 'restoring to now retires the marker');

  const synced = syncProjectsState(guard, workspace().dataDir);
  assert.notEqual(synced.action, 'failed');
  assert.equal(loadProjectsState(guard, workspace().dataDir).state.seq, 2, 'the view is current again');
});

// ── 6b. the maintenance beat actually calls the heal (rework R4) ────────────
// Without this, phases.ts's one-line wiring could be deleted and every suite
// would still pass: the beat is the only thing that runs the heal in production.

test('maintenancePhase heals a stale projection on a real beat (R4)', async () => {
  writeJournalLines([
    record(T1, [], [touch('proj-alpha', T1)]),
    record(T2, [], [touch('proj-beta', T2)]),
    record(T3, [], [touch('proj-alpha', T3)]),
  ]);
  // Fold FIRST so the beat's own snapshot step is a no-op (today's snapshot
  // exists, the journal is far below the line threshold). Without this the
  // fold's projection write would heal the file and the assertion would pass
  // even with the beat's syncProjectsState line deleted — the false green the
  // review found. The stale projection has to be created AFTER the fold.
  snapshotProfile(guard, workspace().dataDir);
  saveProjectsState(guard, workspace().dataDir, { version: 1, seq: 0, projects: [] });

  const { maintenancePhase } = await import('../src/core/orchestrator/phases.js');
  const ctl = new AbortController();
  const bc = {
    deps: { guard, paths: workspace(), policy },
    agent: null,
    now: Date.now(),
    signal: ctl.signal,
  } as unknown as Parameters<typeof maintenancePhase>[0];
  await maintenancePhase(bc);

  const healed = loadProjectsState(guard, workspace().dataDir);
  assert.equal(healed.state.seq, 3, 'the beat must repair the projection');
  assert.deepEqual(healed.state, replayJournal(guard, workspace().dataDir).projects);
});

test('a whole maintenance beat leaves the restored view alone (R3b)', async () => {
  const { asOf } = restoredScenario();
  const { maintenancePhase } = await import('../src/core/orchestrator/phases.js');
  const ctl = new AbortController();
  await maintenancePhase({
    deps: { guard, paths: workspace(), policy },
    agent: null,
    now: Date.now(),
    signal: ctl.signal,
  } as unknown as Parameters<typeof maintenancePhase>[0]);

  assert.deepEqual(loadProjectsState(guard, workspace().dataDir).state, asOf, 'the beat must not un-restore the projection');
  assert.equal(loadProjectsState(guard, workspace().dataDir).state.seq, 1);
  // and the profile half is still as-of: the two halves keep describing the
  // same instant, which was the whole defect
  assert.equal(replayJournal(guard, workspace().dataDir).doc.partitions.interest!.entries.length, 2);
  const { loadProfile } = await import('../src/profile/store.js');
  assert.equal(loadProfile(guard, profileFilePath(workspace().dataDir)).partitions.interest!.entries.length, 1);
});

test('work done after a restore lands on top of the as-of view, and the undone close stays undone (R6a)', () => {
  const { asOf } = restoredScenario();
  // a project write AFTER the restore: its journal ts is a WRITE time, later
  // than the restore instants, so it belongs on top of the as-of view
  const afterTs = waitPastMarker();
  fs.appendFileSync(journalFilePath(workspace().dataDir), record(afterTs, [], [touch('proj-beta', afterTs)]) + '\n', 'utf8');

  const synced = syncProjectsState(guard, workspace().dataDir);
  assert.equal(synced.action, 'rewritten', 'the new event must be folded onto the restored view');

  const disk = loadProjectsState(guard, workspace().dataDir).state;
  const alpha = disk.projects.find((p) => p.id === 'proj-alpha');
  const beta = disk.projects.find((p) => p.id === 'proj-beta');
  assert.ok(beta, 'the post-restore touch must be on disk');
  assert.ok(alpha);
  assert.equal(alpha!.closedAt, null, 'the close the restore undid must NOT come back');
  assert.equal(disk.seq, asOf.seq + 1);

  // ...and now that the file carries the post-restore work, the restore is
  // still in effect: a second beat has nothing left to do
  const again = syncProjectsState(guard, workspace().dataDir);
  assert.equal(again.action, 'none');
  assert.equal(again.reason, 'restore in effect');
  assert.deepEqual(loadProjectsState(guard, workspace().dataDir).state, disk);
});

test('restore --at now after post-restore work puts both halves back on the full replay (R6b)', () => {
  restoredScenario();
  const afterTs = waitPastMarker();
  fs.appendFileSync(journalFilePath(workspace().dataDir), record(afterTs, [], [touch('proj-beta', afterTs)]) + '\n', 'utf8');
  syncProjectsState(guard, workspace().dataDir);

  restoreAt(guard, workspace().dataDir, new Date(Date.parse(afterTs)).toISOString());
  assert.equal(readRestoreMarker(guard, workspace().dataDir), null);

  assert.deepEqual(
    loadProjectsState(guard, workspace().dataDir).state,
    replayJournal(guard, workspace().dataDir).projects,
    'the projection is the full replay again',
  );
  const synced = syncProjectsState(guard, workspace().dataDir);
  assert.equal(synced.action, 'unchanged');
});
