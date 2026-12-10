import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cleanupSandboxes, sandboxDir } from './_sandbox.js';
import { initWorkspace, resetWorkspaceForTest, workspace } from '../src/core/paths.js';
import { createPathGuard } from '../src/core/path-guard.js';
import { resetRuntimeForTest, setRuntime } from '../src/core/runtime.js';
import { appendAuditLine, readAuditLines } from '../src/core/audit-log.js';
import { loadPool, savePool, seedsFilePath } from '../src/seeds/pool.js';
import { sentFilePath } from '../src/gate/gate.js';
import { loadPolicy } from '../src/config/load.js';
import { collectWeeklyFacts } from '../src/weekly/collect.js';
import {
  beat,
  getLastBeat,
  looksLikeToolCallMarkup,
  resetHomeAgent,
  type OrchestratorDeps,
} from '../src/core/orchestrator.js';
import type { Policy } from '../src/config/schema.js';
import { readLastExclude, writeBeatState } from '../src/core/orchestrator/home/beat-state.js';

let sandbox = '';
let guard: ReturnType<typeof createPathGuard>;

beforeEach(() => {
  sandbox = sandboxDir('hb-decision-markup-');
  process.env.HEARTBEAT_DATA_DIR = path.join(sandbox, 'data');
  resetWorkspaceForTest();
  resetRuntimeForTest();
  resetHomeAgent();
  initWorkspace();
  guard = createPathGuard(workspace().dataDir);
});

after(() => {
  cleanupSandboxes();
  delete process.env.HEARTBEAT_DATA_DIR;
  resetRuntimeForTest();
  resetHomeAgent();
  resetWorkspaceForTest();
});

const POLICY: Policy = {
  heartbeat: { intervalMin: 20, idleMode: false, archiveRotatedHome: false },
  gate: { maxDailySend: 8, cooldownMinutes: 30, quietHours: { start: '00:00', end: '00:00' } },
  browse: { windows: [], minIntervalHours: 4, maxSeedsPerVisit: 5 },
  seeds: {
    maxActive: 50,
    ttlDays: { news: 7, fandom: 7, scene: 3, promise: 30 },
    coldBenchDays: 7,
    archiveCap: 100,
    retireAfterUsed: 3,
    scoreWeights: { freshness: 0.5, unused: 0.3, confidence: 0.2 },
  },
  profile: {
    consolidation: { minIntervalHours: 24, inboxBacklog: 20 },
    partitionCap: 80,
    maxOpsPerRun: 6,
    confidenceCap: { chat: 1, screen: 1, browse: 1 },
    volatileDays: 7,
    stableLowActivityDays: 14,
    psyEnabled: false,
  },
  observe: { maxChars: 200, perBeat: 10 },
  weekly: { enabled: false, keepReports: 4 },
  retention: { envPulseHours: 24, decisionLogDays: 30 },
};

type AuditEntry = {
  event?: string;
  reason?: string;
  length?: number;
  flags?: { uff5c?: boolean; paramName?: boolean };
  error?: string;
  [key: string]: unknown;
};

function auditEvents(): AuditEntry[] {
  return readAuditLines<AuditEntry>(path.join(workspace().logsDir, 'heartbeat.jsonl'));
}

function seedPool(): void {
  const now = Date.now();
  savePool(guard, seedsFilePath(workspace().dataDir), {
    seq: 1,
    seeds: [{
      id: 's1',
      text: '决策轮测试素材',
      topic: '测试',
      tag: 'news',
      source: 'browse',
      category: 'topic',
      confidence: 0.5,
      protected: false,
      used: 0,
      bornAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 6 * 86_400_000).toISOString(),
      lastUsedAt: null,
      lastEvidenceAt: new Date(now).toISOString(),
      status: 'active',
    }],
  });
}

function makeHarness(raw: string): OrchestratorDeps {
  const paths = { ...workspace(), assetsDir: path.join(sandbox, 'missing-assets') };
  fs.mkdirSync(paths.settingsDir, { recursive: true });
  fs.writeFileSync(path.join(paths.settingsDir, 'interests.json'), '{"interests":[],"_schedule":{}}', 'utf8');
  const events: { type: string; data?: unknown }[] = [];
  const home = {
    id: 'hb-home',
    session: { id: 'session-home', events, snapshotEvents: () => events },
    options: { model: 'test-model' },
    followup: () => {
      events.push({ type: 'assistant/message', data: { content: [{ type: 'text', text: raw }] } });
    },
    whenIdle: async () => {},
    cancel: () => {},
  };
  const ctx = {
    agents: {
      create: async () => ({ agent: home }),
      resume: async () => ({ agent: home }),
      roots: () => [],
      get: (id: string) => (id === 'session-home' ? home : undefined),
    },
    get: () => undefined,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    effect: (fn: () => unknown) => { fn(); return () => {}; },
  };
  const deps = { ctx, paths, guard, policy: POLICY } as unknown as OrchestratorDeps;
  setRuntime({
    paths,
    guard,
    policy: POLICY,
    flags: {
      statusbarEnabled: () => false,
      timeInjectMin: () => 0,
      idleMode: () => false,
      tokenSaver: () => false,
      visionEngine: () => '',
    },
  });
  return deps;
}

async function runDecision(raw: string): Promise<AuditEntry[]> {
  seedPool();
  await beat(makeHarness(raw), 'wake');
  return auditEvents();
}

function gateSnapshot(): string | null {
  const file = sentFilePath(workspace());
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

test('looksLikeToolCallMarkup: four-way predicate keeps JSON on the parser path', () => {
  assert.equal(looksLikeToolCallMarkup('<｜tool calls｜>'), true);
  assert.equal(looksLikeToolCallMarkup('parameter   name =doing'), true);
  assert.equal(looksLikeToolCallMarkup('{"seed_ids":["s1"]}｜parameter name=doing'), false);
  assert.equal(looksLikeToolCallMarkup('好的，这轮没什么可说的'), false);
});

test('decision markup: audits only length/flags, defers silently, and leaves pool/gate untouched', async () => {
  const raw = '敏感片段ABC｜parameter name=doing\n参数值应该保密';
  seedPool();
  const poolBefore = loadPool(guard, seedsFilePath(workspace().dataDir));
  const gateBefore = gateSnapshot();

  await beat(makeHarness(raw), 'wake');

  const events = auditEvents();
  const markup = events.filter((e) => e.event === 'decision_markup');
  assert.equal(markup.length, 1);
  assert.equal(events.some((e) => e.event === 'spoke_failed'), false);
  assert.equal(events.some((e) => e.event === 'silent'), false);
  assert.deepEqual(Object.keys(markup[0]!).sort(), ['event', 'flags', 'length', 'reason', 'ts']);
  assert.equal(markup[0]!.reason, 'tool-call markup as text');
  assert.equal(markup[0]!.length, raw.length);
  assert.deepEqual(markup[0]!.flags, { uff5c: true, paramName: true });

  const serialized = JSON.stringify(markup[0]);
  for (const fragment of ['敏感片段ABC', 'parameter name=doing', '参数值应该保密']) {
    assert.equal(serialized.includes(fragment), false, `audit leaked raw fragment: ${fragment}`);
  }
  assert.deepEqual(loadPool(guard, seedsFilePath(workspace().dataDir)), poolBefore);
  assert.equal(gateSnapshot(), gateBefore);
  assert.equal(getLastBeat()?.verdict, 'silent');
  assert.equal(getLastBeat()?.reason, '决策轮输出工具调用标记，素材留到下一跳');
});

test('decision markup: a fullwidth pipe alone sets only the uff5c flag', async () => {
  const raw = '敏感片段ABC｜结尾';
  const events = await runDecision(raw);
  const markup = events.filter((e) => e.event === 'decision_markup');
  assert.equal(markup.length, 1);
  assert.equal(markup[0]!.length, raw.length);
  assert.deepEqual(markup[0]!.flags, { uff5c: true, paramName: false });
  assert.equal(events.some((e) => e.event === 'spoke_failed'), false);
  assert.equal(events.some((e) => e.event === 'silent'), false);
  assert.equal(JSON.stringify(markup[0]).includes('敏感片段ABC'), false);
  assert.equal(getLastBeat()?.verdict, 'silent');
});

test('ordinary non-JSON decision output stays spoke_failed with length only', async () => {
  const raw = '好的，这轮没什么可说的敏感片段XYZ';
  const events = await runDecision(raw);
  const failed = events.filter((e) => e.event === 'spoke_failed');
  assert.equal(failed.length, 1);
  assert.equal(failed[0]!.reason, 'unparseable decision output');
  assert.equal(failed[0]!.length, raw.length);
  assert.equal(events.some((e) => e.event === 'decision_markup'), false);
  assert.equal(JSON.stringify(failed[0]).includes('敏感片段XYZ'), false);
  assert.equal(getLastBeat()?.verdict, 'spoke_failed');
});

test('bad JSON with a left brace vetoes the markup heuristic', async () => {
  const raw = '{"seed_ids":["s1"]｜parameter name=doing 敏感坏JSON';
  const events = await runDecision(raw);
  const failed = events.filter((e) => e.event === 'spoke_failed');
  assert.equal(failed.length, 1);
  assert.equal(failed[0]!.length, raw.length);
  assert.equal(events.some((e) => e.event === 'decision_markup'), false);
  assert.equal(JSON.stringify(failed[0]).includes('敏感坏JSON'), false);
  assert.equal(getLastBeat()?.verdict, 'spoke_failed');
});

test('valid decision JSON does not trigger the markup branch', async () => {
  const events = await runDecision('{"seed_ids":[]}');
  assert.equal(events.some((e) => e.event === 'decision_markup'), false);
  assert.equal(events.some((e) => e.event === 'spoke_failed'), false);
  assert.equal(getLastBeat()?.verdict, 'silent');
  assert.equal(getLastBeat()?.reason, 'no material');
});

test('weekly silent count ignores decision_markup events', () => {
  const now = Date.parse('2026-10-05T12:00:00Z');
  const ts = new Date(now - 86_400_000).toISOString();
  const file = path.join(workspace().logsDir, 'heartbeat.jsonl');
  appendAuditLine(file, { event: 'silent', reason: 'quiet hours', ts });
  appendAuditLine(file, {
    event: 'decision_markup',
    reason: 'tool-call markup as text',
    length: 42,
    flags: { uff5c: true, paramName: false },
    ts,
  });

  const facts = collectWeeklyFacts(
    guard,
    workspace(),
    loadPolicy(guard, workspace().configDir, workspace().settingsDir),
    now,
  );
  assert.equal(facts.silent, 1);
  assert.deepEqual(facts.silentTopReasons, [{ reason: 'quiet hours', count: 1 }]);
});

test('决策轮输出工具调用标记时，上一跳的 lastExclude 也被清空（B4）', async () => {
  // 病灶：markup 分支在写回 lastExclude（只有正常解析后才执行）之前就 return，
  // 上一跳的排除原因于是活到下一跳，deriveStyleHint 照旧消费。本用例先造残留，
  // 再让决策轮输出工具调用标记，断言 gate.json 里那条真的没了。
  writeBeatState(guard, workspace(), { lastExclude: [{ id: 's9', why: 'sharp' }] });
  assert.deepEqual(readLastExclude(guard, workspace()), [{ id: 's9', why: 'sharp' }], '造数：上一跳残留 sharp');

  const events = await runDecision('敏感片段ABC｜结尾');
  assert.equal(events.filter((e) => e.event === 'decision_markup').length, 1, '必须真走 markup 终态');

  assert.deepEqual(readLastExclude(guard, workspace()), [], 'markup 终态同样不许留上一跳的 exclude');
  assert.equal(getLastBeat()?.reason, '决策轮输出工具调用标记，素材留到下一跳');
});
