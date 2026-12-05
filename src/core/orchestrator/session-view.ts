// Session-view helpers (batch 3 / D2): read-only views over a host session
// and its agent handle. Pure leaves — this module depends on the type layer
// only, so nothing here may import orchestrator.ts (that would cycle).

import type { HostEvent, HostSession, HostAgent } from './types.js';

/** Resume errors that will never succeed on retry.
 *
 * Deferral exists for errors that age out (write-handle ownership races at
 * startup, transient persistence states). A refused session migration is not
 * one of those: the artifact stays refused, so a deferred beat repeats forever
 * behind an unrecoverable home session — its history untouched and every hop
 * agentless (issue #2, 2026-10-10: a 172 KB v3 file with a dangling tool call,
 * 7.9k rounds of history, "有身体没大脑"). These get the create path instead,
 * which already falls back to a fresh session when even that fails.
 *
 * Matched on the serialized error: `agents.resume` surfaces host errors as
 * strings, e.g. `agent_resume_failed: SessionFormatUnsupportedError: Session
 * migration from v3 to v4 refuses the transformed artifact: step/end leaves
 * unresolved tool call call_00_…`.
 */
export function looksPermanentResumeFailure(error: string): boolean {
  return [
    /SessionFormatUnsupportedError/i,
    /refuses the transformed artifact/i,
    /session migration[^]*refus/i,
  ].some((re) => re.test(error));
}

/** Read a session's event log across harness versions. 0.1.2-rc.1 dropped
 * `Session.events`, so prefer the official snapshot accessor and keep the
 * legacy property as a fallback for ≤0.1.1-rc.2.
 *
 * H-05: pass `fromSeq` when paging — the host filters BY SEQ, so the cursor
 * keeps meaning the right thing even after auto-compaction rewrites the log. */
export function sessionEvents(session: HostSession | undefined, fromSeq?: number): HostEvent[] {
  if (!session) return [];
  if (typeof session.snapshotEvents === 'function') {
    try {
      const snapshot = fromSeq === undefined ? session.snapshotEvents() : session.snapshotEvents(fromSeq);
      if (Array.isArray(snapshot)) return snapshot;
    } catch { /* fall through to the legacy accessor */ }
  }
  const all = Array.isArray(session.events) ? session.events : [];
  return fromSeq === undefined ? all : all.slice(fromSeq);
}

/** Current event count; `seq` is the log length and costs no array copy. */
export function sessionEventCount(session: HostSession | undefined): number {
  if (!session) return 0;
  if (typeof session.seq === 'number') return session.seq;
  return sessionEvents(session).length;
}

/** Which agent preset a session joined, read back from its own event log.
 *
 * A session that came up through the session-start picker records
 * `agent-preset/selected`; later selections win. A session that never joined
 * one has no such event — the caller decides what to do with that. */
export function selectedPresetId(events: HostEvent[]): string | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i];
    if (e?.type !== 'agent-preset/selected') continue;
    const id = (e.data as { agentPreset?: unknown } | undefined)?.agentPreset;
    if (typeof id === 'string' && id.trim() !== '') return id.trim();
  }
  return undefined;
}

/** Context-overflow marker for the reactive trigger (provider wording varies). */
export function isContextOverflowError(msg: string): boolean {
  return /CONTEXT_WINDOW_EXCEEDED|context overflow/i.test(msg);
}

export function unwrapHomeHandle(handle: unknown): HostAgent {
  return (handle as { agent?: HostAgent }).agent ?? (handle as HostAgent);
}

/** H-02: a cached handle can outlive its session. The host disposes agents on
 *  config edits and on session archives and tells this module nothing — a
 *  promise that had resolved to a dead handle was reused forever, which
 *  surfaced as "the heartbeat simply stopped" with nothing in the log. Probe
 *  cheaply and drop the cache when the probe fails. */
export function agentLooksAlive(agent: HostAgent | null | undefined): boolean {
  if (!agent) return false;
  const probe = agent as unknown as { disposed?: unknown };
  if (probe.disposed === true) return false;
  // A live handle always carries its session; a disposed one may keep a stale
  // reference, hence both checks.
  return Boolean(agent.session);
}

/** Extract assistant text from a session event (shape-defensive).
 *
 * Reasoning blocks are NOT the answer. `deepseek-flash` drafts the same JSON in
 * its reasoning (`… Output: {"speak":false}`) and repeats it in the text block;
 * concatenating both produced `{"speak":false}{"speak":false}`, which broke
 * JSON.parse at position 15 (2026-09-10). Keep only real text blocks. */
export function assistantText(e: { type: string; data?: unknown }): string {
  const data = e.data as
    | { content?: unknown; message?: { content?: unknown } }
    | undefined;
  const content = data?.content ?? data?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return (content as { type?: string; text?: unknown }[])
      .filter((c) => c.type !== 'reasoning' && typeof c.text === 'string')
      .map((c) => String(c.text))
      .join('\n');
  }
  return '';
}

/** Terminal error of the last turn in `events[from..]`, when it failed.
 * Provider/adapter/prompt-assembly failures end the turn without ever logging
 * an assistant message, so they are invisible unless we read the turn's end
 * reason (or the failure carried by the turn's stream). The stream that embeds
 * a failure changed shape across harness versions: 0.1.1–0.1.2 logged finish
 * chunks as `assistant/chunk` events; 0.1.5-rc.1+ logs whole failed attempts
 * as `assistant/attempt` with the stream in `data.stream` — both are scanned. */
export function terminalTurnError(events: HostEvent[], from: number): string | undefined {
  const describeFailure = (reason: { kind?: string; failure?: { code?: string; message?: string } } | undefined): string | undefined => {
    if (reason?.kind !== 'error') return undefined;
    return [reason.failure?.code, reason.failure?.message].filter(Boolean).join(' ') || 'turn error (no detail)';
  };
  for (let i = events.length - 1; i >= from; i--) {
    const e = events[i]!;
    if (e.type === 'turn/end') {
      const reason = (e.data as { reason?: { kind?: string; error?: { code?: string; message?: string } } } | undefined)?.reason;
      if (reason?.kind !== 'error') return undefined; // completed turn, just no text
      return [reason.error?.code, reason.error?.message].filter(Boolean).join(' ') || 'turn error (no detail)';
    }
    if (e.type === 'assistant/chunk') {
      const chunk = (e.data as { chunk?: { type?: string; reason?: { kind?: string; failure?: { code?: string; message?: string } } } } | undefined)?.chunk;
      const described = describeFailure(chunk?.reason);
      if (chunk?.type === 'finish' && described) return described;
    }
    if (e.type === 'assistant/attempt') {
      const stream = (e.data as { stream?: unknown } | undefined)?.stream;
      if (!Array.isArray(stream)) continue;
      // Newer generations of this loop embed a finish/error chunk in the stream.
      for (let j = stream.length - 1; j >= 0; j--) {
        const record = stream[j] as { type?: string; chunk?: { type?: string; reason?: { kind?: string; failure?: { code?: string; message?: string } } } } | undefined;
        const described = describeFailure(record?.chunk?.reason);
        if (record?.type === 'chunk' && record.chunk?.type === 'finish' && described) return described;
      }
    }
  }
  return undefined;
}

/** Strict host message factory. Throws if dsh-llm is unavailable — we NEVER
 * splice hand-rolled messages: they lack message ids and corrupt the
 * persisted session (r5: SessionPersistenceCorruptionError root cause). */
export async function hostUserMessage(text: string, label: string): Promise<unknown> {
  const { createUserMessage } = await import('@deepseek-ai/dsh-llm');
  return createUserMessage({
    content: [{ type: 'text', text }],
    // 0.1.7 V4: kind:'plugin' is a retired generic wrapper, refused on write
    // ("producer-owned source kind") — the producer names its own kind.
    source: { kind: 'heartbeat', plugin: 'heartbeat', form: 'snapshot', sections: [{ name: 'heartbeat', text: label }] },
  });
}
