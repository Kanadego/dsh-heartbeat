// Observe role (batch 3 / D7): everything that reads OBSERVE-BOUND sessions —
// the host-seq cursor file (loadCursors), the gate/auto-removal pair the
// observe and deliver paths share (gateBoundTarget / autoRemoveBinding), the
// per-beat inbox drain (observeBoundSessions) and the token-saver probe that
// asks whether he is talking in one of them (userActiveInBoundSessions).
// Moved verbatim out of src/core/orchestrator.ts.
//
// Leaf module: it may import node:fs, node:path and ../atomic-fs.js,
// ../audit-log.js, ../session-gate.js, ./abort.js, ./session-view.js,
// ./home/agent-runtime.js plus the type layer — never orchestrator.ts.
// The four dynamic imports (bindings in autoRemoveBinding and
// observeBoundSessions, ../../profile/inbox.js in observeBoundSessions,
// bindings again in userActiveInBoundSessions) stay inside their function
// bodies: they
// are what keeps this module out of a load-time cycle.
// loadCursors and userActiveInBoundSessions are the public pair and stay
// re-exported from orchestrator.ts; autoRemoveBinding / gateBoundTarget /
// observeBoundSessions are exported for orchestrator.ts only.

import fs from 'node:fs';
import path from 'node:path';
import type { OrchestratorDeps, HostSession, BeatContext } from './types.js';
import { atomicWriteJsonSync } from '../atomic-fs.js';
import { appendAuditLine } from '../audit-log.js';
import { throwIfAborted } from './abort.js';
import { gateBoundSession, clearBrokenStrikes } from '../session-gate.js';
import { ctx_getAgent } from './home/agent-runtime.js';
import { sessionEvents, sessionEventCount } from './session-view.js';

/**
 * D13 observe role: for each observe-bound session with a LIVE agent, drain
 * new user messages since the stored cursor into the profile inbox (pointer +
 * first sentence only, ≤ observe.maxChars; plugin-injected messages skipped).
 */
export function loadCursors(file: string): { sessions: Record<string, number>; discardedLegacy: boolean } {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { version?: unknown; sessions?: unknown };
    if (raw?.version === 2 && raw.sessions && typeof raw.sessions === 'object') {
      const sessions: Record<string, number> = {};
      for (const [id, v] of Object.entries(raw.sessions as Record<string, unknown>)) {
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) sessions[id] = Math.floor(v);
      }
      return { sessions, discardedLegacy: false };
    }
    return { sessions: {}, discardedLegacy: true };
  } catch {
    return { sessions: {}, discardedLegacy: false }; // no cursor file yet
  }
}

/** 2.3.0 P0-4: drop one binding after the gate's policy said so. Only
 *  data/settings/bindings.json is touched — never the session itself. */
export async function autoRemoveBinding(deps: OrchestratorDeps, sessionId: string, reason: string | null): Promise<void> {
  const auditFile = deps.paths.logsDir + '/heartbeat.jsonl';
  try {
    const { removeBinding } = await import('../bindings.js');
    if (removeBinding(deps.guard, deps.paths.settingsDir, sessionId)) {
      // The entry answered its question (binding gone); a later re-bind must
      // start its streak at zero, not inherit the old session's count.
      clearBrokenStrikes(deps.guard, deps.paths.settingsDir, sessionId);
      appendAuditLine(auditFile, { event: 'binding_auto_removed', sessionId, reason });
    }
  } catch (e) {
    appendAuditLine(auditFile, { event: 'binding_auto_remove_failed', sessionId, error: String(e).slice(0, 120) });
  }
}

/** 2.3.0 P0-4: unified session gate for observe/deliver. Returns true when the
 *  session may be used this beat; otherwise audits the skip (the gate does that
 *  once per TTL) and drops the binding per the auto-removal policy. */
export async function gateBoundTarget(
  deps: OrchestratorDeps,
  sessionId: string,
  session: HostSession | undefined,
): Promise<boolean> {
  const verdict = gateBoundSession({
    sessionId,
    session,
    guard: deps.guard,
    settingsDir: deps.paths.settingsDir,
    auditFile: deps.paths.logsDir + '/heartbeat.jsonl',
    now: Date.now(),
  });
  if (verdict.allowed) return true;
  if (verdict.removeBinding) await autoRemoveBinding(deps, sessionId, verdict.reason);
  return false;
}

export async function observeBoundSessions(bc: BeatContext): Promise<void> {
  throwIfAborted(bc.signal, 'observe');
  const { deps, now } = bc;
  const { guard, paths } = deps;
  const { loadBindings, observeTargets } = await import('../bindings.js');
  const { inboxAppend, inboxFilePath } = await import('../../profile/inbox.js');
  const data = loadBindings(guard, paths.settingsDir);
  const targets = observeTargets(data);
  if (targets.length === 0) return;
  const cursorFile = path.join(paths.dataDir, 'cursors.json');
  const loaded = loadCursors(cursorFile);
  const cursors = loaded.sessions;
  if (loaded.discardedLegacy) {
    appendAuditLine(paths.logsDir + '/heartbeat.jsonl', {
      event: 'cursor_format_discarded',
      reason: 'pre-H-05 index-based cursors; re-scanning each session once from seq 0',
    });
  }
  const inboxFile = inboxFilePath(paths.dataDir);
  for (const b of targets) {
    try {
      const agent = ctx_getAgent(deps, b.sessionId);
      if (!agent) continue; // not live: nothing to observe this beat
      if (!(await gateBoundTarget(deps, b.sessionId, agent.session))) continue;
      const cursor = Math.max(cursors[b.sessionId] ?? 0, 0);
      // Depth knobs (v1.8.0): perBeat caps messages per session per beat,
      // maxChars caps the note kept per message (first sentence).
      const { maxChars, perBeat } = deps.policy.observe;
      const events = sessionEvents(agent.session, cursor);
      let seq = cursor;
      let added = 0;
      for (const e of events) {
        if (added >= perBeat) break;
        const at = seq; // seq of this event
        seq += 1;
        if (e.type !== 'user/message') continue;
        const d = e.data as { source?: { kind?: string; plugin?: string }; content?: { type?: string; text?: string }[] } | undefined;
        // never observe our own injections — 'heartbeat' = v1.7.0 producer
        // kind (0.1.7 V4 refuses the retired generic 'plugin' wrapper);
        // 'plugin'/plugin:'heartbeat' still match rows written by older builds.
        if (d?.source && (d.source.kind === 'heartbeat' || d.source.kind === 'plugin' || d.source.plugin === 'heartbeat')) continue;
        const text = (d?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('').trim();
        if (!text) continue;
        const appended = inboxAppend(guard, inboxFile, {
          kind: 'chat',
          at: new Date(now).toISOString(),
          ref: `cursors.json#${b.sessionId}:${at}`,
          note: text.split(/[。！？\n]/)[0]!.slice(0, maxChars),
        });
        // HB-03: the lock belonged to another process (the CLI), so this
        // observation is dropped rather than written over their drain. Say so —
        // a silently missing observation is how the profile quietly loses facts.
        if (!appended) {
          appendAuditLine(paths.logsDir + '/heartbeat.jsonl', {
            event: 'inbox_locked', reason: 'another process holds the inbox lock; observation dropped',
            ref: `cursors.json#${b.sessionId}:${at}`,
          });
        }
        added += 1;
      }
      // H-05: persist progress even when the slice held no user text at all —
      // otherwise every beat re-scans the same stretch of non-text events.
      if (seq > (cursors[b.sessionId] ?? 0)) {
        cursors[b.sessionId] = seq;
        atomicWriteJsonSync(cursorFile, { version: 2, sessions: cursors });
        appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'observed', sessionId: b.sessionId, added, cursor: seq });
      }
    } catch (e) {
      // N18-a3 中2: a cancellation is not an observation error — stop the
      // whole observe phase and let the beat unwind as cancelled.
      if (bc.signal.aborted) throw e;
      appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'observe_error', sessionId: b.sessionId, error: String(e).slice(0, 120) });
    }
  }
}

/** Bound on the log tail scanned for user activity on each gate call. */
const TOKEN_SAVER_ACTIVITY_SCAN = 200;

/**
 * True when a bound session holds a user message the collector has not drained
 * yet (cursors.json): the same filter observeBoundSessions applies, over a
 * bounded tail of the log. Any failure reads as "no activity", so a broken
 * probe can never keep the beat awake by itself.
 */
export async function userActiveInBoundSessions(deps: OrchestratorDeps): Promise<boolean> {
  try {
    const { loadBindings, observeTargets } = await import('../bindings.js');
    const targets = observeTargets(loadBindings(deps.guard, deps.paths.settingsDir));
    if (targets.length === 0) return false;
    const cursors = loadCursors(path.join(deps.paths.dataDir, 'cursors.json')).sessions;
    for (const b of targets) {
      const agent = ctx_getAgent(deps, b.sessionId);
      if (!agent) continue;
      const count = sessionEventCount(agent.session);
      const from = Math.max(cursors[b.sessionId] ?? 0, count - TOKEN_SAVER_ACTIVITY_SCAN);
      for (const e of sessionEvents(agent.session, from)) {
        if (e.type !== 'user/message') continue;
        const d = e.data as { source?: { kind?: string; plugin?: string } } | undefined;
        if (d?.source && (d.source.kind === 'heartbeat' || d.source.kind === 'plugin' || d.source.plugin === 'heartbeat')) continue;
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}
