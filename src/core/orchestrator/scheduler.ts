// Timer ownership (batch 3 / item 5): the single owner of every heartbeat
// lifecycle timer.
//
// Before this module the "when does the next beat come" answer was split in two
// — src/core/orchestrator.ts held the interval chain and the 15s startup timer,
// while beat.ts held the deferred-retry ladder, the token-saver wake check and
// the beat watchdog — so the disposer had to clear five handles sitting in two
// modules. Missing one left a ghost timer behind after a plugin hot reload and
// the heartbeat double-fired.
//
// Every lifecycle timer now goes through arm()/disarm()/disarmAll() here and is
// named by TimerName, so "what is still pending" is one table, one call, one
// answer (pendingTimers()). This module is a LEAF: it imports nothing — not
// even the orchestrator type layer — so it can never form a cycle, and it holds
// no orchestration state: just the timer handles.
//
// The only remaining raw setTimeout/clearTimeout under
// src/core/orchestrator/** are the two deliberate non-lifecycle call sites
// registered in tests/scheduler-ownership.test.ts (abort.ts's per-call
// withTimeout race ceiling and home/agent-runtime.ts's default sleep).

export type TimerName = 'interval' | 'startup' | 'retry' | 'wake' | 'watchdog';

/** 'replace' (default) clears a pending timer of the same name first, so a
 *  re-arm never stacks (the interval chain and the watchdog both rely on it).
 *  'once' refuses to arm while one is pending and returns false — that refusal
 *  IS the old "a retry/wake/watchdog is already pending" guard. */
export interface ArmOpts {
  mode?: 'replace' | 'once';
  /** unref the handle so it never keeps the host process alive (wake and
   *  watchdog pass true, matching the pre-refactor behaviour). */
  unref?: boolean;
}

/** Declaration order, and the order pendingTimers() reports in. */
const TIMER_ORDER: readonly TimerName[] = ['interval', 'startup', 'retry', 'wake', 'watchdog'];

const timers = new Map<TimerName, ReturnType<typeof setTimeout>>();

/** What arm() was asked for, kept beside the handle so the diagnostics below can
 *  report it. Read-only bookkeeping: nothing here influences scheduling. */
export interface TimerInfo {
  /** The delay the handle was armed with, in ms (already clamped to >= 0). */
  delayMs: number;
  /** Epoch ms at which arm() created this handle (a re-arm refreshes it). */
  armedAt: number;
  /** Whether the handle really is unref()ed, i.e. it cannot keep the host
   *  alive. Read back from the runtime (Timeout#hasRef), not from the request,
   *  so a refactor that stops calling unref() is visible here. */
  unrefed: boolean;
}

interface TimerMeta {
  delayMs: number;
  armedAt: number;
}

const metas = new Map<TimerName, TimerMeta>();

/** Does this handle keep the host alive? Node's Timeout answers truthfully via
 *  hasRef(); on a platform without it we believe the call site's request. */
function handleUnrefed(handle: ReturnType<typeof setTimeout>, requested: boolean): boolean {
  const probe = (handle as { hasRef?: () => boolean }).hasRef;
  if (typeof probe === 'function') return !probe.call(handle);
  return requested;
}

/**
 * Arm (or re-arm) one named timer. Returns whether the callback was actually
 * scheduled: a 'once' arm over a pending timer returns false and leaves the
 * pending one untouched.
 */
export function arm(name: TimerName, delayMs: number, fn: () => void, opts: ArmOpts = {}): boolean {
  const mode = opts.mode ?? 'replace';
  if (timers.has(name)) {
    if (mode === 'once') return false;
    disarm(name);
  }
  const ms = Math.max(0, delayMs);
  const handle = setTimeout(() => {
    // The handle leaves the table BEFORE the callback runs. Two behaviours
    // need it: a callback that re-arms itself (the token-saver wake re-probes
    // and re-schedules on every held check) must find a free slot, and a
    // 'once' timer must not be pinned in the table by its own firing.
    if (timers.get(name) === handle) {
      timers.delete(name);
      metas.delete(name);
    }
    fn();
  }, ms);
  // unref() is what keeps a wake/watchdog check from holding the host process
  // open after the plugin is unloaded.
  if (opts.unref) handle.unref?.();
  timers.set(name, handle);
  metas.set(name, { delayMs: ms, armedAt: Date.now() });
  return true;
}

/** Cancel one named timer (no-op when it is not pending). */
export function disarm(name: TimerName): void {
  const handle = timers.get(name);
  if (handle === undefined) return;
  timers.delete(name);
  metas.delete(name);
  clearTimeout(handle);
}

/** Cancel every lifecycle timer — the disposer's one call (hot reload must not
 *  leave any ghost timer behind). */
export function disarmAll(): void {
  for (const name of TIMER_ORDER) disarm(name);
}

/** Read-only diagnostic: how many bookkeeping entries the meta table holds. A
 *  fired or disarmed timer must drop its entry, so this always equals
 *  pendingTimers().length; a higher number means stale bookkeeping survived the
 *  handle (a leak, never a scheduling decision). */
export function timerMetaCount(): number {
  return metas.size;
}

/** Read-only diagnostic: the names currently pending, in declaration order. */
export function pendingTimers(): TimerName[] {
  return TIMER_ORDER.filter((name) => timers.has(name));
}

/** Read-only diagnostic: what a pending timer was armed with, or null when that
 *  name is not pending. Callers use it to see the delay the re-arm policy chose
 *  and whether a re-arm actually refreshed the handle. */
export function timerInfo(name: TimerName): TimerInfo | null {
  const handle = timers.get(name);
  const meta = metas.get(name);
  if (handle === undefined || meta === undefined) return null;
  return { delayMs: meta.delayMs, armedAt: meta.armedAt, unrefed: handleUnrefed(handle, false) };
}

/** Read-only diagnostic: whether the pending timer of this name is unref()ed.
 *  null when the name is not pending (nothing to describe). */
export function isTimerUnrefed(name: TimerName): boolean | null {
  return timerInfo(name)?.unrefed ?? null;
}
