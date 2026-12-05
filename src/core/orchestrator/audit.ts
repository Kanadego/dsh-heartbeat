// Audit attribution (batch 3 / D2): the silence/failure side of a delivery —
// why a turn produced no speakable text, and the audit line that records it.
// Moved out of orchestrator.ts unchanged; depends on session-view.ts for the
// shared event-log paging helpers, never the other way round.

import { appendAuditLine } from '../audit-log.js';
import {
  pickSpokenLine,
  TURN_END_SILENCE_KIND,
  type DeliveryVerdict,
  type SpokenKind,
} from '../material.js';
import type { WorkspacePaths } from '../paths.js';
import type { HostSession } from './types.js';
import { sessionEvents } from './session-view.js';

/** Seed lifecycle audit sink (v1.9.0): pool mutations land in heartbeat.jsonl.
 *  A failed append must never break the beat. */
export function seedAuditSink(paths: WorkspacePaths): (entry: Record<string, unknown>) => void {
  return (entry) => {
    try {
      appendAuditLine(paths.logsDir + '/heartbeat.jsonl', entry);
    } catch {
      /* audit must never break the beat */
    }
  };
}

/**
 * H-67: the objective record of "she actually said something". The delivery
 * turn's idle wait can time out *after* the model streamed its answer into the
 * session, so the timeout path must not be reported as a plain failure — it
 * looks for Chinese assistant text appended past `fromSeq` instead.
 */
export function spokeTextSince(session: HostSession | undefined, fromSeq: number): string | null {
  for (const e of sessionEvents(session, fromSeq)) {
    if (typeof e.type !== 'string' || !e.type.startsWith('assistant/')) continue;
    const d = e.data as {
      content?: { type?: string; text?: string }[];
      message?: { content?: { type?: string; text?: string }[] };
    } | undefined;
    const parts = d?.content ?? d?.message?.content ?? [];
    const text = parts.filter((c) => c.type === 'text').map((c) => c.text ?? '').join('').trim();
    if (!text) continue;
    const picked = pickSpokenLine(text);
    if (picked.spokeText) return picked.text;
  }
  return null;
}

/** H-archived: the reason.kind of the LAST turn/end this turn produced
 *  (`fromSeq` onward) — same paging contract as {@link spokeTextSince}. A
 *  `blocked` end means the delivery gate never opened and the model was never
 *  even asked, which is a very different failure from "she spoke English". */
export function turnEndKindSince(session: HostSession | undefined, fromSeq: number): string | null {
  let kind: string | null = null;
  for (const e of sessionEvents(session, fromSeq)) {
    if (e.type !== 'turn/end') continue;
    const d = e.data as { reason?: { kind?: unknown } } | undefined;
    if (typeof d?.reason?.kind === 'string') kind = d.reason.kind;
  }
  return kind;
}

/** Turn/end kinds the DSH host emits that are NOT a normal stop (B2 中2,
 *  2.3.0). Only 'completed' may carry a fact-silence (material's
 *  {@link TURN_END_SILENCE_KIND}); each failure kind gets its own spoke_failed
 *  reason, and a kind this codebase does not know fails closed with a generic
 *  string — never silence. Exported so the dictionary itself is test-pinned
 *  (B2 self-check ②: dropping an entry from this map must go red). */
export const TURN_END_FAILURE_REASONS: Record<string, string> = {
  blocked: 'target turn blocked',
  error: 'target turn failed',
  aborted: 'target turn aborted',
  interrupted: 'target turn interrupted',
  'max-tokens': 'target turn hit max tokens',
  forked: 'target turn forked',
};

/** Reason for a delivery that produced no speakable text. Order matters: a
 *  known failure kind outranks everything (N15①/B2 中2 — none of these is "she
 *  chose silence"; blocked never asked, aborted is watchdog/host cancellation,
 *  max-tokens may be reasoning eating the whole budget), then the blind spot
 *  (B2 rework 低4: NO turn/end in the window means we cannot even claim the
 *  model produced nothing — name the unknown, don't blame the model), then the
 *  text states. 'completed' is consulted through the material.ts allowlist
 *  constant (B2 rework 低3), so retyping the allowlist moves BOTH callers. */
export function classifySilentReason(raw: string, turnEndKind: string | null): string {
  if (turnEndKind !== null) {
    const failure = TURN_END_FAILURE_REASONS[turnEndKind];
    if (failure) return failure;
    if (turnEndKind !== TURN_END_SILENCE_KIND) return `target turn ${turnEndKind}`;
  }
  // B2 rework 低4: with no turn/end in the window, empty output and a hidden
  // end are indistinguishable — the old 'empty model output' sent排障 chasing
  // a model that may have spoken. Text that exists is still a fact about the
  // text itself, so the non-Chinese discard keeps its own string.
  if (turnEndKind === null && !raw.trim()) return 'turn end unknown';
  if (!raw.trim()) return 'empty model output';
  return 'non-Chinese output discarded';
}

/** B2 中5 (2.3.0): the fact-silence audit line, pure and exported so the N15①
 *  fields (reportedSpoken + turnEndKind riding along) have a regression test
 *  without running a full delivery beat. deliverPackage appends exactly this.
 *  `noOutputFault` (B2 rework 低2): TRUE when the turn_extraction_empty fault
 *  line ALSO fired for this beat (switch off, or no conclude was requested) —
 *  an empty body then gets suffixed so the two co-occurring lines read as one
 *  story instead of "statusbar silent vs audit fault". A silence-LINE body
 *  never gets the suffix: text existed, so no fault line fired. */
export function silentAuditLine(
  verdict: DeliveryVerdict,
  reportedSpoken: SpokenKind | null,
  turnEndKind: string | null,
  noOutputFault = false,
): { event: 'silent'; reason: string; reportedSpoken?: string; turnEndKind?: string } {
  const base = verdict.silentReason ?? '正文为空';
  return {
    event: 'silent',
    reason: noOutputFault && verdict.bodyEmpty ? `${base}（回合无输出）` : base,
    ...(reportedSpoken ? { reportedSpoken } : {}),
    ...(turnEndKind ? { turnEndKind } : {}),
  };
}
