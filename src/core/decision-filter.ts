// Decision filter: parse the model's optional `exclude` claims, split candidates
// with them, and derive at most one short style hint for the next beat.
//
// Boundary discipline (batch 8, subtask s2 — pure function layer only):
//
// 1. PURE. No I/O, no Date.now, no randomness, no module-level mutable state.
//    Tests therefore need no fixture directory and no workspace sandbox.
// 2. FAIL-OPEN OVER STRICT. Model output is untrusted by definition: parse never
//    throws on any input shape — a malformed entry is dropped, never escalated,
//    never replaced by a made-up default code.
// 3. EXTENSIBLE. Adding a code means touching EXCLUDE_REASONS and the prompt text
//    only. Codes that are not in the enum void that one claim, so old logs with
//    retired codes stay readable forever.
// 4. NEVER TOUCH THE POOL. filterCandidates returns fresh kept/dropped arrays,
//    keeps the caller's array and object references untouched, and writes nothing
//    anywhere.
//
// `id` entries are trimmed before storage (so '  s1  ' resolves to 's1'); an id
// that is only whitespace is void, exactly like an empty string.

/** Fixed reason codes: all of them answer "why drop this candidate" — negative only. */
export const EXCLUDE_REASONS = ['offTopic', 'repeat', 'sharp', 'flat'] as const;
export type ExcludeReason = (typeof EXCLUDE_REASONS)[number];

/** One exclusion claim, already validated. */
export interface ExcludeClaim { id: string; why: ExcludeReason }

/** Codepoint cap for a style hint line. */
export const STYLE_HINT_MAX_CHARS = 15;

const REASON_SET: ReadonlySet<string> = new Set<string>(EXCLUDE_REASONS);

const HINT_IDLE = '他这会儿闲，可以多说两句';
const HINT_SHARP = '轻一点';
const HINT_FLAT = '说点有分量的';
const HINT_REPEAT = '换个角度';
const HINT_OFF_TOPIC = '换个话题';

/** Trimmed non-empty string, or null when the value cannot serve as an id. */
function toId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Cut to `max` codepoints, spending one codepoint on the ellipsis. */
function capCodepoints(text: string, max: number): string {
  if (!Number.isFinite(max) || max < 1) return '';
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return chars.slice(0, max - 1).join('') + '…';
}

/**
 * Parse the model's `exclude` field.
 *
 * Order of judgement: not an array -> []; every entry needs an id that is a
 * non-empty string after trim and a `why` that is a member of EXCLUDE_REASONS;
 * an unknown code voids that entry (fail-open — no throw, no fallback code);
 * a repeated id keeps the first occurrence only. Never throws.
 */
export function parseExcludeClaims(raw: unknown): ExcludeClaim[] {
  try {
    if (!Array.isArray(raw)) return [];
    const out: ExcludeClaim[] = [];
    const seen = new Set<string>();
    for (const entry of raw) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const record = entry as Record<string, unknown>;
      const id = toId(record.id);
      if (id === null) continue;
      const why = record.why;
      if (typeof why !== 'string' || !REASON_SET.has(why)) continue;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({ id, why: why as ExcludeReason });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Split candidates by exact id match against the claims.
 *
 * Works on the passed copy only: the candidate array and its objects are never
 * mutated (tests compare references with strictEqual). kept and dropped both
 * keep the original candidate order. Claim ids that match no candidate are
 * silently ignored.
 */
export function filterCandidates<T extends { id: string }>(
  candidates: T[],
  claims: ExcludeClaim[],
): { kept: T[]; dropped: T[] } {
  const kept: T[] = [];
  const dropped: T[] = [];
  if (!Array.isArray(candidates)) return { kept, dropped };

  const doomed = new Set<string>();
  if (Array.isArray(claims)) {
    for (const claim of claims) {
      if (claim !== null && typeof claim === 'object') {
        const id = toId((claim as { id?: unknown }).id);
        if (id !== null) doomed.add(id);
      }
    }
  }

  for (const candidate of candidates) {
    if (candidate !== null && typeof candidate === 'object') {
      const id = toId((candidate as { id?: unknown }).id);
      if (id !== null && doomed.has(id)) {
        dropped.push(candidate);
        continue;
      }
    }
    kept.push(candidate);
  }
  return { kept, dropped };
}

/**
 * Derive one style hint line. null means "print no line at all" — never ''.
 *
 * Priority, first hit wins:
 *   1) sharp -> 轻一点   2) flat -> 说点有分量的
 *   3) repeat -> 换个角度  4) offTopic -> 换个话题
 *   5) otherwise idle === true -> 他这会儿闲，可以多说两句
 *   6) none -> null
 *
 * The exclude-derived lines outrank idle on purpose: gate.ts:80 already returns
 * SILENT when frontClass === 'busy', so the decision round is only ever reached
 * on idle/unknown. Ranking idle first therefore suppressed every exclude line
 * in practice. Idle stays a fallback, never a veto over a real claim.
 *
 * The result is capped at STYLE_HINT_MAX_CHARS codepoints (ellipsis included).
 */
export function deriveStyleHint(input: { claims: ExcludeClaim[]; idle?: boolean }): string | null {
  try {
    const idle = input !== null && typeof input === 'object' && input.idle === true;
    let hint: string | null = null;
    const present = new Set<string>();
    const claims = input !== null && typeof input === 'object' ? input.claims : undefined;
    if (Array.isArray(claims)) {
      for (const claim of claims) {
        if (claim === null || typeof claim !== 'object') continue;
        const why = (claim as { why?: unknown }).why;
        if (typeof why === 'string') present.add(why);
      }
    }
    if (present.has('sharp')) hint = HINT_SHARP;
    else if (present.has('flat')) hint = HINT_FLAT;
    else if (present.has('repeat')) hint = HINT_REPEAT;
    else if (present.has('offTopic')) hint = HINT_OFF_TOPIC;
    else if (idle) hint = HINT_IDLE;
    return hint === null ? null : capCodepoints(hint, STYLE_HINT_MAX_CHARS);
  } catch {
    return null;
  }
}
