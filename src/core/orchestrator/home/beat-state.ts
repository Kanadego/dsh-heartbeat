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

import path from 'node:path';
import { loadEncryptedText, saveEncryptedText } from '../../../vault/vault.js';
import type { LastBeat } from '../types.js';
import type { PathGuard } from '../../path-guard.js';
import type { WorkspacePaths } from '../../paths.js';

let lastBeat: LastBeat | null = null;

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

export function readBeatState(guard: PathGuard, paths: WorkspacePaths): { sessionId?: string } {
  try {
    return JSON.parse(loadEncryptedText(guard, gateFilePath(paths)) ?? '{}') as { sessionId?: string };
  } catch {
    return {};
  }
}

export function writeBeatState(guard: PathGuard, paths: WorkspacePaths, state: { sessionId?: string }): void {
  saveEncryptedText(guard, gateFilePath(paths), JSON.stringify(state, null, 2));
}

/** The id of the session the beat currently speaks from, or null. */
export function homeSessionId(guard: PathGuard, paths: WorkspacePaths): string | null {
  return readBeatState(guard, paths).sessionId ?? null;
}

/** Disposer hook: forget the cached last-beat verdict. orchestrator.ts only. */
export function resetLastBeat(): void {
  lastBeat = null;
}
