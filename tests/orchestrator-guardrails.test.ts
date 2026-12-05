// B2 契约护栏（b2b-guardrails）：beat 入口的五个「必须成立」——用真实
// `beat()` 跑整条链路，只断言可观察的事实（审计行、sent.json、cursors.json、
// 心事匣文件、agent 调用），不碰内部变量。
//
// 契约（开工卡 hb25-b2b-card-s2）：
//   C1 focus / token-saver 短路必须发生在 single-flight、看护狗、beginBeat、
//      取 agent 之前——短路拍零模型轮、零阶段、零心事匣序号。
//   C2 旋转拍只换房、不表达：当拍不跑任何阶段、不投递；失败保留 flag 下拍重试。
//   C3 confirmSend 只在「话真的进了目标会话」之后调用：成功才记账，被拒/沉默
//      都不许写 sent.json。
//   C4 失败投递（目标忙）不消耗每日额度：第一拍 deferred，计数仍 0；第二拍
//      成功投递才变成 1。
//   C5 观察游标只推进「真正处理过」的事件：perBeat 截断后游标等于已处理数，
//      读取中途失败还停在旧值；目标不 live 时不写游标。
//
// ── 实测变异矩阵（M1–M6，全部真跑于 2026-12-05；每行「改哪段实现 → 首红断言原文」）──
// 复现方式：改 src/core/orchestrator.ts 对应一段 → 只跑本条用例
//   node --import tsx --test --test-name-pattern "<用例名>" tests/orchestrator-guardrails.test.ts
// → 抄首条 AssertionError → git checkout -- src/core/orchestrator.ts。
// 所有变异都只删/改一处实现，不碰测试。
//
// M1 → C1（focus）：beat 开头把 `if (focusPending) {…return;}` 改成
//   `if (false && focusPending) {…}`（整段短路失效）。
//   用例「a focus pause returns before agent, notepad ordinal, phases or any model turn」
//   首红：AssertionError [ERR_ASSERTION]: a paused beat leaves exactly one focus-mode silent line
//         0 !== 1
//
// M2 → C2（旋转拍）：删掉旋转块里 writeBeatStatus/silent 之后的 `return;`，让旋转拍
//   继续往下跑阶段与表达（rotateHome 已把 agentPromise 置空，但本拍局部 agent 仍是旧 home）。
//   用例「a rotation beat only swaps the home — no phase, no vision, no delivery」
//   首红：AssertionError [ERR_ASSERTION]: the fat home spent no model turn on its way out
//         1 !== 0（胖 home 被拖去跑决策轮；phase_done / screen_vision 的缺席断言排在它后面）
//
// M3 → C3（记账时间锚）：把 deliverPackage 里 confirmSend 的 `Date.now()` 换成拍起点的 `now`。
//   用例「a delivered sentence is booked at the moment of speaking, once」
//   首红：AssertionError [ERR_ASSERTION]: booked at/after the speaking moment
//         (ts=1796453910256, spokenAt=1796453910723)（记账比说话时刻早 467ms）
//
// M4 → C4（失败不耗额度）：在 canSendLive 通过之后、表达轮开始之前插入一次
//   `confirmSend(guard, policy, paths, 'topic', 'MUTATION: …', Date.now())`（把「投递前」
//   当成「已投递」记账）。
//   用例「a busy target defers without spending the single daily slot」
//   首红：AssertionError [ERR_ASSERTION]: the deferred delivery consumed none of the single daily slot
//         1 !== 0
//
// M5 → C5（游标语义）：删掉 observe 循环里的 `if (added >= perBeat) break;`，让一拍把
//   整个日志尾巴都 scan 完。
//   用例「the observe cursor advances by what was processed, not by the log tail」
//   首红：AssertionError [ERR_ASSERTION]: the cursor stops after the ONE event this beat processed, not at 3
//         3 !== 1
//
// M6 → C2（失败保留 flag）：在旋转块的 catch 里插入 `homeRotatePending = null;`（失败即清旗）。
//   用例「a failed rotation keeps the flag and retries on the next beat」
//   首红：AssertionError [ERR_ASSERTION]: the pending flag survives the failure — the next beat retries
//         0 !== 1
//
//   这一条是 B2 rework 的核驳点：旧版用例靠 `seq: HOME_ROTATE_EVENT_COUNT` 触发旋转，而
//   shouldRotateHome 每拍都重新置位，上面的清旗变异照样全绿（pass 1 / fail 0）——用例是名义
//   护栏。现版改为 overflow 触发链（home 事件数停在 2，远低于 3000），flag 是唯一的旋转依据。
//
// 另有一条「读失败」实测结论（不是变异，是写用例时撞到的实现事实，见 C5 用例注释）：
// orchestrator.sessionEvents() 会吞掉 snapshotEvents 抛出的错并回退到 session.events；
// 所以「读日志抛错」要真的进到 observe 的 catch，必须让回退的那条路也抛（用例里用
// getter 让两个访问器同时抛），否则游标照常前进。
//
// 注：变异矩阵按「函数/代码块」引用，不写行号（行号会漂）。

import { sandboxDir } from './_sandbox.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initWorkspace, resetWorkspaceForTest, workspace } from '../src/core/paths.js';
import { createPathGuard } from '../src/core/path-guard.js';
import { resetRuntimeForTest, setRuntime } from '../src/core/runtime.js';
import { addBinding } from '../src/core/bindings.js';
import { resetSessionGateCache } from '../src/core/session-gate.js';
import { resetConcludeRequested } from '../src/seeds/report.js';
import { readSentState, sentFilePath } from '../src/gate/gate.js';
import { savePool, seedsFilePath } from '../src/seeds/pool.js';
import { saveJson } from '../src/vault/vault.js';
import { notepadFilePath } from '../src/notepad/store.js';
import { readStatus } from '../src/statusbar/store.js';
import {
  beat,
  getFocusUntil,
  homeSessionId,
  HOME_ROTATE_EVENT_COUNT,
  loadCursors,
  pauseFocus,
  resetHomeAgent,
  resumeFocus,
  TOKEN_SAVER_WAKE_MS,
  type OrchestratorDeps,
} from '../src/core/orchestrator.js';
import type { Policy } from '../src/config/schema.js';

let sandbox = '';
let guard: ReturnType<typeof createPathGuard>;

beforeEach(() => {
  sandbox = sandboxDir('hb-b2b-guardrails-');
  process.env.HEARTBEAT_DATA_DIR = path.join(sandbox, 'data');
  resetWorkspaceForTest();
  resetConcludeRequested();
  initWorkspace();
  guard = createPathGuard(workspace().dataDir);
  resetSessionGateCache();
  resetHomeAgent();
  resumeFocus();
});

after(() => {
  resetRuntimeForTest();
  resetHomeAgent();
  resetWorkspaceForTest();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const BASE_POLICY: Policy = {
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

/** Fresh deep copy per test — POLICY is mutated in place by nothing, but a
 *  shared object would leak a per-test cap/quiet-hours tweak into the next. */
function makePolicy(patch: (p: Policy) => void = () => {}): Policy {
  const p = JSON.parse(JSON.stringify(BASE_POLICY)) as Policy;
  patch(p);
  return p;
}

interface EventRow {
  type: string;
  data?: unknown;
}

/** A session stub whose snapshotEvents honors fromSeq — the observe contract
 *  is about cursor SEMANTICS, so a stub that returns the whole log regardless
 *  of fromSeq would make C5 unfalsifiable. */
function stubSession(
  id: string,
  events: EventRow[] = [],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    events,
    snapshotEvents: (from = 0) => events.slice(from),
    ...extra,
  };
}

function stubAgent(
  id: string,
  session: Record<string, unknown>,
  hooks: { followup?: (m: unknown) => void; whenIdle?: () => Promise<void>; cancel?: () => void } = {},
): Record<string, unknown> {
  return {
    id,
    session,
    options: { model: 'test-model' },
    followup: hooks.followup ?? (() => {}),
    whenIdle: hooks.whenIdle ?? (async () => {}),
    cancel: hooks.cancel ?? (() => {}),
  };
}

/** Minimal host for one real beat. Every knob is explicit so a test can make
 *  `create`/`resume` a tripwire (C1) or queue homes (C2). */
function makeDeps(opts: {
  policy?: Policy;
  home?: Record<string, unknown>;
  homeId?: string;
  boundId?: string;
  boundAgent?: Record<string, unknown> | null;
  get?: (id: string) => Record<string, unknown> | undefined;
  create?: (req: { sessionId?: string }) => Promise<{ agent: Record<string, unknown> }>;
  resume?: (req: { resumeSessionId?: string }) => Promise<{ agent: Record<string, unknown> }>;
  tokenSaver?: boolean;
  assetsDir?: string;
} = {}): OrchestratorDeps {
  const home =
    opts.home ??
    stubAgent('hb-home', stubSession('session-home'), {});
  const homeId = opts.homeId ?? String((home.session as { id?: string }).id ?? 'session-home');
  const policy = opts.policy ?? makePolicy();
  const paths = { ...workspace(), assetsDir: opts.assetsDir ?? path.join(sandbox, 'missing-assets') };
  fs.mkdirSync(paths.settingsDir, { recursive: true });
  fs.writeFileSync(path.join(paths.settingsDir, 'interests.json'), '{"interests":[],"_schedule":{}}', 'utf8');
  const ctx = {
    agents: {
      create: opts.create ?? (async () => ({ agent: home })),
      resume: opts.resume ?? (async () => ({ agent: home })),
      roots: () => [],
      get:
        opts.get ??
        ((id: string) => {
          if (opts.boundId && id === opts.boundId && opts.boundAgent) return opts.boundAgent;
          return id === homeId ? home : undefined;
        }),
    },
    get: () => undefined,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    effect: (fn: () => unknown) => {
      fn();
      return () => {};
    },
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
      tokenSaver: () => opts.tokenSaver === true,
      visionEngine: () => '',
    },
  });
  return deps;
}

function auditEvents(): {
  event: string;
  sessionId?: string;
  reason?: string;
  until?: string;
  phase?: string;
  text?: string;
  cursor?: number;
  added?: number;
  error?: string;
  ok?: boolean;
  engine?: string;
}[] {
  const file = path.join(workspace().logsDir, 'heartbeat.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean)
    .map((l) => JSON.parse(l) as {
      event: string;
      sessionId?: string;
      reason?: string;
      until?: string;
      phase?: string;
      text?: string;
      cursor?: number;
      added?: number;
      error?: string;
      ok?: boolean;
      engine?: string;
    });
}

/** One active topic seed so expression actually reaches the decision turn and
 *  deliverPackage. A pool-empty beat would make the "no spoke / no screen"
 *  negatives vacuous. */
function seedPool(): void {
  const now = Date.now();
  savePool(guard, seedsFilePath(workspace().dataDir), {
    seq: 1,
    seeds: [{
      id: 's1',
      text: '一条用于护栏测试的素材',
      topic: '投递测试',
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function localDay(now = Date.now()): string {
  const d = new Date(now);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// ── C1a: focus ──────────────────────────────────────────────────────────

test('beat: a focus pause returns before agent, notepad ordinal, phases or any model turn', async () => {
  let agentCalls = 0;
  const deps = makeDeps({
    create: async () => { agentCalls += 1; throw new Error('tripwire: create during focus'); },
    resume: async () => { agentCalls += 1; throw new Error('tripwire: resume during focus'); },
    get: () => { agentCalls += 1; return undefined; },
  });
  seedPool();
  addBinding(guard, workspace().settingsDir, 'session-bound', { deliver: true, observe: true });
  const until = pauseFocus(30);
  try {
    await beat(deps, 'interval');
  } finally {
    resumeFocus();
    resetRuntimeForTest();
  }

  const events = auditEvents();
  const silent = events.filter((e) => e.event === 'silent' && e.reason === 'focus-mode');
  assert.equal(silent.length, 1, 'a paused beat leaves exactly one focus-mode silent line');
  assert.equal(silent[0]?.until, new Date(until).toISOString(), 'the silent line names the exact lift time');
  assert.equal(
    events.filter((e) => e.event === 'beat_start').length,
    0,
    'the pause returns before beat_start — no beat slot is consumed',
  );
  assert.equal(
    events.filter((e) => e.event === 'phase_done').length,
    0,
    'no maintenance/collect/wander phase ran',
  );
  assert.equal(events.filter((e) => e.event === 'screen_vision').length, 0, 'no vision round was spent');
  assert.equal(events.filter((e) => e.event === 'tool_policy').length, 0, 'no agent was acquired (no tool pin)');
  assert.equal(events.filter((e) => e.event === 'spoke').length, 0, 'nothing was delivered');
  assert.equal(agentCalls, 0, 'create/resume/get were never touched');
  assert.equal(
    fs.existsSync(notepadFilePath(workspace().dataDir)),
    false,
    'the notepad ordinal was not advanced (beginBeat never ran)',
  );
  const status = readStatus(guard, workspace());
  assert.equal(status?.scene, 'away', 'the status reads away while the pause holds');
  assert.ok(
    (status?.note ?? '').startsWith('专注模式 · 至'),
    `the note names the pause, got: ${status?.note ?? '(none)'}`,
  );
  assert.equal(getFocusUntil() > 0, false, 'resumeFocus lifted the module pause (cleanup check)');
});

// ── C1b: token saver ────────────────────────────────────────────────────

/** A stub idle.ps1 that always reports 2400s idle (>= TOKEN_SAVER_IDLE_SECONDS).
 *  Written the same way the repo's other PS stubs are ([IO.File]::WriteAllText
 *  avoids the PS5.1 BOM that would make parseInt return NaN). */
function writeStubIdle(seconds: number): string {
  const dir = path.join(sandbox, 'stub-assets');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'idle.ps1'),
    ['param([string]$out)', `[IO.File]::WriteAllText($out, '${seconds}')`, 'exit 0'].join('\n'),
    'utf8',
  );
  return dir;
}

test('beat: an away workstation pauses before every phase and arms the wake check', async () => {
  let homeFollowups = 0;
  const home = stubAgent('hb-home', stubSession('session-home'), {
    followup: () => { homeFollowups += 1; },
  });
  const deps = makeDeps({ home, tokenSaver: true, assetsDir: writeStubIdle(2400) });
  seedPool();
  addBinding(guard, workspace().settingsDir, 'session-bound', { deliver: true });

  const originalSetTimeout = globalThis.setTimeout;
  const wakeDelays: number[] = [];
  (globalThis as { setTimeout: typeof setTimeout }).setTimeout = ((
    fn: Parameters<typeof setTimeout>[0],
    ms?: number,
    ...rest: unknown[]
  ) => {
    if (ms === TOKEN_SAVER_WAKE_MS) wakeDelays.push(ms);
    return originalSetTimeout(fn as never, ms, ...(rest as never[]));
  }) as typeof setTimeout;
  try {
    await beat(deps, 'interval');
  } finally {
    (globalThis as { setTimeout: typeof setTimeout }).setTimeout = originalSetTimeout;
    resetRuntimeForTest();
  }

  const events = auditEvents();
  assert.equal(
    events.filter((e) => e.event === 'silent' && e.reason === 'token-saver').length,
    1,
    'the beat is booked as a token-saver silence',
  );
  assert.equal(events.filter((e) => e.event === 'phase_done').length, 0, 'no phase ran while he is away');
  assert.equal(events.filter((e) => e.event === 'screen_vision').length, 0, 'no vision round was spent');
  assert.equal(events.filter((e) => e.event === 'spoke').length, 0, 'nothing was delivered');
  assert.equal(homeFollowups, 0, 'not a single model turn was spent on the away beat');
  assert.deepEqual(wakeDelays, [TOKEN_SAVER_WAKE_MS], 'the short wake check (3 min) was armed exactly once');
  const status = readStatus(guard, workspace());
  assert.equal(status?.scene, 'away', 'the status says away, not a stale scene');
  assert.equal(status?.note, '你不在，心跳挂起', 'the note names the pause');
});

// ── C2: home rotation ──────────────────────────────────────────────────

test('beat: a rotation beat only swaps the home — no phase, no vision, no delivery', async () => {
  let fatFollowups = 0;
  const fat = stubAgent(
    'hb-home',
    stubSession('session-home', [], { seq: HOME_ROTATE_EVENT_COUNT }),
    { followup: () => { fatFollowups += 1; } },
  );
  const freshEvents: EventRow[] = [];
  let freshFollowups = 0;
  const fresh = stubAgent('hb-home-fresh', stubSession('session-home-fresh', freshEvents, { seq: 0 }), {
    followup: () => {
      freshFollowups += 1;
      freshEvents.push({
        type: 'assistant/message',
        data: { content: [{ type: 'text', text: '{"seed_ids":[]}' }] },
      });
    },
  });
  const created = [fat, fresh];
  const deps = makeDeps({
    home: fat,
    create: async () => {
      const agent = created.shift();
      if (!agent) throw new Error('unexpected create');
      return { agent };
    },
    get: (id) => (id === 'session-home' ? fat : id === 'session-home-fresh' ? fresh : undefined),
  });
  seedPool();
  addBinding(guard, workspace().settingsDir, 'session-bound', { deliver: true, observe: true });

  try {
    await beat(deps, 'interval');
    const first = auditEvents();
    assert.equal(
      first.filter((e) => e.event === 'home_rotate_start').length,
      1,
      'the fat home was rotated out',
    );
    assert.equal(
      first.filter((e) => e.event === 'home_rotate_done').length,
      1,
      'the fresh home was provisioned and persisted',
    );
    assert.equal(
      first.filter((e) => e.event === 'silent' && e.reason === 'home rotated, next beat starts fresh').length,
      1,
      'the rotation beat is a silent beat',
    );
    assert.equal(fatFollowups, 0, 'the fat home spent no model turn on its way out');
    assert.equal(first.filter((e) => e.event === 'phase_done').length, 0, 'no phase ran on the rotation beat');
    assert.equal(first.filter((e) => e.event === 'screen_vision').length, 0, 'no vision round on the rotation beat');
    assert.equal(first.filter((e) => e.event === 'expression_dropped').length, 0, 'the decision turn never ran');
    assert.equal(first.filter((e) => e.event === 'spoke').length, 0, 'the rotation beat does not express');
    assert.equal(homeSessionId(guard, workspace()), 'session-home-fresh', 'the fresh home is now the saved home');

    // The next beat proves the rotation beat only sat out THIS hop.
    await beat(deps, 'interval');
  } finally {
    resetRuntimeForTest();
  }

  const all = auditEvents();
  assert.equal(all.filter((e) => e.event === 'home_rotate_start').length, 1, 'the next beat does not rotate again');
  assert.ok(all.filter((e) => e.event === 'phase_done').length >= 2, 'the next beat runs the normal phases');
  assert.equal(freshFollowups, 1, 'the fresh home answered the decision turn on the next beat');
  assert.equal(
    all.filter((e) => e.event === 'expression_dropped').length,
    1,
    'the decision turn returned no ids — quiet, not a failure',
  );
  assert.equal(all.filter((e) => e.event === 'spoke').length, 0, 'no delivery was invented');
});

test('beat: a failed rotation keeps the flag and retries on the next beat', async () => {
  // R1: the retry must depend on the FLAG, never on a re-armed trigger. Two
  // earlier versions failed this bar: driving the beat by the event-count
  // threshold (shouldRotateHome re-fires every beat) made the flag irrelevant,
  // and purging it on failure still left the test green. So the flag here comes
  // from the only production path that sets it — a home turn dying of context
  // overflow (markHomeRotateIfOverflow) — while the home's event count stays at
  // 2 (threshold: HOME_ROTATE_EVENT_COUNT = 3000), so nothing but the surviving
  // flag can rotate on beat 3. M6 in the header inserts `homeRotatePending =
  // null` into the rotation catch: this test then goes red at 'the next beat
  // retries' (0 !== 1 at beat 3, 2 !== 1 cumulatively).
  const homeEvents: EventRow[] = [];
  let turns = 0;
  const fat = stubAgent('hb-home', stubSession('session-home', homeEvents), {
    followup: () => {
      turns += 1;
      homeEvents.push({ type: 'user/message', data: { content: [{ type: 'text', text: 'ruminate' }] } });
    },
    whenIdle: async () => {
      // The FIRST turn logs no assistant message and ends with a context-overflow
      // terminal reason — the exact shape agentTurn's empty extraction watches.
      if (turns === 1) {
        homeEvents.push({
          type: 'turn/end',
          data: {
            reason: {
              kind: 'error',
              error: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'context overflow: prompt does not fit' },
            },
          },
        });
      }
    },
  });
  let creates = 0;
  const deps = makeDeps({
    home: fat,
    create: async () => {
      creates += 1;
      if (creates === 1) return { agent: fat };
      throw new Error('fresh home unavailable');
    },
  });
  seedPool();

  try {
    // Beat 1: overflowing turn only MARKS the flag — the rotation check already
    // passed, so this beat must not rotate on its own.
    await beat(deps, 'interval');
    const b1 = auditEvents();
    assert.equal(b1.filter((e) => e.event === 'home_rotate_start').length, 0, 'the overflow mark does not rotate mid-beat');
    assert.ok(b1.filter((e) => e.event === 'turn_extraction_empty').length >= 1, 'the overflow turn logged its empty extraction');

    // Beat 2: the flag is consumed by a rotation that FAILS — audited, silent hop.
    const before2 = b1.length;
    await beat(deps, 'interval');
    const b2 = auditEvents().slice(before2);
    assert.equal(b2.filter((e) => e.event === 'home_rotate_start').length, 1, 'rotation was attempted');
    assert.equal(b2.filter((e) => e.event === 'home_rotate_failed').length, 1, 'the failure is audited');
    assert.equal(b2.filter((e) => e.event === 'home_rotate_done').length, 0, 'no done line for a failed rotation');
    assert.equal(b2.filter((e) => e.event === 'phase_done').length, 0, 'the failed rotation beat still sits out');

    // Beat 3: the only thing that can rotate now is the flag the failure kept.
    const before3 = auditEvents().length;
    await beat(deps, 'interval');
    const b3 = auditEvents().slice(before3);
    assert.equal(b3.filter((e) => e.event === 'home_rotate_start').length, 1, 'the pending flag survives the failure — the next beat retries');
  } finally {
    resetRuntimeForTest();
  }

  const all = auditEvents();
  assert.equal(all.filter((e) => e.event === 'home_rotate_start').length, 2, 'two rotation attempts across beat 2 and beat 3');
  assert.equal(all.filter((e) => e.event === 'home_rotate_failed').length, 2, 'the retry failed too, and is audited');
  assert.equal(all.filter((e) => e.event === 'home_rotate_done').length, 0, 'no rotation ever completed');
});

// ── C3: confirmSend only after a real delivery ─────────────────────────

test('beat: a delivered sentence is booked at the moment of speaking, once', async () => {
  const homeEvents: EventRow[] = [];
  const home = stubAgent('hb-home', stubSession('session-home', homeEvents), {
    followup: () => {
      homeEvents.push({ type: 'user/message', data: { content: [{ type: 'text', text: 'ruminate' }] } });
    },
    whenIdle: async () => {
      await sleep(60); // a real decision turn takes time; this is the anchor gap
      homeEvents.push({
        type: 'assistant/message',
        data: { content: [{ type: 'text', text: '{"seed_ids":["s1"]}' }] },
      });
    },
  });
  const boundEvents: EventRow[] = [];
  let spokenAt = 0;
  const SPOKEN = '今天的素材讲得挺有意思。';
  const bound = stubAgent('agent-bound', stubSession('session-bound', boundEvents), {
    followup: () => {
      boundEvents.push({ type: 'user/message', data: { content: [{ type: 'text', text: 'package' }] } });
    },
    whenIdle: async () => {
      spokenAt = Date.now();
      boundEvents.push({
        type: 'assistant/message',
        data: { content: [{ type: 'text', text: SPOKEN }] },
      });
      boundEvents.push({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
    },
  });
  const deps = makeDeps({ home, boundId: 'session-bound', boundAgent: bound });
  seedPool();
  addBinding(guard, workspace().settingsDir, 'session-bound', { deliver: true });

  const t0 = Date.now();
  try {
    await beat(deps, 'interval');
  } finally {
    resetRuntimeForTest();
  }

  const events = auditEvents();
  assert.equal(events.filter((e) => e.event === 'spoke').length, 1, 'the beat booked exactly one spoken line');
  const spoke = events.find((e) => e.event === 'spoke');
  assert.equal(spoke?.text, SPOKEN, 'the booked text is what landed in the target session');
  const delivered = events.filter((e) => e.event === 'delivered');
  assert.equal(delivered.length, 1, 'the target session is named as the delivery site');
  assert.equal(delivered[0]?.sessionId, 'session-bound');

  const sent = readSentState(guard, workspace());
  assert.equal(sent.items.length, 1, 'exactly one sentence was booked into sent.json');
  const item = sent.items[0]!;
  assert.equal(item.kind, 'topic', 'the delivery is booked as a topic delivery');
  assert.equal(item.summary, SPOKEN);
  assert.equal(item.iso, new Date(item.ts).toISOString(), 'ts and iso agree');
  assert.ok(spokenAt > 0, 'the expression turn really ran');
  assert.ok(item.ts >= spokenAt, `booked at/after the speaking moment (ts=${item.ts}, spokenAt=${spokenAt})`);
  assert.ok(
    item.ts - t0 >= 40,
    `booked at the speaking moment, not the beat start (ts-t0=${item.ts - t0}ms)`,
  );
  assert.equal(events.filter((e) => e.event === 'spoke_late').length, 0, 'nothing was booked after the fact');
  assert.equal(events.filter((e) => e.event === 'spoke_failed').length, 0, 'the delivery did not fail');
});

test('beat: a delivery refused at the pre-send recheck books nothing', async () => {
  const homeEvents: EventRow[] = [];
  const home = stubAgent('hb-home', stubSession('session-home', homeEvents), {
    followup: () => {
      homeEvents.push({ type: 'user/message', data: { content: [{ type: 'text', text: 'ruminate' }] } });
    },
    whenIdle: async () => {
      // The gate ran BEFORE this turn and saw an empty book. Fill it now, so
      // the pre-send recheck (canSendLive) is the one that refuses.
      const today = localDay();
      const items = Array.from({ length: 8 }, (_, i) => ({
        ts: Date.now() - (8 - i) * 3_600_000,
        iso: new Date(Date.now() - (8 - i) * 3_600_000).toISOString(),
        kind: 'topic',
        summary: `earlier ${i}`,
      }));
      saveJson(guard, sentFilePath(workspace()), { today, items });
      homeEvents.push({
        type: 'assistant/message',
        data: { content: [{ type: 'text', text: '{"seed_ids":["s1"]}' }] },
      });
    },
  });
  const boundEvents: EventRow[] = [];
  let boundFollowups = 0;
  const bound = stubAgent('agent-bound', stubSession('session-bound', boundEvents), {
    followup: () => { boundFollowups += 1; },
  });
  const deps = makeDeps({ home, boundId: 'session-bound', boundAgent: bound });
  seedPool();
  addBinding(guard, workspace().settingsDir, 'session-bound', { deliver: true });

  try {
    await beat(deps, 'interval');
  } finally {
    resetRuntimeForTest();
  }

  const events = auditEvents();
  const failed = events.filter((e) => e.event === 'spoke_failed');
  assert.equal(failed.length, 1, 'the refused delivery is booked as spoke_failed');
  assert.match(String(failed[0]?.reason ?? ''), /daily cap reached \(8\)/, 'the reason is the recheck\'s cap verdict');
  assert.equal(events.filter((e) => e.event === 'spoke').length, 0, 'nothing was booked as spoken');
  assert.equal(events.filter((e) => e.event === 'delivered').length, 0, 'nothing reached the target session');
  assert.equal(boundFollowups, 0, 'the expression turn was never started');
  assert.equal(
    readSentState(guard, workspace()).items.length,
    8,
    'the failed delivery did not append a ninth entry',
  );
});

test('beat: a silence line is a fact-silence, not a booking', async () => {
  const homeEvents: EventRow[] = [];
  const home = stubAgent('hb-home', stubSession('session-home', homeEvents), {
    whenIdle: async () => {
      homeEvents.push({
        type: 'assistant/message',
        data: { content: [{ type: 'text', text: '{"seed_ids":["s1"]}' }] },
      });
    },
  });
  const boundEvents: EventRow[] = [];
  const bound = stubAgent('agent-bound', stubSession('session-bound', boundEvents), {
    whenIdle: async () => {
      boundEvents.push({
        type: 'assistant/message',
        data: { content: [{ type: 'text', text: '本轮沉默' }] },
      });
      boundEvents.push({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
    },
  });
  const deps = makeDeps({ home, boundId: 'session-bound', boundAgent: bound });
  seedPool();
  addBinding(guard, workspace().settingsDir, 'session-bound', { deliver: true });

  try {
    await beat(deps, 'interval');
  } finally {
    resetRuntimeForTest();
  }

  const events = auditEvents();
  const silent = events.filter((e) => e.event === 'silent');
  assert.equal(silent.length, 1, 'the beat closes as a silent beat');
  assert.match(String(silent[0]?.reason ?? ''), /沉默行/, 'the reason names the silence line as the body');
  assert.equal(events.filter((e) => e.event === 'spoke').length, 0, 'a silence line is never booked as spoken');
  assert.equal(
    fs.existsSync(sentFilePath(workspace())),
    false,
    'sent.json was never created — the cap/cooldown were not consumed',
  );
  assert.equal(readSentState(guard, workspace()).items.length, 0, 'the daily book stays empty');
});

// ── C4: a failed delivery does not consume the daily cap ───────────────

test('beat: a busy target defers without spending the single daily slot', async () => {
  const homeEvents: EventRow[] = [];
  const home = stubAgent('hb-home', stubSession('session-home', homeEvents), {
    whenIdle: async () => {
      homeEvents.push({
        type: 'assistant/message',
        data: { content: [{ type: 'text', text: '{"seed_ids":["s1"]}' }] },
      });
    },
  });
  let phase: 'busy' | 'speak' = 'busy';
  const boundEvents: EventRow[] = [];
  const bound = stubAgent('agent-bound', stubSession('session-bound', boundEvents), {
    whenIdle: async () => {
      if (phase === 'busy') throw new Error('target busy');
      boundEvents.push({
        type: 'assistant/message',
        data: { content: [{ type: 'text', text: '这条我想说说看。' }] },
      });
      boundEvents.push({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
    },
  });
  const policy = makePolicy((p) => { p.gate.maxDailySend = 1; });
  const deps = makeDeps({ home, policy, boundId: 'session-bound', boundAgent: bound });
  seedPool();
  addBinding(guard, workspace().settingsDir, 'session-bound', { deliver: true });

  try {
    await beat(deps, 'interval');
    const first = auditEvents();
    assert.equal(first.filter((e) => e.event === 'spoke_deferred').length, 1, 'the busy target defers the delivery');
    assert.equal(first.filter((e) => e.event === 'spoke').length, 0, 'nothing was booked as spoken');
    assert.equal(
      readSentState(guard, workspace()).items.length,
      0,
      'the deferred delivery consumed none of the single daily slot',
    );
    assert.equal(fs.existsSync(sentFilePath(workspace())), false, 'sent.json was never written');

    phase = 'speak';
    await beat(deps, 'interval');
  } finally {
    resetRuntimeForTest();
  }

  const all = auditEvents();
  assert.equal(all.filter((e) => e.event === 'spoke').length, 1, 'the retry beat really delivered');
  assert.equal(
    readSentState(guard, workspace()).items.length,
    1,
    'the successful delivery consumed exactly one slot',
  );
});

// ── C5: the observe cursor only advances over processed events ─────────

function userMsg(text: string): EventRow {
  return { type: 'user/message', data: { content: [{ type: 'text', text }] } };
}

test('beat: the observe cursor advances by what was processed, not by the log tail', async () => {
  const events = [userMsg('第一句。'), userMsg('第二句。'), userMsg('第三句。')];
  let failRead = false;
  // Both accessors fail together: sessionEvents() swallows a throwing
  // snapshotEvents and falls back to the legacy events array, so the ONLY way
  // a host-side read error reaches observe's catch is the fallback also
  // failing. (That swallow is itself documented behaviour, not a bug: the
  // snapshot is an optimization over the array.)
  const session: Record<string, unknown> = {
    id: 'session-bound',
    get events(): EventRow[] {
      if (failRead) throw new Error('session log unreadable');
      return events;
    },
    snapshotEvents: (from = 0) => {
      if (failRead) throw new Error('session log unreadable');
      return events.slice(from);
    },
  };
  const bound = stubAgent('agent-bound', session);
  const policy = makePolicy((p) => { p.observe.perBeat = 1; });
  const deps = makeDeps({ boundId: 'session-bound', boundAgent: bound, policy });
  addBinding(guard, workspace().settingsDir, 'session-bound', { deliver: false, observe: true });

  const cursor = () => loadCursors(path.join(workspace().dataDir, 'cursors.json')).sessions['session-bound'] ?? 0;

  try {
    await beat(deps, 'interval');
    assert.equal(cursor(), 1, 'the cursor stops after the ONE event this beat processed, not at 3');
    const firstObserved = auditEvents().filter((e) => e.event === 'observed');
    assert.equal(firstObserved.length, 1);
    assert.equal(firstObserved[0]?.cursor, 1, 'the observed line reports the same cursor it persisted');
    assert.equal(firstObserved[0]?.added, 1, 'only one message was drained');

    await beat(deps, 'interval');
    assert.equal(cursor(), 2, 'the second beat drains exactly the next event');

    // Mid-read failure: the log throws AFTER the gate already passed, so the
    // failure lands in observe's per-binding catch — the cursor must not move.
    failRead = true;
    await beat(deps, 'interval');
  } finally {
    resetRuntimeForTest();
  }

  assert.equal(cursor(), 2, 'a failed read leaves the cursor at the last processed event');
  const all = auditEvents();
  assert.equal(all.filter((e) => e.event === 'observe_error').length, 1, 'the read failure is audited as observe_error');
  assert.equal(all.filter((e) => e.event === 'observed').length, 2, 'no observed line for the failed read');
  assert.equal(cursor() <= events.length, true, 'the cursor never runs past the log');
});

test('beat: a not-live observe target is skipped without writing a cursor', async () => {
  const deps = makeDeps({ boundId: 'session-bound', boundAgent: null });
  addBinding(guard, workspace().settingsDir, 'session-bound', { deliver: false, observe: true });

  try {
    await beat(deps, 'interval');
  } finally {
    resetRuntimeForTest();
  }

  assert.equal(
    fs.existsSync(path.join(workspace().dataDir, 'cursors.json')),
    false,
    'no live agent means no cursor file — nothing was processed, so nothing advanced',
  );
  assert.equal(auditEvents().filter((e) => e.event === 'observed').length, 0, 'no observation was claimed');
});
