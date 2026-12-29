// Type layer of the heartbeat orchestrator (batch 3 / D1).
//
// Declarations moved verbatim out of src/core/orchestrator.ts — no runtime code
// lives here. src/core/orchestrator.ts re-exports the symbols that were already
// exported, so the external import sites keep resolving without a single
// edit. The six interfaces that were module-private before are exported here
// so this layer stands on its own; types are erased at runtime, so the
// orchestrator's export surface is unchanged.

import type { PathGuard } from '../path-guard.js';
import type { WorkspacePaths } from '../paths.js';
import type { Policy } from '../../config/schema.js';

export interface OrchestratorDeps {
  ctx: {
    agents: {
      create(options: unknown): Promise<unknown>;
      resume(options: unknown): Promise<unknown>;
      roots(): unknown[];
      get(id: string): unknown;
    };
    logger: { info(msg: string, ...a: unknown[]): void; warn(msg: string, ...a: unknown[]): void; error(msg: string, ...a: unknown[]): void };
    effect(fn: () => unknown, label?: string): () => void;
    /** Cordis service lookup (used for `agentDefaultModel`). */
    get?(name: string): unknown;
  };
  paths: WorkspacePaths;
  guard: PathGuard;
  policy: Policy;
  /** Agent preset the heartbeat agent joins (composition entry `agentPreset`). */
  agentPreset?: string;
  /** Awaited right before the preset mount: the plugin registers its preset at
   * runtime (issue #2 — the composition must not name a host package), and the
   * mount must not race that registration. Resolves at once when registration
   * was skipped or the host has no registry API. */
  presetRegistration?: () => Promise<void>;
  /** Extra tool names the engine-room allow-list should include (config
   * `extraTools`, comma-separated in the composition entry). Only names that
   * actually exist in the global layer are applied. */
  extraTools?: string[];
  /** v2.4.0: legacy-host fallback for the engine-room person tools, wired by
   * the plugin entry (index.ts owns `ctx.inject(['tools'])`). Called when
   * scoped registration on the agent is unavailable (no ToolRuntime, register
   * threw, or no disposer came back) — the fallback registers globally with a
   * `when` home-session gate and audits `person_tool_when_unsupported`. */
  personToolsFallback?: (why: string) => void;
}

export interface HostEvent {
  type: string;
  data?: unknown;
}

/** The harness `Session` surface we depend on. `events` existed up to
 * 0.1.1-rc.2; 0.1.2-rc.1 removed it and exposes `snapshotEvents()` plus the
 * `seq` counter (event seqs are contiguous, so index == seq). */
export interface HostSession {
  id: string;
  seq?: number;
  snapshotEvents?(fromSeq?: number, toSeqExclusive?: number): HostEvent[];
  events?: HostEvent[];
}

/** Why a host turn was cancelled (issue #11). The host writes this into
 *  `turn/end.reason`; a null reason breaks history projection, so every
 *  cancellation carries one. The union mirrors the host's closed set
 *  (dsh-session types: user | parent | hook | disposed) — an unknown kind
 *  hits the host's assertNever and throws, so do not widen it. */
export type AgentCancelCause =
  | { kind: 'user' }
  | { kind: 'parent' }
  | { kind: 'hook'; reason: string }
  | { kind: 'disposed' };

export interface HostAgent {
  id: string;
  session: HostSession;
  /** Route the agent was constructed with. `model` is what the web profile's
   * built-in `deployment:persona` (`... powered by the {{model}} model ...`)
   * interpolates, so it must never be empty. */
  options?: { provider?: string; model?: string; reasoningEffort?: string };
  /** DSH 0.3+: live model selection recorded on the session (overrides options
   *  when the user switched models after creation). */
  modelSelection?: {
    current?(): { provider?: string; model?: string; reasoningEffort?: string } | undefined;
  };
  followup(message: unknown): unknown;
  whenIdle(): Promise<void>;
}

/** Latest beat outcome for the settings status card (RPC served). */
export interface LastBeat {
  at: string;
  verdict?: 'spoke' | 'silent' | 'spoke_failed' | 'error';
  text?: string;
  reason?: string;
}

/** Structural face of the host's attachment service (`ctx.attachments` from
 *  @deepseek-ai/dsh-attachment): only the one call this plugin needs. The
 *  package is deliberately not a dependency here. */
export interface HostImageAttachmentStore {
  saveImage(input: { data: Uint8Array; mediaType: 'image/jpeg'; name?: string }): Promise<unknown>;
}

/** Minimal chunk shape consumed by stateless native vision (`ctx.llm.stream`). */
export interface HostLlmStreamChunk {
  type: string;
  text?: string;
  block?: { type?: string; text?: string };
  reason?: { kind?: string; failure?: { message?: string; code?: string } };
}

/** Structural face of `ctx.llm` — modality probe plus optional stateless
 *  streaming (`stream`) for one-shot vision calls that do not touch the home
 *  session history (issue #18). */
export interface HostModelInfoSource {
  resolveModelInfo?(provider: string, model: string, signal?: AbortSignal): Promise<{ inputModalities?: readonly string[] } | undefined>;
  stream?(options: {
    provider: string;
    model: string;
    messages: { role: 'user'; content: readonly unknown[] }[];
    signal?: AbortSignal;
  }): AsyncIterable<HostLlmStreamChunk>;
}

export interface TimeoutOpts {
  /** The beat's signal: when it fires the race rejects at once. */
  signal?: AbortSignal;
  /** Abort this on a ceiling hit (⑤A: a timed-out phase must not keep running
   *  beside the next beat — its subprocesses and turns are cancelled with it). */
  cancelBeat?: AbortController;
  /** Runs when the signal fires, before the rejection settles (e.g. cancel the
   *  agent turn the beat is waiting on). */
  onAbort?: () => void;
  /** Phase name for the error's `stage` when the human-readable `label` carries
   *  extra detail (e.g. "expression" vs "expression: whenIdle timeout"). */
  stage?: string;
}

export interface BeatContext {
  deps: OrchestratorDeps;
  agent: HostAgent | null;
  now: number;
  /** ⑤A: the beat's cancellation signal; every phase checks it at its boundaries. */
  signal: AbortSignal;
}

/**
 * H-05: cursors hold HOST EVENT SEQS, not array indices into a snapshot.
 * `snapshotEvents(fromSeq)` filters by seq, so the cursor survives the host's
 * auto-compaction (the old index-based cursor silently pointed at the wrong
 * rows once the log was rewritten). Files written before this change carry no
 * `version` key and are discarded wholesale — the next beat re-scans each
 * session once from seq 0, and `dedupeItems` absorbs the overlap.
 */
export interface CursorFile { version: 2; sessions: Record<string, number> }

/** Why this beat started (v2.0.0 心事匣). Only the ordinals care: `startup` is
 *  the 15s beat after a DSH boot, which must not consume a beat ordinal — a
 *  restart would otherwise age every note by one beat for no reason. The other
 *  three are real beats and count like any interval tick. */
export type BeatTrigger = 'startup' | 'interval' | 'retry' | 'wake';
