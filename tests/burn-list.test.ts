// H-19: the burn list and the migrate list must not drift apart again. v1
// shipped two hardcoded lists and one drifted; v1.9.0 then added memory files
// (seed reports, preference stats, journal snapshot, cursors, weekly reports)
// that the burn list never learned about. These tests pin the two invariants
// that cost us the most: everything migrated is also burned, and the journal
// rotation shards (PLAINTEXT profile history) are actually removed.

import { sandboxDir } from './_sandbox.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createPathGuard } from '../src/core/path-guard.js';
import { initWorkspace, resetWorkspaceForTest, workspace } from '../src/core/paths.js';
import { BURN_LIST, executeBurn, planBurn } from '../src/vault/burn-list.js';
import { MIGRATE_FILES } from '../src/vault/migrate.js';

test('H-19: every migrated memory file is also on the burn list', () => {
  const files = new Set(BURN_LIST.flatMap((t) => (t.file ? [t.file] : [])));
  const prefixes = BURN_LIST.flatMap((t) => (t.prefix ? [t.prefix] : []));
  const dirs = BURN_LIST.flatMap((t) => (t.dir ? [t.dir] : []));
  const covered = (f: string): boolean =>
    files.has(f) || prefixes.some((p) => f.startsWith(p)) || dirs.some((d) => f.startsWith(`${d}/`));
  assert.deepEqual(
    MIGRATE_FILES.filter((f) => !covered(f)),
    [],
    'MIGRATE_FILES entries missing from BURN_LIST',
  );
});

test('HB-07: a burn shreds migration backups and staging leftovers, subdirs included', () => {
  const dir = sandboxDir('hb-burn-');
  process.env.HEARTBEAT_DATA_DIR = path.join(dir, 'data');
  resetWorkspaceForTest();
  initWorkspace();
  try {
    const guard = createPathGuard(workspace().dataDir);
    const dataDir = workspace().dataDir;
    // every file applyMigrationEntries overwrites is copied to
    // <abs>.bak-migrate-<stamp> — the OLD memory, sitting right next to it,
    // and the staging leftover is the same data, only younger
    const top = path.join(dataDir, 'ledger.md.bak-migrate-20261017000000');
    const nested = path.join(dataDir, 'weekly', 'profile.json.bak-migrate-20261017000000');
    const staging = path.join(dataDir, 'profile_journal.jsonl.incoming-20261017000000');
    fs.mkdirSync(path.dirname(nested), { recursive: true });
    fs.writeFileSync(top, 'x', 'utf8');
    fs.writeFileSync(nested, 'x', 'utf8');
    fs.writeFileSync(staging, 'x', 'utf8');

    const res = executeBurn(guard, workspace());
    assert.equal(fs.existsSync(top), false);
    assert.equal(fs.existsSync(nested), false);
    assert.equal(fs.existsSync(staging), false);
    assert.ok(res.burned.includes('ledger.md.bak-migrate-20261017000000'));
    assert.ok(res.burned.includes('weekly/profile.json.bak-migrate-20261017000000'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.HEARTBEAT_DATA_DIR;
    resetWorkspaceForTest();
  }
});

test('2.3.0: book migration backups are burned (plaintext ledger/corrections copies)', () => {
  const dir = sandboxDir('hb-burn-');
  process.env.HEARTBEAT_DATA_DIR = path.join(dir, 'data');
  resetWorkspaceForTest();
  initWorkspace();
  try {
    const guard = createPathGuard(workspace().dataDir);
    const dataDir = workspace().dataDir;
    const plain = path.join(dataDir, 'ledger.md.bak-20261117-150912');
    const collision = path.join(dataDir, 'corrections.md.bak-20261117-150912-1');
    fs.writeFileSync(plain, 'x', 'utf8');
    fs.writeFileSync(collision, 'x', 'utf8');

    const res = executeBurn(guard, workspace());
    assert.equal(fs.existsSync(plain), false);
    assert.equal(fs.existsSync(collision), false);
    assert.ok(res.burned.includes('ledger.md.bak-20261117-150912'));
    assert.ok(res.burned.includes('corrections.md.bak-20261117-150912-1'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.HEARTBEAT_DATA_DIR;
    resetWorkspaceForTest();
  }
});

test('H-19: a burn shreds the journal archive shards too', () => {
  const dir = sandboxDir('hb-burn-');
  process.env.HEARTBEAT_DATA_DIR = path.join(dir, 'data');
  resetWorkspaceForTest();
  initWorkspace();
  try {
    const guard = createPathGuard(workspace().dataDir);
    const shard = path.join(workspace().dataDir, 'profile_journal.archive-20261005T040000.jsonl');
    fs.writeFileSync(shard, '{"ts":"2026-10-05T04:00:00.000Z","applied":[]}\n', 'utf8');

    const res = executeBurn(guard, workspace());
    assert.ok(res.burned.includes('profile_journal.archive-20261005T040000.jsonl'));
    assert.equal(fs.existsSync(shard), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.HEARTBEAT_DATA_DIR;
    resetWorkspaceForTest();
  }
});

// ── v2.5.0 B5: the project projection's restore-time backup is memory ───────
// store.ts restoreAt copies projects-state.json to
// `projects-state.json.before-restore-<14-digit stamp>[-N]` before overwriting
// it (same discipline as profile.json). That copy holds project ids, renewal
// times and closed-record markers — a burn that skipped it left "what the user
// was working on" readable, so the privacy wipe had a hole (DESIGN-NEXT §7 /
// §9-F26). The pattern must stay narrow: the canonical projects-state.json is
// burned by its own row, not by this family.
const PROJECTS_RESTORE_BACKUP_RE = /^projects-state\.json\.before-restore-\d{14}(-\d+)?$/;

test('B5: a burn shreds projects-state.json.before-restore backups (-N collision too)', () => {
  const dir = sandboxDir('hb-burn-');
  process.env.HEARTBEAT_DATA_DIR = path.join(dir, 'data');
  resetWorkspaceForTest();
  initWorkspace();
  try {
    const guard = createPathGuard(workspace().dataDir);
    const dataDir = workspace().dataDir;
    const plain = path.join(dataDir, 'projects-state.json.before-restore-20261129080028');
    const collision = path.join(dataDir, 'projects-state.json.before-restore-20261129080028-2');
    const live = path.join(dataDir, 'projects-state.json');
    fs.writeFileSync(plain, '{"projects":[]}', 'utf8');
    fs.writeFileSync(collision, '{"projects":[]}', 'utf8');
    fs.writeFileSync(live, '{"projects":[]}', 'utf8');

    const res = executeBurn(guard, workspace());
    assert.equal(fs.existsSync(plain), false);
    assert.equal(fs.existsSync(collision), false);
    assert.ok(res.burned.includes('projects-state.json.before-restore-20261129080028'));
    assert.ok(res.burned.includes('projects-state.json.before-restore-20261129080028-2'));
    // the live projection keeps its own row
    assert.equal(fs.existsSync(live), false);
    assert.ok(res.burned.includes('projects-state.json'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.HEARTBEAT_DATA_DIR;
    resetWorkspaceForTest();
  }
});

test('B5: the projects-state restore-backup pattern does not over-reach', () => {
  const dir = sandboxDir('hb-burn-');
  process.env.HEARTBEAT_DATA_DIR = path.join(dir, 'data');
  resetWorkspaceForTest();
  initWorkspace();
  try {
    const guard = createPathGuard(workspace().dataDir);
    const dataDir = workspace().dataDir;
    // Shapes that must NOT be treated as a restore backup of the projection:
    // 13-digit stamp, trailing junk after -N, a non-numeric collision suffix,
    // a stamp that is not 14 digits, and the name not at the start.
    const survivors = [
      'projects-state.json.before-restore-2026112908002',
      'projects-state.json.before-restore-20261129080028-x',
      'projects-state.json.before-restore-20261129080028-1-2',
      'projects-state.json.before-restore-x20261129080028',
      'x-projects-state.json.before-restore-20261129080028',
    ];
    for (const name of survivors) fs.writeFileSync(path.join(dataDir, name), 'x', 'utf8');

    const res = executeBurn(guard, workspace());
    for (const name of survivors) {
      assert.equal(fs.existsSync(path.join(dataDir, name)), true, `${name} must survive a burn`);
      assert.ok(!res.burned.includes(name), `${name} must not be burned`);
    }
    // exactly one row owns the backup family, and no match row swallows the
    // canonical file (whose row is a plain `file` target)
    const owners = BURN_LIST.filter((t) => t.match && new RegExp(t.match.source).test('projects-state.json.before-restore-20261129080028'));
    assert.equal(owners.length, 1);
    const ownerSource = owners[0]?.match?.source ?? '';
    assert.equal(ownerSource, PROJECTS_RESTORE_BACKUP_RE.source);
    const canonMatchRows = BURN_LIST.filter((t) => t.match && new RegExp(t.match.source).test('projects-state.json'));
    assert.deepEqual(canonMatchRows, [], 'no match target may claim the canonical projects-state.json');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.HEARTBEAT_DATA_DIR;
    resetWorkspaceForTest();
  }
});

test('B5: plan shows the projects-state restore-backup target and whether it exists', () => {
  const dir = sandboxDir('hb-burn-');
  process.env.HEARTBEAT_DATA_DIR = path.join(dir, 'data');
  resetWorkspaceForTest();
  initWorkspace();
  try {
    const guard = createPathGuard(workspace().dataDir);
    const dataDir = workspace().dataDir;
    const row = (plan: ReturnType<typeof planBurn>) =>
      plan.filter((p) => p.target.match && new RegExp(p.target.match.source).source === PROJECTS_RESTORE_BACKUP_RE.source);
    assert.equal(row(planBurn(guard, workspace())).length, 1);
    assert.equal(row(planBurn(guard, workspace()))[0]?.exists ?? null, false);

    fs.writeFileSync(path.join(dataDir, 'projects-state.json.before-restore-20261129080028-1'), 'x', 'utf8');
    const plan = row(planBurn(guard, workspace()));
    assert.equal(plan.length, 1);
    assert.equal(plan[0]?.exists ?? null, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.HEARTBEAT_DATA_DIR;
    resetWorkspaceForTest();
  }
});
