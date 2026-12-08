// Beat runtime (batch 3 / D10): the heartbeat main loop `beat()`, together
// with the ten pieces of module-level state it owns (the single-flight flag and
// the cancel hook, the watchdog and its timeout, the abort controller, the
// ownership token, the deferred-retry counter and timer, the token-saver pause
// timers), the three per-phase ceilings and the token-saver gate. Moved
// verbatim out of src/core/orchestrator.ts.
//
// Imports only the leaf/sibling modules below (never orchestrator.ts, never a
// back edge into it). Every function here is exported so this module's
// interface is uniform, but only beat / TOKEN_SAVER_IDLE_SECONDS /
// TOKEN_SAVER_WAKE_MS re-enter the orchestrator's export surface. The four
// lifecycle accessors (isBeatInFlight / cancelBeatInFlight / abortBeatInFlight
// / disposeBeatRuntime) let the startOrchestrator shim operate this state
// without naming it, and they stay out of that re-export list.
//
// scheduleDeferredRetry and scheduleTokenSaverWake call back into beat(), but
// this file no longer owns a timer handle: every lifecycle timer (retry, wake,
// watchdog — and the interval/startup chain that lives in orchestrator.ts) is
// armed through the leaf module ./scheduler.js, the single owner of the timer
// table (batch 3 / item 5). beat.ts keeps only what the timers call back into.

import type { OrchestratorDeps, AgentCancelCause, BeatContext, BeatTrigger } from './types.js';
import { appendAuditLine } from '../audit-log.js';
import { probeIdleSeconds, probeWorkstationLocked } from '../../env/envpulse.js';
import { getRuntime } from '../runtime.js';
import { isArchivedSession, loadArchivedSessionIds } from '../archived-sessions.js';
import { beginBeat, notepadFilePath } from '../../notepad/store.js';
import { resolveFocusUntil } from '../focus-store.js';
import { focusPendingAt } from './focus.js';
import { noteBeat } from './home/beat-state.js';
import {
  HOME_ROTATE_EVENT_COUNT,
  shouldRotateHome,
  markHomeRotateIfOverflow,
  rotateHome,
  ensureAgent,
  getHomeRotatePending,
  setHomeRotatePending,
  clearHomeRotatePending,
} from './home/agent-runtime.js';
import { sessionEventCount } from './session-view.js';
import { userActiveInBoundSessions } from './observe.js';
import {
  maintenancePhase,
  collectPhase,
  weeklyPhase,
  wanderPhase,
  refillWanderPhase,
} from './phases.js';
import { expressionPhases } from './expression.js';
import { writeBeatStatus } from './status.js';
import { BeatAbortedError, abortText, withTimeout } from './abort.js';
import { arm, disarm } from './scheduler.js';

// persisted singletons across beats and boots
let beating = false;
/** Cancel hook for the in-flight beat's agent turn (set while a beat runs).
 * Wired into the orchestrator disposer so host shutdown doesn't stall in
 * graceful task teardown waiting out a 240s model call (2026-09-29: desktop
 * update aborted with "Host did not complete graceful task teardown" while a
 * beat was mid-flight). */
let beatCancel: (() => void) | undefined;
/**
 * ⑤A (2026-10-17 review, HB-08): the beat's cancellation handle. The watchdog
 * and the disposer used to only clear flags — the wedged request, subprocess and
 * model turn kept running beside the next beat, and could still write when they
 * finally finished. Everything the beat does now observes this signal at phase
 * boundaries, before subprocesses, and before writes.
 */
let beatAbort: AbortController | null = null;
/**
 * ⑤A: ownership token for the running beat. The watchdog clears `beating` while
 * the cancelled beat is still unwinding, so a new tick may legitimately start
 * before the old one reaches its `finally`: the token keeps the loser from
 * clearing the winner's flags (or its watchdog timer).
 */
let beatToken = 0;

/**
 * H-03: the beat is single-flight and `beating` is only ever cleared by the
 * `finally` in `beat()`. A single permanently wedged phase — a hung
 * subprocess, a fetch that never settles — would therefore silence the
 * heartbeat until DSH restarts, leaving no trace beyond a beat that never
 * ends. The watchdog clears the flag and records why, so the next natural tick
 * runs; it deliberately does NOT start a catch-up beat (a wedged task may
 * still be alive and piling another one on top is worse than losing a tick).
 */
const BEAT_WATCHDOG_MS = 45 * 60_000;

export function clearBeatWatchdog(): void {
  disarm('watchdog');
}

/** H-03: per-phase ceilings, so one wedged phase cannot eat the whole beat (the
 *  watchdog above is the last resort). Generous versus the normal path — the
 *  longest legitimate step is a single agent turn at IDLE_WAIT_TIMEOUT_MS. */
const MAINTENANCE_TIMEOUT_MS = 10 * 60_000;
const COLLECT_TIMEOUT_MS = 5 * 60_000;
const WANDER_TIMEOUT_MS = 15 * 60_000;

// ── the beat ────────────────────────────────────────────────────────────

/** Deferred-acquisition retry backoff (2026-09-13 engine-room race): the next
 * attempt comes at 60s × 2^n, capped at 30 min; any successful acquisition
 * resets the counter. Scheduled beats continue in parallel as usual. */
let deferredRetries = 0;

export function scheduleDeferredRetry(deps: OrchestratorDeps): void {
  // mode 'once' is the "a retry is already pending" guard: the arm is refused
  // and the backoff ladder does not advance.
  const delayMs = Math.min(60_000 * 2 ** deferredRetries, 1_800_000);
  const armed = arm('retry', delayMs, () => { void beat(deps, 'retry'); }, { mode: 'once' });
  if (!armed) return;
  deferredRetries += 1;
}

/** Read-only diagnostic (tests/diagnostics only): how far up the deferred-retry
 *  backoff ladder this instance has climbed — i.e. how many retries were
 *  actually armed. It never feeds a scheduling decision. */
export function deferredRetryCount(): number {
  return deferredRetries;
}

/** Token-saver (v1.7.0, UI toggle): idle seconds beyond which the whole beat
 * pauses. Sleep needs no probe — it freezes timers, and on wake the idle clock
 * covers the sleep, so the same threshold holds. */
export const TOKEN_SAVER_IDLE_SECONDS = 1800;

/** Wake-check cadence while the token saver holds the beat (2026-10-16).
 *
 * The gate used to be consulted only on the interval tick, so coming back after
 * an absence left the heartbeat silent for up to a whole interval — with a
 * 60-min interval that reads as "it never resumed". While paused we re-probe on
 * this short timer instead: probe-only (no agent, no model, no audit line per
 * check) and a full beat the moment the user is back. */
export const TOKEN_SAVER_WAKE_MS = 3 * 60_000;

/** Wake-check state: armed while paused (as the 'wake' timer in scheduler.ts),
 *  cleared by the first beat that runs. */
let pausedSince = 0;
let heldChecks = 0;

export function clearTokenSaverWake(): void {
  disarm('wake');
}

/** Re-probe the gate while paused; start a full beat as soon as he is back. */
export function scheduleTokenSaverWake(deps: OrchestratorDeps): void {
  if (!pausedSince) pausedSince = Date.now();
  // mode 'once': one wake check at a time (the refused arm returns false).
  arm('wake', TOKEN_SAVER_WAKE_MS, () => {
    void (async () => {
      try {
        if (await tokenSaverActive(deps)) {
          heldChecks += 1;
          scheduleTokenSaverWake(deps);
          return;
        }
        const heldMin = Math.round((Date.now() - pausedSince) / 60_000);
        const checks = heldChecks;
        clearTokenSaverWake();
        pausedSince = 0;
        heldChecks = 0;
        appendAuditLine(deps.paths.logsDir + '/heartbeat.jsonl', { event: 'token_saver_resumed', via: 'wake', heldMin, checks });
        void beat(deps, 'wake');
      } catch { /* a timer must never throw */ }
    })();
  }, { mode: 'once', unref: true });
}

/**
 * Token-saver gate: when enabled (UI card), pause the ENTIRE beat before any
 * model contact while the user is away (idle ≥ 30 min) or the workstation is
 * locked. Probe failure fails open (never pauses on a broken probe).
 *
 * 2026-10-16: a fresh message in a bound session also counts as presence. A
 * quiet keyboard only proves the workstation is idle — he can be talking to us
 * from another device (the QQ bot), and replaying that an hour later is worse
 * than spending the beat.
 */
export async function tokenSaverActive(deps: OrchestratorDeps, signal?: AbortSignal): Promise<boolean> {
  if (!getRuntime().flags.tokenSaver()) return false;
  if (await userActiveInBoundSessions(deps)) return false;
  if (await probeWorkstationLocked(signal)) return true;
  const idle = await probeIdleSeconds(deps.guard, deps.paths, signal);
  return idle >= TOKEN_SAVER_IDLE_SECONDS; // idle < 0 (probe failed) fails open
}

export async function beat(deps: OrchestratorDeps, trigger: BeatTrigger = 'interval'): Promise<void> {
  // Focus mode (v2.1.0): the cheapest possible exit — before the single-flight
  // flag, the watchdog and the notepad ordinal, so a silenced hop consumes no
  // beat slot, no daily count and no token. The timer keeps ticking; each tick
  // leaves one `silent` line and an "away" status naming when it lifts.
  // The pause is the OR of module state (same-process RPC) and data/focus.json
  // (the CLI's own process, and a restart): either set silences the beat.
  const focusNow = Date.now();
  const focusPending = resolveFocusUntil(deps.guard, deps.paths, focusPendingAt(focusNow), focusNow);
  if (focusPending) {
    const beatStart = new Date().toISOString();
    try {
      appendAuditLine(deps.paths.logsDir + '/heartbeat.jsonl', {
        event: 'silent', reason: 'focus-mode', until: new Date(focusPending).toISOString(),
      });
      writeBeatStatus(deps, { beatStart, wandered: false, focusUntil: focusPending });
    } catch { /* the pause must never break on status/audit */ }
    return;
  }
  if (beating) return; // single-flight per beat
  beating = true;
  const now = Date.now();
  const { paths } = deps;
  // ⑤A: one controller and one ownership token per beat. The watchdog and the
  // disposer abort the controller; every phase, subprocess and turn observes it.
  const ctl = new AbortController();
  const token = ++beatToken;
  beatAbort = ctl;
  // H-03: arm the watchdog before anything that can hang (phases, fetches,
  // subprocesses).
  clearBeatWatchdog();
  arm('watchdog', BEAT_WATCHDOG_MS, () => {
    if (!beating || token !== beatToken) return;
    // ⑤A: cancel before clearing the flag. The wedged phase stops at its next
    // await — subprocess killed, model turn cancelled — instead of running on
    // beside the next tick and writing a stale result when it finally settles.
    if (!ctl.signal.aborted) ctl.abort(`watchdog: still running after ${Math.round(BEAT_WATCHDOG_MS / 60_000)} min`);
    beating = false;
    beatCancel = undefined;
    appendAuditLine(paths.logsDir + '/heartbeat.jsonl', {
      event: 'beat_watchdog',
      reason: `beat still running after ${Math.round(BEAT_WATCHDOG_MS / 60_000)} min — beat cancelled, waiting for the next natural tick`,
    });
  }, { mode: 'once', unref: true });
  try {
    appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'beat_start', trigger });
    const beatStart = new Date(now).toISOString();
    // 心事匣 (v2.0.0): open this beat's slot before anything can fail. It both
    // consumes the beat ordinal and lets go of a note that was shown on an
    // earlier beat and never rewritten. Best-effort: a damaged container logs
    // and the beat goes on — losing a note is better than losing the beat.
    try {
      const opened = beginBeat(deps.guard, notepadFilePath(paths.dataDir), trigger === 'startup');
      if (opened.dropped) {
        appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'notepad_dropped', beatNo: opened.beatNo });
      }
    } catch (e) {
      appendAuditLine(paths.logsDir + '/heartbeat.jsonl', {
        event: 'notepad_write_failed', where: 'begin_beat', error: String(e).slice(0, 120),
      });
    }
    const agent = await ensureAgent(deps);
    if (agent) {
      beatCancel = () => {
        try {
          (agent as { cancel?: (cause: AgentCancelCause) => unknown }).cancel?.({ kind: 'disposed' });
        } catch { /* best effort — same semantics as the orphan-turn cancel */ }
      };
    }
    // Home rotation: reactive flag (context overflow marked by agentTurn) takes
    // precedence; the proactive size threshold runs only when no flag is set.
    // Rotation sits the beat out — the next beat runs on the fresh home.
    if (agent && getHomeRotatePending() === null && shouldRotateHome({ eventCount: sessionEventCount(agent.session) })) {
      setHomeRotatePending(`size threshold (${sessionEventCount(agent.session)} events ≥ ${HOME_ROTATE_EVENT_COUNT})`);
    }
    // H-archived(home): DSH 0.2.2's ArchivedSessionGate rejects the pre-step of
    // every turn whose session is archived, so the engine-room turn ends
    // `blocked` with zero model output — the beat looks like a language failure
    // and nothing is ever delivered (2026-11-09: the home was archived while the
    // plugin still assumed 0.2.1 semantics). Rotating retires the archived home
    // and gives the next beat a fresh one; the old room keeps its history.
    if (agent && getHomeRotatePending() === null) {
      const homeId = agent.session?.id;
      if (homeId && isArchivedSession(loadArchivedSessionIds(), homeId)) {
        setHomeRotatePending(`home session archived (${homeId})`);
      }
    }
    // The accessor result is not a local variable, so TS cannot narrow a second
    // read inside the guard — read it once (same semantics as before).
    const pendingRotation = getHomeRotatePending();
    if (agent && pendingRotation !== null) {
      try {
        await rotateHome(deps, pendingRotation);
        clearHomeRotatePending();
      } catch (e) {
        // Keep the flag: retry next beat. A beat on the fat home would only
        // re-fail with overflow anyway.
        appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'home_rotate_failed', error: String(e).slice(0, 160) });
      }
      writeBeatStatus(deps, { beatStart, wandered: false });
      appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'silent', reason: 'home rotated, next beat starts fresh' });
      return;
    }
    let wandered = false;
    let pausedAway = false;
    if (agent) {
      deferredRetries = 0; // successful acquisition resets the backoff ladder
      const bc: BeatContext = { deps, agent, now, signal: ctl.signal };
      if (await tokenSaverActive(deps, ctl.signal)) {
        // Pause before maintenance/collect: a token saver that still paid for
        // consolidation would defeat its purpose. Status stays "silent".
        appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'silent', reason: 'token-saver' });
        noteBeat('silent', { reason: 'token-saver（你不在，心跳挂起）' });
        pausedAway = true;            // the status must say "away", not a normal scene
        scheduleTokenSaverWake(deps); // resume within minutes of his return
      } else {
        if (pausedSince) {
          appendAuditLine(paths.logsDir + '/heartbeat.jsonl', {
            event: 'token_saver_resumed', via: 'interval', heldMin: Math.round((Date.now() - pausedSince) / 60_000),
          });
        }
        clearTokenSaverWake();
        pausedSince = 0;
        heldChecks = 0;
        const phase = { signal: ctl.signal, cancelBeat: ctl };
        await withTimeout(maintenancePhase(bc), MAINTENANCE_TIMEOUT_MS, 'maintenance', phase);
        appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'phase_done', phase: 'maintenance' });
        await weeklyPhase(bc);
        await withTimeout(collectPhase(bc), COLLECT_TIMEOUT_MS, 'collect', phase);
        appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'phase_done', phase: 'collect' });
        wandered = await withTimeout(wanderPhase(bc), WANDER_TIMEOUT_MS, 'wander', phase);
        appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'phase_done', phase: 'wander' });
        // spec ⑥: refill wander is independent and may stack with a normal
        // wander in the same beat (user decision 2026-09-18).
        const refilled = await withTimeout(refillWanderPhase(bc), WANDER_TIMEOUT_MS, 'refill_wander', phase);
        if (refilled) {
          appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'phase_done', phase: 'refill_wander' });
        }
        wandered = wandered || refilled;
        await expressionPhases(bc);
      }
    } else {
      // Agentless beat (deferred acquisition): data-side phases still run so
      // collection/retention never stall; expression needs the agent and skips.
      const bc: BeatContext = { deps, agent: null, now, signal: ctl.signal };
      const phase = { signal: ctl.signal, cancelBeat: ctl };
      await withTimeout(maintenancePhase(bc), MAINTENANCE_TIMEOUT_MS, 'maintenance', phase);
      await withTimeout(collectPhase(bc), COLLECT_TIMEOUT_MS, 'collect', phase);
      appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'beat_agentless' });
      scheduleDeferredRetry(deps);
    }
    writeBeatStatus(deps, { beatStart, wandered, away: pausedAway });
  } catch (e) {
    // N18 (rework 中1): the SIGNAL — not the error class — decides whether a
    // beat was cancelled. A phase can reject with a plain Error while the
    // signal is dying (e.g. a native-vision turn failing mid-abort); booking
    // that as beat_error ran logger.error, set the settings card's lastBeat to
    // 'error' and even ran markHomeRotateIfOverflow (abort text that happens
    // to look like CONTEXT_WINDOW_EXCEEDED would misfire engine-room rotation).
    // Cancellation books beat_aborted whatever the error's class.
    const cancelled = e instanceof BeatAbortedError || ctl.signal.aborted;
    if (cancelled) {
      const stage = e instanceof BeatAbortedError ? e.stage : 'unknown';
      const why = e instanceof BeatAbortedError ? e.why : abortText(ctl.signal);
      // ⑤A: cancellation is not a failure — no home rotation, no error status;
      // just a trace naming the stage that was called off, and why.
      try {
        appendAuditLine(paths.logsDir + '/heartbeat.jsonl', {
          event: 'beat_aborted', stage, why,
          // N18-a3 低4: keep the error text for the rethrow-style aborts (plain
          // Errors that arrived while the signal was dying — the vision router's
          // "beat cancelled mid-read", a probe dying mid-abort). Without it the
          // swallowed-catch scenarios are untraceable; BeatAbortedError already
          // carries its text in `why`.
          ...(e instanceof BeatAbortedError ? {} : { error: String(e).slice(0, 120) }),
        });
      } catch { /* audit must never break the beat */ }
      deps.ctx.logger.info('heartbeat: beat aborted (%s: %s)', stage, why);
    } else {
      deps.ctx.logger.error('heartbeat: beat failed: %s', String(e).slice(0, 200));
      markHomeRotateIfOverflow(e);
      try {
        appendAuditLine(deps.paths.logsDir + '/heartbeat.jsonl', { event: 'beat_error', error: String(e).slice(0, 200) });
        noteBeat('error', { reason: String(e).slice(0, 120) });
      } catch { /* never rethrow from the heartbeat */ }
    }
  } finally {
    // ⑤A: only the owning beat releases the shared flags — a cancelled beat can
    // still be unwinding after the watchdog already let the next tick start.
    if (token === beatToken) {
      clearBeatWatchdog();
      beating = false;
      beatCancel = undefined;
      if (beatAbort === ctl) beatAbort = null;
    }
  }
}

/** Single-flight probe for the disposer (same predicate the disposer used inline). */
export function isBeatInFlight(): boolean { return beating || beatCancel !== undefined; }
/** Cancel the in-flight agent turn (host only takes the first cancel cause). */
export function cancelBeatInFlight(): void { beatCancel?.(); }
/** Abort the in-flight beat's controller (phases stop at their next await). */
export function abortBeatInFlight(text: string): void {
  if (beatAbort && !beatAbort.signal.aborted) beatAbort.abort(text);
}
/** Drop every piece of beat state: the disposer's tail. */
export function disposeBeatRuntime(): void {
  beatToken += 1;          // ⑤A: orphan any beat still unwinding
  beatAbort = null;
  beating = false;
  beatCancel = undefined;
  deferredRetries = 0;
  pausedSince = 0;
  heldChecks = 0;
  disarm('retry');
  clearTokenSaverWake();
}
