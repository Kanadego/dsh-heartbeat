// Heartbeat orchestrator (design doc §7): the seven-phase main loop.
//
// Host integration (verified by hb-probe + source reading on 0.1.1-rc.2):
//   - dedicated heartbeat session/agent via ctx.agents.create({sessionId,
//     meta:{cwd}, setup}) — the setup hook composes the agent's scoped world
//     (tools.restrict) BEFORE first prompt assembly;
//   - model contact = agent.followup(createUserMessage(...)) + whenIdle();
//   - tool policy: agent-level restrict({allow:['web_search']}) — bash/fs/edit
//     are hard-blocked for the agent's lifetime (requirement 8, model side).
//     Expression turns additionally carry a prompt-level no-tool rule (B7);
//     wander turns are the only ones meant to search.
//
// Every beat is wrapped so the heartbeat can never take the host down.

import { appendAuditLine } from './audit-log.js';
import { ensureRegistered } from '../notify/notify.js';

import type { OrchestratorDeps } from './orchestrator/types.js';
import { DISPOSE_ABORT_TEXT } from './orchestrator/abort.js';
// Batch 3 / item 5: the single owner of every lifecycle timer. This file keeps
// only the re-arm policy (when the next beat is due); the handles live in the
// leaf scheduler module together with beat.ts's retry / wake / watchdog timers.
import { arm, disarm, disarmAll, timerInfo, type TimerName } from './orchestrator/scheduler.js';

// Batch 3 / D1: the type layer and the abort helpers moved into their own
// modules. Re-export exactly what this module exported before, so the 30
// external import sites keep resolving unchanged and the runtime export
// surface stays identical.
export type {
  OrchestratorDeps,
  HostSession,
  AgentCancelCause,
  LastBeat,
  TimeoutOpts,
  BeatTrigger,
} from './orchestrator/types.js';
export { BeatAbortedError, throwIfAborted, withTimeout, DISPOSE_ABORT_TEXT } from './orchestrator/abort.js';

// Batch 3 / D2: the session-view helpers and the audit attribution chain moved
// into their own modules. Re-export exactly what this module exported before,
// so the 30 external import sites keep resolving unchanged and the runtime
// export surface stays identical.
export {
  looksPermanentResumeFailure,
  sessionEvents,
  sessionEventCount,
  selectedPresetId,
  isContextOverflowError,
  agentLooksAlive,
} from './orchestrator/session-view.js';
export {
  spokeTextSince,
  turnEndKindSince,
  TURN_END_FAILURE_REASONS,
  classifySilentReason,
  silentAuditLine,
} from './orchestrator/audit.js';

// Batch 3 / D3: focus mode and the interval scheduler moved into their own
// modules. Re-export exactly what this module exported before, so the 30
// external import sites keep resolving unchanged and the runtime export
// surface stays identical.
import { resetFocusUntil } from './orchestrator/focus.js';
import {
  clampJitterPct,
  jitteredIntervalMs,
  registerReschedule,
  clearReschedule,
} from './orchestrator/interval.js';
export {
  getFocusUntil,
  pauseFocus,
  resumeFocus,
  formatFocusClock,
  formatFocusNote,
  focusPendingAt,
} from './orchestrator/focus.js';
export {
  applyHeartbeatInterval,
  DEFAULT_INTERVAL_JITTER_PCT,
  clampJitterPct,
  jitteredIntervalMs,
} from './orchestrator/interval.js';

// Batch 3 / D4: the beat-state persistence (last-beat verdict, gate.json and
// the home session id) moved into its own leaf module. Re-export exactly what
// this module exported before, so the 30 external import sites keep resolving
// unchanged and the runtime export surface stays identical.
import { resetLastBeat } from './orchestrator/home/beat-state.js';

export { getLastBeat, gateFilePath, homeSessionId } from './orchestrator/home/beat-state.js';

// Batch 3 / D5: the engine-room person tools (attach/detach pair, its disposer
// slot and ENGINE_ROOM_EXTRA_TOOLS) moved into their own leaf module.
// Re-export exactly what this module exported before, so the 30 external
// import sites keep resolving unchanged and the runtime export surface stays
// identical.

export {
  attachPersonTools,
  detachEngineRoomPersonTools,
  ENGINE_ROOM_EXTRA_TOOLS,
} from './orchestrator/home/person-tools.js';

// Batch 3 / D6: the home agent lifecycle (home rotation, engine-room agent
// acquisition, delivery-target acquisition, and both cached singletons: the
// agent handle and the pending-rotation reason) moved into its own leaf module.
// Re-export exactly what this module exported before, so the 30 external import
// sites
// keep resolving unchanged and the runtime export surface stays identical.
// The four singleton accessors live in agent-runtime.ts and are used by
// beat.ts; this file imports only the two reset helpers below for the
// disposer. None of them is re-exported.
import {
  clearHomeRotatePending,
  clearAgentPromise,
} from './orchestrator/home/agent-runtime.js';

export {
  HOME_ROTATE_EVENT_COUNT,
  shouldRotateHome,
  markHomeRotateIfOverflow,
  resetHomeSession,
  resetHomeAgent,
  buildEngineRoomAllowList,
  parseExtraTools,
  pinEngineRoomTools,
  waitForVisibleTool,
  makeHomeSetup,
  shouldArchiveRotatedHome,
} from './orchestrator/home/agent-runtime.js';

// Batch 3 / D7: the two model-turn wrappers moved into turn.ts and the
// observe-bound session machinery (cursor file, gate/auto-removal, the
// per-beat inbox drain, the token-saver activity probe) moved into
// observe.ts. Re-export exactly what this module exported before, so the 30
// external import sites keep resolving unchanged and the runtime export
// surface stays identical. gateBoundTarget / autoRemoveBinding /
// observeBoundSessions work only inside observe.ts, and IDLE_WAIT_TIMEOUT_MS
// is a leaf constant, so none of those four enters the re-export list.
import { agentTurn, nativeVisionTurn } from './orchestrator/turn.js';
import { loadCursors, userActiveInBoundSessions } from './orchestrator/observe.js';

export { agentTurn, nativeVisionTurn, loadCursors, userActiveInBoundSessions };

// Batch 3 / D8: the delivery package (delivery.ts), the expression decision
// (expression.ts) and the statusbar writer (status.ts) moved into their own
// modules. Re-export exactly what this module exported before, so the 30
// external import sites keep resolving unchanged and the runtime export
// surface stays identical. deliverPackage / expressionPhases /
// resetDroppedStreak / writeBeatStatus are internal to their modules and do
// NOT enter the re-export list; looksLikeToolCallMarkup and parseJsonBlock do.
// Since D9 moved runWanderTurn (and its parseJsonBlock call) into phases.ts,
// parseJsonBlock is only re-exported here, no longer imported.
import { resetDroppedStreak } from './orchestrator/expression.js';

export { looksLikeToolCallMarkup, parseJsonBlock } from './orchestrator/expression.js';

// Batch 3 / D9: the four rhythm phases (maintenance / collect / weekly /
// wander + refill wander) and the consolidation turn prefix moved into
// phases.ts. Re-export exactly what this module exported before, so the 30
// external import sites keep resolving unchanged and the runtime export
// surface stays identical. The phase entry points are imported by beat.ts
// directly and are NOT re-exported here; wanderPrompt / runWanderTurn stay
// internal to phases.ts.
export { CONSOLIDATION_TURN_PREFIX } from './orchestrator/phases.js';

// Batch 3 / D10: the beat main loop moved into beat.ts together with the ten
// pieces of module-level state it owns (the single-flight flag and its cancel
// hook, the watchdog and its timeout, the abort controller, the ownership
// token, the deferred-retry counter and timer, the token-saver pause state),
// the three per-phase ceilings and the token-saver gate. The retry and wake
// timers call back into beat(), so they live in beat.ts too — a separate
// timers module would form an immediate timers -> beat -> timers cycle.
// startOrchestrator stays here as the shim: its disposer drives the state
// through the four accessors below (isBeatInFlight / cancelBeatInFlight /
// abortBeatInFlight / disposeBeatRuntime) and never names the state itself.
// Those accessors and the five internal functions do NOT enter the re-export
// list; beat / TOKEN_SAVER_IDLE_SECONDS / TOKEN_SAVER_WAKE_MS do, because they
// are part of the export surface the 30 external import sites resolve.
import {
  beat,
  clearBeatWatchdog,
  isBeatInFlight,
  cancelBeatInFlight,
  abortBeatInFlight,
  disposeBeatRuntime,
} from './orchestrator/beat.js';

export { beat, TOKEN_SAVER_IDLE_SECONDS, TOKEN_SAVER_WAKE_MS } from './orchestrator/beat.js';

/**
 * H-67: strip thinking blocks and tool-call trailing tags, then take the last
 * line carrying Chinese — the target agent's turn may end on a tool call, so
 * the sentence she actually spoke sits further up.
 * (Moved to material.ts so the whole silence/reconcile chain can be tested as
 * one pure function; re-exported here for existing importers.)
 */
export { pickSpokenLine } from './material.js';

// ── the timer ───────────────────────────────────────────────────────────

/** Per-instance state the re-arm policy owns. The disposer flips `disposed`
 *  and drops the audit snapshot, so a reloaded instance re-announces its
 *  schedule instead of inheriting this one's. */
interface TimerLoopState {
  /** Set by the disposer: stops the tick callback from re-arming the timer
   *  after disposal (a setTimeout chain re-arms where setInterval did not). */
  disposed: boolean;
  /** Inputs of the last `interval_scheduled` line — the audit only fires on a
   *  change (or the first schedule), so a steady rhythm stays quiet. */
  lastScheduled: { intervalMin: number; jitterPct: number } | null;
}

function freshLoopState(): TimerLoopState {
  return { disposed: false, lastScheduled: null };
}

/** The state of the most recently started instance. Only the diagnostic/test
 *  entry point below reads it as a default; every live closure holds its own
 *  state, so a stale disposer can never silence a newer instance. */
let loopState = freshLoopState();

/** Whether this instance already queued its one-shot 15s startup beat. Reset by
 *  the disposer; NOT reset by a repeat start (see scheduleFirst). */
let startupScheduled = false;

/** Read-only diagnostic: when the pending timer of this name was armed, in
 *  epoch ms; null when that name is not pending. The 15s startup beat is armed
 *  only once per instance, so "did a second startOrchestrator() reset the 15s
 *  window" is exactly "did this stamp move". */
export function timerScheduledAt(name: TimerName): number | null {
  return timerInfo(name)?.armedAt ?? null;
}

/** Queue the next interval hop from `intervalMin`, then re-arm from the LIVE
 *  policy each time the hop fires: an interval edited on the card lands at the
 *  next tick even if the reschedule hook did not fire.
 *
 *  The instance's state is passed in explicitly so the armed closure, the live
 *  reschedule hook and the diagnostics below all drive the same bookkeeping. */
export function scheduleRecurringBeat(
  deps: OrchestratorDeps,
  intervalMin: number,
  state: TimerLoopState = loopState,
): void {
  disarm('interval'); // replace semantics: a re-arm never stacks
  if (state.disposed) return;
  const baseMs = Math.max(1, intervalMin) * 60_000;
  const jitterPct = clampJitterPct(deps.policy.heartbeat.intervalJitterPct);
  const delayMs = jitteredIntervalMs(baseMs, jitterPct);
  const lastScheduled = state.lastScheduled;
  if (!lastScheduled || lastScheduled.intervalMin !== intervalMin || lastScheduled.jitterPct !== jitterPct) {
    appendAuditLine(deps.paths.logsDir + '/heartbeat.jsonl', { event: 'interval_scheduled', intervalMin, jitterPct, delayMs });
    state.lastScheduled = { intervalMin, jitterPct };
  }
  arm('interval', delayMs, () => {
    if (state.disposed) return;
    runIntervalTick(deps, state);
  });
}

/** One interval hop: run the beat, then queue the next one from the LIVE policy
 *  (the read happens after the beat, so a card edit lands on the very next hop
 *  even if the reschedule hook did not fire).
 *
 *  Exported for tests only: driving it directly is exactly what the armed timer
 *  does, so the re-arm reading the live policy can be pinned without waiting out
 *  a whole interval. */
export function runIntervalTick(deps: OrchestratorDeps, state: TimerLoopState = loopState): void {
  if (state.disposed) return;
  void beat(deps, 'interval');
  scheduleRecurringBeat(deps, Math.max(1, deps.policy.heartbeat.intervalMin), state);
}

/** Start the timer (cordis-managed lifecycle). */
export function startOrchestrator(deps: OrchestratorDeps): void {
  appendAuditLine(deps.paths.logsDir + '/heartbeat.jsonl', {
    event: 'orchestrator_started', intervalMin: deps.policy.heartbeat.intervalMin,
  });
  deps.ctx.logger.info('heartbeat: orchestrator started (interval %s min)', deps.policy.heartbeat.intervalMin);
  // A start always begins a fresh schedule lineage for the interval chain.
  const state = freshLoopState();
  loopState = state;
  const scheduleRecurring = (intervalMin: number) => scheduleRecurringBeat(deps, intervalMin, state);
  const scheduleFirst = () => {
    // r5 fix: never queue more than one first beat. The flag lives for the
    // instance, not for this call: a second startOrchestrator() on a live
    // instance must not push the 15s startup window forward again (that would
    // let a host that re-runs start on every config touch starve the first
    // beat forever). The disposer clears it.
    if (startupScheduled) return;
    startupScheduled = true;
    arm('startup', 15_000, () => { void beat(deps, 'startup'); });
  };
  registerReschedule((intervalMin: number) => {
    scheduleRecurring(intervalMin);
    deps.ctx.logger.info('heartbeat: interval rescheduled to %s min', intervalMin);
  });
  scheduleRecurring(deps.policy.heartbeat.intervalMin);
  scheduleFirst();
  // Host effect contract: fn runs immediately, returns the disposer.
  deps.ctx.effect(() => {
    return () => {
      state.disposed = true;
      // Batch 3 / item 5: one call owns all five lifecycle timers — interval,
      // startup, retry, wake and watchdog — whichever module armed them. A
      // disposer that has to remember each handle is how a hot reload kept a
      // ghost timer alive and double-fired the beat.
      disarmAll();
      // Cancel an in-flight beat's agent turn: clearing the timers alone leaves
      // the current turn running, and the host waits for graceful task teardown
      // before it can exit (desktop update once stalled on exactly this).
      const cancelledInFlight = isBeatInFlight();
      clearBeatWatchdog(); // H-03: the disposer must not leave a timer behind
      // ⑤A: cancel the in-flight agent turn FIRST — the host takes only the
      // first cancel cause, and a dispose must surface as `disposed` (the goal
      // round driver disarms on it). Aborting afterwards still stops the
      // phases at their next await (subprocesses killed, writes skipped); the
      // cancel that abort's onAbort would raise is ignored by the host.
      try {
        cancelBeatInFlight();
      } catch { /* never rethrow from the disposer */ }
      try {
        abortBeatInFlight(DISPOSE_ABORT_TEXT);
      } catch { /* never rethrow from the disposer */ }
      appendAuditLine(deps.paths.logsDir + '/heartbeat.jsonl', { event: 'orchestrator_disposed', beatCancelled: cancelledInFlight });
      // H-02: every piece of module-level orchestrator state dies with this
      // instance. The host may reload the plugin on a config edit; whatever we
      // leave behind is then read as the NEW instance's own state (a cached
      // agent handle was the worst of them: the heartbeat just went quiet).
      clearReschedule();
      clearAgentPromise();
      disposeBeatRuntime(); // ⑤A: orphan any beat still unwinding (was: beatToken += 1 … beatCancel = undefined)
      clearHomeRotatePending();
      resetLastBeat();
      resetDroppedStreak();
      // Focus mode is module state by design (restart/reload = resume), and
      // the schedule bookkeeping belongs to this instance alone.
      resetFocusUntil();
      state.lastScheduled = null;
      startupScheduled = false; // the next instance is entitled to its own 15s window
      deps.ctx.logger.info('heartbeat: orchestrator timer disposed');
    };
  }, 'heartbeat: timer');
  void ensureRegistered(deps.paths);
}
