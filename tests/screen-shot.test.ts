// HB-15 (2026-10-17 review): a screenshot on disk used to be treated as the
// current screen just because the file existed - a failed collection left last
// beat's picture in place and vision described it as "now". Option B (the
// user's call): with a failed collection the beat loses its picture, and the
// stale image is burnt. The stamp ties image and screen.json to one captured_at.

import { sandboxDir } from './_sandbox.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initWorkspace, resetWorkspaceForTest, workspace } from '../src/core/paths.js';
import { createPathGuard } from '../src/core/path-guard.js';
import { encryptFile, resetVaultKeyCacheForTest, saveJson } from '../src/vault/vault.js';
import { executeBurn } from '../src/vault/burn-list.js';
import {
  burnUnlocked,
  collectScreen,
  dropStaleShot,
  readScreenStamp,
  screenJpgPath,
  screenJsonPath,
  screenStampPath,
  shotIsCurrent,
  unlockShot,
} from '../src/screen/screenpulse.js';

const AT = '2026-10-17T05:41:00.000Z';
const OTHER = '2026-10-17T05:11:00.000Z';
const JPG = Buffer.from('pretend-this-is-a-jpeg-payload', 'utf8');

let sandbox = '';
let guard: ReturnType<typeof createPathGuard>;

beforeEach(() => {
  sandbox = sandboxDir('hb-shot-');
  process.env.HEARTBEAT_DATA_DIR = path.join(sandbox, 'data');
  resetWorkspaceForTest();
  initWorkspace();
  resetVaultKeyCacheForTest();
  guard = createPathGuard(workspace().dataDir);
});

after(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
  delete process.env.HEARTBEAT_DATA_DIR;
  resetWorkspaceForTest();
  resetVaultKeyCacheForTest();
});

/** Lay down an encrypted shot + snapshot; stamp === null leaves no stamp. */
function writeShot(capturedAt: string, stamp: string | null): void {
  const paths = workspace();
  const plain = path.join(paths.tmpDir, `shot-src-${Math.random().toString(36).slice(2)}.jpg`);
  fs.writeFileSync(plain, JPG);
  encryptFile(guard, plain, screenJpgPath(paths));
  fs.rmSync(plain, { force: true });
  saveJson(guard, screenJsonPath(paths), {
    title: 'T',
    process: 'p',
    pid: 1,
    rect: null,
    screen: null,
    focus: { title: 'T', process: 'p', pid: 1 },
    windows: [],
    captured_at: capturedAt,
  });
  if (stamp !== null) fs.writeFileSync(screenStampPath(paths), stamp, 'utf8');
}

test('HB-15: a shot whose stamp matches screen.json unlocks, and burns after use', () => {
  const paths = workspace();
  writeShot(AT, AT);
  assert.equal(readScreenStamp(paths), AT);
  assert.equal(shotIsCurrent(guard, paths), true);
  const view = unlockShot(guard, paths);
  assert.ok(view, 'the current shot is unlocked');
  assert.deepEqual(fs.readFileSync(view as string), JPG);
  burnUnlocked(guard, view as string);
  assert.equal(fs.existsSync(view as string), false, 'the plaintext view is burnt');
});

test('HB-15: a leftover shot from an earlier beat is refused', () => {
  const paths = workspace();
  writeShot(AT, OTHER);
  assert.equal(shotIsCurrent(guard, paths), false);
  assert.equal(unlockShot(guard, paths), null);
});

test('HB-15: a shot with no stamp at all is refused', () => {
  const paths = workspace();
  writeShot(AT, null);
  assert.equal(shotIsCurrent(guard, paths), false);
  assert.equal(unlockShot(guard, paths), null);
});

test('HB-15: a stamp without a snapshot is refused', () => {
  const paths = workspace();
  writeShot(AT, AT);
  fs.rmSync(screenJsonPath(paths), { force: true });
  assert.equal(shotIsCurrent(guard, paths), false);
  assert.equal(unlockShot(guard, paths), null);
});

test('v2.5 F1 sibling: a burn of data/tmp does not ENOENT the next collector attempt', async () => {
  const paths = workspace();
  executeBurn(guard, paths, { all: true });
  assert.equal(fs.existsSync(paths.tmpDir), false, 'the burn removed data/tmp');
  // An aborted beat still walks the collector's entry: the window must be
  // re-created before any write, and the aborted path returns cleanly.
  const ac = new AbortController();
  ac.abort();
  const sum = await collectScreen(guard, paths, Date.now(), 20, ac.signal);
  assert.equal(sum.ok, false);
  assert.equal(sum.error, 'aborted');
  assert.equal(fs.existsSync(paths.tmpDir), true, 'the collector re-created data/tmp');
});

/** Strip line/block comments so a "is the call wired?" source probe only sees
 *  real code — `// ensureTmpDir();` must never satisfy it (same matcher idea as
 *  vision.test.ts's M5 fix). */
function stripTsComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\w])\/\/[^\n]*/g, '$1');
}

/** Index of the first UNCOMMENTED `ensureTmpDir()` statement, or -1. */
function liveEnsureTmpDirIndex(body: string): number {
  return stripTsComments(body).search(/^\s*ensureTmpDir\(\);/m);
}

test('v2.5 F1 sibling: collectScreen wires ensureTmpDir before its first data/tmp use', () => {
  // Review r1 (M5 sibling): a bare indexOf matched the *text*, so commenting
  // the call out (`// ensureTmpDir();`) kept this green — a judgement that
  // survives a disabled implementation is not a judgement. Comments are
  // stripped before matching now, with an in-test mutation proving it.
  const src = fs.readFileSync(new URL('../src/screen/screenpulse.ts', import.meta.url), 'utf8');
  const start = src.indexOf('export async function collectScreen(');
  assert.ok(start >= 0, 'collectScreen exists in screenpulse.ts');
  const body = src.slice(start);
  const call = liveEnsureTmpDirIndex(body);
  assert.ok(call >= 0, 'collectScreen calls ensureTmpDir for real (an uncommented statement, not just text in a comment)');
  const write = stripTsComments(body).indexOf('path.join(paths.tmpDir');
  assert.ok(write >= 0, 'collectScreen still joins a path under data/tmp');
  assert.ok(call < write, `ensureTmpDir must precede the first path.join(paths.tmpDir (call@${call}, write@${write})`);

  // Self-check (the mutation that fooled the old bare-indexOf guard): comment
  // the real call out and this matcher must go red; a text search stays green.
  const demoted = body.replace(/^(\s*)ensureTmpDir\(\);$/m, '$1// ensureTmpDir();');
  assert.notEqual(demoted, body, 'the call line was found, so the demotion is a real mutation');
  assert.ok(demoted.includes('ensureTmpDir()'), 'the demoted text still contains the literal call (this is what fooled the old check)');
  assert.equal(liveEnsureTmpDirIndex(demoted), -1, 'a commented-out ensureTmpDir() must NOT satisfy the wiring check');
});

// ── v2.5 error boundary (gpt-6.2-sol): a failing mkdir must not escape ───
// The collector's ensureTmpDir() sits before its try/catch; before this fix a
// denied mkdir rejected out of collectScreen instead of its documented
// {ok:false, error} degradation.

test('v2.5 error boundary: collectScreen degrades to ok:false when data/tmp cannot be created', async (t) => {
  const paths = workspace();
  executeBurn(guard, paths, { all: true });
  assert.equal(fs.existsSync(paths.tmpDir), false, 'the burn removed data/tmp');
  const mkdir = t.mock.method(fs, 'mkdirSync', () => {
    throw Object.assign(new Error(`EPERM: operation not permitted, mkdir '${paths.tmpDir}'`), { code: 'EPERM' });
  });
  try {
    // An aborted beat still walks the collector's entry (no real PowerShell
    // spawn); what is under test is that the mkdir failure cannot reject.
    const ac = new AbortController();
    ac.abort();
    const sum = await collectScreen(guard, paths, Date.now(), 20, ac.signal);
    assert.equal(sum.ok, false, 'the collector degrades to ok:false instead of rejecting');
    assert.equal(typeof sum.error, 'string');
    assert.ok((sum.error ?? '').length > 0, 'the degraded summary carries an error');
    assert.equal(fs.existsSync(paths.tmpDir), false, 'the swallowed mkdir did not pretend to succeed');
  } finally {
    mkdir.mock.restore();
  }
});

test('HB-15 (B): dropStaleShot burns the image and its stamp', () => {
  const paths = workspace();
  writeShot(AT, AT);
  assert.equal(fs.existsSync(screenJpgPath(paths)), true);
  dropStaleShot(guard, paths);
  assert.equal(fs.existsSync(screenJpgPath(paths)), false, 'the stale image is gone');
  assert.equal(readScreenStamp(paths), '', 'its stamp is gone too');
  assert.equal(shotIsCurrent(guard, paths), false);
});

test('issue #18: shotIsCurrent and unlockShot refuse stale screenshots when now is supplied', () => {
  const paths = workspace();
  const capturedMs = Date.parse(AT);
  writeShot(AT, AT);
  // Within 30 min window: fresh
  assert.equal(shotIsCurrent(guard, paths, capturedMs + 5 * 60_000), true);
  const freshView = unlockShot(guard, paths, capturedMs + 5 * 60_000);
  assert.ok(freshView);
  burnUnlocked(guard, freshView as string);
  // Older than 30 min: refused as stale
  assert.equal(shotIsCurrent(guard, paths, capturedMs + 31 * 60_000), false);
  assert.equal(unlockShot(guard, paths, capturedMs + 31 * 60_000), null);
  // Far in the future (>60s clock skew): refused
  assert.equal(shotIsCurrent(guard, paths, capturedMs - 120_000), false);
});
