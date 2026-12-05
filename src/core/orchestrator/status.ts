// Statusbar writer (batch 3 / D8): derive this beat's scene from the pulse, the
// last verdict, focus mode and the away flags, then persist it for the statusbar
// tracks. Moved verbatim out of src/core/orchestrator.ts.
//
// Reads only: beat-state (last verdict), focus (the note naming the pause),
// envpulse (presence) and gate (quiet hours). The // ── the beat ── banner stays
// in orchestrator.ts — it heads the phase list, not this leaf writer.

import type { OrchestratorDeps } from './types.js';
import { appendAuditLine } from '../audit-log.js';
import { readPulse } from '../../env/envpulse.js';
import { inQuietHours } from '../../gate/gate.js';
import { writeStatus, deriveScene, clampNote } from '../../statusbar/store.js';
import { getLastBeat } from './home/beat-state.js';
import { formatFocusNote } from './focus.js';

/** §17.3: derive the scene from this beat's signals and persist it for the
 * statusbar tracks. Failure must never break the beat (notify-style contract). */
export function writeBeatStatus(deps: OrchestratorDeps, info: { beatStart: string; wandered: boolean; away?: boolean; focusUntil?: number }): void {
  const { guard, paths, policy } = deps;
  try {
    const pulse = readPulse(guard, paths);
    const last = getLastBeat();
    const spokeThisBeat = last?.verdict === 'spoke' && !!last.at && last.at >= info.beatStart;
    // 2026-10-16: a token-saver pause must say "away" instead of letting the
    // scene fall out of a stale pulse — the old code told the session
    // 在场待着 while the heartbeat was in fact paused.
    // v2.1.0 focus mode reads the same way (the heartbeat is deliberately
    // quiet), but its note names the reason and when it lifts.
    const focusActive = typeof info.focusUntil === 'number' && info.focusUntil > Date.now();
    const scene = focusActive || info.away
      ? 'away' as const
      : deriveScene({
        quietHours: inQuietHours(policy, Date.now()),
        spokeThisBeat,
        wanderedThisBeat: info.wandered,
        presence: pulse?.presence ?? 'unknown',
      });
    const note = focusActive
      ? formatFocusNote(info.focusUntil!)
      : info.away
        ? '你不在，心跳挂起'
        : (last?.verdict === 'spoke' ? clampNote(last.text) : undefined);
    writeStatus(guard, paths, {
      at: new Date().toISOString(),
      scene,
      ...(note === undefined ? {} : { note }),
    });
    appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'status_written', scene });
  } catch (e) {
    appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'status_write_failed', error: String(e).slice(0, 120) });
  }
}
