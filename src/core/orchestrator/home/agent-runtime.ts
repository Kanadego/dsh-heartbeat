// Home agent lifecycle (batch 3 / D6): home-session rotation (proactive size
// threshold + reactive context-overflow flag), engine-room agent acquisition
// (allowlist / tool pinning / preset mount), the delivery-TARGET acquisition
// pair, and the two cached singletons (agentPromise / homeRotatePending) that
// used to be module state in src/core/orchestrator.ts. Moved verbatim.
//
// Leaf module: it may import node:fs and ../../audit-log.js, ../abort.js,
// ../session-view.js, ./beat-state.js, ./person-tools.js, the pure
// ../../../host/tools-compat.js layer plus the type layer — never orchestrator.ts
// and never another orchestrator submodule.
// orchestrator.ts imports what it still uses and re-exports the public names so
// the 30 external import sites keep resolving unchanged and the runtime export
// surface stays identical. The four accessors at the bottom are internal only
// (no re-export): the beat loop and startOrchestrator stay in orchestrator.ts
// until D10/D11 and must reach these two singletons through them, so this module
// stays their only instance.

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { PathGuard } from '../../path-guard.js';
import type { WorkspacePaths } from '../../paths.js';
import type { HostAgent, OrchestratorDeps } from '../types.js';
import { appendAuditLine } from '../../audit-log.js';
import { withTimeout } from '../abort.js';
import {
  isContextOverflowError,
  unwrapHomeHandle,
  agentLooksAlive,
  looksPermanentResumeFailure,
  sessionEvents,
  selectedPresetId,
} from '../session-view.js';
import { gateFilePath, homeSessionId, readBeatState, writeBeatState } from './beat-state.js';
import { attachPersonTools, detachEngineRoomPersonTools, ENGINE_ROOM_EXTRA_TOOLS } from './person-tools.js';
// v2.5.0（DSH 0.2.3-alpha.3）：宿主 tools 服务的读取/能力探测收在一层纯函数里。
// rc5 走 schemas()、a3 走 getAll()，这里只 import 纯函数，不 import dsh 包。
import { detectToolsApi, listVisibleToolNames, listVisibleTools } from '../../../host/tools-compat.js';

// The cached home agent (batch 3 / D6). Only this declaration line moved: the
// `persisted singletons across beats and boots` comment stays in orchestrator.ts,
// where the beat's own six states still sit under it.
let agentPromise: Promise<HostAgent | null> | null = null;

// ── home-session rotation (2026-09-30 context-overflow death spiral) ─────
// The home session grows unboundedly (every beat appends time injections,
// observation summaries and consolidation prompts that carry the whole
// profile). Past the model's window, EVERY turn fails
// (CONTEXT_WINDOW_EXCEEDED) and the host's auto-compaction cannot save it —
// the summarization request itself no longer fits. The engine room goes
// permanently mute while observations keep piling up. Rotation: abandon the
// fat home, create a fresh one. Nothing in-session needs carrying — profile,
// ledger and seeds all live in data/ files.

/** Proactive threshold: rotate the home once its event count reaches this. */
export const HOME_ROTATE_EVENT_COUNT = 3000;

/** Proactive decision (pure): rotate once the home reaches the threshold. */
export function shouldRotateHome(input: { eventCount: number; threshold?: number }): boolean {
  return input.eventCount >= (input.threshold ?? HOME_ROTATE_EVENT_COUNT);
}

/** Reactive rotation request: set when an engine-room turn dies of context
 * overflow; consumed (home rotated) at the next beat start. */
let homeRotatePending: string | null = null;

/** Mark a reactive rotation if the error is a context overflow. */
export function markHomeRotateIfOverflow(error: unknown): void {
  if (homeRotatePending === null && isContextOverflowError(String(error))) {
    homeRotatePending = `context overflow: ${String(error).slice(0, 120)}`;
  }
}

// ── home session: shared by the RPC endpoint and the CLI (H-09 / H-45) ──

/**
 * H-09 / H-45: release the home session. The RPC `bindings.remove` and the CLI
 * `bind remove` each did this inline — and both forgot the orchestrator's
 * cached agent, so the in-memory home kept pointing at the session that had
 * just been released. Returns false when `id` is not the current home.
 */
export function resetHomeSession(guard: PathGuard, paths: WorkspacePaths, id: string): boolean {
  if (homeSessionId(guard, paths) !== id) return false;
  try {
    fs.rmSync(guard.assert(gateFilePath(paths)), { force: true });
  } catch { /* already gone */ }
  appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'home_reset', oldSessionId: id });
  resetHomeAgent();
  return true;
}

/**
 * H-09: drop the cached home agent and any pending rotation. Deleting gate.json
 * alone is not enough — `ensureAgent` short-circuits on a non-null
 * `agentPromise` and would keep handing the next beat the released handle.
 */
export function resetHomeAgent(): void {
  agentPromise = null;
  homeRotatePending = null;
  // v2.4.0: the home's person-tool hook belongs to the (now released) agent.
  // The next attach re-registers; a scoped hook on a disposed agent would only
  // leak.
  detachEngineRoomPersonTools();
}

// ── heartbeat agent management ──────────────────────────────────────────

function safe<T>(fn: () => T, label: string): { ok: true; result: T } | { ok: false; error: string } {
  try {
    return { ok: true, result: fn() };
  } catch (e) {
    return { ok: false, error: String(e).slice(0, 200) };
  }
}

/** The route the heartbeat agent must be built with.
 *
 * Why this exists (root cause of the 2026-09-09 → 09-10 silent heartbeat):
 * the web profile registers the built-in persona
 * `You are a coding agent powered by the {{model}} model. Your working
 * directory is {{cwd}}.`, and `{{model}}` interpolates
 * `agent.options.model` (registered in dsh-agent-loop). `agents.create` /
 * `agents.resume` default `agentOptions` to `{}`, and 0.1.2-rc.1 stopped
 * filling the deployment default for us — so an agent built without options
 * has `options.model === undefined` and EVERY prompt assembly throws
 * `prompt variable "{{model}}" has no value for this assembly (section
 * "deployment:persona")`. Mirror what the host's own session API does
 * (dsh-api-session-controller `agentOptions()`): read the default selection. */
function defaultAgentOptions(ctx: OrchestratorDeps['ctx']): Record<string, unknown> | undefined {
  try {
    const service = (ctx.get?.('agentDefaultModel') ?? null) as
      | { currentSelection?(): { provider?: string; model?: string; reasoningEffort?: string } }
      | null;
    const selection = service?.currentSelection?.();
    if (selection && selection.provider && selection.model) {
      return {
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
      };
    }
    ctx.logger.warn('heartbeat: agentDefaultModel returned no usable selection');
  } catch (e) {
    ctx.logger.warn('heartbeat: agentDefaultModel unavailable (%s)', String(e).slice(0, 120));
  }
  return undefined;
}

/** Setup hook shared by initial acquisition and home rotation: mounts the
 * heartbeat preset and pins the tool allow-list on every freshly created
 * engine-room agent. Extracted from ensureAgent so rotateHome provisions
 * identically-configured homes (2026-09-30). */

/** Pure allow-list builder (unit-tested): web_search first, then known
 * compression tools, then config-requested extras — all only if actually
 * present in the global layer, deduped, order-stable. */
/**
 * Composition-entry `extraTools` (a comma-separated string in the patch row)
 * -> the array the allow list consumes. Extracted from index.ts (2026-12-13)
 * so the splitting rules are unit-testable: an empty entry, stray spaces and a
 * missing config must all degrade to "no extras", never to a tool named "".
 */
export function parseExtraTools(raw: string | undefined | null): string[] {
  return (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
}

export function buildEngineRoomAllowList(globalNames: string[], configExtras: string[] = []): string[] {
  const global = new Set(globalNames);
  const allow = ['web_search'];
  for (const name of [...ENGINE_ROOM_EXTRA_TOOLS, ...configExtras.map((t) => t.trim()).filter(Boolean)]) {
    if (global.has(name) && !allow.includes(name)) allow.push(name);
  }
  return allow;
}

/** Pin the engine-room tool allow-list on ONE agent scope.
 *
 * Extracted from `makeHomeSetup` on 2026-10-17 so the live-reuse path can
 * call it too. The restriction lives in dsh-tools' per-scope layers —
 * dsh-tools filters what a scope INHERITS — and a plugin reload drops that
 * filtered layer while the agent object itself outlives the plugin. Without
 * re-pinning, a reused home agent keeps the full global layer (2026-10-17
 * finding: 62 tools, shell and mail included, instead of the intended 9).
 *
 * `notes` collects the fragments the caller writes to the `tool_policy`
 * audit line; `restrict=ok` in that line is the proof it landed. */
export function pinEngineRoomTools(
  deps: OrchestratorDeps,
  agentCtx: { get(name: string): unknown },
  notes: string[],
  // R17：读名函数留一个测试可注入的缝——兼容层现在对任何宿主形状都
  // fail-open，正常宿主已经不可能让 listVisibleToolNames 抛错，于是下面
  // 那层 try/catch 在真实调用路径上不可达、也就无法用行为断言证明它活着。
  // 默认值就是生产用的那个实现，生产调用方（makeHomeSetup / rotateHome）
  // 一律不传第四个参数，行为逐字不变。
  readNames: (tools: unknown) => string[] = listVisibleToolNames,
): void {
  // ── Runtime belt-and-braces (requirement 8, model side) ──────────────
  // The preset is structural; this is the explicit allow-list. bash / fs /
  // edit / subagent rows are absent from the preset already, so a failure
  // here is a degraded-but-safe outcome, not a hole.
  const tools = agentCtx.get('tools') as
    | {
        restrict?(filter: { allow: string[] }): unknown;
        // rc5 的读法；a3 只有 getAll（见 ../../../host/tools-compat.ts）。
        schemas?(scope?: unknown): { name?: string }[];
        getAll?(scope?: unknown): readonly unknown[];
      }
    | undefined;
  // R21：这一次属性读也要 fail-open。宿主把 tools 服务换成 getter / Proxy
  // 时，`tools?.restrict` 本身就会抛；本函数从 makeHomeSetup 里裸调用
  // （调用点不在任何 try 内），一抛就整体 reject → 引擎室 agent 永远拿不到、
  // 连 tool_policy 审计都落不下来。读到局部变量后再判 typeof，判不出来就
  // 记 restrict=no-api 继续往下走（不许整段 return：visibleGlobal= 那行还要落）。
  let restrictFn: unknown;
  try {
    restrictFn = tools?.restrict;
  } catch {
    restrictFn = undefined;
  }
  if (typeof restrictFn !== 'function') {
    notes.push('restrict=no-api');
  } else {
    // Global-layer names, read once: drives both the allow-list (bili
    // compression tools, config extras) and the diagnostic note.
    let globalNames: string[] = [];
    try {
      // 无 scope 参数 = GLOBAL 视图（rc5 schemas(scope)->view(scope) 口径；
      // a3 的 getAll(scope?) 同义）。兼容层本身 fail-open，这里的 try 只是
      // 第二次保险：读不到就让 allow 名单退回 web_search。
      globalNames = readNames(tools);
    } catch { /* visible-tools read is best-effort; allow list falls back to web_search */ }
    const allow = buildEngineRoomAllowList(globalNames, deps.extraTools ?? []);
    try {
      (restrictFn as (filter: { allow: string[] }) => unknown).call(tools, { allow });
      notes.push(`restrict=ok allow=${allow.join('|')}`);
    } catch (e) {
      // Never guess a substitute from the error text. The previous version
      // retried with any `*search*` name the message listed, which picked
      // ACP's `search_context` (conversation-block search, useless for the
      // web) and SUCCEEDED — masking the agent down to one wrong tool.
      notes.push(`restrict=threw(${String(e).slice(0, 200)})`);
    }
    try {
      // NOTE: `schemas()` with no scope argument is the GLOBAL view by
      // contract (dsh-tools `schemas(scope)` -> `view(scope)`, "omitted =
      // the global view"), so this list deliberately excludes preset rows
      // such as web_search. It is a sanity read of the process-global
      // layer, not the agent's surface — `restrict=ok` above is the line
      // that proves the preset landed.
      const visible = globalNames.sort();
      notes.push(`visibleGlobal=${visible.length > 0 ? visible.join(',') : '(empty)'}`);
    } catch (e) {
      notes.push(`visibleGlobal=threw(${String(e).slice(0, 60)})`);
    }
  }
}

/** Poll the agent-visible tool surface until `name` shows up.
 *
 * DSH 0.2.2-rc.1 timing gap (2026-11-08): `presets.mount()` resolving does NOT
 * mean the preset's tools are on the agent's surface yet. The first follow-up
 * request raced ahead of the mount, the session baseline recorded "no tools",
 * and the later web_search arrival took the tool-addition branch — permanently
 * marked `defer_loading: true`. After restrict the engine room was left with a
 * single deferred tool, which the upstream API rejects outright
 * ("at least one tool must have defer_loading=false").
 *
 * Contract: bounded (default 2s), degrading — a `getSchemas` throw is swallowed
 * and polling continues, and a timeout returns `ready:false` instead of
 * throwing, so callers can never block agent creation on it. `now`/`sleep` are
 * injectable so unit tests run on a fake clock. */
export async function waitForVisibleTool(
  getSchemas: () => { name?: string }[],
  name: string,
  opts?: { timeoutMs?: number; pollMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void> },
): Promise<{ ready: boolean; waitedMs: number; sawNames: string[] }> {
  const timeoutMs = opts?.timeoutMs ?? 2000;
  const pollMs = opts?.pollMs ?? 50;
  const now = opts?.now ?? (() => Date.now());
  const sleep = opts?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const startedAt = now();
  let sawNames: string[] = [];
  for (;;) {
    let schemas: { name?: string }[] = [];
    try {
      schemas = getSchemas() ?? [];
    } catch { /* transient read failure: keep polling until the deadline */ }
    sawNames = schemas.map((s) => String(s?.name ?? ''));
    if (sawNames.includes(name)) {
      return { ready: true, waitedMs: now() - startedAt, sawNames };
    }
    const elapsed = now() - startedAt;
    if (elapsed >= timeoutMs) {
      return { ready: false, waitedMs: elapsed, sawNames };
    }
    // Never sleep past the deadline, even if pollMs would overshoot it.
    await sleep(Math.min(pollMs, timeoutMs - elapsed));
  }
}

export function makeHomeSetup(deps: OrchestratorDeps): (agentCtx: { get(name: string): unknown }) => Promise<void> {
  const { ctx, paths } = deps;
  return async (agentCtx: { get(name: string): unknown }) => {
    // ── Composition FIRST (root cause of the 2026-09-10 empty wander) ────
    // `agents.create` / `agents.resume` publish a BARE agent: it joins no
    // preset, so its tools, prompt sections and skill catalog resolve
    // against the EMPTY global layer. `web_search` is not registered
    // globally — it comes from the deployment's preset rows — so the
    // heartbeat agent could not search at all, and `tools.restrict()` could
    // not name it either ("names unknown global tool"), because only
    // INHERITED tools are restrictable (dsh-tools `view()` adds agent-local
    // registrations to `knownNames` but not to `restrictableNames`).
    // dsh-agent-presets states the consequence verbatim: "agent was
    // published without joining an agent preset; its tools, prompt sections,
    // and skill catalog resolve against the empty global layer".
    // Mounting here parents the agent's scope under the preset's standing
    // subtree; the setup hook is awaited by the factory, and a rejection
    // rolls the creation back.
    const notes: string[] = [];
    const presetId = deps.agentPreset ?? 'heartbeat';
    // The runtime registration must land BEFORE the mount, or a beat starting
    // moments after load would mount a preset the registry does not know yet.
    // Bounded, and never fatal: a slow/failed registration degrades to
    // `preset=no-api`, which the agent acquire path already tolerates.
    try {
      await withTimeout(deps.presetRegistration?.() ?? Promise.resolve(), 30_000, 'preset registration timeout (30s)');
    } catch (e) {
      notes.push(`preset-register=threw(${String(e).slice(0, 120)})`);
    }
    let presetMounted = false;
    try {
      const presets = agentCtx.get('agentPresets') as
        | { mount?(ctx: unknown, id?: string): Promise<unknown> }
        | undefined;
      if (typeof presets?.mount !== 'function') {
        notes.push('preset=no-api');
      } else {
        const preset = await presets.mount(agentCtx, presetId);
        const joined = (preset as { id?: string } | undefined)?.id;
        notes.push(`preset=mounted(${joined ?? presetId})`);
        presetMounted = true;
      }
    } catch (e) {
      notes.push(`preset=threw(${String(e).slice(0, 200)})`);
    }
    if (presetMounted) {
      // 0.2.2 tool-addition timing gap: wait ONCE, here in setup only (never
      // on the per-beat path), until the preset's web_search is visible from
      // the agent's perspective — so the first model request's baseline
      // carries the tool instead of a later addition being deferred forever.
      // Bounded and degrading: a timeout is a note, restrict still runs.
      const tools = agentCtx.get('tools') as
        | {
            schemas?(scope?: unknown): { name?: string }[];
            getAll?(scope?: unknown): readonly unknown[];
          }
        | undefined;
      // v2.5.0 a3 兼容：能不能读可见工具只认「两版都没有读法」这一种情形。
      // rc5 的轮询/超时语义与 toolsReady=ok/timeout 文案逐字不变；a3 走
      // getAll 路径时另记一档 toolsReady=compat（纯诊断，控制流不变）。
      const flavor = detectToolsApi(tools);
      if (flavor === 'none') {
        notes.push('toolsReady=no-api');
      } else {
        try {
          const wait = await waitForVisibleTool(
            () => listVisibleTools(tools, agentCtx).map((entry) => entry as { name?: string }),
            'web_search',
          );
          if (flavor === 'registry-getAll') {
            // R2（rework a2）：a3 也要能看出等没等、等多久、看见了什么——
            // 与 rc5 同款诊断（耗时 + 前 5 个名字），只是档名叫 compat。
            // 等待本身照跑：跳过等待等于把 0.2.2 那个时序守护在 a3 上关掉。
            notes.push(
              `toolsReady=compat(${wait.waitedMs}ms saw=${wait.sawNames.slice(0, 5).join(',') || '(empty)'})`,
            );
          } else {
            notes.push(
              wait.ready
                ? `toolsReady=ok(${wait.waitedMs}ms)`
                : `toolsReady=timeout(${wait.waitedMs}ms saw=${wait.sawNames.slice(0, 5).join(',') || '(empty)'})`,
            );
          }
        } catch (e) {
          notes.push(`toolsReady=threw(${String(e).slice(0, 120)})`);
        }
      }
    }
    pinEngineRoomTools(deps, agentCtx, notes);
    // v2.4.0: person_write/person_read ride on THIS agent's scope, after the
    // restrict pin (scoped registrations are restrict-exempt by contract).
    // Runs on every fresh provision (create / resume / rotation target), so a
    // rotation re-attaches by construction — and attachPersonTools detached
    // the previous agent's hook first.
    try {
      attachPersonTools(deps, agentCtx, notes);
    } catch (e) {
      notes.push(`person_tools=attach-threw(${String(e).slice(0, 160)})`);
    }
      ctx.logger.info('heartbeat: tool policy %s', notes.join(' '));
      appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'tool_policy', policy: notes.join(' ') });
  };
}

/** Rotate the engine-room home: provision a fresh session with the standard
 * setup, persist it as the saved home, and drop the cached agent so the next
 * acquisition picks the new home up. The fat home is retired — with
 * `heartbeat.archiveRotatedHome` (default on) it is archived through the
 * host's WorkspaceRegistry so it stops cluttering the sidebar (reversible:
 * archive never touches workspace accounting or the session file); nothing
 * in-session needs carrying (profile / ledger / seeds live in data/ files). */
export async function rotateHome(deps: OrchestratorDeps, reason: string): Promise<void> {
  const { ctx, guard, paths } = deps;
  const old = readBeatState(guard, paths).sessionId;
  const freshId = `session-${randomUUID()}`;
  appendAuditLine(paths.logsDir + '/heartbeat.jsonl', {
    event: 'home_rotate_start', from: old, to: freshId, reason,
  });
  const handle = await withTimeout(
    Promise.resolve(ctx.agents.create({
      sessionId: freshId,
      meta: { cwd: paths.dataDir },
      ...(defaultAgentOptions(ctx) ? { agentOptions: defaultAgentOptions(ctx) } : {}),
      setup: makeHomeSetup(deps),
    })),
    30_000,
    'home rotate create timeout (30s)',
  );
  const agent = unwrapHomeHandle(handle);
  const realId = agent.session?.id ?? freshId;
  writeBeatState(guard, paths, { sessionId: realId });
  agentPromise = null; // next ensureAgent run acquires the new home
  appendAuditLine(paths.logsDir + '/heartbeat.jsonl', {
    event: 'home_rotate_done', from: old, to: realId, reason,
  });
  ctx.logger.info('heartbeat: home rotated %s -> %s (%s)', old ?? '(none)', realId, reason);
  if (shouldArchiveRotatedHome({ old, realId, enabled: deps.policy.heartbeat.archiveRotatedHome !== false })) {
    archiveSessionBestEffort(deps, old!, reason);
  }
}

/** Pure decision for retiring a rotated-out home (unit-tested): need a real
 * previous id that differs from the new one, and the policy switch on. */
export function shouldArchiveRotatedHome(input: { old?: string | null; realId: string; enabled: boolean }): boolean {
  return Boolean(input.old) && input.old !== input.realId && input.enabled;
}

/** Retire a rotated-out home through the host's WorkspaceRegistry (0.2.0
 * verified: `ctx.workspaceRegistry.archiveSession(sessionId, {stopActivity})`
 * — durable, idempotent for already-archived ids, archive set only). Inject at
 * call time: the registry mounts long before any rotation, so the lazy
 * declaration fires immediately; if it never does, the audit says so and
 * nothing else is affected. */
function archiveSessionBestEffort(deps: OrchestratorDeps, sessionId: string, why: string): void {
  const audit = (entry: Record<string, unknown>): void => {
    try {
      appendAuditLine(deps.paths.logsDir + '/heartbeat.jsonl', entry);
    } catch { /* audit must never break the beat */ }
  };
  try {
    const injectable = deps.ctx as unknown as {
      inject(services: string[], callback: (scoped: unknown) => void): void;
    };
    injectable.inject(['workspaceRegistry'], (scoped: unknown) => {
      const registry = (scoped as {
        workspaceRegistry?: { archiveSession(id: string, options?: { stopActivity?: boolean }): Promise<void> };
      }).workspaceRegistry;
      if (!registry || typeof registry.archiveSession !== 'function') {
        audit({ event: 'home_rotate_archive', ok: false, sessionId, why, error: 'workspaceRegistry unavailable' });
        return;
      }
      void Promise.resolve(registry.archiveSession(sessionId, { stopActivity: true })).then(
        () => audit({ event: 'home_rotate_archive', ok: true, sessionId, why }),
        (e: unknown) => audit({ event: 'home_rotate_archive', ok: false, sessionId, why, error: String(e).slice(0, 160) }),
      );
    });
  } catch (e) {
    audit({ event: 'home_rotate_archive', ok: false, sessionId, why, error: String(e).slice(0, 160) });
  }
}

/** Re-pin the engine-room allow-list on a REUSED home agent.
 *
 * `ensureAgent`'s live branch deliberately skips `setup` — the agent is
 * already published and owned, and `agents.resume` would fight for the
 * session. But the tool restriction is not part of the agent object: it
 * lives in the per-scope layer dsh-tools builds for it, which is per-plugin-
 * load. A plugin reload that finds the home session already live would
 * therefore run every following beat with the UNRESTRICTED global layer —
 * measured 2026-10-17: the engine room's model saw 62 tools (shell, mail,
 * undo, qqbot included) instead of the intended allow-list, and the decision
 * turn then hit its 240s timeout. Re-pinning restores exactly what a freshly
 * provisioned agent gets.
 *
 * Best-effort, never fatal: a missing `ctx` or a refused `restrict()` is
 * recorded on the `tool_policy` line (`reuse …`) and the beat goes on. */
// 导出仅为测试可见：live-reuse 重挂路径的行为守护（R24）需要直调本函数，
// 走 ensureAgent 真分支要预置 guard/paths 的 beat-state 与带 ctx 的 agent，
// 会牵动与本单无关的设施。导出不改变任何行为（模块内调用点照旧）。
export function rePinReusedAgent(deps: OrchestratorDeps, agent: HostAgent): void {
  const notes: string[] = [];
  const agentCtx = (agent as { ctx?: { get(name: string): unknown } }).ctx;
  if (agentCtx === undefined || typeof agentCtx.get !== 'function') {
    notes.push('reuse-pin=ctx-missing');
  } else {
    try {
      pinEngineRoomTools(deps, agentCtx, notes);
      // v2.4.0: the live-reuse path must re-attach the person tools too — a
      // plugin reload dropped the per-scope layers, and without this the
      // reused home would run its consolidation turns WITHOUT person_write
      // (the model would then deliver nothing and every run would end
      // `consolidation_empty`).
      attachPersonTools(deps, agentCtx, notes);
    } catch (e) {
      notes.push(`reuse-pin=threw(${String(e).slice(0, 160)})`);
    }
  }
  appendAuditLine(deps.paths.logsDir + '/heartbeat.jsonl', { event: 'tool_policy', policy: `reuse ${notes.join(' ')}` });
}

export async function ensureAgent(deps: OrchestratorDeps): Promise<HostAgent | null> {
  if (agentPromise) {
    const cached = await agentPromise;
    if (agentLooksAlive(cached)) return cached;
    appendAuditLine(deps.paths.logsDir + '/heartbeat.jsonl', {
      event: 'agent_cache_discarded',
      reason: 'cached handle is no longer usable; re-acquiring',
    });
    agentPromise = null;
  }
  const { ctx, paths, guard } = deps;
  const agentOptions = defaultAgentOptions(ctx);
  const setup = makeHomeSetup(deps);
  agentPromise = (async () => {
    const saved = readBeatState(guard, paths);
    const savedId = saved.sessionId;
    // Handles wrap the bare agent: {agent, dispose} (r2 §14 verified shape).
    const unwrap = (handle: unknown): HostAgent => (handle as { agent?: HostAgent }).agent ?? (handle as HostAgent);
    try {
      let agent: HostAgent;
      if (savedId) {
        // Three-state acquisition (r4 §8 P3 conclusions):
        //  1. live (session open in UI / already resumed) -> use the bare agent
        //  2. persisted but idle -> agents.resume
        //  3. no saved id -> agents.create (first boot)
        // Self-healing (r5): if the user DELETED the home session, resume
        // fails -> fall back to create so the heartbeat never dies.
        const live = safe(() => ctx.agents.get(savedId) as HostAgent | undefined, 'agents.get');
        if (live.ok && live.result) {
          appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'agent_reuse_live', sessionId: savedId });
          agent = live.result;
          // This branch skips `setup` by construction (the agent is already
          // published and owned), so it must re-pin the allow-list itself.
          rePinReusedAgent(deps, agent);
        } else {
          appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'agent_resume_start', sessionId: savedId });
          try {
            const handle = await withTimeout(Promise.resolve(ctx.agents.resume({ resumeSessionId: savedId, ...(agentOptions ? { agentOptions } : {}), setup })), 30_000, 'agents.resume timeout (30s)');
            agent = unwrap(handle);
            appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'agent_resume_ok', sessionId: savedId, model: agent.options?.model ?? '(none)' });
          } catch (resumeErr) {
            const resumeMessage = String(resumeErr);
            appendAuditLine(paths.logsDir + '/heartbeat.jsonl', {
              event: 'agent_resume_failed', sessionId: savedId,
              error: resumeMessage.slice(0, 160),
            });
            // Fresh-create when the saved session is confirmed GONE ("not
            // found") — and also when resuming it can never succeed (see
            // looksPermanentResumeFailure). Everything else — write-handle
            // ownership races at startup (2026-09-13: SessionAlreadyOwnedError
            // orphaned the engine room to a blank session), transient
            // persistence states — is DEFERRED: keep savedId, run this beat
            // agentless, retry with backoff. A blank session is unrecoverable
            // continuity loss; a deferred beat costs one quiet hop.
            //
            // Deferral is for errors that age out; a refused migration does
            // not, and deferring it stranded the engine room permanently
            // (issue #2). That is the only reason this branch exists.
            const gone = /not found/i.test(resumeMessage);
            const permanent = !gone && looksPermanentResumeFailure(resumeMessage);
            if (!gone && !permanent) {
              appendAuditLine(paths.logsDir + '/heartbeat.jsonl', {
                event: 'agent_deferred', sessionId: savedId,
                reason: 'transient acquire error, retrying with backoff',
              });
              agentPromise = null; // allow the retry to re-attempt acquisition
              return null;
            }
            if (permanent) {
              appendAuditLine(paths.logsDir + '/heartbeat.jsonl', {
                event: 'agent_resume_permanent', sessionId: savedId,
                error: resumeMessage.slice(0, 160),
              });
            }
            try {
              const handle = await withTimeout(Promise.resolve(ctx.agents.create({ sessionId: savedId, meta: { cwd: paths.dataDir }, ...(agentOptions ? { agentOptions } : {}), setup })), 30_000, 'agents.create (self-heal) timeout');
              agent = unwrap(handle);
              appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'agent_create_ok', sessionId: savedId, selfHealed: true, model: agent.options?.model ?? '(none)' });
            } catch {
              const freshId = `session-${randomUUID()}`;
              const handle = await withTimeout(Promise.resolve(ctx.agents.create({ sessionId: freshId, meta: { cwd: paths.dataDir }, ...(agentOptions ? { agentOptions } : {}), setup })), 30_000, 'agents.create (fresh) timeout');
              agent = unwrap(handle);
              writeBeatState(guard, paths, { sessionId: agent.session?.id ?? freshId });
              appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'agent_create_ok', sessionId: agent.session?.id ?? freshId, selfHealed: true, fresh: true, model: agent.options?.model ?? '(none)' });
            }
          }
        }
      } else {
        const sessionId = `session-${randomUUID()}`;
        appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'agent_create_start', sessionId, model: agentOptions?.model ?? '(none)' });
        const handle = await withTimeout(Promise.resolve(ctx.agents.create({ sessionId, meta: { cwd: paths.dataDir }, ...(agentOptions ? { agentOptions } : {}), setup })), 30_000, 'agents.create timeout (30s)');
        agent = unwrap(handle);
        const realId = agent.session?.id ?? sessionId;
        writeBeatState(guard, paths, { sessionId: realId });
        appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'agent_create_ok', sessionId: realId, model: agent.options?.model ?? '(none)' });
      }
      ctx.logger.info('heartbeat: dedicated session ready (%s)', agent.session?.id ?? '(unknown)');
      return agent;
    } catch (e) {
      appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'agent_acquire_failed', error: String(e).slice(0, 200) });
      ctx.logger.error('heartbeat: agent acquisition failed: %s', String(e).slice(0, 200));
      agentPromise = null; // allow retry next beat
      return null;
    }
  })();
  return agentPromise;
}

export function ctx_getAgent(deps: OrchestratorDeps, sessionId: string): (HostAgent & { send?: unknown }) | null {
  try {
    const agent = deps.ctx.agents.get(sessionId) as HostAgent | undefined;
    return agent ?? null;
  } catch {
    return null;
  }
}

/**
 * A deliver target is reachable only while its session has a LIVE agent in this
 * DSH process. A restart drops every agent except the ones the UI re-opens, so a
 * session that is merely visible in the sidebar has none — and the old code
 * silently fell back to the engine room (audit: `spoke` with no `delivered`,
 * 2026-09-10 19:43 the target had just been bound but never re-opened).
 * Resume it on demand instead, mirroring the home session's acquisition.
 *
 * NOTE: never pass `setup` here. That closure mounts the heartbeat preset and
 * restricts tools to web_search — applying it to the user's own session would
 * strip that session's normal toolset.
 *
 * 2026-09-10 晚（投递会话里冒出 `prompt variable "{{model}}" has no value` 的现场）：
 * resume 时漏了 `agentOptions` → 拉起来的 agent 没有模型路由（审计会留下
 * `deliver_target_resumed model="(none)"`），它每一个回合都在 prompt 组装时抛错；
 * 而宿主会把这个「还活着」的 agent 当成该会话的 agent（`api-session` 的
 * `createOrAdopt` 直接 `return live`），于是报错出现在用户自己的会话里。
 * 修法照抄宿主自己的 `agentOptions()`（dsh-api-session-controller:452-458）：
 * 读 `agentDefaultModel.currentSelection()`。
 *
 * 用完必须 release：我们 resume 出来的 agent 只有裸工厂的装配，没有宿主的
 * composition setup（预设挂载 + 模型选择投影），留在注册表里会被 UI 接管；
 * 投递一结束就 dispose，让宿主在用户下次打开会话时按它自己的流程重建。
 */
/** Re-attach the preset a delivery TARGET session had joined.
 *
 * `acquireTargetAgent` resumes the target with no `setup`, so that agent is
 * BARE: it joins no preset, its tools resolve against the process-global layer
 * and its presentation mode falls back to native. The delivering turn then
 * looks nothing like the session's own turns — measured 2026-10-17: the target
 * session flipped from 1 tool (`run_code`, ptc mode) to 61 (native) for the
 * delivery turn and back again, the model could not call `run_code` at all,
 * and the GUI raised a tool-change notice mid-conversation.
 *
 * The session itself records which preset it joined, so we read that back and
 * mount the same one. Best-effort: an unrecorded preset, a host without the
 * presets service or a refused mount all leave the previous bare behaviour,
 * with the outcome written to the `deliver_target_preset` audit line. */
async function mountTargetPreset(deps: OrchestratorDeps, sessionId: string, agent: HostAgent): Promise<void> {
  const notes: string[] = [];
  try {
    const presetId = selectedPresetId(sessionEvents(agent.session));
    if (presetId === undefined) {
      notes.push('preset=none');
    } else {
      const agentCtx = (agent as { ctx?: { get(name: string): unknown } }).ctx;
      if (agentCtx === undefined || typeof agentCtx.get !== 'function') {
        notes.push('preset=ctx-missing');
      } else {
        const presets = agentCtx.get('agentPresets') as
          | { mount?(ctx: unknown, id?: string): Promise<unknown> }
          | undefined;
        if (typeof presets?.mount !== 'function') {
          notes.push('preset=no-api');
        } else {
          await presets.mount(agentCtx, presetId);
          notes.push(`preset=ok(${presetId})`);
        }
      }
    }
  } catch (e) {
    notes.push(`preset=threw(${String(e).slice(0, 160)})`);
  }
  appendAuditLine(deps.paths.logsDir + '/heartbeat.jsonl', { event: 'deliver_target_preset', sessionId, policy: notes.join(' ') });
}

export async function acquireTargetAgent(
  deps: OrchestratorDeps,
  sessionId: string,
): Promise<{ agent: HostAgent; release: () => void } | null> {
  const live = ctx_getAgent(deps, sessionId);
  if (live) {
    appendAuditLine(deps.paths.logsDir + '/heartbeat.jsonl', { event: 'deliver_target_live', sessionId });
    return { agent: live, release: () => { /* 宿主的 agent，不动 */ } };
  }
  try {
    const handle = await withTimeout(
      Promise.resolve(deps.ctx.agents.resume({
        resumeSessionId: sessionId,
        agentOptions: defaultAgentOptions(deps.ctx),
      })),
      30_000, 'agents.resume (deliver target) timeout (30s)');
    const agent = ((handle as { agent?: HostAgent }).agent ?? (handle as HostAgent));
    appendAuditLine(deps.paths.logsDir + '/heartbeat.jsonl', {
      event: 'deliver_target_resumed', sessionId, model: agent.options?.model ?? '(none)',
    });
    // The resume above is bare by construction; put the session's own preset
    // back before the delivery turn runs, or the model would speak through a
    // surface the session never has.
    await mountTargetPreset(deps, sessionId, agent);
    return {
      agent,
      release: () => {
        try {
          (handle as { dispose?: () => void }).dispose?.();
          appendAuditLine(deps.paths.logsDir + '/heartbeat.jsonl', { event: 'deliver_target_released', sessionId });
        } catch (e) {
          appendAuditLine(deps.paths.logsDir + '/heartbeat.jsonl', {
            event: 'deliver_target_release_failed', sessionId, error: String(e).slice(0, 120),
          });
        }
      },
    };
  } catch (e) {
    appendAuditLine(deps.paths.logsDir + '/heartbeat.jsonl', {
      event: 'deliver_target_resume_failed', sessionId, error: String(e).slice(0, 160),
    });
    return null;
  }
}

// Batch 3 / D6: accessors for the two module-private singletons above. The beat
// loop and startOrchestrator still live in orchestrator.ts (D10 / D11) and must
// read / set / clear them without a second copy of the state.
export function getHomeRotatePending(): string | null { return homeRotatePending; }
export function setHomeRotatePending(reason: string): void { homeRotatePending = reason; }
export function clearHomeRotatePending(): void { homeRotatePending = null; }
export function clearAgentPromise(): void { agentPromise = null; }
