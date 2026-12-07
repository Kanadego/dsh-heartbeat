// Beat-state persistence (batch 3 / D4): the last-beat verdict, the gate.json
// read/write pair and the current home session id, moved verbatim out of
// src/core/orchestrator.ts.
//
// Leaf module: it may import node:path, the vault helpers and the type layer
// only — never orchestrator.ts and never another orchestrator submodule (D6's
// home/agent-runtime.ts will import this one; the reverse would cycle).
// orchestrator.ts imports what it uses and re-exports getLastBeat /
// gateFilePath / homeSessionId so the 30 external import sites keep resolving
// unchanged. noteBeat / readBeatState / writeBeatState and resetLastBeat are
// exported for the later batch modules and deliberately NOT re-exported from
// it, so the runtime export surface stays identical.
//
// Batch 8b / s1 adds ONE cross-beat field: gate.json now also carries
// `lastExclude` — the exclude claims the decision turn made last time — so the
// next beat can derive a style hint from them. Three invariants:
//
// 1. MERGE ON WRITE. Four call sites in home/agent-runtime.ts write
//    `{ sessionId }` only (rotate / create / self-heal). A whole-file write would
//    wipe lastExclude on every home rotation, so writeBeatState does a
//    read-modify-write merge: a key absent from the patch is left alone.
// 2. VALIDATE ON BOTH SIDES. Only the four codes survive (reusing the pure
//    parseExcludeClaims leaf), ids are trimmed / deduped, and at most
//    LAST_EXCLUDE_MAX of them are kept. Reading re-applies the same filter, so a
//    hand-edited gate.json degrades instead of poisoning the prompt.
// 3. NEVER THROW ON READ. A missing / corrupt / wrongly-shaped file reads as
//    "no memory" — [] for lastExclude, no sessionId. Writing keeps the old
//    behaviour (a real disk error surfaces to the caller; the orchestrator
//    call sites are the ones that decide it is fail-open).

import path from 'node:path';
import { loadEncryptedText, saveEncryptedText } from '../../../vault/vault.js';
import type { LastBeat } from '../types.js';
import type { PathGuard } from '../../path-guard.js';
import type { WorkspacePaths } from '../../paths.js';
import { parseExcludeClaims, type ExcludeClaim } from '../../decision-filter.js';

let lastBeat: LastBeat | null = null;

/** Cap on the cross-beat exclude memory (independent of the per-beat claim cap). */
export const LAST_EXCLUDE_MAX = 8;

/** The gate.json payload. `lastExclude` is optional so old files stay valid. */
export interface BeatState {
  sessionId?: string;
  /** Last beat's accepted exclude claims — structurally { id: string; why: string }[], why restricted to EXCLUDE_REASONS. */
  lastExclude?: { id: string; why: string }[];
}

export function getLastBeat(): LastBeat | null {
  return lastBeat;
}

export function noteBeat(verdict: NonNullable<LastBeat['verdict']>, detail?: { text?: string; reason?: string }): void {
  lastBeat = { at: new Date().toISOString(), verdict, ...detail };
}

/** The home-session record (machine-local): which session the beat speaks from. */
export function gateFilePath(paths: WorkspacePaths): string {
  return path.join(paths.dataDir, 'gate.json');
}

/** Trim / dedupe / code-check / cap one lastExclude payload. Never throws. */
function sanitizeLastExclude(raw: unknown): ExcludeClaim[] {
  return parseExcludeClaims(raw).slice(0, LAST_EXCLUDE_MAX);
}

/** The parsed gate.json, degraded to {} on anything unexpected. Never throws. */
export function readBeatState(guard: PathGuard, paths: WorkspacePaths): BeatState {
  try {
    const raw: unknown = JSON.parse(loadEncryptedText(guard, gateFilePath(paths)) ?? '{}');
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const record = raw as Record<string, unknown>;
    const state: BeatState = {};
    if (typeof record.sessionId === 'string' && record.sessionId.length > 0) state.sessionId = record.sessionId;
    const lastExclude = sanitizeLastExclude(record.lastExclude);
    if (lastExclude.length > 0) state.lastExclude = lastExclude;
    return state;
  } catch {
    return {};
  }
}

/**
 * Read-modify-write merge into gate.json. A field missing from `patch` keeps its
 * stored value (that is what keeps the four `{ sessionId }` call sites from
 * wiping lastExclude); passing `lastExclude: []` explicitly clears it.
 */
export function writeBeatState(guard: PathGuard, paths: WorkspacePaths, patch: BeatState): void {
  const next: BeatState = readBeatState(guard, paths);
  if (Object.prototype.hasOwnProperty.call(patch, 'sessionId')
    && typeof patch.sessionId === 'string' && patch.sessionId.length > 0) {
    next.sessionId = patch.sessionId;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'lastExclude')) {
    const clean = sanitizeLastExclude(patch.lastExclude);
    if (clean.length > 0) next.lastExclude = clean;
    else delete next.lastExclude;
  }
  saveEncryptedText(guard, gateFilePath(paths), JSON.stringify(next, null, 2));
}

/** The last beat's accepted exclude claims, [] when there is no memory. Never throws. */
export function readLastExclude(guard: PathGuard, paths: WorkspacePaths): ExcludeClaim[] {
  return sanitizeLastExclude(readBeatState(guard, paths).lastExclude);
}

/** The id of the session the beat currently speaks from, or null. */
export function homeSessionId(guard: PathGuard, paths: WorkspacePaths): string | null {
  return readBeatState(guard, paths).sessionId ?? null;
}

/** Disposer hook: forget the cached last-beat verdict. orchestrator.ts only. */
export function resetLastBeat(): void {
  lastBeat = null;
}
