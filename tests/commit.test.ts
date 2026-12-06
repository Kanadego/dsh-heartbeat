// commitOps unit tests (v2.4.0, DEV-PLAN §二.2 / §四 5/6/12).
//
// The single write exit must: land every applied op, mirror every rejection,
// journal each call, audit successes WITHOUT their content, and never let two
// consecutive calls overwrite each other (the fresh-load rule — the very bug
// this module exists to fix). Full-coverage invariants (byte-stability on
// rejection) live in person-tool.test.ts; the settlement path (empty ops +
// age) is exercised here.

import { sandboxDir } from './_sandbox.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initWorkspace, resetWorkspaceForTest, workspace, type WorkspacePaths } from '../src/core/paths.js';
import { createPathGuard } from '../src/core/path-guard.js';
import { loadPolicy } from '../src/config/load.js';
import type { Policy } from '../src/config/schema.js';
import { appendAuditLine, readAuditLines } from '../src/core/audit-log.js';
import { commitOps } from '../src/profile/commit.js';
import { journalFilePath, loadProfile, profileFilePath } from '../src/profile/store.js';
import { loadProfileSchema } from '../src/profile/schema.js';
import type { ProfileOp } from '../src/profile/types.js';

const NOW = Date.parse('2026-09-06T12:00:00.000Z');

let sandbox = '';
let guard: ReturnType<typeof createPathGuard>;
let paths: WorkspacePaths;
let policy: Policy;
let schema: NonNullable<ReturnType<typeof loadProfileSchema>['schema']>;

beforeEach(() => {
  sandbox = sandboxDir('hb-commit-');
  process.env.HEARTBEAT_DATA_DIR = path.join(sandbox, 'data');
  resetWorkspaceForTest();
  paths = initWorkspace();
  guard = createPathGuard(paths.dataDir);
  policy = loadPolicy(guard, paths.configDir, paths.settingsDir);
  schema = loadProfileSchema(paths).schema!;
  // Evidence refs must resolve under dataDir (store guard): the audit file is
  // the standard pointer target, exactly like the live path.
  appendAuditLine(path.join(paths.dataDir, 'logs', 'heartbeat.jsonl'), { event: 'test' });
});

after(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
  delete process.env.HEARTBEAT_DATA_DIR;
  resetWorkspaceForTest();
});

const addOp = (over: Partial<Extract<ProfileOp, { op: 'ADD' }>> = {}): ProfileOp => ({
  op: 'ADD',
  partition: 'interest',
  topic: 'games',
  subTopic: 'current',
  content: '在玩《杀戮尖塔2》',
  temporal: 'volatile',
  why: '测试观察',
  evidence: [{ kind: 'chat', at: new Date(NOW).toISOString(), ref: 'logs/heartbeat.jsonl#t1' }],
  ...over,
});

const profileFile = () => profileFilePath(paths.dataDir);
const journalFile = () => journalFilePath(paths.dataDir);

test('commitOps: single write lands on disk, journal records it, audit line carries counts only', () => {
  const outcome = commitOps(guard, paths.dataDir, [addOp()], { runId: 'c1', policy, now: NOW, schema });
  assert.equal(outcome.applied.length, 1);
  assert.match(outcome.applied[0]!.id ?? '', /^p/);

  const doc = loadProfile(guard, profileFile());
  assert.equal(doc.partitions.interest!.entries.length, 1);
  assert.equal(doc.partitions.interest!.entries[0]!.content, '在玩《杀戮尖塔2》');

  // journal: one v2 record carrying the entry's final state
  const journal = fs.readFileSync(journalFile(), 'utf8').trim().split('\n');
  assert.equal(journal.length, 1);
  const rec = JSON.parse(journal[0]!) as { runId: string; entries: unknown[] };
  assert.equal(rec.runId, 'c1');
  assert.equal(rec.entries.length, 1);

  // audit: exactly one profile_op line — counts, never content
  const audit = readAuditLines<{ event: string; runId: string; op: string; id?: string; chars?: number }>(path.join(paths.dataDir, 'logs', 'heartbeat.jsonl'));
  const opLines = audit.filter((l) => l.event === 'profile_op');
  assert.equal(opLines.length, 1);
  assert.equal(opLines[0]!.runId, 'c1');
  assert.equal(opLines[0]!.op, 'ADD');
  assert.equal(opLines[0]!.id, outcome.applied[0]!.id);
  assert.equal(opLines[0]!.chars, '在玩《杀戮尖塔2》'.length);
  const rawAudit = fs.readFileSync(path.join(paths.dataDir, 'logs', 'heartbeat.jsonl'), 'utf8');
  assert.ok(!rawAudit.includes('杀戮尖塔'), 'audit must never carry profile content');
});

test('commitOps: empty ops without age leave the disk byte-identical', () => {
  commitOps(guard, paths.dataDir, [addOp()], { runId: 'c2a', policy, now: NOW, schema });
  const before = fs.readFileSync(profileFile(), 'utf8');
  const journalBefore = fs.existsSync(journalFile()) ? fs.readFileSync(journalFile(), 'utf8') : '';
  const outcome = commitOps(guard, paths.dataDir, [], { runId: 'c2', policy, now: NOW, schema });
  assert.equal(outcome.applied.length, 0);
  assert.equal(outcome.entries.length, 0);
  assert.equal(outcome.aged, undefined);
  assert.equal(fs.readFileSync(profileFile(), 'utf8'), before);
  assert.equal(fs.existsSync(journalFile()) ? fs.readFileSync(journalFile(), 'utf8') : '', journalBefore);
});

test('commitOps: empty ops + age runs the settlement (volatile expiry lands)', () => {
  commitOps(guard, paths.dataDir, [addOp()], { runId: 'c3a', policy, now: NOW, schema });
  const journalBefore = fs.readFileSync(journalFile(), 'utf8').trim().split('\n').length;
  const later = NOW + (policy.profile.volatileDays + 1) * 86_400_000;
  const outcome = commitOps(guard, paths.dataDir, [], { runId: 'c3b', policy, now: later, schema }, { age: true });
  assert.equal(outcome.aged?.volatileExpired, 1);
  const doc = loadProfile(guard, profileFile());
  assert.ok(doc.partitions.interest!.entries[0]!.validTo !== null, 'the volatile entry must be expired on disk');
  const journalAfter = fs.readFileSync(journalFile(), 'utf8').trim().split('\n').length;
  assert.equal(journalAfter, journalBefore + 1, 'settlement appends exactly one journal record');
});

test('commitOps: two consecutive calls never overwrite each other (fresh-load rule)', () => {
  commitOps(guard, paths.dataDir, [addOp({ content: '第一条' })], { runId: 'c4a', policy, now: NOW, schema });
  commitOps(guard, paths.dataDir, [addOp({ content: '第二条', evidence: [{ kind: 'chat', at: new Date(NOW).toISOString(), ref: 'logs/heartbeat.jsonl#t2' }] })], { runId: 'c4b', policy, now: NOW + 1, schema });
  const doc = loadProfile(guard, profileFile());
  const contents = doc.partitions.interest!.entries.map((e) => e.content).sort();
  assert.deepEqual(contents, ['第一条', '第二条']);
});

// ── 批次4 · w1：项目生命周期事件与画像 op 同笔 journal ────────────────────

test('commitOps (batch4-w1): projectEvents alone are a write — no early return, journal carries projects', () => {
  const before = fs.existsSync(profileFile()) ? fs.readFileSync(profileFile(), 'utf8') : '';
  const beforeJournal = fs.existsSync(journalFile()) ? fs.readFileSync(journalFile(), 'utf8') : '';
  const outcome = commitOps(guard, paths.dataDir, [], {
    runId: 'touch-only',
    policy,
    now: NOW,
    schema,
    projectEvents: [{ type: 'touch', id: 'pGhost', touches: [{ source: 'chat', at: new Date(NOW).toISOString(), ref: 'logs/heartbeat.jsonl#k1' }] }],
  });
  assert.equal(outcome.applied.length, 0);
  assert.equal(outcome.rejected.length, 0);
  // 没有画像 op 也必须落盘：这是「只有项目事件」不再早退的证明。
  assert.notEqual(fs.readFileSync(profileFile(), 'utf8'), before, 'settlement/projection 必须被重写');
  const journal = fs.readFileSync(journalFile(), 'utf8').trim().split('\n');
  assert.equal(journal.length, beforeJournal.trim().split('\n').filter(Boolean).length + 1);
  const rec = JSON.parse(journal[journal.length - 1]!) as { projects?: { type: string; id: string }[] };
  assert.equal(rec.projects?.[0]?.type, 'touch');
  assert.equal(rec.projects?.[0]?.id, 'pGhost');
});

test('commitOps (batch4-w1): ops + projectEvents land on ONE journal record (entries and projects together)', () => {
  const outcome = commitOps(guard, paths.dataDir, [addOp()], {
    runId: 'both',
    policy,
    now: NOW,
    schema,
    projectEvents: [{ type: 'touch', id: 'pBoth', touches: [{ source: 'chat', at: new Date(NOW).toISOString(), ref: 'logs/heartbeat.jsonl#k2' }] }],
  });
  assert.equal(outcome.applied.length, 1);
  const journal = fs.readFileSync(journalFile(), 'utf8').trim().split('\n');
  const rec = JSON.parse(journal[journal.length - 1]!) as { entries?: unknown[]; projects?: unknown[]; v?: number };
  assert.equal(journal.length, 1, '一次提交只写一行 journal');
  assert.ok(Array.isArray(rec.entries) && rec.entries.length === 1, 'entries 在同一行');
  assert.ok(Array.isArray(rec.projects) && rec.projects.length === 1, 'projects 在同一行');
  assert.equal(rec.v, 2, 'v2 replay 与项目事件共存');
});

test('commitOps (batch4-w1): a plain profile write never puts a projects key on the journal line', () => {
  commitOps(guard, paths.dataDir, [addOp()], { runId: 'plain', policy, now: NOW, schema });
  const journal = fs.readFileSync(journalFile(), 'utf8').trim().split('\n');
  const rec = JSON.parse(journal[journal.length - 1]!) as Record<string, unknown>;
  assert.equal('projects' in rec, false, 'w2 靠「有 projects 键」计数，空数组会破坏水位');
});

test('commitOps: store rejections come back untouched and the journal mirrors the intent', () => {
  const outcome = commitOps(guard, paths.dataDir, [addOp({ topic: 'food', subTopic: 'current' })], { runId: 'c5', policy, now: NOW, schema });
  assert.equal(outcome.applied.length, 0);
  assert.equal(outcome.rejected.length, 1);
  assert.match(String(outcome.rejected[0]!.reason), /topic not in schema/);
  const journal = JSON.parse(fs.readFileSync(journalFile(), 'utf8').trim().split('\n').pop()!) as { rejected: { reason: string }[] };
  assert.equal(journal.rejected.length, 1);
  // profile.json is repersisted (journal is authority + projection), but the
  // entry set must be unchanged
  const doc = loadProfile(guard, profileFile());
  assert.equal(doc.partitions.interest!.entries.length, 0);
});
