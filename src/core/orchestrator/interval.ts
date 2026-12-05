// Interval scheduling (batch 3 / D3): the live-reschedule hook, the policy
// write-through and the jitter draw, moved verbatim out of
// src/core/orchestrator.ts.
//
// Depends on ../audit-log.js and the type layer only — never on
// orchestrator.ts (that would cycle). orchestrator.ts imports what it uses and
// re-exports the four public symbols so the external import sites keep
// resolving unchanged.
//
// registerReschedule / clearReschedule replace the direct `reschedule = ...`
// writes in startOrchestrator; they are exported for orchestrator.ts only and
// deliberately NOT re-exported from it, so the runtime export surface stays
// identical.

import { appendAuditLine } from '../audit-log.js';
import type { OrchestratorDeps } from './types.js';

/** Live-reschedule hook: the settings card may change the interval at runtime. */
let reschedule: ((intervalMin: number) => void) | null = null;

/** Install the live-reschedule hook (startOrchestrator's timer re-arm). */
export function registerReschedule(fn: (intervalMin: number) => void): void {
  reschedule = fn;
}

/** Drop the hook on dispose: a reloaded instance inherits none of this one's state. */
export function clearReschedule(): void {
  reschedule = null;
}

export function applyHeartbeatInterval(deps: OrchestratorDeps, intervalMin: number): void {
  const v = Math.max(1, Math.min(1440, Math.floor(intervalMin)));
  if (deps.policy.heartbeat.intervalMin === v) return;
  deps.policy.heartbeat.intervalMin = v;
  reschedule?.(v);
  appendAuditLine(deps.paths.logsDir + '/heartbeat.jsonl', { event: 'interval_changed', intervalMin: v });
}

// ── interval jitter (v2.1.0) ────────────────────────────────────────────
// A fixed setInterval hops with mechanical regularity. Each hop now redraws
// its delay: interval × (1 + u), u uniform in [-p, +p]. The factory default
// is ±20%; the floor keeps a large negative draw from crowding the beat.

export const DEFAULT_INTERVAL_JITTER_PCT = 20;

/** Clamp the jitter percentage into its configured range [0, 50]; a missing
 *  or invalid value falls back to the factory default (±20%). */
export function clampJitterPct(v: unknown): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : DEFAULT_INTERVAL_JITTER_PCT;
  return Math.max(0, Math.min(50, n));
}

/** Pure jitter draw (unit-tested): base × (1 + u), u uniform in [-p, +p],
 *  floored at one minute so the beat can never crowd itself. */
export function jitteredIntervalMs(baseMs: number, jitterPct: number, rand: () => number = Math.random): number {
  const u = (rand() * 2 - 1) * (clampJitterPct(jitterPct) / 100);
  return Math.max(60_000, Math.round(baseMs * (1 + u)));
}
