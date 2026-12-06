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
  readSnapshotFile,
  rebuildProfile,
  replayJournal,
  restoreAt,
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
