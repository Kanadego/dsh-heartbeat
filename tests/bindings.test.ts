// H-85: the bindings store had no test file of its own. It is the authority
// for "which sessions does the beat observe / speak into", edited from three
// sides (CLI, RPC card, hand), so its merge semantics deserve cover.

import { sandboxDir } from './_sandbox.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initWorkspace, resetWorkspaceForTest, workspace } from '../src/core/paths.js';
import { createPathGuard } from '../src/core/path-guard.js';
import {
  addBinding,
  bindingsFilePath,
  deliverTargets,
  loadBindings,
  observeTargets,
  removeBinding,
  releaseFocusBindings,
  saveBindings,
  setFocusBinding,
} from '../src/core/bindings.js';

let sandbox = '';
let guard: ReturnType<typeof createPathGuard>;
let settingsDir = '';

const read = () => JSON.parse(fs.readFileSync(bindingsFilePath(settingsDir), 'utf8')) as {
  bindings: { sessionId: string; deliver: boolean; observe: boolean; addedAt: string; auto?: boolean }[];
};

beforeEach(() => {
  sandbox = sandboxDir('hb-bind-');
  process.env.HEARTBEAT_DATA_DIR = path.join(sandbox, 'data');
  resetWorkspaceForTest();
  initWorkspace();
  guard = createPathGuard(workspace().dataDir);
  settingsDir = workspace().settingsDir;
});

after(() => {
  if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true });
});

test('loadBindings: a missing file is an empty list, never a throw', () => {
  assert.deepEqual(loadBindings(guard, settingsDir), { bindings: [] });
});

test('loadBindings: corrupt JSON and a missing field both degrade to empty', () => {
  fs.mkdirSync(settingsDir, { recursive: true });
  fs.writeFileSync(bindingsFilePath(settingsDir), '{ not json', 'utf8');
  assert.deepEqual(loadBindings(guard, settingsDir), { bindings: [] });

  fs.writeFileSync(bindingsFilePath(settingsDir), JSON.stringify({ nope: 1 }), 'utf8');
  assert.deepEqual(loadBindings(guard, settingsDir), { bindings: [] });
});

test('addBinding: deliver defaults on, observe defaults off, addedAt is ISO', () => {
  const b = addBinding(guard, settingsDir, 'session-a');
  assert.equal(b.deliver, true);
  assert.equal(b.observe, false);
  assert.match(b.addedAt, /^\d{4}-\d{2}-\d{2}T/);

  const saved = read();
  assert.equal(saved.bindings.length, 1);
  assert.equal(saved.bindings[0]!.sessionId, 'session-a');
});

test('addBinding: explicit flags win, and the file is written with indentation', () => {
  addBinding(guard, settingsDir, 'session-b', { deliver: false, observe: true });
  const raw = fs.readFileSync(bindingsFilePath(settingsDir), 'utf8');
  assert.match(raw, /\n {2}"bindings"/, 'pretty-printed JSON');
  const b = read().bindings[0]!;
  assert.equal(b.deliver, false);
  assert.equal(b.observe, true);
});

test('addBinding: a repeat id updates in place instead of appending a duplicate', () => {
  const first = addBinding(guard, settingsDir, 'session-a', { observe: false });
  const again = addBinding(guard, settingsDir, 'session-a', { observe: true });

  assert.equal(read().bindings.length, 1, 'still one binding');
  assert.equal(again.observe, true);
  assert.equal(again.addedAt, first.addedAt, 'the original addedAt survives');
  assert.equal(again.deliver, true, 'an unspecified flag keeps its old value');
});

test('addBinding: a partial update leaves the other flag alone', () => {
  addBinding(guard, settingsDir, 'session-a', { deliver: false, observe: true });
  const updated = addBinding(guard, settingsDir, 'session-a', { deliver: true });
  assert.equal(updated.deliver, true);
  assert.equal(updated.observe, true, 'observe was not mentioned, so it stays');
});

test('removeBinding: reports whether anything was removed, and persists', () => {
  addBinding(guard, settingsDir, 'session-a');
  addBinding(guard, settingsDir, 'session-b');

  assert.equal(removeBinding(guard, settingsDir, 'session-missing'), false);
  assert.equal(read().bindings.length, 2, 'a miss must not rewrite the file');

  assert.equal(removeBinding(guard, settingsDir, 'session-a'), true);
  const left = read().bindings;
  assert.equal(left.length, 1);
  assert.equal(left[0]!.sessionId, 'session-b');
});

test('deliverTargets / observeTargets: independent filters over one list', () => {
  addBinding(guard, settingsDir, 'session-deliver', { deliver: true, observe: false });
  addBinding(guard, settingsDir, 'session-observe', { deliver: false, observe: true });
  addBinding(guard, settingsDir, 'session-both', { deliver: true, observe: true });

  const data = loadBindings(guard, settingsDir);
  const ids = (list: { sessionId: string }[]) => list.map((b) => b.sessionId).sort();
  assert.deepEqual(ids(deliverTargets(data)), ['session-both', 'session-deliver']);
  assert.deepEqual(ids(observeTargets(data)), ['session-both', 'session-observe']);
});

test('saveBindings: writes atomically and creates the settings dir when missing', () => {
  const deep = path.join(workspace().dataDir, 'fresh', 'settings');
  saveBindings(guard, deep, { bindings: [] });
  assert.equal(JSON.parse(fs.readFileSync(path.join(deep, 'bindings.json'), 'utf8')).bindings.length, 0);
  // no temp sibling left behind by the atomic write
  const leftovers = fs.readdirSync(deep).filter((f) => f !== 'bindings.json');
  assert.deepEqual(leftovers, [], 'the tmp file must be renamed away');
});

// ── v2.5 auto-focus: one auto binding follows the session being talked in ──

const writeRaw = (bindings: Record<string, unknown>[]) => {
  fs.mkdirSync(settingsDir, { recursive: true });
  fs.writeFileSync(bindingsFilePath(settingsDir), JSON.stringify({ bindings }, null, 2), 'utf8');
};

test('setFocusBinding: creates one auto observe binding, delivery off', () => {
  const r = setFocusBinding(guard, settingsDir, 'session-a');
  assert.equal(r.bound, true);
  assert.deepEqual(r.released, []);
  const b = read().bindings[0]!;
  assert.equal(b.deliver, false);
  assert.equal(b.observe, true);
  assert.equal(b.auto, true);
});

test('setFocusBinding: moving the focus releases the previous auto binding', () => {
  setFocusBinding(guard, settingsDir, 'session-a');
  const r = setFocusBinding(guard, settingsDir, 'session-b');
  assert.deepEqual(r.released, ['session-a']);
  assert.deepEqual(read().bindings.map((b) => b.sessionId), ['session-b']);
});

test('setFocusBinding: a manual binding is never rewritten or released', () => {
  const manual = addBinding(guard, settingsDir, 'session-m', { deliver: false, observe: true });
  setFocusBinding(guard, settingsDir, 'session-other');
  const r = setFocusBinding(guard, settingsDir, 'session-m');
  assert.equal(r.bound, true);
  assert.deepEqual(r.released, ['session-other'], 'only the auto row leaves');
  const b = read().bindings.find((x) => x.sessionId === 'session-m')!;
  assert.equal(b.auto, undefined);
  assert.equal(b.addedAt, manual.addedAt);
});

test('setFocusBinding: a manual observe:off binding stays off (explicit wins)', () => {
  addBinding(guard, settingsDir, 'session-m', { deliver: true, observe: false });
  const r = setFocusBinding(guard, settingsDir, 'session-m');
  assert.equal(r.bound, false);
  assert.equal(read().bindings[0]!.observe, false);
});

test('setFocusBinding: a hand-written auto row with delivery keeps the row, drops observe', () => {
  writeRaw([{ sessionId: 'session-old', deliver: true, observe: true, addedAt: '2026-01-01T00:00:00.000Z', auto: true }]);
  const r = setFocusBinding(guard, settingsDir, 'session-new');
  assert.deepEqual(r.released, ['session-old']);
  const old = read().bindings.find((b) => b.sessionId === 'session-old')!;
  assert.equal(old.deliver, true, 'the user delivery choice survives the focus move');
  assert.equal(old.observe, false);
  assert.equal(old.auto, undefined, 'no longer auto-managed');
});

test('addBinding: a manual edit takes ownership and clears the auto flag', () => {
  setFocusBinding(guard, settingsDir, 'session-a');
  const b = addBinding(guard, settingsDir, 'session-a', { observe: false });
  assert.equal(b.auto, undefined);
  setFocusBinding(guard, settingsDir, 'session-b');
  const a = read().bindings.find((x) => x.sessionId === 'session-a')!;
  assert.equal(a.observe, false, 'a user-edited row is not released with the focus');
});
// ── v2.5 auto-focus: a user unbind must not be undone by the next message ──

test('removeBinding(remember): the focus hook does not resurrect a user unbind', () => {
  setFocusBinding(guard, settingsDir, 'session-a');
  assert.equal(removeBinding(guard, settingsDir, 'session-a', { remember: true }), true);
  const r = setFocusBinding(guard, settingsDir, 'session-a');
  assert.equal(r.bound, false, 'an explicitly unbound session stays unbound');
  assert.deepEqual(read().bindings, [], 'no row is re-created');
});

test('removeBinding(remember): the exclusion survives a reload (file round-trip)', () => {
  setFocusBinding(guard, settingsDir, 'session-a');
  removeBinding(guard, settingsDir, 'session-a', { remember: true });
  // The next turn (or a second process) reads the store fresh; loadBindings
  // rebuilds the object from disk, so an undeclared field would vanish here.
  assert.deepEqual(loadBindings(guard, settingsDir).autoExcluded, ['session-a']);
  setFocusBinding(guard, settingsDir, 'session-a');
  assert.deepEqual(read().bindings, []);
});

test('removeBinding without remember (automatic gate removal) stays re-bindable', () => {
  setFocusBinding(guard, settingsDir, 'session-a');
  removeBinding(guard, settingsDir, 'session-a');
  setFocusBinding(guard, settingsDir, 'session-a');
  assert.equal(loadBindings(guard, settingsDir).bindings[0]!.sessionId, 'session-a');
});

test('addBinding: a manual bind cancels an earlier unbind', () => {
  setFocusBinding(guard, settingsDir, 'session-a');
  removeBinding(guard, settingsDir, 'session-a', { remember: true });
  const b = addBinding(guard, settingsDir, 'session-a', { observe: true });
  assert.equal(b.auto, undefined);
  assert.equal(loadBindings(guard, settingsDir).autoExcluded, undefined, 'the click has taken over');
});

test('releaseFocusBindings: switching the mechanism off drops the auto row', () => {
  setFocusBinding(guard, settingsDir, 'session-a');
  assert.deepEqual(releaseFocusBindings(guard, settingsDir), ['session-a']);
  assert.deepEqual(read().bindings, []);
  assert.deepEqual(releaseFocusBindings(guard, settingsDir), [], 'idempotent');
});

test('releaseFocusBindings: a manual row keeps observing', () => {
  writeRaw([
    { sessionId: 'session-manual', deliver: true, observe: true, addedAt: '2026-01-01T00:00:00.000Z' },
    { sessionId: 'session-auto', deliver: false, observe: true, addedAt: '2026-01-02T00:00:00.000Z', auto: true },
  ]);
  assert.deepEqual(releaseFocusBindings(guard, settingsDir), ['session-auto']);
  const rows = read().bindings;
  assert.deepEqual(rows.map((b) => b.sessionId), ['session-manual']);
  assert.equal(rows[0]!.observe, true, 'a manually observed row is not what the mechanism releases');
});
