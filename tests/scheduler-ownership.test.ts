// Timer ownership (batch 3 / item 5): every heartbeat lifecycle timer — the
// interval chain, the 15s startup beat, the deferred-retry ladder, the
// token-saver wake check and the beat watchdog — is armed through the single
// owner src/core/orchestrator/scheduler.ts.
//
// Before this module the disposer had to clear five handles spread over two
// modules (orchestrator.ts and beat.ts); missing one left a ghost timer behind
// after a plugin hot reload and the heartbeat double-fired. These cases pin the
// contract (name-based arm/disarm table + read-only diagnostics) and the
// source-level invariant that keeps new raw timers out of the tree.

import { sandboxDir } from './_sandbox.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  arm,
  disarm,
  disarmAll,
  isTimerUnrefed,
  pendingTimers,
  timerInfo,
  timerMetaCount,
  type TimerName,
} from '../src/core/orchestrator/scheduler.js';
import { initWorkspace, resetWorkspaceForTest, workspace } from '../src/core/paths.js';
import { createPathGuard } from '../src/core/path-guard.js';
import { resetRuntimeForTest, setRuntime } from '../src/core/runtime.js';
import {
  runIntervalTick,
  scheduleRecurringBeat,
  startOrchestrator,
  timerScheduledAt,
  type OrchestratorDeps,
} from '../src/core/orchestrator.js';
import { applyHeartbeatInterval } from '../src/core/orchestrator/interval.js';
import { clearAgentPromise, clearHomeRotatePending, setHomeRotatePending } from '../src/core/orchestrator/home/agent-runtime.js';
import {
  beat,
  clearTokenSaverWake,
  deferredRetryCount,
  disposeBeatRuntime,
  scheduleDeferredRetry,
  scheduleTokenSaverWake,
} from '../src/core/orchestrator/beat.js';
import { writeFocusState } from '../src/core/focus-store.js';
import type { Policy } from '../src/config/schema.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORCH_DIR = path.join(ROOT, 'src/core/orchestrator');

let sandbox = '';

beforeEach(() => {
  // The table is module state; one case's leftovers must never leak into the
  // next one's "exactly these names are pending" assertion.
  disarmAll();
  disposeBeatRuntime(); // beat.ts's own module state (retry ladder, pause bookkeeping)
  clearAgentPromise(); // agent-runtime.ts caches the acquisition; a stale handle would leak across cases
  sandbox = sandboxDir('hb-sched-');
  process.env.HEARTBEAT_DATA_DIR = path.join(sandbox, 'data');
  resetWorkspaceForTest();
  initWorkspace();
});

after(() => {
  disarmAll();
  resetRuntimeForTest();
  if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/** Every policy section the lifecycle path reads (startOrchestrator touches
 *  heartbeat.intervalMin and the audit log only, but keep the stub honest). */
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

/** Deps stub for the lifecycle-only path: no beat ever runs (the startup arm is
 *  15s out and the interval arm is a whole interval out), so the agent factory
 *  is never reached. */
function makeLifecycleHarness(base: Policy = POLICY): { deps: OrchestratorDeps; dispose: () => void } {
  // A case that edits the policy ("the card changed the interval") must not
  // leak that edit into the next case: every harness gets its own copy.
  const policy: Policy = structuredClone(base);
  const paths = { ...workspace(), assetsDir: path.join(sandbox, 'missing-assets') };
  const guard = createPathGuard(paths.dataDir);
  let dispose: () => void = () => {};
  const ctx = {
    agents: {
      create: async () => ({}),
      resume: async () => ({}),
      roots: () => [],
      get: () => undefined,
    },
    logger: { info() {}, warn() {}, error() {} },
    effect: (fn: () => unknown) => { dispose = fn() as () => void; return () => {}; },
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
  return { deps, dispose: () => dispose() };
}

// ── once: the old "already pending" guards ───────────────────────────────

test('arm once: a second arm over a pending timer is refused and its callback never runs', async () => {
  let first = 0;
  let second = 0;
  assert.equal(arm('retry', 20, () => { first += 1; }, { mode: 'once' }), true);
  assert.equal(arm('retry', 20, () => { second += 1; }, { mode: 'once' }), false);
  assert.deepEqual(pendingTimers(), ['retry'], 'the refused arm must not stack a second handle');
  await sleep(60);
  assert.equal(first, 1, 'the accepted callback runs exactly once');
  assert.equal(second, 0, 'the refused callback never runs');
  assert.deepEqual(pendingTimers(), [], 'a fired timer leaves no pending entry');
});

test('arm once: after the timer fired, the name is free again (the wake check re-arms itself)', async () => {
  let runs = 0;
  const rearm = () => {
    runs += 1;
    if (runs < 2) arm('wake', 10, rearm, { mode: 'once' });
  };
  assert.equal(arm('wake', 10, rearm, { mode: 'once' }), true);
  await sleep(60);
  assert.equal(runs, 2, 'the callback must be able to re-arm its own name');
  assert.deepEqual(pendingTimers(), []);
});

// ── replace: the interval chain / the watchdog ───────────────────────────

test('arm replace: re-arming the same name drops the previous callback', async () => {
  const ran: string[] = [];
  assert.equal(arm('interval', 25, () => { ran.push('a'); }), true);
  assert.equal(arm('interval', 25, () => { ran.push('b'); }), true, 'replace always reports a fresh arm');
  assert.deepEqual(pendingTimers(), ['interval'], 'one name, one handle — five names cannot stack');
  await sleep(70);
  assert.deepEqual(ran, ['b'], 'only the last arm may run');
  assert.deepEqual(pendingTimers(), []);
});

test('disarm: cancelling one name leaves the others pending', async () => {
  let fired = 0;
  arm('interval', 20, () => { fired += 1; });
  arm('retry', 20, () => { fired += 1; }, { mode: 'once' });
  disarm('retry');
  assert.deepEqual(pendingTimers(), ['interval']);
  disarm('retry'); // no-op on an unarmed name
  assert.deepEqual(pendingTimers(), ['interval']);
  disarm('interval');
  await sleep(50);
  assert.equal(fired, 0);
});

// ── disarmAll: the disposer's single call ────────────────────────────────

test('disarmAll: all five names are cancelled and not one callback fires', async () => {
  const names: TimerName[] = ['interval', 'startup', 'retry', 'wake', 'watchdog'];
  let fired = 0;
  for (const name of names) {
    arm(name, 20, () => { fired += 1; }, name === 'interval' ? {} : { mode: 'once', unref: true });
  }
  assert.deepEqual(pendingTimers(), names, 'pendingTimers reports in declaration order');
  disarmAll();
  assert.deepEqual(pendingTimers(), []);
  await sleep(60);
  assert.equal(fired, 0, 'a cancelled timer must not fire');
  assert.deepEqual(pendingTimers(), [], 'disarmAll leaves the table empty');
});

// ── lifecycle: start → dispose leaves nothing behind ─────────────────────

test('lifecycle: startOrchestrator arms interval+startup, dispose leaves 0 pending', () => {
  const h = makeLifecycleHarness();
  try {
    startOrchestrator(h.deps);
    assert.deepEqual(pendingTimers(), ['interval', 'startup'], 'the chain and the one-shot startup beat');
    h.dispose();
    assert.deepEqual(pendingTimers(), [], 'a hot reload must not inherit this instance\'s timers');
  } finally {
    resetRuntimeForTest();
  }
});

test('lifecycle: a repeat startOrchestrator does not stack timers (replace + firstScheduled)', () => {
  const h = makeLifecycleHarness();
  try {
    startOrchestrator(h.deps);
    startOrchestrator(h.deps);
    assert.deepEqual(pendingTimers(), ['interval', 'startup'], 'two starts, still one handle each');
    h.dispose();
    assert.deepEqual(pendingTimers(), []);
    h.dispose(); // a double dispose stays harmless
    assert.deepEqual(pendingTimers(), []);
  } finally {
    resetRuntimeForTest();
  }
});

// ── G1: the deferred-retry ladder does not advance while one is pending ──

/**
 * The retry ladder (60s × 2^n, capped at 30 min) must climb once per ACTUAL
 * arm: calling scheduleDeferredRetry again while an attempt is already queued
 * (a second deferred acquisition in the same beat, a duplicate trigger) must
 * neither stack a handle nor advance the backoff. Two independent symptoms are
 * asserted — the armed delay and the ladder counter — so a mutant that only
 * breaks one of them still fails.
 */
test('deferred retry: a second call while one is pending neither re-arms nor climbs the ladder', () => {
  disposeBeatRuntime(); // fresh ladder, nothing pending
  try {
    scheduleDeferredRetry(makeLifecycleHarness().deps);
    assert.deepEqual(pendingTimers(), ['retry'], 'the first call queues exactly one retry');
    assert.equal(timerInfo('retry')?.delayMs, 60_000, 'first ladder step is 60s');
    assert.equal(deferredRetryCount(), 1, 'one armed retry = ladder at step 1');

    // A duplicate while the retry is still pending: refused, nothing moves.
    scheduleDeferredRetry(makeLifecycleHarness().deps);
    assert.deepEqual(pendingTimers(), ['retry'], 'still exactly one retry handle');
    assert.equal(timerInfo('retry')?.delayMs, 60_000, 'the pending attempt keeps its delay (no 120s re-arm)');
    assert.equal(deferredRetryCount(), 1, 'a refused arm must not advance the ladder');

    // Once the pending retry is gone, the ladder continues where it left off.
    disarm('retry');
    scheduleDeferredRetry(makeLifecycleHarness().deps);
    assert.equal(deferredRetryCount(), 2, 'the ladder climbs again once the slot is free');
    assert.equal(timerInfo('retry')?.delayMs, 120_000, 'second ladder step is 120s');
  } finally {
    disposeBeatRuntime();
  }
});

test('deferred retry: the ladder resets when an acquisition succeeds (runtime dispose)', () => {
  disposeBeatRuntime();
  try {
    scheduleDeferredRetry(makeLifecycleHarness().deps);
    disarm('retry');
    scheduleDeferredRetry(makeLifecycleHarness().deps);
    assert.equal(deferredRetryCount(), 2);
    disposeBeatRuntime(); // the beat's successful-acquisition path does the same reset
    assert.equal(deferredRetryCount(), 0, 'a reset drops the ladder back to the first step');
    assert.deepEqual(pendingTimers(), [], 'the reset also cancels the queued attempt');
  } finally {
    disposeBeatRuntime();
  }
});

// ── G2: the unref diagnostic still sees a really-unref()ed handle ────────

/**
 * Wake and watchdog must never hold the host process open; interval, startup
 * and retry must keep it alive while they are pending. The diagnostic reads the
 * runtime handle (Timeout#hasRef), not the call site's request, so dropping the
 * unref() call turns this case red.
 */
test('unref: the diagnostic reports the handle\'s real ref state, per name', () => {
  arm('wake', 5_000, () => {}, { mode: 'once', unref: true });
  arm('interval', 5_000, () => {});
  assert.equal(isTimerUnrefed('wake'), true, 'a unref(true) handle must not keep the host alive');
  assert.equal(isTimerUnrefed('interval'), false, 'a default arm is ref()ed and keeps the host alive');
  assert.equal(timerInfo('interval')?.delayMs, 5_000, 'timerInfo exposes the armed delay');
  assert.equal(timerInfo('startup'), null, 'a name that is not pending has no info');

  disarm('wake');
  assert.equal(isTimerUnrefed('wake'), null, 'after disarm there is nothing to describe');
  disarmAll();
  assert.equal(isTimerUnrefed('interval'), null);
});

// ── G3: pendingTimers is declaration order, not insertion order ──────────

test('pendingTimers: arming out of order still reports declaration order', () => {
  // Reverse-ish order: the insertion order here is exactly the opposite of the
  // declaration order, so an implementation returning [...timers.keys()] fails.
  arm('watchdog', 5_000, () => {}, { mode: 'once', unref: true });
  arm('wake', 5_000, () => {}, { mode: 'once', unref: true });
  arm('startup', 5_000, () => {});
  arm('retry', 5_000, () => {}, { mode: 'once' });
  arm('interval', 5_000, () => {});
  assert.deepEqual(
    pendingTimers(),
    ['interval', 'startup', 'retry', 'wake', 'watchdog'],
    'the report is the declared order, independent of the order the arms happened',
  );
  disarmAll();
});

// ── G4: a repeat start does not push the 15s startup window forward ──────

/**
 * The firstScheduled guard exists for the host re-running startOrchestrator on
 * a config touch: without it every start re-arms the 15s startup beat, so a
 * burst of starts starves the first beat forever. The startup timer's arm
 * stamp is the observable.
 */
test('lifecycle: a repeat start keeps the FIRST startup window (armedAt unchanged)', async () => {
  const h = makeLifecycleHarness();
  try {
    startOrchestrator(h.deps);
    const armedAt = timerScheduledAt('startup');
    assert.equal(typeof armedAt, 'number', 'the first start queues the 15s startup beat');

    await sleep(30); // long enough for a refreshed arm to be a different stamp
    startOrchestrator(h.deps);
    assert.equal(timerScheduledAt('startup'), armedAt, 'a repeat start must not reset the 15s window');
    assert.deepEqual(pendingTimers(), ['interval', 'startup']);
  } finally {
    h.dispose();
    resetRuntimeForTest();
  }
  assert.equal(timerScheduledAt('startup'), null, 'the disposer clears the startup timer');
});

test('lifecycle: a NEW instance after dispose gets its own 15s window', async () => {
  const first = makeLifecycleHarness();
  startOrchestrator(first.deps);
  const firstStamp = timerScheduledAt('startup');
  first.dispose();
  await sleep(30);
  const second = makeLifecycleHarness();
  try {
    startOrchestrator(second.deps);
    const secondStamp = timerScheduledAt('startup');
    assert.equal(typeof secondStamp, 'number');
    assert.notEqual(secondStamp, firstStamp, 'a reloaded instance must still get its startup beat');
  } finally {
    second.dispose();
    resetRuntimeForTest();
  }
});

// ── G5: the interval hop re-arms from the LIVE policy ────────────────────

/**
 * The tick body reads deps.policy.heartbeat.intervalMin AFTER the beat, so an
 * interval edited on the card lands on the next hop even when the reschedule
 * hook did not fire. Driving the tick directly pins that read — waiting out a
 * real interval is not an option (and is never done here).
 *
 * Focus mode is used to make beat() return at its very first check (no agent,
 * no model contact), so this stays a pure scheduling test.
 */
test('interval tick: re-arms from the live policy and only audits a change', () => {
  const h = makeLifecycleHarness();
  const auditFile = path.join(h.deps.paths.logsDir, 'heartbeat.jsonl');
  const scheduled = (): { intervalMin: number }[] => {
    if (!fs.existsSync(auditFile)) return [];
    return fs.readFileSync(auditFile, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as { event?: string; intervalMin?: number })
      .filter((line) => line.event === 'interval_scheduled')
      .map((line) => ({ intervalMin: Number(line.intervalMin) }));
  };
  try {
    writeFocusState(h.deps.guard, h.deps.paths, 30); // beat() exits at its first check
    startOrchestrator(h.deps);
    assert.deepEqual(scheduled().map((l) => l.intervalMin), [20], 'the first schedule is announced once');

    // Same interval: the hop re-arms and the audit stays quiet.
    runIntervalTick(h.deps);
    assert.deepEqual(pendingTimers(), ['interval', 'startup'], 'the hop must re-arm the interval chain');
    assert.deepEqual(scheduled().map((l) => l.intervalMin), [20], 'a steady rhythm writes no second line');

    // The card edits the policy; the very next hop must pick it up.
    h.deps.policy.heartbeat.intervalMin = 25;
    runIntervalTick(h.deps);
    assert.deepEqual(pendingTimers(), ['interval', 'startup'], 'the chain keeps running across the edit');
    assert.deepEqual(
      scheduled().map((l) => l.intervalMin),
      [20, 25],
      'the hop after the edit re-arms from 25 min, not from the value captured at arm time',
    );
    assert.ok(timerInfo('interval')!.delayMs >= 25 * 60_000 * 0.8, 'the armed delay follows the new interval');
  } finally {
    h.dispose();
    resetRuntimeForTest();
  }
});

test('interval tick: a disposed loop does not re-arm (no ghost chain after a reload)', () => {
  const h = makeLifecycleHarness();
  try {
    startOrchestrator(h.deps);
    h.dispose();
    assert.deepEqual(pendingTimers(), []);
    runIntervalTick(h.deps); // a hop that raced the disposer
    assert.deepEqual(pendingTimers(), [], 'a tick after disposal must not queue another hop');
  } finally {
    h.dispose();
    resetRuntimeForTest();
  }
});


// ── G-G1: the deferred-retry ladder is capped at 30 min ──────────────────

/**
 * 60s × 2^n keeps doubling until it hits the 1_800_000 ms ceiling. Without a
 * case that walks the ladder past the cap, raising the ceiling to 600_000 or
 * deleting the Math.min entirely stays green and the backoff can grow without
 * bound. The ladder is walked through real arms (disarm between hops = the
 * "previous attempt settled, queue the next one" path), so the delay always
 * comes from scheduleDeferredRetry's own arithmetic.
 */
test('deferred retry: the backoff doubles up to the 30-minute ceiling and stays there', () => {
  disposeBeatRuntime();
  try {
    const deps = makeLifecycleHarness().deps;
    const delays: number[] = [];
    for (let hop = 1; hop <= 8; hop += 1) {
      scheduleDeferredRetry(deps);
      const info = timerInfo('retry');
      assert.equal(typeof info?.delayMs, 'number', `hop ${hop} must arm a retry`);
      delays.push(info!.delayMs);
      disarm('retry'); // free the slot so the next hop can arm (settled attempt)
    }
    assert.deepEqual(delays, [
      60_000, 120_000, 240_000, 480_000, 960_000,
      1_800_000, 1_800_000, 1_800_000,
    ], 'the ladder doubles until the 30-min cap, then every hop equals the cap');
    assert.equal(deferredRetryCount(), 8, 'eight armed hops = ladder at step 8');
  } finally {
    disposeBeatRuntime();
    disarmAll();
  }
});

// ── G-G2 / G-G3: the watchdog the beat arms ──────────────────────────────

/**
 * Parks a real beat at the home-rotation gate (see `withBeatSuspendedAtRotation`)
 * so the watchdog it armed before any probe/phase is observable. Neither its
 * duration nor its unref()ed state is reachable otherwise: the beat's finally
 * clears it the moment the run ends, which is why both values could be changed
 * with every suite still green.
 */
async function withBeatSuspendedAtRotation<T>(
  run: (deps: OrchestratorDeps) => Promise<T> | T,
): Promise<T> {
  const h = makeLifecycleHarness();
  setHomeRotatePending('s1c-test-rotation');
  let calls = 0;
  let release: (value: unknown) => void = () => {};
  const gate = new Promise<unknown>((resolve) => { release = resolve; });
  const agents = h.deps.ctx.agents as unknown as { create: (opts: unknown) => Promise<unknown> };
  agents.create = async () => {
    calls += 1;
    return calls > 1 ? gate : {}; // acquisition resolves, rotation parks here
  };
  const done = beat(h.deps, 'interval').catch(() => undefined);
  await sleep(50); // the watchdog arm is synchronous; this just lets the beat reach the gate
  try {
    return await run(h.deps);
  } finally {
    release({});
    await done;
    clearHomeRotatePending();
    clearAgentPromise();
    disarmAll();
    disposeBeatRuntime();
    resetRuntimeForTest();
  }
}

test('beat watchdog: the hang-self-healing ceiling stays at 45 minutes', async () => {
  await withBeatSuspendedAtRotation(() => {
    const info = timerInfo('watchdog');
    assert.equal(typeof info?.delayMs, 'number', 'a running beat must arm its watchdog');
    assert.equal(info!.delayMs, 45 * 60_000, 'the watchdog fires after 45 min, not a shortened/lengthened window');
  });
  assert.equal(timerInfo('watchdog'), null, 'a finished beat clears its own watchdog');
});

test('beat watchdog: the pending watchdog is unref()ed so it cannot pin the host process', async () => {
  await withBeatSuspendedAtRotation(() => {
    assert.equal(isTimerUnrefed('watchdog'), true, 'the watchdog must not keep the host alive');
  });
  assert.equal(isTimerUnrefed('watchdog'), null);
});

test('token saver wake: the armed wake check is unref()ed too', () => {
  const h = makeLifecycleHarness();
  try {
    scheduleTokenSaverWake(h.deps);
    assert.deepEqual(pendingTimers(), ['wake']);
    assert.equal(isTimerUnrefed('wake'), true, "a held beat's wake check must not pin the host process");
    assert.equal(timerInfo('wake')?.delayMs, 3 * 60_000, 'the wake check re-probes every three minutes');
  } finally {
    clearTokenSaverWake();
    disposeBeatRuntime();
    resetRuntimeForTest();
  }
});

// ── G-G4: the interval floor (0 or negative minutes becomes one minute) ──

/**
 * distance: the armed delay alone cannot pin the clamp — jitteredIntervalMs
 * floors at 60s, so intervalMin=0 produces 60_000 either way. What the clamp
 * DOES change is the value the re-arm announces: runIntervalTick passes
 * Math.max(1, …), so the audit line says 1. Both facts are asserted; dropping
 * the clamp turns the announced interval into 0.
 */
test('interval tick: an intervalMin of 0 is clamped to one minute (not a busy loop)', () => {
  const h = makeLifecycleHarness();
  const auditFile = path.join(h.deps.paths.logsDir, 'heartbeat.jsonl');
  const scheduled = (): { intervalMin: number; delayMs: number }[] => {
    if (!fs.existsSync(auditFile)) return [];
    return fs.readFileSync(auditFile, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as { event?: string; intervalMin?: number; delayMs?: number })
      .filter((line) => line.event === 'interval_scheduled')
      .map((line) => ({ intervalMin: Number(line.intervalMin), delayMs: Number(line.delayMs) }));
  };
  try {
    writeFocusState(h.deps.guard, h.deps.paths, 30); // beat() exits at its first check
    h.deps.policy.heartbeat.intervalJitterPct = 0;   // the delay is the base, not a draw
    startOrchestrator(h.deps);
    h.deps.policy.heartbeat.intervalMin = 0;         // a corrupted card: zero minutes
    runIntervalTick(h.deps);

    const lines = scheduled();
    assert.equal(lines.length, 2, 'the corruption is announced as a change');
    assert.equal(lines[1]!.intervalMin, 1, 'a zero interval is announced as one minute, never as zero');
    assert.equal(timerInfo('interval')?.delayMs, 60_000, 'and the armed delay is exactly one minute');
  } finally {
    h.dispose();
    resetRuntimeForTest();
  }
});

// ── G-G5: a re-arm that races the disposer does not queue a ghost chain ──

/**
 * runIntervalTick's own disposed check covers a hop that STARTS after disposal.
 * scheduleRecurringBeat's check covers the other half: a re-arm (the reschedule
 * hook, a late closure) arriving on a state that has already been disposed.
 * Reaching it needs the function itself — the live hook and the armed closure
 * are both gone by then, which is exactly why deleting the guard stayed green.
 */
test('scheduleRecurringBeat: a disposed instance never queues another chain', () => {
  const h = makeLifecycleHarness();
  try {
    writeFocusState(h.deps.guard, h.deps.paths, 30);
    startOrchestrator(h.deps);
    h.dispose();
    assert.deepEqual(pendingTimers(), [], 'dispose cleared the chain');

    scheduleRecurringBeat(h.deps, 20); // the late re-arm that raced the disposer
    assert.deepEqual(pendingTimers(), [], 'a disposed loop must not arm a ghost interval');
  } finally {
    h.dispose();
    resetRuntimeForTest();
  }
});

// ── G-G6: a jitter-only edit is announced (not swallowed as "no change") ─

test('interval tick: a jitterPct-only change writes a new interval_scheduled line', () => {
  const h = makeLifecycleHarness();
  const auditFile = path.join(h.deps.paths.logsDir, 'heartbeat.jsonl');
  const scheduled = (): { intervalMin: number; jitterPct: number }[] => {
    if (!fs.existsSync(auditFile)) return [];
    return fs.readFileSync(auditFile, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as { event?: string; intervalMin?: number; jitterPct?: number })
      .filter((line) => line.event === 'interval_scheduled')
      .map((line) => ({ intervalMin: Number(line.intervalMin), jitterPct: Number(line.jitterPct) }));
  };
  try {
    writeFocusState(h.deps.guard, h.deps.paths, 30);
    h.deps.policy.heartbeat.intervalJitterPct = 10;
    startOrchestrator(h.deps);
    assert.deepEqual(scheduled().map((l) => l.jitterPct), [10]);

    runIntervalTick(h.deps); // same interval, same jitter: quiet
    assert.deepEqual(scheduled().map((l) => l.jitterPct), [10], 'a steady rhythm writes no new line');

    h.deps.policy.heartbeat.intervalJitterPct = 35; // intervalMin untouched
    runIntervalTick(h.deps);
    assert.deepEqual(
      scheduled().map((l) => l.jitterPct),
      [10, 35],
      'a jitterPct edit must be announced even though intervalMin did not change',
    );
  } finally {
    h.dispose();
    resetRuntimeForTest();
  }
});

// ── G-G7: registerReschedule is what makes a live edit land ──────────────

test('reschedule: a live interval edit re-arms the chain, and dispose drops the hook', () => {
  const h = makeLifecycleHarness();
  try {
    writeFocusState(h.deps.guard, h.deps.paths, 30); // no beat ever runs here
    startOrchestrator(h.deps);
    const before = timerInfo('interval')!.delayMs;
    assert.ok(before >= 20 * 60_000 * 0.8 && before <= 20 * 60_000 * 1.2, 'armed from the 20-min policy');

    applyHeartbeatInterval(h.deps, 40); // the settings card path (clamped, policy written, hook fired)
    assert.equal(h.deps.policy.heartbeat.intervalMin, 40);
    const after = timerInfo('interval')!.delayMs;
    assert.ok(after >= 40 * 60_000 * 0.8 && after <= 40 * 60_000 * 1.2, 'the live edit re-armed the chain at 40 min');
    assert.notEqual(after, before, 'the old 20-min handle was replaced');

    h.dispose();
    assert.deepEqual(pendingTimers(), [], 'dispose cleared the chain');
    applyHeartbeatInterval(h.deps, 10); // a card edit arriving after the disposer
    assert.equal(h.deps.policy.heartbeat.intervalMin, 10, 'the policy write still lands');
    assert.deepEqual(pendingTimers(), [], 'clearReschedule means a disposed instance re-arms nothing');
  } finally {
    h.dispose();
    resetRuntimeForTest();
  }
});

// ── G-G8: a fired timer drops its bookkeeping, not just its handle ───────

/**
 * The handle leaves the table before the callback runs (so a callback may
 * re-arm its own name), and the meta entry must leave with it. pendingTimers()
 * cannot see a stale meta, so the meta count is the observable; a surviving
 * entry is a leak that grows with every hot-reload cycle.
 */
test('scheduler: a fired timer leaves no stale bookkeeping behind', async () => {
  let fired = 0;
  assert.equal(arm('wake', 5, () => { fired += 1; }, { mode: 'once', unref: true }), true);
  assert.equal(timerMetaCount(), 1);
  await sleep(60);
  assert.equal(fired, 1, 'the timer ran');
  assert.deepEqual(pendingTimers(), [], 'the handle is gone');
  assert.equal(timerMetaCount(), 0, 'the bookkeeping left with the handle');
});

test('scheduler: disarm also drops the bookkeeping entry', () => {
  arm('retry', 5_000, () => {}, { mode: 'once' });
  assert.equal(timerMetaCount(), 1);
  disarm('retry');
  assert.equal(timerMetaCount(), 0);
});

// ── G-G9: a negative delay is clamped to 0, not passed through ───────────

test('arm: a negative delay is clamped to zero and fires immediately', async () => {
  let fired = 0;
  assert.equal(arm('retry', -5, () => { fired += 1; }, { mode: 'once' }), true);
  assert.equal(timerInfo('retry')?.delayMs, 0, 'a negative request is stored as 0');
  await sleep(20);
  assert.equal(fired, 1, 'a zero-delay timer fires on the next turn');
  assert.deepEqual(pendingTimers(), []);
});

// ── source-level invariant: the scheduler is the only timer owner ─────────

/**
 * Quote-aware comment stripper: a commented-out `setTimeout(` must not count,
 * and a string literal must not be mistaken for code.
 */
function stripComments(code: string): string {
  let out = '';
  let i = 0;
  let mode: 'code' | 'line' | 'block' | "'" | '"' | '`' = 'code';
  while (i < code.length) {
    const c = code[i]!;
    const d = code[i + 1];
    if (mode === 'code') {
      if (c === '/' && d === '/') { mode = 'line'; i += 2; continue; }
      if (c === '/' && d === '*') { mode = 'block'; i += 2; continue; }
      if (c === "'" || c === '"' || c === '`') mode = c;
      out += c;
      i += 1;
      continue;
    }
    if (mode === 'line') {
      if (c === '\n') { mode = 'code'; out += c; }
      i += 1;
      continue;
    }
    if (mode === 'block') {
      if (c === '*' && d === '/') { mode = 'code'; i += 2; } else i += 1;
      continue;
    }
    if (c === '\\') { out += c + (d ?? ''); i += 2; continue; }
    if (c === mode) mode = 'code';
    out += c;
    i += 1;
  }
  return out;
}

const RAW_TIMER_RE = /\b(setTimeout|clearTimeout)\s*\(/g;

function rawTimerCount(file: string): number {
  return (stripComments(fs.readFileSync(file, 'utf8')).match(RAW_TIMER_RE) ?? []).length;
}

function collectOrchestratorSources(): string[] {
  const files = [path.join(ROOT, 'src/core/orchestrator.ts')];
  const walk = (dir: string): void => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && ent.name.endsWith('.ts')) files.push(full);
    }
  };
  walk(ORCH_DIR);
  return files;
}

/**
 * The two deliberate non-lifecycle timers. Both settle (or are defaulted) on a
 * per-call basis and neither can ever become a "when does the next beat come"
 * ghost after a reload, so they stay out of the five-name table — but they are
 * named here, not merely ignored, so a THIRD raw timer anywhere in the tree
 * fails this case. Entries are keyed by file path (not line number: lines
 * drift). An entry whose file no longer holds a literal also fails, so the
 * exception table cannot rot.
 */
const RAW_TIMER_EXCEPTIONS = new Map<string, string>([
  [path.join(ORCH_DIR, 'abort.ts'),
    'withTimeout: the per-call await race ceiling — cleared when the raced promise settles, one per call, never a recurring/hot-reload timer'],
  [path.join(ORCH_DIR, 'home/agent-runtime.ts'),
    'waitForVisibleTool: the default sleep implementation (new Promise(r => setTimeout(r, ms)))'],
]);

test('source guard: scheduler.ts is the only module in the orchestrator tree that touches raw timers', () => {
  const files = collectOrchestratorSources();
  assert.ok(files.length >= 10, `the recursive walk must find the whole tree, found ${files.length}`);
  assert.ok(files.includes(path.join(ORCH_DIR, 'beat.ts')), 'beat.ts must be in the scan');
  assert.ok(files.includes(path.join(ORCH_DIR, 'home/agent-runtime.ts')), 'subdirectories must be in the scan');

  const owner = path.join(ORCH_DIR, 'scheduler.ts');
  const offenders: string[] = [];
  for (const file of files) {
    if (file === owner) continue; // the one owner
    const n = rawTimerCount(file);
    if (n === 0) continue;
    if (!RAW_TIMER_EXCEPTIONS.has(file)) offenders.push(`${path.relative(ROOT, file)}: ${n}`);
  }
  assert.deepEqual(offenders, [], `raw setTimeout/clearTimeout outside the scheduler: ${offenders.join(', ')}`);
  assert.equal(rawTimerCount(owner) > 0, true, 'the owner itself must still hold the literals');

  for (const [file, why] of RAW_TIMER_EXCEPTIONS) {
    assert.ok(fs.existsSync(file), `stale exception entry (file gone): ${file}`);
    assert.ok(rawTimerCount(file) > 0, `stale exception entry (no literal left): ${path.relative(ROOT, file)} — ${why}`);
  }
});

// ── R1 (s1c-a2): the meta counter itself must stay tied to the meta table ─

/**
 * timerMetaCount() is the ONLY observable that separates "the handle left the
 * table" from "the bookkeeping left with it" — timers.delete and metas.delete
 * always run on the same line, so no behaviour reading can tell the two tables
 * apart. If this diagnostic is "simplified" to `return timers.size` it keeps
 * returning the right numbers while the production metas.delete(name) becomes
 * untestable, and G-G8 silently degrades to no coverage at all.
 *
 * The behaviour cases above ("a fired timer leaves no stale bookkeeping", the
 * disarm twin) pin what the numbers must be; this source-level case pins WHERE
 * they come from, in the same style as the raw-timer scan below.
 */
function timerMetaCountBody(): string {
  const source = fs.readFileSync(path.join(ORCH_DIR, 'scheduler.ts'), 'utf8');
  const match = /export function timerMetaCount\(\)[^{]*\{([\s\S]*?)\n\}/.exec(source);
  assert.ok(match, 'timerMetaCount() must still exist in src/core/orchestrator/scheduler.ts');
  return match[1]!;
}

test('scheduler: timerMetaCount reads the meta table, not the handle table', () => {
  const body = timerMetaCountBody();
  assert.match(body, /metas\.size/, 'the counter must be the meta table\'s size');
  assert.doesNotMatch(
    body,
    /timers\.size/,
    'counting handles instead of meta entries makes the production metas.delete() untestable',
  );

  // And the two tables agree at every observable point (arm → fire → disarm).
  arm('wake', 5, () => {}, { mode: 'once', unref: true });
  assert.equal(timerMetaCount(), 1);
  assert.equal(timerMetaCount(), pendingTimers().length, 'one bookkeeping entry per pending handle');
  disarm('wake');
  assert.equal(timerMetaCount(), 0);
  assert.equal(timerMetaCount(), pendingTimers().length);
});

// ── R2 (s1c-a2): the second interval floor is observable through jitter ──

/**
 * scheduleRecurringBeat clamps its argument (Math.max(1, intervalMin)) BEFORE
 * multiplying, so a corrupted intervalMin=0 still produces a one-minute base.
 * With jitter off the clamp looks redundant because jitteredIntervalMs floors
 * at 60_000 anyway; with the draw stubbed to its maximum the two paths diverge:
 * clamped base 60_000 × 1.499 = 89_940 vs unclamped 0 × 1.499 → floored 60_000.
 */
test('scheduleRecurringBeat: a zero interval is clamped before the jitter draw, not just floored after', () => {
  const h = makeLifecycleHarness();
  const realRandom = Math.random;
  try {
    writeFocusState(h.deps.guard, h.deps.paths, 30); // no beat runs here
    startOrchestrator(h.deps);
    h.deps.policy.heartbeat.intervalJitterPct = 50;  // max allowed spread
    Math.random = () => 0.999;                       // the maximum upward draw
    scheduleRecurringBeat(h.deps, 0);
    assert.equal(
      timerInfo('interval')?.delayMs,
      89_940,
      'the one-minute floor is applied to the interval, then jittered (+49.9%)',
    );
  } finally {
    Math.random = realRandom;
    h.dispose();
    resetRuntimeForTest();
  }
});
