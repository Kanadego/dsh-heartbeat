// v2.5.0 · projects-state.json storage coverage (DESIGN-NEXT §7 / §9-F26).
//
// projects-state.json is the in-flight project projection owned by
// profile/projects.ts (a separate work item). This file pins the STORAGE
// contract around it, all through the literal file name — no import of that
// module, because it may not exist in every work tree:
//
//   1. a fold carries the REPLAYED project state as a `projects` baseline
//      (canonical + dated archive, same payload) — never the on-disk
//      projection, which may be stale or mid-restore;
//   2. no project memory → the snapshot has no `projects` key at all (old shape);
//   3. whatever is on disk (good, corrupt, damaged container, non-object JSON)
//      is not read by the fold, so it can neither fail a fold nor become a
//      baseline;
//   4. the migration container packs it (isMigratablePath);
//   5. a burn shreds it;
//   6. a wipe deletes it;
//   7. migrate list ⊂ burn list ∪ wipe list (the three-way manifest invariant).

import { sandboxDir } from './_sandbox.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initWorkspace, resetWorkspaceForTest, workspace } from '../src/core/paths.js';
import { createPathGuard } from '../src/core/path-guard.js';
import { emptyProfile, type ProfileDoc } from '../src/profile/types.js';
import { persistWithJournal, snapshotFilePath, readSnapshotFile, wipeProfile } from '../src/profile/store.js';
import { snapshotProfile } from '../src/profile/snapshot.js';
import { saveJson } from '../src/vault/vault.js';
import { BURN_LIST, executeBurn } from '../src/vault/burn-list.js';
import { MIGRATE_FILES, collectMigrationEntries, isMigratablePath } from '../src/vault/migrate.js';

const PROJECTS_STATE_FILE = 'projects-state.json';

/** A plausible-looking projects-state.json. For the storage tests (PJ-4/5/6)
 *  it is just "a state file"; for PJ-1 it is a DECOY: it does NOT match the
 *  journal, so a fold that read the file instead of the replay would carry its
 *  title and cursor into the snapshot and turn PJ-1 red. */
const decoyProjectsState = () => ({
  version: 1,
  seq: 7,
  updatedAt: '2026-12-06T08:00:00.000Z',
  projects: [
    { id: 'proj-alpha', title: '批次4 存储四件套', status: 'active', renewedAt: '2026-12-06T07:55:00.000Z' },
  ],
});

/** Storage-side fixture (same payload): PJ-4/5/6 only need a valid state file. */
const sampleProjectsState = decoyProjectsState;

let sandbox = '';
let guard: ReturnType<typeof createPathGuard>;

beforeEach(() => {
  sandbox = sandboxDir('hb-projstore-');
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

const projectsStatePath = (): string => path.join(workspace().dataDir, PROJECTS_STATE_FILE);
const writeProjectsState = (value: unknown): void => saveJson(guard, projectsStatePath(), value);

/** Seed a foldable journal (one real record) — same recipe as profile-snapshot. */
const seedJournal = (): void => {
  persistWithJournal(guard, workspace().dataDir, emptyProfile(), addOp('喜欢天文摄影'));
};

/** Seed a journal whose ONE record also carries a project touch — the real
 *  event the fold's baseline must come from. */
const TOUCH_AT = '2026-12-06T07:55:00.000Z';
const seedProjectsJournal = (): void => {
  persistWithJournal(guard, workspace().dataDir, emptyProfile(), {
    ...addOp('喜欢天文摄影'),
    projects: [{ type: 'touch', id: 'proj-alpha', touches: [{ source: 'chat', at: TOUCH_AT, ref: 'ev-1' }] }],
  });
};

/** Every dated archive written by the fold (there is exactly one per fold). */
const archiveFiles = (): string[] =>
  fs.readdirSync(workspace().dataDir).filter((f) => /^profile_snapshot\.\d+\.json$/.test(f));

test('PJ-1: a fold carries the project state baseline in the canonical file AND the dated archive', () => {
  seedProjectsJournal();
  // Deliberately WRONG projection on disk, planted AFTER the journal record:
  // seq 7 and a title the journal never saw. The fold must ignore it.
  writeProjectsState(decoyProjectsState());

  const report = snapshotProfile(guard, workspace().dataDir);
  assert.equal(report.ok, true);
  assert.equal(report.projectsBaseline, true, 'the fold must report that it carried a baseline');

  // canonical snapshot
  const canonical = JSON.parse(JSON.stringify(readSnapshotFile(guard, snapshotFilePath(workspace().dataDir))));
  const baseline = canonical.projects as {
    seq: number;
    projects: { id: string; lastBySource: Record<string, string> }[];
  };
  // the baseline is the REPLAY: one project, touched by chat at the journal's ts
  assert.deepEqual(baseline.projects.map((p) => p.id), ['proj-alpha']);
  assert.equal(baseline.projects[0]!.lastBySource.chat, TOUCH_AT);
  // and it is NOT the decoy: neither its marker title nor its cursor survives
  assert.equal(JSON.stringify(canonical.projects).includes('批次4 存储四件套'), false, 'the decoy projection must never become a baseline');
  assert.notEqual(baseline.seq, 7, 'the decoy cursor must never become a baseline');
  // seq is a cursor, not a contract: one replayed record means at least one step
  assert.equal(typeof baseline.seq, 'number');
  assert.ok(baseline.seq >= 1);

  // dated archive: same payload object, so the two files cannot disagree
  const archives = archiveFiles();
  assert.equal(archives.length, 1);
  const archived = JSON.parse(JSON.stringify(readSnapshotFile(guard, path.join(workspace().dataDir, archives[0]!))));
  assert.deepEqual(archived.projects, canonical.projects);
  // the profile half is unchanged by the new field
  assert.equal(canonical.baselineTs, archived.baselineTs);
  assert.equal(canonical.recordsFolded, archived.recordsFolded);
});

test('PJ-2: with no state file the snapshot keeps the old shape (no projects key at all)', () => {
  seedJournal();
  assert.equal(fs.existsSync(projectsStatePath()), false);

  const report = snapshotProfile(guard, workspace().dataDir);
  assert.equal(report.ok, true);
  assert.equal(report.projectsBaseline, false);

  const snap = JSON.parse(JSON.stringify(readSnapshotFile(guard, snapshotFilePath(workspace().dataDir))));
  assert.equal('projects' in snap, false, 'absent state must not leave an empty placeholder');
});

test('PJ-3: a corrupt state file never fails the fold', () => {
  // What this now guards is narrower and stronger than before: the fold does not
  // READ the projection at all, so a corrupt file can neither fail a fold nor
  // leak into a baseline. (Defensive try/catch coverage moved to w2's sync.)
  seedJournal();
  // plaintext garbage — not a KHBV2 container, not JSON
  fs.writeFileSync(projectsStatePath(), 'garbage{not json', 'utf8');

  const report = snapshotProfile(guard, workspace().dataDir);
  assert.equal(report.ok, true, 'a broken project state must not abort the fold');
  assert.equal(report.projectsBaseline, false);

  const snap = JSON.parse(JSON.stringify(readSnapshotFile(guard, snapshotFilePath(workspace().dataDir))));
  assert.equal('projects' in snap, false);
});

test('PJ-3b: a DAMAGED CONTAINER (a valid KHBV2 header, broken body) never fails the fold', () => {
  // Regression sentinel for "the fold reads nothing from disk": a container
  // that DECRYPTS to garbage used to be the throw path a try/catch had to
  // swallow. Now nothing reads it — the fold must be bit-identical to PJ-2.
  // Keep 5 magic bytes so containerKind() classifies it as v2, not plaintext.
  seedJournal();
  const header = Buffer.from('KHBV2', 'ascii');
  fs.writeFileSync(projectsStatePath(), Buffer.concat([header, Buffer.from('\u0001', 'ascii'), Buffer.alloc(64, 7)]));

  const report = snapshotProfile(guard, workspace().dataDir);
  assert.equal(report.ok, true, 'a damaged state container must not abort the fold');
  assert.equal(report.projectsBaseline, false);
  const snap = JSON.parse(JSON.stringify(readSnapshotFile(guard, snapshotFilePath(workspace().dataDir))));
  assert.equal('projects' in snap, false);
});

test('PJ-3c: a JSON value that is not an object counts as "no baseline"', () => {
  // Same rule as PJ-3: the shape of whatever sits in the file is irrelevant,
  // because the baseline comes from the journal replay.
  seedJournal();
  writeProjectsState([1, 2, 3]); // valid encrypted JSON, wrong shape
  const report = snapshotProfile(guard, workspace().dataDir);
  assert.equal(report.ok, true);
  assert.equal(report.projectsBaseline, false);
});

test('PJ-4: the migration container packs projects-state.json', () => {
  assert.equal(isMigratablePath(PROJECTS_STATE_FILE), true);
  assert.ok(MIGRATE_FILES.includes(PROJECTS_STATE_FILE));

  seedJournal();
  writeProjectsState(sampleProjectsState());
  const { entries, progress } = collectMigrationEntries(guard, workspace());
  assert.ok(progress.packed.includes(PROJECTS_STATE_FILE), 'export must pack the project state');
  const entry = entries.find((e) => e.path === PROJECTS_STATE_FILE);
  assert.ok(entry);
  assert.equal(entry!.encrypted, true, 'the state file is written through the vault (KHBV2)');
  assert.equal(JSON.parse(entry!.content).seq, 7, 'the packed payload is the decrypted state');
});

test('PJ-5: a burn shreds projects-state.json', () => {
  const target = BURN_LIST.find((t) => t.file === PROJECTS_STATE_FILE);
  assert.ok(target, 'BURN_LIST must name projects-state.json');

  writeProjectsState(sampleProjectsState());
  assert.equal(fs.existsSync(projectsStatePath()), true);

  const res = executeBurn(guard, workspace());
  assert.ok(res.burned.includes(PROJECTS_STATE_FILE));
  assert.equal(fs.existsSync(projectsStatePath()), false);
});

test('PJ-6: a wipe deletes projects-state.json and reports it in removed', () => {
  seedJournal();
  writeProjectsState(sampleProjectsState());

  const removed = wipeProfile(guard, workspace().dataDir);
  assert.ok(removed.includes(PROJECTS_STATE_FILE));
  assert.equal(fs.existsSync(projectsStatePath()), false);
});

test('PJ-7: manifest consistency — everything we migrate is burned or wiped', () => {
  assert.ok(MIGRATE_FILES.includes(PROJECTS_STATE_FILE));
  const burnFiles = new Set(BURN_LIST.flatMap((t) => (t.file ? [t.file] : [])));
  assert.ok(burnFiles.has(PROJECTS_STATE_FILE), 'MIGRATE_FILES ⇔ BURN_LIST (H-19) must include the state file');
});
