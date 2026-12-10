// v2.5 auto-focus binding, hook level: which turns may move the focus.
//
// The store semantics (one auto row, previous released, manual rows sacred)
// live in bindings.test.ts. Here we pin the gates that decide whether a turn
// is allowed to speak at all: switch off, step > 1, a turn not opened by a
// real user splice (heartbeat injections must never steal the focus), the
// engine room (home), subagents, archived sessions, and a rejected step.

import { sandboxDir } from './_sandbox.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initWorkspace, resetWorkspaceForTest, workspace } from '../src/core/paths.js';
import { createPathGuard } from '../src/core/path-guard.js';
import { addBinding, bindingsFilePath, loadBindings, removeBinding } from '../src/core/bindings.js';
import { registerAutoBinding, type PreStepPayload } from '../src/core/auto-bind.js';
import { gateFilePath } from '../src/core/orchestrator.js';
import { saveEncryptedText } from '../src/vault/vault.js';

let sandbox = '';
let guard: ReturnType<typeof createPathGuard>;

beforeEach(() => {
  sandbox = sandboxDir('hb-autobind-');
  process.env.HEARTBEAT_DATA_DIR = path.join(sandbox, 'data');
  resetWorkspaceForTest();
  initWorkspace();
  guard = createPathGuard(workspace().dataDir);
});

after(() => {
  if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true });
});

interface FakeSession {
  id: string;
  header?: Record<string, unknown>;
  snapshotEvents(): unknown[];
}

const userSplice = { type: 'agent/inbox/spliced', data: { inserted: [{ source: { kind: 'user' } }] } };
const beatSplice = { type: 'agent/inbox/spliced', data: { inserted: [{ source: { kind: 'heartbeat' } }] } };

const userTurn = (id: string, extra: unknown[] = []): FakeSession => ({
  id,
  snapshotEvents: () => [...extra, userSplice],
});

function ids(): string[] {
  return loadBindings(guard, workspace().settingsDir).bindings.map((b) => b.sessionId).sort();
}

type RunOpts = { step?: number; decision?: { kind: string }; enabled?: boolean };

function harness() {
  const listeners: ((payload: PreStepPayload, next: () => Promise<unknown>) => Promise<unknown>)[] = [];
  const ctx = {
    on(_event: string, listener: (payload: PreStepPayload, next: () => Promise<unknown>) => Promise<unknown>) {
      listeners.push(listener);
      return () => {};
    },
  };
  let enabled = true;
  registerAutoBinding(ctx, {
    guard,
    paths: workspace(),
    enabled: () => enabled,
  });
  const run = (session: FakeSession, opts: RunOpts = {}) => {
    enabled = opts.enabled ?? true;
    const payload = { agent: { session }, step: opts.step ?? 1 } as unknown as PreStepPayload;
    return listeners[0]!(payload, async () => opts.decision ?? { kind: 'enter' });
  };
  return run;
}

test('a user turn binds the session for observation, delivery stays off', async () => {
  const run = harness();
  await run(userTurn('session-a'));
  const b = loadBindings(guard, workspace().settingsDir).bindings[0]!;
  assert.equal(b.sessionId, 'session-a');
  assert.equal(b.observe, true);
  assert.equal(b.deliver, false);
  assert.equal(b.auto, true);
});

test('switching sessions moves the auto binding instead of accumulating', async () => {
  const run = harness();
  await run(userTurn('session-a'));
  await run(userTurn('session-b'));
  assert.deepEqual(ids(), ['session-b']);
});

test('the switch off is a hard no-op', async () => {
  const run = harness();
  await run(userTurn('session-a'), { enabled: false });
  assert.deepEqual(ids(), []);
});

test('step > 1 never touches bindings', async () => {
  const run = harness();
  await run(userTurn('session-a'), { step: 2 });
  assert.deepEqual(ids(), []);
});

test('a turn opened by a heartbeat injection is not a user turn', async () => {
  const run = harness();
  await run({ id: 'session-beat', snapshotEvents: () => [beatSplice] });
  assert.deepEqual(ids(), []);
});

test('the engine room (home) is never auto-bound', async () => {
  saveEncryptedText(guard, gateFilePath(workspace()), JSON.stringify({ sessionId: 'session-home' }));
  const run = harness();
  await run(userTurn('session-home'));
  assert.deepEqual(ids(), []);
});

test('subagent sessions are never auto-bound', async () => {
  const run = harness();
  await run({ id: 'session-sub', header: { origin: 'subagent' }, snapshotEvents: () => [userSplice] });
  assert.deepEqual(ids(), []);
});

test('archived sessions are never auto-bound', async () => {
  fs.mkdirSync(path.join(sandbox, 'storages'), { recursive: true });
  fs.writeFileSync(
    path.join(sandbox, 'storages', 'workspace.json'),
    JSON.stringify({ global: { archivedSessionIds: ['session-arch'] } }),
    'utf8',
  );
  const run = harness();
  await run(userTurn('session-arch'));
  assert.deepEqual(ids(), []);
});

test('a rejected step never binds', async () => {
  const run = harness();
  await run(userTurn('session-a'), { decision: { kind: 'reject' } });
  assert.deepEqual(ids(), []);
});

test('a manual binding on the focused session is left alone', async () => {
  const manual = addBinding(guard, workspace().settingsDir, 'session-m', { deliver: false, observe: true });
  const run = harness();
  await run(userTurn('session-m'));
  const b = loadBindings(guard, workspace().settingsDir).bindings.find((x) => x.sessionId === 'session-m')!;
  assert.equal(b.auto, undefined, 'no auto marker on a user-made binding');
  assert.equal(b.addedAt, manual.addedAt);
});

test('a user unbind is not undone by the next turn in that session', async () => {
  const run = harness();
  await run(userTurn('session-a'));
  assert.equal(removeBinding(guard, workspace().settingsDir, 'session-a', { remember: true }), true);
  await run(userTurn('session-a'));
  assert.deepEqual(ids(), [], 'the unbind survives the next message');
});

test('moving the focus away from an auto binding releases it', async () => {
  const run = harness();
  await run(userTurn('session-a'));
  await run(userTurn('session-b'));
  const rows = loadBindings(guard, workspace().settingsDir).bindings;
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.sessionId, 'session-b');
});
