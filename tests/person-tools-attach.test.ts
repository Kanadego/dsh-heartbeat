// R2 (rework attempt 2, 完成判定 1/2): attachPersonTools / detachEngineRoomPersonTools
// unit tests. The engine-room-only guarantee is BY REGISTRATION POSITION — a
// fake agentCtx whose get('tools') returns a recording collector lets us prove
// scoping, rotation teardown (新有旧摘), idempotent detach and the no-api
// fallback without a host.
//
// Mutation check (part of the review): deleting the detach-first line inside
// attachPersonTools must turn the rotation test red — see the submit note for
// the recorded red/green run.

import { sandboxDir } from './_sandbox.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initWorkspace, resetWorkspaceForTest, workspace, type WorkspacePaths } from '../src/core/paths.js';
import { createPathGuard } from '../src/core/path-guard.js';
import { loadPolicy } from '../src/config/load.js';
import type { Policy } from '../src/config/schema.js';
import { attachPersonTools, detachEngineRoomPersonTools, type OrchestratorDeps } from '../src/core/orchestrator.js';

let sandbox = '';
let guard: ReturnType<typeof createPathGuard>;
let paths: WorkspacePaths;
let policy: Policy;

beforeEach(() => {
  sandbox = sandboxDir('hb-attach-');
  process.env.HEARTBEAT_DATA_DIR = path.join(sandbox, 'data');
  resetWorkspaceForTest();
  paths = initWorkspace();
  guard = createPathGuard(paths.dataDir);
  policy = loadPolicy(guard, paths.configDir, paths.settingsDir);
  // module-level single disposer slot: start every case detached
  detachEngineRoomPersonTools();
});

after(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
  delete process.env.HEARTBEAT_DATA_DIR;
  resetWorkspaceForTest();
});

/** A recording ToolRuntime double: remembers what registered where and hands
 *  out one-shot disposers, exactly the contract attachPersonTools relies on. */
function makeCollector() {
  const registered: string[] = [];
  const disposed: string[] = [];
  const tools = {
    register(definition: unknown): () => void {
      const name = String((definition as { name?: string }).name ?? '(unnamed)');
      registered.push(name);
      let done = false;
      return () => {
        if (done) return;
        done = true;
        disposed.push(name);
      };
    },
  };
  return { tools, registered, disposed };
}

const agentCtxOf = (collector: { tools: unknown }): { get(name: string): unknown } => ({
  get: (name: string) => (name === 'tools' ? collector.tools : undefined),
});

const noToolsCtx: { get(name: string): unknown } = { get: () => undefined };

/** Minimal OrchestratorDeps: attachPersonTools touches guard/paths/policy and
 *  the fallback hook only. */
function makeDeps(): { deps: OrchestratorDeps; fallbackCalls: string[] } {
  const fallbackCalls: string[] = [];
  const deps = {
    guard,
    paths,
    policy,
    personToolsFallback: (why: string): void => { fallbackCalls.push(why); },
  } as unknown as OrchestratorDeps;
  return { deps, fallbackCalls };
}

test('attach: both tools register on the agent scope, notes report scoped', () => {
  const { deps } = makeDeps();
  const a = makeCollector();
  const notes: string[] = [];
  attachPersonTools(deps, agentCtxOf(a), notes);
  assert.deepEqual(a.registered, ['person_write', 'person_read']);
  assert.ok(notes.join(' ').includes('person_tools=scoped(person_write,person_read)'), `notes: ${notes.join(' ')}`);
  assert.equal(a.disposed.length, 0, 'nothing disposed yet');
});

test('rotation: attach on B tears down A first — 新有旧摘 (完成判定 2)', () => {
  const { deps } = makeDeps();
  const a = makeCollector();
  const b = makeCollector();
  const notesA: string[] = [];
  const notesB: string[] = [];
  attachPersonTools(deps, agentCtxOf(a), notesA);
  attachPersonTools(deps, agentCtxOf(b), notesB);
  assert.equal(a.disposed.length, 2, 'both A disposers must run before B registers');
  assert.deepEqual(a.disposed, ['person_write', 'person_read']);
  assert.deepEqual(b.registered, ['person_write', 'person_read'], 'B receives both tools');
  assert.equal(b.disposed.length, 0);
});

test('detach: second call does not throw and does not re-register', () => {
  const { deps } = makeDeps();
  const b = makeCollector();
  attachPersonTools(deps, agentCtxOf(b), []);
  assert.doesNotThrow(() => detachEngineRoomPersonTools());
  assert.equal(b.disposed.length, 2);
  assert.equal(b.registered.length, 2, 'no extra registration from a repeated detach');
  assert.doesNotThrow(() => detachEngineRoomPersonTools(), 'idempotent');
  assert.equal(b.disposed.length, 2);
  assert.equal(b.registered.length, 2);
});

test('no-api host: notes say no-api and the fallback hook fires exactly once', () => {
  const { deps, fallbackCalls } = makeDeps();
  const notes: string[] = [];
  attachPersonTools(deps, noToolsCtx, notes);
  assert.ok(notes.join(' ').includes('person_tools=no-api'), `notes: ${notes.join(' ')}`);
  assert.equal(fallbackCalls.length, 1);
  assert.equal(fallbackCalls[0], 'no-api');
});

test('register throwing: partial registrations roll back, fallback takes over', () => {
  const { deps, fallbackCalls } = makeDeps();
  const registered: string[] = [];
  const thrownCtx: { get(name: string): unknown } = {
    get: (name: string) => {
      if (name !== 'tools') return undefined;
      return {
        register(definition: unknown): () => void {
          registered.push(String((definition as { name?: string }).name));
          if (registered.length === 2) throw new Error('boom');
          return () => {};
        },
      };
    },
  };
  const notes: string[] = [];
  attachPersonTools(deps, thrownCtx, notes);
  assert.ok(notes.join(' ').includes('person_tools=threw'), `notes: ${notes.join(' ')}`);
  assert.equal(fallbackCalls.length, 1, 'fallback takes over after a throw');
  assert.deepEqual(fallbackCalls[0], 'register-threw');
});
