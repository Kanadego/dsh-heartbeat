import { sandboxDir } from './_sandbox.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  writePulseStream,
  presenceOf,
  probeIdleSeconds,
  IDLE_AWAY_SECONDS,
  IDLE_FLOOR_SECONDS,
  type EnvSnapshot,
} from '../src/env/envpulse.js';
import { initWorkspace, resetWorkspaceForTest, workspace } from '../src/core/paths.js';
import { createPathGuard } from '../src/core/path-guard.js';
import { executeBurn } from '../src/vault/burn-list.js';
import { readAuditLines, pruneAuditFile } from '../src/core/audit-log.js';
import { FALLBACK_RULES, loadBusyRules, type BusyRules } from '../src/gate/busy-rules.js';

// §12 #3: the raw pulse stream (logs/envpulse.jsonl) appends one line per
// beat and is pruned by envPulseHours. writePulseStream is a pure side effect
// (no PowerShell spawn), so this test needs no real environment.

let dir = '';
let paths: { logsDir: string; dataDir: string };

const snapshot: EnvSnapshot = {
  takenAt: '2026-09-06T10:00:00.000Z',
  idleSeconds: 42,
  presence: 'present',
  windowClass: 'idle',
  daypart: 'morning',
  weekday: 'Sunday',
  isWeekend: true,
  festival: null,
};

beforeEach(() => {
  dir = sandboxDir('hb-envpulse-');
  paths = { logsDir: path.join(dir, 'logs'), dataDir: dir };
});

after(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

test('writePulseStream appends one JSONL line with all aggregate fields', () => {
  writePulseStream(paths as never, snapshot);
  const lines = readAuditLines<{ event: string; takenAt: string; idleSeconds: number; windowClass: string }>(
    path.join(paths.logsDir, 'envpulse.jsonl'),
  );
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.event, 'pulse');
  assert.equal(lines[0]!.takenAt, snapshot.takenAt);
  assert.equal(lines[0]!.idleSeconds, 42);
  assert.equal(lines[0]!.windowClass, 'idle');
});

test('writePulseStream appends (never overwrites) across beats', () => {
  writePulseStream(paths as never, snapshot);
  writePulseStream(paths as never, { ...snapshot, takenAt: '2026-09-06T12:00:00.000Z', idleSeconds: 999 });
  const lines = readAuditLines<{ idleSeconds: number; takenAt: string }>(
    path.join(paths.logsDir, 'envpulse.jsonl'),
  );
  assert.equal(lines.length, 2);
  assert.equal(lines[0]!.idleSeconds, 42);
  assert.equal(lines[1]!.idleSeconds, 999);
});

test('stream lines are prunable by envPulseHours through the shared audit path', () => {
  const old = new Date(Date.now() - 100 * 3600 * 1000).toISOString();
  const file = path.join(paths.logsDir, 'envpulse.jsonl');
  fs.mkdirSync(paths.logsDir, { recursive: true });
  fs.writeFileSync(file, [
    JSON.stringify({ ts: old, event: 'pulse', takenAt: old, idleSeconds: 1 }),
    JSON.stringify({ ts: new Date().toISOString(), event: 'pulse', takenAt: new Date().toISOString(), idleSeconds: 2 }),
    '',
  ].join('\n'), 'utf8');
  const removed = pruneAuditFile(file, 48 * 3600 * 1000);
  assert.equal(removed, 1);
  const lines = readAuditLines<{ idleSeconds: number }>(file);
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.idleSeconds, 2);
});

// ── v2.5 F1 sibling: a burned data/tmp must not ENOENT the probes ────────

test('v2.5 F1 sibling: the idle probe re-creates data/tmp after a burn', async () => {
  const sb = sandboxDir('hb-envpulse-burn-');
  process.env.HEARTBEAT_DATA_DIR = path.join(sb, 'data');
  resetWorkspaceForTest();
  initWorkspace();
  const g = createPathGuard(workspace().dataDir);
  try {
    const wp = workspace();
    executeBurn(g, wp, { all: true });
    assert.equal(fs.existsSync(wp.tmpDir), false, 'the burn removed data/tmp');
    const idle = await probeIdleSeconds(g, wp);
    assert.equal(typeof idle, 'number');
    assert.equal(fs.existsSync(wp.tmpDir), true, 'the idle probe re-created data/tmp');
  } finally {
    delete process.env.HEARTBEAT_DATA_DIR;
    resetWorkspaceForTest();
    fs.rmSync(sb, { recursive: true, force: true });
  }
});

// ── H-68: the thresholds live in busy-rules.json ─────────────────────────

test('H-68: presenceOf reads the configured thresholds, not the constants', () => {
  // no rules object -> the exported constants stay in charge (old behaviour)
  assert.equal(presenceOf(IDLE_AWAY_SECONDS, 'idle'), 'away');
  assert.equal(presenceOf(IDLE_AWAY_SECONDS - 1, 'idle'), 'present');
  assert.equal(presenceOf(IDLE_FLOOR_SECONDS - 1, 'busy'), 'active');
  assert.equal(presenceOf(IDLE_FLOOR_SECONDS - 1, 'idle'), 'present');
  assert.equal(presenceOf(-1, 'busy'), 'unknown');

  const rules: BusyRules = {
    ...FALLBACK_RULES,
    rules: { ...FALLBACK_RULES.rules, idle_away_seconds: 60, idle_floor_seconds: 5 },
  };
  assert.equal(presenceOf(60, 'idle', rules), 'away');
  assert.equal(presenceOf(59, 'idle', rules), 'present');
  assert.equal(presenceOf(5, 'idle', rules), 'present');
  assert.equal(presenceOf(4, 'busy', rules), 'active');
  assert.equal(presenceOf(4, 'idle', rules), 'present');
});

test('H-68: loadBusyRules backfills a partial rules block from the factory defaults', () => {
  const cfg = sandboxDir('hb-busy-');
  assert.deepEqual(loadBusyRules(cfg).rules, FALLBACK_RULES.rules);

  // `busy` / `idle` are required by loadBusyRules; only the rules block is partial
  fs.writeFileSync(path.join(cfg, 'busy-rules.json'), JSON.stringify({ busy: {}, idle: {}, rules: { idle_away_seconds: 99 } }), 'utf8');
  const partial = loadBusyRules(cfg);
  assert.equal(partial.rules.idle_away_seconds, 99);
  assert.equal(partial.rules.idle_floor_seconds, FALLBACK_RULES.rules.idle_floor_seconds);
  assert.equal(partial.rules.focus_stable_seconds, FALLBACK_RULES.rules.focus_stable_seconds);
});

// ── v2.5 error boundary (gpt-6.2-sol): a failing mkdir must not escape ───
// ensureTmpDir() is best effort. Before this fix its call sat outside every
// entry's try block, so EACCES/EPERM/disk-full turned a graceful probe into a
// rejected promise. The stub below is the smallest reproduction: the window is
// gone (post-burn) AND cannot be re-created.

test('v2.5 error boundary: the idle probe returns -1 when data/tmp cannot be created', async (t) => {
  const sb = sandboxDir('hb-envpulse-mkdirfail-');
  process.env.HEARTBEAT_DATA_DIR = path.join(sb, 'data');
  resetWorkspaceForTest();
  initWorkspace();
  const g = createPathGuard(workspace().dataDir);
  const wp = workspace();
  executeBurn(g, wp, { all: true });
  assert.equal(fs.existsSync(wp.tmpDir), false, 'the burn removed data/tmp');
  const mkdir = t.mock.method(fs, 'mkdirSync', () => {
    throw Object.assign(new Error(`EPERM: operation not permitted, mkdir '${wp.tmpDir}'`), { code: 'EPERM' });
  });
  try {
    const idle = await probeIdleSeconds(g, wp);
    assert.equal(idle, -1, 'a probe that cannot create the window degrades to -1 (no rejection)');
    assert.equal(fs.existsSync(wp.tmpDir), false, 'the swallowed mkdir did not pretend to succeed');
  } finally {
    mkdir.mock.restore();
    delete process.env.HEARTBEAT_DATA_DIR;
    resetWorkspaceForTest();
    fs.rmSync(sb, { recursive: true, force: true });
  }
});