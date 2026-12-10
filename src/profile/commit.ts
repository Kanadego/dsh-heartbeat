// commitOps — the ONLY write path into the user profile (v2.4.0, DEV-PLAN §二.2).
//
// Why this exists: `runConsolidation` used to load profile.json at the top of
// the run and persist that same in-memory copy at the end (old consolidate.ts
// :256 → :329). The moment a second writer touched the disk mid-run, the
// settlement write clobbered that work. v2.4.0 adds such a writer
// (person_write, see person-tool.ts), so every writer now goes through HERE,
// and every call re-reads the file — no caller may keep a doc across calls.
//
// Audit rule (charter): the `profile_op` line records event/runId/op/id/chars
// only. NEVER the entry content — the audit file is plaintext by design.

import path from 'node:path';
import type { PathGuard } from '../core/path-guard.js';
import { appendAuditLine } from '../core/audit-log.js';
import type { Policy } from '../config/schema.js';
import {
  applyOpsToDoc,
  loadProfile,
  persistWithJournal,
  profileFilePath,
  runDeterministicAging,
} from './store.js';
import type { ProfileSchema } from './schema.js';
import type { ProfileDoc, ProfileOp, ProjectEvent } from './types.js';
import { getTurnContext } from './turn-context.js';

export interface CommitOptions {
  runId: string;
  policy: Policy;
  now: number;
  /** Schema whitelist for applyOpsToDoc's guards (topic/subTopic boundary +
   *  temporal tier resolution). Callers load it once per turn and pass it here
   *  (runConsolidation has `paths`; the person tools read the turn context).
   *  Absent = the H-17 degraded mode: the partition set is the only boundary.
   *  Extension to the DEV-PLAN sketch `{runId, policy, now}` — without it the
   *  temporal whitelist would silently vanish, because commitOps cannot reach
   *  loadProfileSchema on its own (configDir is package-root, not dataDir). */
  schema?: ProfileSchema;
  /** v2.5 project lifecycle events (TOUCH today; CLOSE/WAKE in批次5). They ride
   *  the SAME journal record as the profile ops — one commit, one line — and are
   *  also fed to the projects-state projection by persistWithJournal. */
  projectEvents?: ProjectEvent[];
}

export interface CommitOutcome {
  /** The doc AS WRITTEN to disk this call (fresh load + applied ops + aging). */
  doc: ProfileDoc;
  applied: { op: string; id?: string }[];
  rejected: { op: unknown; reason: string }[];
  /** Entries passed to persistWithJournal — every touched entry's FINAL state
   *  (same口径 as old consolidate.ts:329-334), so journal replay stays v2. */
  entries: unknown[];
  aged?: { volatileExpired: number; lowActivityMarked: number };
}

/** Content length for the audit line — counts, never the text itself. */
function charsOf(op: ProfileOp): { chars?: number } {
  if (op.op === 'ADD') return { chars: op.content.length };
  if (op.op === 'UPDATE' && op.changes.content !== undefined) return { chars: op.changes.content.length };
  return {};
}

/** Entry id for the audit line: assigned by the store for ADDs, model-cited
 *  for UPDATE/INVALIDATE. NOOP has none (and never reaches here from the
 *  tools — they settle NOOPs in memory). */
function idOf(op: ProfileOp): { id?: string } {
  if (op.op === 'ADD') return op.assignedId ? { id: op.assignedId } : {};
  if (op.op === 'UPDATE' || op.op === 'INVALIDATE') return { id: op.id };
  return {};
}

/**
 * Apply ops to a FRESHLY LOADED profile and persist atomically with a journal
 * record. Callers MUST NOT hold a doc across calls — re-reads are what makes
 * concurrent writers safe (the v2.4.0 fix).
 *
 * - Empty ops + `flags.age`: settlement path — deterministic aging runs and
 *   the view is persisted even when aging changes nothing (consolidation's
 *   closing beat needs that write to mark "a run finished here").
 * - Empty ops without aging: nothing touches the disk (guard against stray
 *   no-op calls silently rewriting profile.json).
 * - Non-empty ops: persist always — the journal mirrors the model's intent
 *   AND its rejections, which is the rollback trail (v2.4.0 §二.3).
 */
export function commitOps(
  guard: PathGuard,
  dataDir: string,
  ops: ProfileOp[],
  opts: CommitOptions,
  flags?: { age?: boolean },
): CommitOutcome {
  // v2.5 B3: a direct commit while a verdict turn is open must land the turn's
  // buffered writes FIRST. Otherwise this call loads a doc that predates them,
  // and the buffered ops would be stranded (the turn close may never come).
  // The flush re-enters commitOps; the context's flushing flag stops recursion.
  const turn = getTurnContext();
  if (turn?.flushPending && !turn.flushing) turn.flushPending();
  const doc = loadProfile(guard, profileFilePath(dataDir));
  // Project events alone are a legitimate write (a TOUCH carries no profile op):
  // nothing may early-return while either queue has work.
  const projectEvents = opts.projectEvents ?? [];
  if (ops.length === 0 && !flags?.age && projectEvents.length === 0) {
    return { doc, applied: [], rejected: [], entries: [] };
  }
  // Four-layer store guards unchanged (whitelist, evidence gate, confidence
  // caps by kind, psy gating + INVALIDATE ownership) — commitOps is plumbing,
  // not a second policy layer.
  const report = applyOpsToDoc(guard, dataDir, doc, ops, opts.schema, opts.policy, opts.now);
  const aged = flags?.age ? runDeterministicAging(doc, opts.policy, opts.now) : undefined;
  const entries = [...(report.entries ?? []), ...(aged?.entries ?? [])];
  persistWithJournal(guard, dataDir, doc, {
    runId: opts.runId,
    applied: report.applied,
    rejected: report.rejected,
    entries,
    // Omit the key entirely when empty: a plain profile write must not put a
    // stray `projects: []` on the journal line (w2 counts records CARRYING events).
    ...(projectEvents.length > 0 ? { projects: projectEvents } : {}),
  });
  const auditFile = path.join(dataDir, 'logs', 'heartbeat.jsonl');
  for (const op of report.applied) {
    appendAuditLine(auditFile, { event: 'profile_op', runId: opts.runId, op: op.op, ...idOf(op), ...charsOf(op) });
  }
  return {
    doc,
    applied: report.applied.map((op) => ({ op: op.op, ...idOf(op) })),
    rejected: report.rejected,
    entries,
    ...(aged ? { aged: { volatileExpired: aged.volatileExpired, lowActivityMarked: aged.lowActivityMarked } } : {}),
  };
}
