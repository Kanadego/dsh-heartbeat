// Engine-room person tools (batch 3 / D5): the attach/detach pair, its
// module-level disposer slot and ENGINE_ROOM_EXTRA_TOOLS, moved verbatim out
// of src/core/orchestrator.ts.
//
// Leaf module: it may import ../../audit-log.js, ../../../profile/person-tool.js
// and the type layer only — never orchestrator.ts and never another
// orchestrator submodule. orchestrator.ts imports what it uses and re-exports
// attachPersonTools / detachEngineRoomPersonTools / ENGINE_ROOM_EXTRA_TOOLS so
// the 30 external import sites keep resolving unchanged and the runtime export
// surface stays identical.

import { appendAuditLine } from '../../audit-log.js';
import { createProfileTools } from '../../../profile/person-tool.js';
import type { OrchestratorDeps } from '../types.js';

/** Tools the engine room may additionally use when they exist in the global
 * layer. billion-context's compression works by the MODEL calling `compress`
 * as context grows — our allow-list mask was why the engine room could never
 * fold its own context. Auto-detected by exact name at setup time, so hosts
 * without the plugin (or with the proxy down) simply don't get them.
 * `search_context` is deliberately NOT auto-added: dsh-acp registers a
 * different tool under the same name (see the 2026-09 restrict incident). */
// issue #16 (2026-12-13): the delivery prompt hard-requires seed_report on
// EVERY hop (material.ts REPORT_DECLARE + both SILENCE_DECLAREs), but the tool
// was only registered globally in v1.9.0 and never added here — so a default
// install had 「必须调用」 against a whitelist that did not contain it, and every
// hop was scored as un-reported. Prompt-required tools MUST live in this list.
export const ENGINE_ROOM_EXTRA_TOOLS = ['compress', 'decompress', 'acp_status', 'seed_report'];

// ── engine-room person tools (v2.4.0, DEV-PLAN §二.1) ──────────────────────
// person_write / person_read are registered on the ENGINE-ROOM AGENT's own
// scope: `agentCtx.get('tools').register()` parents the tool to that agent, so
// no other session ever receives it — scoping by REGISTRATION POSITION, not by
// a runtime condition. Scoped registrations are exempt from the restrict
// allow-list ("the viewing scope's own registrations remain exempt"), so
// buildEngineRoomAllowList stays untouched.
//
// Rotation discipline (the 2026-10-17 lesson — 62 tools leaked into an engine
// room because a hook was mounted twice): the disposer that register() returns
// is held here, and every attach DETACHES the previous hook first. Rotation =
// attach on the new agent, which by construction runs after the old agent's
// hook is torn down.
let personToolDisposer: (() => void) | null = null;

/** Tear down the current person-tool registration (scoped disposer). Best-
 *  effort and idempotent: a throwing disposer never breaks a beat. */
export function detachEngineRoomPersonTools(): void {
  const d = personToolDisposer;
  personToolDisposer = null;
  if (typeof d === 'function') {
    try {
      d();
    } catch { /* dispose is best-effort — the next attach replaces the hook */ }
  }
}

/** Register person_write/person_read on ONE agent's own scope.
 *
 * Degradation ladder (DEV-PLAN §二.1):
 *  1. scoped registration with a working disposer → done (`person_tools=scoped`);
 *  2. no ToolRuntime / register threw / no disposer → delegate to
 *     `deps.personToolsFallback` (index.ts: global registration + `when` home
 *     session gate + `person_tool_when_unsupported` audit).
 *
 * Call sites: makeHomeSetup (fresh create / resume / rotation target) and
 * rePinReusedAgent (live-reuse path) — all three in this file, so the hook
 * cannot outlive the agent it belongs to. */
export function attachPersonTools(deps: OrchestratorDeps, agentCtx: { get(name: string): unknown }, notes: string[]): void {
  detachEngineRoomPersonTools();
  const tools = agentCtx.get('tools') as { register?(definition: unknown): unknown } | undefined;
  if (!tools || typeof tools.register !== 'function') {
    notes.push('person_tools=no-api');
    deps.personToolsFallback?.('no-api');
    return;
  }
  let definitions: unknown[];
  try {
    definitions = createProfileTools({
      guard: deps.guard,
      dataDir: deps.paths.dataDir,
      policy: deps.policy,
      getNow: () => Date.now(),
    });
  } catch (e) {
    notes.push(`person_tools=build-threw(${String(e).slice(0, 160)})`);
    return;
  }
  const disposers: unknown[] = [];
  try {
    for (const def of definitions) {
      disposers.push(tools.register!(def));
    }
  } catch (e) {
    // Roll back the partial registration, then hand over to the fallback.
    for (const d of disposers) {
      if (typeof d === 'function') {
        try { d(); } catch { /* best-effort rollback */ }
      }
    }
    notes.push(`person_tools=threw(${String(e).slice(0, 160)})`);
    deps.personToolsFallback?.('register-threw');
    return;
  }
  if (disposers.some((d) => typeof d !== 'function')) {
    // Old host: register() landed the tools somewhere we cannot address (very
    // likely the global layer). Never leave an un-scoped, untracked hook up:
    // dispose what we can and let the fallback re-register behind a `when`.
    for (const d of disposers) {
      if (typeof d === 'function') {
        try { d(); } catch { /* best-effort rollback */ }
      }
    }
    notes.push('person_tools=no-disposer');
    deps.personToolsFallback?.('no-disposer');
    return;
  }
  personToolDisposer = () => {
    for (const d of disposers) {
      try { (d as () => void)(); } catch { /* dispose is best-effort */ }
    }
  };
  notes.push('person_tools=scoped(person_write,person_read)');
  appendAuditLine(deps.paths.logsDir + '/heartbeat.jsonl', { event: 'person_tool_registered', mode: 'scoped' });
}
