// Turn context — one consolidation verdict round, shared with the person tools
// (v2.4.0, DEV-PLAN §二.1/§三). The tools run inside the model's agent turn,
// which the host executes far away from runConsolidation's stack frame: the
// ONLY channel between them is this module-level singleton. runConsolidation
// begins it before the llm() call and ends it in its finally; the tools read
// the observation-id map and the per-run quota counters from it.
//
// Concurrency: one active context at a time. runConsolidation's single-flight
// lock already serializes real runs, so a second begin is a caller bug — and
// the tools answer "no active turn" (never write) when there is none, which is
// also what keeps them inert if a chat session somehow reaches one.

import type { PathGuard } from '../core/path-guard.js';
import type { Policy } from '../config/schema.js';
import type { ProfileSchema } from './schema.js';
import type { InboxItem, ProfileDoc, ProfileOp, ProjectEvent } from './types.js';

export interface TurnContext {
  runId: string;
  guard: PathGuard;
  dataDir: string;
  policy: Policy;
  /** Frozen at run start: every write this turn carries the same timestamp. */
  now: number;
  /** Whitelist passed down to commitOps; absent = H-17 degraded mode. */
  schema?: ProfileSchema;
  /** observation id (o1, o2, …) → inbox item. THE evidence source of the turn. */
  observations: Map<string, InboxItem>;
  /** Ops that landed on disk this turn (quota meter; failures never count). */
  wrote: number;
  /** NOOP verdicts this turn (a NOOP alone still counts as "delivered"). */
  noop: number;
  /** Chat seeds accepted this turn (cap MAX_CHAT_SEEDS_PER_RUN, per RUN —
   *  survives the retry round by design). */
  seeds: number;
  /** TOUCH verdicts accepted this turn (cap = MAX_TOUCHES_PER_RUN, per RUN).
   *  Optional on purpose: construction sites outside this whitelist (e.g.
   *  consolidate.ts) must keep compiling untouched; readers use `?? 0`. */
  touches?: number;
  /** person_write calls rejected this turn (tool-level + apply-level), for the
   *  settlement audit line. */
  rejected: number;
  /** v2.5 B3 (2026-12-09): profile ops buffered this turn. The whole turn lands
   *  as ONE journal record at close — the same transaction as this turn's
   *  project events. Optional so construction sites outside this module keep
   *  compiling; readers use `?? []`. */
  pendingOps?: ProfileOp[];
  /** v2.5 B3: project events buffered this turn (TOUCH today). They ride the
   *  SAME journal record as pendingOps, never a commit of their own. */
  pendingProjectEvents?: ProjectEvent[];
  /** Working copy of profile.json for in-turn readback and follow-up validation
   *  (UPDATE / TOUCH of an entry ADDed earlier this turn). Loaded lazily from
   *  disk on the first write, so validation still starts from disk truth; the
   *  close re-reads and re-applies under the profile lock. */
  doc?: ProfileDoc;
  /** Registered by the writer with the first buffered write; endTurnContext
   *  calls it exactly once to land the turn's transaction. Must never throw. */
  flushPending?: () => void;
  /** Re-entrancy guard: the flush itself goes through commitOps, which must not
   *  flush this turn a second time. */
  flushing?: boolean;
}

let active: TurnContext | null = null;

/** Open a turn. Throws when another turn is still open — callers must never
 *  silently replace an active context (its counters would be orphaned). */
export function beginTurnContext(ctx: TurnContext): void {
  if (active) {
    throw new Error(`turn context already active (runId ${active.runId}); nested/parallel turns are not supported`);
  }
  active = ctx;
}

/** The open turn, or undefined — the tools' "没有进行中的裁决轮次" signal. */
export function getTurnContext(): TurnContext | undefined {
  return active ?? undefined;
}

/** Close the turn. Only the owner runId may close it: a stale finally from an
 *  aborted run must not tear down the turn that legitimately replaced it.
 *
 *  v2.5 B3: closing the turn LANDS the buffered writes as one journal record
 *  (one file, one transaction). The context is detached BEFORE the flush so a
 *  commitOps call inside it cannot see this turn and recurse. The writer's
 *  flush never throws — a beat must not die in a finally block. */
export function endTurnContext(runId: string): void {
  if (active && active.runId === runId) {
    const ctx = active;
    active = null;
    try {
      ctx.flushPending?.();
    } catch {
      /* the writer audits its own failure; never kill the caller's finally */
    }
  }
}
