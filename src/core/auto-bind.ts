// v2.5 auto-focus binding: observe the session the user is actually talking in.
//
// The complaint this answers: every new session needed a manual click in the
// panel before the profile could see it. With the switch on, the first real
// user turn of a session binds it for observation (delivery stays off) and
// releases the previously auto-bound session, so focus follows the user
// instead of piling up bindings. Manual bindings are never touched — the store
// (bindings.ts) owns that rule; this hook only reports who has the focus.
//
// Gate (all must pass): the switch is live-on, step === 1, the open turn began
// with a real user splice, and the session is neither the engine room (home),
// a subagent, nor archived. Same probe the time injector uses, so a turn that
// only carries heartbeat injections can never steal the focus.

import { isArchivedSession, loadArchivedSessionIds } from './archived-sessions.js';
import { appendAuditLine } from './audit-log.js';
import { setFocusBinding } from './bindings.js';
import { homeSessionId, type HostSession } from './orchestrator.js';
import type { PathGuard } from './path-guard.js';
import type { WorkspacePaths } from './paths.js';
import { isSubagentSession } from './session-gate.js';
import { turnOriginIsUserSplice } from '../statusbar/time-inject.js';

export interface AutoBindOptions {
  guard: PathGuard;
  paths: WorkspacePaths;
  /** Live-read on every turn (`policy.bindings.autoObserve`). */
  enabled(): boolean;
  logger?: { warn(msg: string, ...args: unknown[]): void };
}

export interface PreStepPayload {
  agent: { session: HostSession };
  step: number;
  signal?: { aborted?: boolean };
}

interface EnterDecision {
  kind: string;
}

/**
 * Register the focus-binding hook on `ctx` (all agents). Returns the disposer
 * handed back by `ctx.on`, so the caller can own it through `ctx.effect`.
 */
export function registerAutoBinding(
  ctx: {
    on(event: string, listener: (payload: PreStepPayload, next: () => Promise<unknown>) => Promise<unknown>): unknown;
  },
  opts: AutoBindOptions,
): unknown {
  return ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next() as EnterDecision;
    // A rejected step never opens a user turn; aborting means nobody is here.
    if (decision.kind === 'reject' || payload.signal?.aborted) return decision;
    if (payload.step !== 1 || !opts.enabled()) return decision;
    const session = payload.agent?.session;
    const sessionId = session?.id;
    if (!sessionId) return decision;
    if (homeSessionId(opts.guard, opts.paths) === sessionId) return decision;
    if (isSubagentSession(session)) return decision;
    if (isArchivedSession(loadArchivedSessionIds(), sessionId)) return decision;
    if (!turnOriginIsUserSplice(session)) return decision;
    try {
      const result = setFocusBinding(opts.guard, opts.paths.settingsDir, sessionId);
      if (result.bound || result.released.length > 0) {
        appendAuditLine(opts.paths.logsDir + '/heartbeat.jsonl', {
          event: 'binding_auto_focus',
          sessionId,
          bound: result.bound,
          released: result.released.slice(0, 5),
        });
      }
    } catch (e) {
      // Bookkeeping must never block a turn; the next user message retries.
      opts.logger?.warn('heartbeat: auto bind skipped (%s)', String(e).slice(0, 120));
    }
    return decision;
  });
}
