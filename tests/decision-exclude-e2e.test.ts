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
import { appendAuditLine, readAuditLines } from '../src/core/audit-log.js';
import { loadPolicy } from '../src/config/load.js';
import { loadProfileSchema } from '../src/profile/schema.js';
import { commitOps } from '../src/profile/commit.js';
import { addBinding } from '../src/core/bindings.js';
import { resetSessionGateCache } from '../src/core/session-gate.js';
import { resetConcludeRequested } from '../src/seeds/report.js';
import { loadPool, savePool, seedsFilePath } from '../src/seeds/pool.js';
import { beat, resetHomeAgent, type OrchestratorDeps } from '../src/core/orchestrator.js';
import { resetDroppedStreak } from '../src/core/orchestrator/expression.js';
import { readBeatState, readLastExclude, writeBeatState } from '../src/core/orchestrator/home/beat-state.js';
import { deriveStyleHint } from '../src/core/decision-filter.js';
import { saveJson } from '../src/vault/vault.js';
import { screenJsonPath } from '../src/screen/screenpulse.js';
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

/** 真 beat 的最小宿主：home 回答决策 JSON，bound 会话照常出声。
 *  decisionThrows 让决策轮直接抛错（模拟超时/宿主故障的 deferred 终态）。 */
function makeHarness(
  decisionRaw: string,
  spoken: string,
  policy: Policy = POLICY,
  opts: { decisionThrows?: boolean } = {},
): Harness {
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
      if (opts.decisionThrows) throw new Error('decision turn blew up');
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
  const deps = { ctx, paths, guard, policy } as unknown as OrchestratorDeps;
  setRuntime({
    paths,
    guard,
    policy,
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

/** 一次真 beat：素材池（默认 s1/s2）+ 一个 deliver 绑定目标。
 *  policy / ids 可选：连击类用例要放宽闸门并多造候选，默认值与既有用例保持一致。 */
async function runBeat(
  decisionRaw: string,
  spoken = '今天这条素材挺有意思。',
  opts: { policy?: Policy; ids?: string[]; screenProcess?: string; decisionThrows?: boolean } = {},
): Promise<Harness> {
  const ids = opts.ids ?? ['s1', 's2'];
  seedPool(ids, { s1: '素材一的正文甲', s2: '素材二的正文乙' });
  addBinding(guard, workspace().settingsDir, 'session-bound', { deliver: true });
  // 窗口分类在沙箱里只能走 gate 的快照兜底（frontwin.ps1 在 missing-assets 下，
  // live 探测必失败）：一条新鲜的 screen.json 就够让 classifyWindow 判 idle——
  // 未知进程、非全屏 → 闲。没有这条快照时窗口是 unknown。
  if (opts.screenProcess) {
    saveJson(guard, screenJsonPath(workspace()), {
      title: '任务管理器',
      process: opts.screenProcess,
      pid: 4242,
      rect: { left: 120, top: 120, right: 1000, bottom: 760 },
      screen: [1920, 1080],
      focus: { title: '任务管理器', process: opts.screenProcess, pid: 4242 },
      windows: [],
      captured_at: new Date().toISOString(),
    });
  }
  const harness = makeHarness(decisionRaw, spoken, opts.policy ?? POLICY, {
    decisionThrows: opts.decisionThrows,
  });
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

test('(g10) 投递成功会清零连击：DROP×3 → OK → DROP×3 后段重新从 1 数到 3', async () => {
  // H-04 复位守卫（expression.ts:325 `droppedStreak = 0`）此前零覆盖：删掉这行，
  // 全量 1120 例仍全绿。本用例把一次成功投递夹在两段丢弃之间，后段必须重新数
  // 1/2/3，而不是接着前段的 4/5/6 涨——那正是「计数没归零」的唯一可观测形态。
  // 闸门层：投递成功后 30 分钟冷却会把后段三跳挡在 silent、根本走不到决策轮，
  // 所以冷却归零、日上限放宽；三个候选保证每跳都有东西可排。
  const policy: Policy = {
    ...POLICY,
    gate: { ...POLICY.gate, maxDailySend: 100, cooldownMinutes: 0 },
  };
  const ids = ['s1', 's2', 's3'];
  const allExcluded = '{"seed_ids":[],"exclude":[{"id":"s1","why":"flat"},{"id":"s2","why":"flat"},{"id":"s3","why":"flat"}]}';
  const delivered = '{"seed_ids":["s1"]}';
  const streaksPerBeat: AuditEntry[][] = [];
  const spokePerBeat: number[] = [];
  const deliveredPerBeat: number[] = [];
  for (let beatNo = 1; beatNo <= 7; beatNo += 1) {
    const before = auditEvents().length;
    resetHomeAgent();
    const { deliveredPrompts } = await runBeat(beatNo === 4 ? delivered : allExcluded, undefined, { policy, ids });
    const fresh = auditEvents().slice(before);
    streaksPerBeat.push(fresh.filter((e) => e.event === 'expression_dropped_streak'));
    spokePerBeat.push(fresh.filter((e) => e.event === 'spoke').length);
    deliveredPerBeat.push(deliveredPrompts.length);
    // 丢弃段每跳都必须留下 expression_dropped，证明这一跳真的走到了决策轮。
    assert.equal(
      fresh.filter((e) => e.event === 'expression_dropped').length,
      beatNo === 4 ? 0 : 1,
      `beat ${beatNo} 的丢弃行数量不对`,
    );
  }
  // 前段：第 1、2 跳不告警，第 3 跳出一条 consecutive === 3。
  assert.deepEqual(streaksPerBeat.slice(0, 2).map((rows) => rows.length), [0, 0]);
  assert.equal(streaksPerBeat[2]!.length, 1);
  assert.equal(streaksPerBeat[2]![0]!.consecutive, 3);
  // 第 4 跳真的投递成功（有 spoke 审计、表达轮跑过），且不产生连击行。
  assert.equal(spokePerBeat[3], 1);
  assert.equal(deliveredPerBeat[3], 1);
  assert.equal(streaksPerBeat[3]!.length, 0);
  // 后段：复位后第 5、6 跳没有告警，第 7 跳才 1 条且还是 3——不是 4/5/6。
  assert.equal(streaksPerBeat[4]!.length, 0);
  assert.equal(streaksPerBeat[5]!.length, 0);
  assert.equal(streaksPerBeat[6]!.length, 1);
  assert.equal(streaksPerBeat[6]![0]!.consecutive, 3);
});

test('(g11) consecutive 不是常量：4 连报 4、5 连报 5（字面量）', async () => {
  // 把 expression.ts:346 的 `consecutive: droppedStreak` 写成常量 3，现有用例
  // 只钉第 3 跳，全量仍全绿。这里连丢 5 跳，逐跳读审计里的字面量——3、4、5。
  const allExcluded = '{"seed_ids":["s1"],"exclude":[{"id":"s1","why":"flat"},{"id":"s2","why":"flat"}]}';
  const consecutivePerAlert: unknown[] = [];
  const whyPerAlert: unknown[] = [];
  for (let beatNo = 1; beatNo <= 5; beatNo += 1) {
    const before = auditEvents().length;
    resetHomeAgent();
    await runBeat(allExcluded);
    const streaks = auditEvents().slice(before).filter((e) => e.event === 'expression_dropped_streak');
    if (beatNo < 3) {
      assert.equal(streaks.length, 0, `beat ${beatNo} 不该提前告警`);
    } else {
      assert.equal(streaks.length, 1, `beat ${beatNo} 应有一条告警`);
      consecutivePerAlert.push(streaks[0]!.consecutive);
      whyPerAlert.push(streaks[0]!.why);
    }
  }
  assert.deepEqual(consecutivePerAlert, [3, 4, 5]);
  assert.deepEqual(whyPerAlert, ['all candidates excluded', 'all candidates excluded', 'all candidates excluded']);
});

test('(gq) 决策轮提示词真的带上沟通边界与风格提示（端到端）', async () => {
  // 8b 最容易「顺手删掉」的是 expression.ts:186-188 两行条件展开：删掉后边界与
  // 风格提示根本不进提示词，全量仍全绿。这里断言真 beat 的决策轮提示词正文，
  // 不是只测 buildRuminationPrompt 纯函数。
  // boundary 造数走画像正规写入口（commitOps）：comm/stable + subTopic 词表内的
  // 话题，content 命中回避正则（不喜欢 + 聊），不手搓加密文件。
  appendAuditLine(path.join(workspace().dataDir, 'logs', 'heartbeat.jsonl'), { event: 'gq_seed' });
  const policy = loadPolicy(guard, workspace().configDir, workspace().settingsDir);
  const schema = loadProfileSchema(workspace()).schema;
  assert.ok(schema, 'profile-schema.json 应可加载');
  const outcome = commitOps(guard, workspace().dataDir, [{
    op: 'ADD',
    partition: 'comm',
    topic: 'boundary',
    subTopic: 'rules',
    content: '不喜欢聊股票话题',
    temporal: 'stable',
    why: '测试观察',
    evidence: [{ kind: 'chat', at: new Date().toISOString(), ref: 'logs/heartbeat.jsonl#t1' }],
  }], { runId: 'b8c-s2-gq', policy, now: Date.now(), schema });
  assert.equal(outcome.applied.length, 1, 'boundary 条目必须真写进画像');
  // 风格提示走上一跳 exclude 记忆（本跳窗口不是 idle）：sharp → 「轻一点」。
  writeBeatState(guard, workspace(), { lastExclude: [{ id: 's1', why: 'sharp' }] });

  const { decisionPrompts } = await runBeat('{"seed_ids":["s1"]}');
  assert.ok(decisionPrompts.length >= 1, '决策轮必须真跑过');
  const prompt = decisionPrompts[0]!;
  assert.match(prompt, /^## 他的沟通边界\(只用于排除本轮候选,不写入正文\)$/m);
  assert.match(prompt, /^- 不喜欢聊股票话题$/m);
  assert.match(prompt, /^## 风格提示$/m);
  assert.match(prompt, /^轻一点$/m);
});

test('(gq2) 画像里没有 avoid 条目时，提示词整节不含沟通边界', async () => {
  // 反向断言：空边界时这两节（尤其边界节）必须整节消失，连标题都不出现。
  const { decisionPrompts } = await runBeat('{"seed_ids":["s1"]}');
  assert.ok(decisionPrompts.length >= 1, '决策轮必须真跑过');
  const prompt = decisionPrompts[0]!;
  assert.equal(prompt.includes('## 他的沟通边界'), false);
  // 候选段照旧在，证明读到的是同一份真提示词，而不是空串/别的东西。
  assert.match(prompt, /^## 素材池候选\(id: 内容\)$/m);
});

test('(g-idle) 窗口判闲时 styleHint 走 idle 兜底并真的进提示词', async () => {
  // R1（G-Q2）：上一跳没有 exclude（claims 为空），窗口分类为 idle——提示词只能
  // 来自 deriveStyleHint 的 idle 兜底分支。改坏 expression.ts 的
  // `idle: decision.window.cls === 'idle'` 这一支，本用例必须红。
  const { decisionPrompts } = await runBeat('{"seed_ids":["s1"]}', undefined, { screenProcess: 'explorer' });
  assert.ok(decisionPrompts.length >= 1, '决策轮必须真跑过');
  const prompt = decisionPrompts[0]!;
  assert.match(prompt, /^## 风格提示$/m);
  assert.match(prompt, /^他这会儿闲，可以多说两句$/m);
});

test('(g-idle2) 窗口 unknown 且无上一跳 exclude 时不出风格提示', async () => {
  // 反向：同样的造数但不放 screen.json→窗口 unknown、claims 为空→
  // styleHint 为 null，整节（连标题）都不该出现。
  const { decisionPrompts } = await runBeat('{"seed_ids":["s1"]}');
  assert.ok(decisionPrompts.length >= 1, '决策轮必须真跑过');
  const prompt = decisionPrompts[0]!;
  assert.equal(prompt.includes('## 风格提示'), false);
  assert.equal(prompt.includes('他这会儿闲，可以多说两句'), false);
  assert.match(prompt, /^## 素材池候选\(id: 内容\)$/m);
});

// ── B4：lastExclude 每跳无条件覆盖 ───────────────────────────────────────────
// 病灶：解析失败 / decision_markup / 决策轮 deferred / 无候选 silent 这些提前
// return 的分支都不写 lastExclude，于是上一跳的排除原因活到下一跳，deriveStyleHint
// 照旧消费，风格提示跨跳漂移。下列用例统一先造「上一跳残留」，再走各条终态路径，
// 断言 gate.json 里它真的没了、下一跳的提示词里也不再出现风格提示。

const STALE = [{ id: 's9', why: 'sharp' }] as const;

test('(b4-1) 解析失败：上一跳 lastExclude 被清空，下一跳不再出风格提示', async () => {
  writeBeatState(guard, workspace(), { lastExclude: [...STALE] });
  assert.deepEqual(readLastExclude(guard, workspace()), [...STALE], '造数：上一跳残留 sharp');

  await runBeat('这轮模型忘了输出对象');
  const audit = auditEvents();
  assert.equal(single(audit, 'spoke_failed').reason, 'unparseable decision output');
  assert.deepEqual(readLastExclude(guard, workspace()), [], '本轮没给 exclude，就不许留上一跳的');
  assert.equal(readBeatState(guard, workspace()).lastExclude, undefined);

  // 下一跳：窗口 unknown、上一跳记忆为空 → 风格提示整节不出现。
  resetHomeAgent();
  const { decisionPrompts } = await runBeat('{"seed_ids":["s1"]}');
  assert.ok(decisionPrompts.length >= 1, '下一跳必须真跑到决策轮');
  assert.equal(decisionPrompts[0]!.includes('## 风格提示'), false, '残留的 sharp 不许漂到下一跳');
  assert.equal(deriveStyleHint({ claims: readLastExclude(guard, workspace()), idle: false }), null);
});

test('(b4-2) 决策轮异常 deferred：上一跳 lastExclude 同样被清空', async () => {
  writeBeatState(guard, workspace(), { lastExclude: [{ id: 's9', why: 'flat' }] });
  assert.deepEqual(readLastExclude(guard, workspace()), [{ id: 's9', why: 'flat' }]);

  const before = auditEvents().length;
  await runBeat('unused', undefined, { decisionThrows: true });
  const fresh = auditEvents().slice(before);

  assert.equal(fresh.filter((e) => e.event === 'decision_deferred').length, 1, '必须真的走 deferred 终态');
  assert.deepEqual(readLastExclude(guard, workspace()), [], '本跳没产出 claims → 空数组');
  assert.equal(readBeatState(guard, workspace()).lastExclude, undefined);
});

test('(b4-3) 无候选素材的 silent 路径：上一跳 lastExclude 也被清空', async () => {
  writeBeatState(guard, workspace(), { lastExclude: [{ id: 's9', why: 'offTopic' }] });

  const before = auditEvents().length;
  await runBeat('{"seed_ids":["s1"]}', undefined, { ids: [] });
  const fresh = auditEvents().slice(before);

  assert.equal(fresh.filter((e) => e.event === 'decision_markup').length, 0);
  assert.equal(single(fresh, 'silent').reason, 'no candidates', '必须走「没有候选」的 early return');
  assert.deepEqual(readLastExclude(guard, workspace()), []);
});
