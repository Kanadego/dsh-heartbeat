// B 站素材时间口径的端到端用例（2026-12-13 反馈：「刚看完」是模板硬写的字）。
//
// 打回口径：纯函数测试（freshnessNote / seedCandidateLine）只能证明「算得对」，
// 证明不了「真的接进了提示词」——expression.ts 的两个调用点即使把括号删掉，
// 纯函数用例照样全绿。本文件用真 beat 走完整条链路
// （runGate → 决策轮提示词 → 决策 JSON → deliverPackage → 投递包正文），
// 只断言模型真正读到的那两段文本里有没有括号。
//
// 变异表（本文件必须变红的改法）：
//   · expression.ts 的 seedsTop 去掉 seedCandidateLine → 决策轮提示词断言红
//   · expression.ts 的 materials 去掉 freshnessNote   → 投递包断言红
//   · freshnessNote 恒返回空串                       → 两条断言都红
import { cleanupSandboxes, sandboxDir } from './_sandbox.js';
import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initWorkspace, resetWorkspaceForTest, workspace } from '../src/core/paths.js';
import { createPathGuard } from '../src/core/path-guard.js';
import { resetRuntimeForTest, setRuntime } from '../src/core/runtime.js';
import { loadPolicy } from '../src/config/load.js';
import { addBinding } from '../src/core/bindings.js';
import { resetSessionGateCache } from '../src/core/session-gate.js';
import { resetConcludeRequested } from '../src/seeds/report.js';
import { addSeed, loadPool, seedsFilePath } from '../src/seeds/pool.js';
import { beat, resetHomeAgent, type OrchestratorDeps } from '../src/core/orchestrator.js';
import { resetDroppedStreak } from '../src/core/orchestrator/expression.js';
import { saveJson } from '../src/vault/vault.js';
import { screenJsonPath } from '../src/screen/screenpulse.js';
import type { Policy } from '../src/config/schema.js';

let sandbox = '';
let guard: ReturnType<typeof createPathGuard>;

beforeEach(() => {
  sandbox = sandboxDir('hb-bili-fresh-e2e-');
  process.env.HEARTBEAT_DATA_DIR = path.join(sandbox, 'data');
  resetWorkspaceForTest();
  resetRuntimeForTest();
  resetHomeAgent();
  resetConcludeRequested();
  resetSessionGateCache();
  resetDroppedStreak();
  initWorkspace();
  guard = createPathGuard(workspace().dataDir);
});

after(() => {
  cleanupSandboxes();
  delete process.env.HEARTBEAT_DATA_DIR;
  resetRuntimeForTest();
  resetHomeAgent();
  resetConcludeRequested();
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

type EventRow = { type: string; data?: unknown };

function messageText(message: unknown): string {
  const content = (message as { content?: unknown })?.content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
      ? (part as { text: string }).text
      : ''))
    .join('');
}

interface Harness {
  decisionPrompts: string[];
  deliveredPrompts: string[];
}

async function runBeat(opts: { observedAt?: string } = {}): Promise<Harness> {
  const paths = { ...workspace(), assetsDir: path.join(sandbox, 'missing-assets') };
  fs.mkdirSync(paths.settingsDir, { recursive: true });
  fs.writeFileSync(path.join(paths.settingsDir, 'interests.json'), '{"interests":[],"_schedule":{}}', 'utf8');

  addSeed(guard, seedsFilePath(workspace().dataDir), POLICY, {
    text: '他看完了《琵琶曲现场版》',
    tag: 'scene',
    source: 'bilibili',
    category: 'topic',
    noMerge: true,
    ttlDaysOverride: 2,
    ...(opts.observedAt ? { observedAt: opts.observedAt } : {}),
  });
  addBinding(guard, workspace().settingsDir, 'session-bound', { deliver: true });
  saveJson(guard, screenJsonPath(workspace()), {
    title: '任务管理器',
    process: 'explorer.exe',
    pid: 4242,
    rect: { left: 120, top: 120, right: 1000, bottom: 760 },
    screen: [1920, 1080],
    focus: { title: '任务管理器', process: 'explorer.exe', pid: 4242 },
    windows: [],
    captured_at: new Date().toISOString(),
  });

  const decisionPrompts: string[] = [];
  const deliveredPrompts: string[] = [];
  const homeEvents: EventRow[] = [];
  const home = {
    id: 'hb-home',
    session: { id: 'session-home', events: homeEvents, snapshotEvents: () => homeEvents },
    options: { model: 'test-model' },
    followup: (message: unknown) => { decisionPrompts.push(messageText(message)); },
    whenIdle: async () => {
      const seed = loadSeedId();
      homeEvents.push({ type: 'assistant/message', data: { content: [{ type: 'text', text: JSON.stringify({ seed_ids: [seed], doing: '在翻音乐软件' }) }] } });
      homeEvents.push({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
    },
    cancel: () => {},
  };
  const boundEvents: EventRow[] = [];
  const bound = {
    id: 'agent-bound',
    session: { id: 'session-bound', events: boundEvents, snapshotEvents: () => boundEvents },
    options: { model: 'test-model' },
    followup: (message: unknown) => { deliveredPrompts.push(messageText(message)); },
    whenIdle: async () => {
      boundEvents.push({ type: 'assistant/message', data: { content: [{ type: 'text', text: '你刚听的那首琵琶曲，我也听了一下。' }] } });
      boundEvents.push({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
    },
    cancel: () => {},
  };
  const ctx = {
    agents: {
      create: async () => ({ agent: home }),
      resume: async () => ({ agent: bound }),
      roots: () => [],
      get: (id: string) => (id === 'session-home' ? home : id === 'session-bound' ? bound : undefined),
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
  try {
    await beat(deps, 'wake');
  } finally {
    resetRuntimeForTest();
  }
  return { decisionPrompts, deliveredPrompts };
}

/** 唯一那条素材的 id（池里只有一条，id 由 addSeed 生成）。 */
function loadSeedId(): string {
  const db = loadPool(guard, seedsFilePath(workspace().dataDir));
  const seed = db.seeds.find((s) => s.status === 'active');
  assert.ok(seed, 'seeded bilibili material should be active');
  return seed.id;
}

test('e2e: 决策轮候选与投递包都带上真实年龄（3 小时前）', async () => {
  const observedAt = new Date(Date.now() - (3 * 60 + 5) * 60_000).toISOString();
  const { decisionPrompts, deliveredPrompts } = await runBeat({ observedAt });
  const decision = decisionPrompts.join('\n');
  const delivered = deliveredPrompts.join('\n');
  assert.ok(decision.includes('他看完了《琵琶曲现场版》（约 3 小时前）'), 'decision prompt: ' + decision.slice(0, 600));
  assert.ok(delivered.includes('他看完了《琵琶曲现场版》（约 3 小时前）'), 'delivered prompt: ' + delivered.slice(0, 600));
  assert.equal(/刚看完/.test(decision + delivered), false, '「刚看完」不许再出现在提示词里');
});

test('e2e: 没有 observedAt 时两段提示词都不带括号，也不编时间', async () => {
  const { decisionPrompts, deliveredPrompts } = await runBeat();
  const all = decisionPrompts.join('\n') + deliveredPrompts.join('\n');
  assert.ok(all.includes('他看完了《琵琶曲现场版》'), all.slice(0, 600));
  assert.equal(/（约 \d+ (分钟|小时|天)前）/.test(all), false, 'unknown time must stay silent: ' + all.slice(0, 600));
});
