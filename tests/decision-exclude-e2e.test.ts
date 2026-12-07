// 批次8b · s1 R1：决策轮 exclude 接线的端到端用例。
//
// 打回报告 R1 指出的洞：src/core/orchestrator/expression.ts 里决策轮之后那段
// （parseExcludeClaims → offeredIds 交集 → filterCandidates → 审计 decision_exclude
// → writeBeatState({lastExclude}) → seed_ids 剔除 → kept 映射素材）此前零覆盖，
// 七处改坏在全量 1110 例里一条都不红。本文件用真 beat 走完整条链路
// （runGate → buildRuminationPrompt → agentTurn(决策轮) → parseJsonBlock →
// 过滤 → deliverPackage），只断言**真实观测值**：
//   · 审计行 decision_exclude 的 dropped / why / invalid（且字段白名单）
//   · gate.json 的 lastExclude（经 beat-state 的读函数，文件是加密容器）
//   · 素材池里每条 seed 的 used（归账事实）
//   · 目标会话实际收到的素材包正文（materials 来自 kept，不是 offered）
//
// 覆盖率按「实现被改坏时本文件必须变红」来设计，四处场景见 attempt-2 交单 note
// 的变异表。素材池必须走 savePool/loadPool：容器加密，直接 JSON.parse 会抛
// SyntaxError: Unexpected token 'K'。
import { cleanupSandboxes, sandboxDir } from './_sandbox.js';
import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initWorkspace, resetWorkspaceForTest, workspace } from '../src/core/paths.js';
import { createPathGuard } from '../src/core/path-guard.js';
import { resetRuntimeForTest, setRuntime } from '../src/core/runtime.js';
import { readAuditLines } from '../src/core/audit-log.js';
import { addBinding } from '../src/core/bindings.js';
import { resetSessionGateCache } from '../src/core/session-gate.js';
import { resetConcludeRequested } from '../src/seeds/report.js';
import { loadPool, savePool, seedsFilePath } from '../src/seeds/pool.js';
import { beat, resetHomeAgent, type OrchestratorDeps } from '../src/core/orchestrator.js';
import { resetDroppedStreak } from '../src/core/orchestrator/expression.js';
import { readBeatState, readLastExclude, writeBeatState } from '../src/core/orchestrator/home/beat-state.js';
import type { Policy } from '../src/config/schema.js';

let sandbox = '';
let guard: ReturnType<typeof createPathGuard>;

beforeEach(() => {
  sandbox = sandboxDir('hb-excl-e2e-');
  process.env.HEARTBEAT_DATA_DIR = path.join(sandbox, 'data');
  resetWorkspaceForTest();
  resetRuntimeForTest();
  resetHomeAgent();
  resetConcludeRequested();
  resetSessionGateCache();
  // 剔除连击是模块级状态，跨用例会累加；每个用例从 0 起跑，断言才可重复。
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

type AuditEntry = { event?: string; [key: string]: unknown };
type EventRow = { type: string; data?: unknown };

function auditEvents(): AuditEntry[] {
  return readAuditLines<AuditEntry>(path.join(workspace().logsDir, 'heartbeat.jsonl'));
}

function seedPool(ids: string[], texts: Record<string, string> = {}): void {
  const now = Date.now();
  savePool(guard, seedsFilePath(workspace().dataDir), {
    seq: 1,
    seeds: ids.map((id) => ({
      id,
      text: texts[id] ?? `素材${id}的正文`,
      topic: `话题${id}`,
      tag: 'news' as const,
      source: 'browse' as const,
      category: 'topic' as const,
      confidence: 0.5,
      protected: false,
      used: 0,
      bornAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 6 * 86_400_000).toISOString(),
      lastUsedAt: null,
      lastEvidenceAt: new Date(now).toISOString(),
      status: 'active' as const,
    })),
  });
}

function usedOf(id: string): number {
  const seed = loadPool(guard, seedsFilePath(workspace().dataDir)).seeds.find((s) => s.id === id);
  assert.ok(seed, `seed ${id} should still exist in the pool`);
  return seed.used;
}

/** 取出一次 followup 消息里的纯文本（决策轮/素材包都只发 text 段）。 */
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
  deps: OrchestratorDeps;
  /** 决策轮（引擎室）收到的提示词。 */
  decisionPrompts: string[];
  /** 目标会话收到的素材包正文。 */
  deliveredPrompts: string[];
}

/** 真 beat 的最小宿主：home 回答决策 JSON，bound 会话照常出声。 */
function makeHarness(decisionRaw: string, spoken: string): Harness {
  const paths = { ...workspace(), assetsDir: path.join(sandbox, 'missing-assets') };
  fs.mkdirSync(paths.settingsDir, { recursive: true });
  // 兴趣为空：wander/refill 留在外面，本跳唯一的模型回合就是决策轮 + 投递轮。
  fs.writeFileSync(path.join(paths.settingsDir, 'interests.json'), '{"interests":[],"_schedule":{}}', 'utf8');
  const decisionPrompts: string[] = [];
  const deliveredPrompts: string[] = [];

  const homeEvents: EventRow[] = [];
  const home = {
    id: 'hb-home',
    session: { id: 'session-home', events: homeEvents, snapshotEvents: () => homeEvents },
    options: { model: 'test-model' },
    followup: (message: unknown) => { decisionPrompts.push(messageText(message)); },
    whenIdle: async () => {
      homeEvents.push({ type: 'assistant/message', data: { content: [{ type: 'text', text: decisionRaw }] } });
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
      boundEvents.push({ type: 'assistant/message', data: { content: [{ type: 'text', text: spoken }] } });
      boundEvents.push({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
    },
    cancel: () => {},
  };

  const ctx = {
    agents: {
      create: async () => ({ agent: home }),
      resume: async () => ({ agent: bound }),
      roots: () => [],
      get: (id: string) => {
        if (id === 'session-home') return home;
        if (id === 'session-bound') return bound;
        return undefined;
      },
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
  return { deps, decisionPrompts, deliveredPrompts };
}

/** 一次真 beat：素材池 s1/s2 + 一个 deliver 绑定目标。 */
async function runBeat(decisionRaw: string, spoken = '今天这条素材挺有意思。'): Promise<Harness> {
  seedPool(['s1', 's2'], { s1: '素材一的正文甲', s2: '素材二的正文乙' });
  addBinding(guard, workspace().settingsDir, 'session-bound', { deliver: true });
  const harness = makeHarness(decisionRaw, spoken);
  try {
    await beat(harness.deps, 'wake');
  } finally {
    resetRuntimeForTest();
  }
  return harness;
}

function single(events: AuditEntry[], name: string): AuditEntry {
  const hits = events.filter((e) => e.event === name);
  assert.equal(hits.length, 1, `expected exactly one ${name} audit line, got ${hits.length}`);
  return hits[0]!;
}

test('(a) 点名 s1 + exclude s2/offTopic：dropped=1、why 一个 offTopic、lastExclude 落盘、只归账 s1', async () => {
  const { deliveredPrompts } = await runBeat('{"seed_ids":["s1"],"exclude":[{"id":"s2","why":"offTopic"}]}');
  const audit = auditEvents();

  // 审计：dropped=1、why={offTopic:1}，且只允许 dropped/why/invalid(+ts/event)。
  const excl = single(audit, 'decision_exclude');
  assert.equal(excl.dropped, 1);
  assert.deepEqual(excl.why, { offTopic: 1 });
  assert.deepEqual(Object.keys(excl).sort(), ['dropped', 'event', 'ts', 'why']);

  // 跨跳记忆：本轮校验后的 claim 原样落盘。
  assert.deepEqual(readBeatState(guard, workspace()).lastExclude, [{ id: 's2', why: 'offTopic' }]);
  assert.deepEqual(readLastExclude(guard, workspace()), [{ id: 's2', why: 'offTopic' }]);

  // 归账：只有 s1 被 use，s2 一条都没动。
  assert.equal(usedOf('s1'), 1);
  assert.equal(usedOf('s2'), 0);

  // 投递：目标会话只收到 s1 的素材，s2 的正文没进包。
  const spoke = single(audit, 'spoke');
  assert.deepEqual(spoke.seeds, ['s1']);
  assert.equal(deliveredPrompts.length, 1);
  assert.match(deliveredPrompts[0]!, /素材一的正文甲/);
  assert.equal(deliveredPrompts[0]!.includes('素材二的正文乙'), false);
});

test('(b) 全排除 s1+s2：dropped=2、expression_dropped=all candidates excluded、不投递、素材池 used 不变', async () => {
  const { deliveredPrompts } = await runBeat(
    '{"seed_ids":["s1"],"exclude":[{"id":"s1","why":"repeat"},{"id":"s2","why":"sharp"}]}',
  );
  const audit = auditEvents();

  const excl = single(audit, 'decision_exclude');
  assert.equal(excl.dropped, 2);
  assert.deepEqual(excl.why, { repeat: 1, sharp: 1 });

  const dropped = single(audit, 'expression_dropped');
  assert.equal(dropped.why, 'all candidates excluded');
  assert.equal(audit.filter((e) => e.event === 'spoke').length, 0, 'nothing was delivered');
  assert.equal(deliveredPrompts.length, 0, 'the delivery turn never ran');
  assert.equal(usedOf('s1'), 0);
  assert.equal(usedOf('s2'), 0);
});

test('(c) 越权 id s9：dropped=0、审计带 invalid=1、lastExclude 清空、s1 正常投', async () => {
  // 先造一份上一跳的记忆，证明越权 claim 不会覆盖、而且本轮写回会把旧记忆清掉。
  writeBeatState(guard, workspace(), { lastExclude: [{ id: 's1', why: 'sharp' }] });
  const { deliveredPrompts } = await runBeat('{"seed_ids":["s1"],"exclude":[{"id":"s9","why":"flat"}]}');
  const audit = auditEvents();

  const excl = single(audit, 'decision_exclude');
  assert.equal(excl.dropped, 0, 'a claim naming no offered candidate drops nothing');
  assert.equal(excl.invalid, 1);
  assert.deepEqual(excl.why, {});
  assert.deepEqual(Object.keys(excl).sort(), ['dropped', 'event', 'invalid', 'ts', 'why']);

  // 越权 claim 不许进跨跳记忆。
  assert.deepEqual(readLastExclude(guard, workspace()), []);
  assert.equal(readBeatState(guard, workspace()).lastExclude, undefined);

  assert.deepEqual(single(audit, 'spoke').seeds, ['s1']);
  assert.equal(usedOf('s1'), 1);
  assert.equal(usedOf('s2'), 0);
  assert.equal(deliveredPrompts[0]!.includes('素材二的正文乙'), false);
});

test('(d) seed_ids 点名被排除的 s2：剔除后只剩 s1，实际投递不含 s2', async () => {
  const { deliveredPrompts } = await runBeat(
    '{"seed_ids":["s1","s2"],"exclude":[{"id":"s2","why":"offTopic"}]}',
  );
  const audit = auditEvents();

  const excl = single(audit, 'decision_exclude');
  assert.equal(excl.dropped, 1);
  assert.deepEqual(excl.why, { offTopic: 1 });

  const spoke = single(audit, 'spoke');
  assert.deepEqual(spoke.seeds, ['s1'], 'the excluded id never reaches the books');
  assert.equal(usedOf('s1'), 1);
  assert.equal(usedOf('s2'), 0);
  assert.equal(deliveredPrompts[0]!.includes('素材二的正文乙'), false);
});

test('(d2) 只点名被排除的 s2：seed_ids 剔空 → all candidates excluded，不投递', async () => {
  const { deliveredPrompts } = await runBeat('{"seed_ids":["s2"],"exclude":[{"id":"s2","why":"offTopic"}]}');
  const audit = auditEvents();

  assert.equal(single(audit, 'decision_exclude').dropped, 1);
  // kept 里还有 s1，所以收尾码必须是「剔除后一条不剩」而不是 kept 空。
  assert.equal(single(audit, 'expression_dropped').why, 'all candidates excluded');
  assert.equal(audit.filter((e) => e.event === 'spoke').length, 0);
  assert.equal(deliveredPrompts.length, 0);
  assert.equal(usedOf('s1'), 0);
  assert.equal(usedOf('s2'), 0);
});

test('(b2) 全排除且不给 seed_ids：kept 为空本身就要走 all candidates excluded', async () => {
  // 模型没点名（parsed.seed_ids 缺失）却把候选全排除了：收尾码必须由
  // 「kept 空了」这一支决定，而不是退回「模型没挑」（no seed_ids ...）。
  const { deliveredPrompts } = await runBeat(
    '{"exclude":[{"id":"s1","why":"flat"},{"id":"s2","why":"flat"}]}',
  );
  const audit = auditEvents();

  assert.equal(single(audit, 'decision_exclude').dropped, 2);
  assert.equal(single(audit, 'expression_dropped').why, 'all candidates excluded');
  assert.equal(audit.filter((e) => e.event === 'spoke').length, 0);
  assert.equal(deliveredPrompts.length, 0);
  assert.equal(usedOf('s1'), 0);
  assert.equal(usedOf('s2'), 0);
});

test('无 exclude 声明：不写 decision_exclude 审计，上一跳的 lastExclude 被清空，照常投递', async () => {
  writeBeatState(guard, workspace(), { lastExclude: [{ id: 's2', why: 'flat' }] });
  assert.deepEqual(readLastExclude(guard, workspace()), [{ id: 's2', why: 'flat' }]);
  const { deliveredPrompts } = await runBeat('{"seed_ids":["s1"]}');
  const audit = auditEvents();
  assert.equal(audit.filter((e) => e.event === 'decision_exclude').length, 0);
  assert.deepEqual(readLastExclude(guard, workspace()), []);
  assert.deepEqual(single(audit, 'spoke').seeds, ['s1']);
  assert.match(deliveredPrompts[0]!, /素材一的正文甲/);
});


test('(e) 既不给 exclude 也不给 seed_ids：收尾码是 no seed_ids from the decision turn', async () => {
  // G8：kept 非空、但模型一条都没点名 → 走「模型没挑」那一支，绝不能混成
  // 「被边界筛空」。这两条码在本单合并复合条件后就只差这一条断言。
  const { deliveredPrompts } = await runBeat('{"doing":""}');
  const audit = auditEvents();

  assert.equal(audit.filter((e) => e.event === 'decision_exclude').length, 0);
  const dropped = single(audit, 'expression_dropped');
  assert.equal(dropped.why, 'no seed_ids from the decision turn');
  assert.equal(dropped.requested, undefined);
  assert.equal(audit.filter((e) => e.event === 'spoke').length, 0);
  assert.equal(deliveredPrompts.length, 0);
  assert.equal(usedOf('s1'), 0);
  assert.equal(usedOf('s2'), 0);
});

test('(f) 连续 3 跳被边界筛空：第 3 跳补一条 expression_dropped_streak', async () => {
  // G7：单跳丢弃已有 decision_exclude / expression_dropped 两行留痕，但「这不是
  // 偶发」要靠连击告警才看得见；删掉 noteDroppedStreak 调用时此处必须变红。
  // 三跳共用同一个沙箱（审计文件是追加的），因此每跳只数「本跳新增」的行。
  const allExcluded = '{"seed_ids":["s1"],"exclude":[{"id":"s1","why":"flat"},{"id":"s2","why":"flat"}]}';
  const dropRows: string[] = [];
  const streakRows: AuditEntry[] = [];
  for (let i = 1; i <= 3; i += 1) {
    const before = auditEvents().length;
    resetHomeAgent(); // 每跳一套干净的宿主，但模块级连击计数不重置
    const { deliveredPrompts } = await runBeat(allExcluded);
    const fresh = auditEvents().slice(before);
    const drops = fresh.filter((e) => e.event === 'expression_dropped');
    assert.equal(drops.length, 1, `beat ${i} 应有一条丢弃行`);
    dropRows.push(String(drops[0]!.why));
    const streaks = fresh.filter((e) => e.event === 'expression_dropped_streak');
    streakRows.push(...streaks);
    if (i < 3) {
      assert.equal(streaks.length, 0, `beat ${i} 不该提前告警`);
    }
    assert.equal(fresh.filter((e) => e.event === 'spoke').length, 0, `beat ${i} 不该投递`);
    assert.equal(deliveredPrompts.length, 0, `beat ${i} 投递轮不该跑`);
  }

  assert.deepEqual(dropRows, ['all candidates excluded', 'all candidates excluded', 'all candidates excluded']);
  // 第 3 跳的丢弃行照旧要写（告警是叠加，不是替换），且只补这一条告警。
  assert.equal(streakRows.length, 1);
  assert.equal(streakRows[0]!.consecutive, 3);
  assert.equal(streakRows[0]!.why, 'all candidates excluded');
});
