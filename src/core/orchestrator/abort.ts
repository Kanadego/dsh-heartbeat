// Beat cancellation helpers (batch 3 / D1): moved verbatim out of
// src/core/orchestrator.ts.
//
// BeatAbortedError / throwIfAborted / withTimeout / DISPOSE_ABORT_TEXT remain
// part of the orchestrator's public surface (it re-exports them). abortText is
// internal to these helpers; it is exported only so orchestrator.ts can keep
// sharing the single implementation at its two remaining call sites, and it is
// deliberately NOT re-exported from orchestrator.ts.

import type { TimeoutOpts } from './types.js';

/** ⑤A: a beat (or one of its phases) was cancelled — watchdog, host dispose, or
 *  a phase that blew its ceiling. Distinct from a failure: it is not an error to
 *  report, and it must not trigger home rotation or a retry ladder. */
export class BeatAbortedError extends Error {
  stage: string;
  why: string;
  constructor(stage: string, why: string) {
    super(`${stage}: beat aborted (${why})`);
    this.name = 'BeatAbortedError';
    this.stage = stage;
    this.why = why;
  }
}

export function abortText(signal: AbortSignal): string {
  const reason = signal.reason as unknown;
  if (typeof reason === 'string' && reason) return reason;
  if (reason instanceof Error && reason.message) return reason.message;
  return 'aborted';
}

/** Phase-boundary check (⑤A): cheap, and it is what makes cancellation actually
 *  stop work rather than only mark the beat as over. */
export function throwIfAborted(signal: AbortSignal | undefined, stage: string): void {
  if (signal?.aborted) throw new BeatAbortedError(stage, abortText(signal));
}

/** #65e679: the abort reason the orchestrator disposer writes into the beat's
 *  signal. `agentTurn`'s onAbort matches on this exact text to surface a
 *  `disposed` cause (not `hook`) to the host — both sides must stay the same
 *  literal, so it lives in one constant. */
export const DISPOSE_ABORT_TEXT = 'orchestrator disposed';

export async function withTimeout<T>(p: Promise<T>, ms: number, label: string, opts: TimeoutOpts = {}): Promise<T> {
  const { signal, cancelBeat, onAbort } = opts;
  const stage = opts.stage ?? label;
  if (signal?.aborted) {
    onAbort?.();
    throw new BeatAbortedError(stage, abortText(signal));
  }
  let timer: NodeJS.Timeout | undefined;
  let listener: (() => void) | undefined;
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const why = `timeout after ${Math.round(ms / 1000)}s`;
      if (cancelBeat && !cancelBeat.signal.aborted) cancelBeat.abort(why);
      reject(new BeatAbortedError(stage, why));
    }, ms);
    if (signal) {
      listener = () => {
        onAbort?.();
        reject(new BeatAbortedError(stage, abortText(signal)));
      };
      signal.addEventListener('abort', listener, { once: true });
    }
  });
  try {
    return await Promise.race([p, guard]);
  } finally {
    if (timer) clearTimeout(timer);
    if (listener && signal) signal.removeEventListener('abort', listener);
  }
}
