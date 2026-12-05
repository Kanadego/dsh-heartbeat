// Focus mode (batch 3 / D3): the module-level runtime pause, moved verbatim
// out of src/core/orchestrator.ts.
//
// Pure leaf: zero imports. Nothing here may reach back into orchestrator.ts
// (that would cycle); orchestrator.ts imports what it uses and re-exports the
// six public symbols so the external import sites keep resolving unchanged.
//
// resetFocusUntil is the disposer's reset hook. It is exported for
// orchestrator.ts only and deliberately NOT re-exported from it, so the
// runtime export surface stays identical.

// ── focus mode (v2.1.0): module-level runtime pause ─────────────────────
// Pausing the heartbeat used to mean editing the policy or stopping the
// plugin. Focus mode is the quick lever: silence the beat for N minutes, it
// comes back on its own. Nothing touches disk — the pause lives in this
// module variable, so a restart (or a plugin reload, see the disposer)
// clears it by construction. Skipped beats return before the notepad ordinal
// and any agent acquisition, so they cost neither a daily slot nor tokens.

let focusUntil = 0;

/** The epoch-ms instant until which beats are silenced; 0 = not paused. */
export function getFocusUntil(): number {
  return focusUntil;
}

/** Silence the beat for N minutes (1–1440, like the interval). A later call
 *  replaces an earlier one. Returns the focusUntil instant. */
export function pauseFocus(minutes: number): number {
  const m = Math.max(1, Math.min(1440, Math.floor(minutes)));
  focusUntil = Date.now() + m * 60_000;
  return focusUntil;
}

/** Lift the pause immediately (RPC / CLI `focus off`). */
export function resumeFocus(): void {
  focusUntil = 0;
}

/** Local-wall-clock "HH:MM" of the pause end, for the status note. */
export function formatFocusClock(until: number): string {
  const d = new Date(until);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** The status-line note shown while the pause holds (≤30-char store invariant). */
export function formatFocusNote(until: number): string {
  return `专注模式 · 至 ${formatFocusClock(until)}`;
}

/** The pause decision as a pure read (unit-tested): the focusUntil instant when
 *  the pause holds at `now`, 0 when it does not. */
export function focusPendingAt(now: number): number {
  return now < focusUntil ? focusUntil : 0;
}

/** Disposer hook: drop the pause without touching the clock's callers. */
export function resetFocusUntil(): void {
  focusUntil = 0;
}
