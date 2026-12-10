// dsh-heartbeat plugin entry.
//
// Contract (verified against DSH 0.1.1-rc.2 + dsh-vision-router as the
// third-party reference): the package main exports a cordis plugin -
// { name, inject, Config, apply(ctx, config) }. The bundle-level
// cordis.patch.yml (dsh.bundle.patch) mounts it via
//   - insert: - id: heartbeat, name: dsh-heartbeat
// and the loader resolves `name` to this package's main export.

import z from '@deepseek-ai/schemastery';
import { initWorkspace } from './core/paths.js';
import { createPathGuard } from './core/path-guard.js';
import { appendAuditLine } from './core/audit-log.js';
import { loadPolicy, updateUserPolicy } from './config/load.js';
import { loadUiConfig, saveUiConfig, type UiConfig } from './config/ui-config.js';
import { resolveQuietHours } from './config/quiet-hours.js';
import { deepMerge } from './config/schema.js';
import { setRuntime, getRuntime, getCurrentDeliveryId } from './core/runtime.js';
import { registerAutoBinding } from './core/auto-bind.js';
import { releaseFocusBindings } from './core/bindings.js';
import { startOrchestrator, applyHeartbeatInterval, homeSessionId, detachEngineRoomPersonTools, type OrchestratorDeps } from './core/orchestrator.js';
import type { HostSession } from './core/orchestrator.js';
import { checkDeliverySession, type DeliverySessionVerdict } from './core/session-gate.js';
import { installHeartbeatRpc } from './rpc.js';
import { registerTimeInjection } from './statusbar/time-inject.js';
import { registerStatusbarSection, noteTrack, pinTrack } from './statusbar/track.js';
import { StatusReader } from './statusbar/store.js';
import { renderStatusText } from './statusbar/track.js';
import { installBundledPreset, userPresetRoot, describeInstall } from './core/preset-install.js';
import { registerHeartbeatPreset } from './core/preset-definition.js';
import { buildLedgerTool, buildCorrectionsTool } from './ledger/tool.js';
import { buildSeedReportTool, reportFilePath } from './seeds/report.js';
import { correctionsFilePath, ledgerFilePath } from './ledger/ledger.js';
import { runBookDoneMigrations } from './ledger/archive.js';
import { buildNotepadTool } from './notepad/tool.js';
import { notepadFilePath } from './notepad/store.js';
import { resolveProjectsTtlDays } from './profile/projects.js';
import { createProfileTools } from './profile/person-tool.js';
import { createPersonFallbackGuard } from './profile/fallback-guard.js';
import { buildExcerptTool } from './excerpt/tool.js';
import { excerptFilePath } from './excerpt/excerpt.js';
import { buildProjectsTool, isProjectsCompanionSession } from './profile/projects-tool.js';
import { startBilibiliSource } from './sources/bilibili.js';
// v2.5.0（DSH 0.2.3-alpha.3）：宿主 tools 服务的能力探测。a3 的 register 只收
// 一个参数、多传的第二个参数会被静默忽略（不抛错），所以「options 支不支持」
// 只能靠能力指纹判定，不能靠 try/catch 探测。
import {
  executeToolRegistration,
  registerPersonToolsFallback,
} from './host/tools-compat.js';

export const name = 'heartbeat';

/** N3: the three engine literals a vision-engine setting may carry ('' = unset,
 *  follows data/settings/vision.json → built-in auto). */
const VISION_ENGINE_LITERALS = ['native', 'modlens', 'auto'] as const;
export type VisionEngineChoice = (typeof VISION_ENGINE_LITERALS)[number] | '';

export interface VisionEngineResolution {
  /** The effective setting: one of the three literals, or '' (unset). */
  value: VisionEngineChoice;
  /** Non-empty inputs that are NOT one of the three literals, in the order
   *  they were seen. An invalid value reads as unset — never as "has a value" —
   *  and the caller is expected to audit it so a typo is visible on the
   *  settings page's audit trail instead of silently ignored. */
  invalid: { source: 'config' | 'card'; value: string }[];
}

/**
 * N18: audit the invalid engine values once per distinct source:value pair.
 * The resolver runs on every beat, so a typo must be reported exactly once.
 * 口径 (rework 低3): after ui-config's sanitize the production chain feeds this
 * at most ONE config-side invalid value, so the old single-slot memory
 * (`invalidEngineAudited: string | undefined`) was adequate on that path —
 * this keyed Set is a DEFENSIVE improvement (it also stays correct if a future
 * caller ever feeds card-side values), not a fix for a reproducible production
 * bug. The set is owned by the caller and survives across beats.
 * 只增不减是故意的 (rework 低2): the audit records "this typo exists", not
 * "it exists N times" — the same value fixed and later re-entered is
 * deliberately NOT re-audited; if the settings page ever needs a re-break
 * notification, reset the set on that edge there, not here.
 */
export function auditInvalidVisionEngines(
  invalid: readonly { source: 'config' | 'card'; value: string }[],
  alreadyAudited: Set<string>,
  write: (entry: Record<string, unknown>) => boolean | void,
): void {
  for (const bad of invalid) {
    const key = `${bad.source}:${bad.value}`;
    if (alreadyAudited.has(key)) continue;
    try {
      // 低1 + a3 中3: mark ONLY after the write actually SUCCEEDED. Production
      // writers are appendAuditLine, which NEVER throws — it reports a failed
      // append as `false` — so the success check must cover both shapes: a
      // `false` return (production) and a thrown write (test doubles). Either
      // way the key stays unconsumed and the entry retries on the next beat;
      // otherwise one silent failure would silence the typo for the whole
      // process lifetime.
      const ok = write({ event: 'vision_engine_invalid', source: bad.source, value: bad.value });
      if (ok !== false) alreadyAudited.add(key);
    } catch { /* audit must never break a beat — the key retries next beat */ }
  }
}

/**
 * N3: resolve the two vision-engine inputs (composition-entry config first,
 * then the settings card) in precedence order, resolving EACH before picking.
 * The old one-liner (`config.trim() || ui.trim()`) treated any non-empty value
 * as "has a value": config='bogus' shadowed a deliberate card='modlens', and
 * downstream coercion then silently ran it as auto. Here an invalid value is
 * unset, so the next input in precedence applies.
 */
export function resolveVisionEngineSetting(configured: string, card: string): VisionEngineResolution {
  const invalid: VisionEngineResolution['invalid'] = [];
  const pick = (raw: string, source: 'config' | 'card'): VisionEngineChoice => {
    const v = raw.trim();
    if (!v) return '';
    if ((VISION_ENGINE_LITERALS as readonly string[]).includes(v)) return v as VisionEngineChoice;
    invalid.push({ source, value: v });
    return '';
  };
  return { value: pick(configured, 'config') || pick(card, 'card'), invalid };
}

/**
 * Host services required by the orchestrator (verified present in
 * DSH 0.1.1-rc.2 via hb-probe: agents service + agent/created + followup).
 *
 * `settings` is deliberately NOT declared here (v2.1.0, from issue #6's follow-up):
 * a module-level `inject` entry is a HARD dependency — cordis keeps the plugin
 * at `pending (waiting for service: settings)` for as long as the host does not
 * provide it, and on DSH desktop 0.2.1-rc.3 that pending plugin was enough to
 * take the shell down ("Web RPC failed" in openInitialWindow, then a crash dialog
 * whose three buttons did nothing). The settings form is a convenience, not a
 * prerequisite: rhythm values come from data/settings/ui.json plus the apply-time
 * `config` either way. It is attached lazily through `ctx.inject(['settings'], …)`
 * below, so the heartbeat starts on `agents` alone and picks the form up whenever
 * the service appears.
 */
export const inject = ['agents'];

export const Config = z.object({
  /** Override the runtime data dir (workspace guard boundary). Empty = default (<packageRoot>/data). */
  dataDir: z.string().default(''),
  /** UI-editable: heartbeat interval in minutes. 0 = use policy file / factory. */
  intervalMin: z.number().default(0),
  /** UI-editable: daily expression cap. 0 = use policy file / factory. */
  maxDailySend: z.number().default(0),
  /**
   * Agent preset the heartbeat agent joins (`<dshHome>/.agent-presets/<id>/`).
   * Without a preset the agent is a BARE agent: tools/prompt sections resolve
   * against the empty global layer, so it cannot even see `web_search`.
   */
  agentPreset: z.string().default('heartbeat'),
  /**
   * Install the bundled preset (see `agentPreset`) into the roster's user root
   * on first run, so setup needs no manual file copy. An existing preset is
   * never overwritten; set false to manage the preset entirely by hand.
   */
  installPreset: z.boolean().default(true),
  /** Self-built time injection interval (D20, §17.6). 0 disables injection.
   *  Left OPTIONAL on purpose (2026-10-17): a schema default here is
   *  indistinguishable from an explicit choice, and `applySettingsOverrides`
   *  applies this value over ui.json — so a default would silently undo the
   *  card on every reload. Unset falls back at the refs below. */
  timeInjectMin: z.number(),
  /** IANA timezone for the injected clock; empty = process zone. */
  timeZone: z.string().default(''),
  /** Statusbar master switch (D19). Off = no section/pre-step status; time injection unaffected. */
  statusbar: z.boolean(),
  /** v1.6.3 闲着模式：素材池为空时用画像话题兜底主动搭话（默认关）。 */
  idleMode: z.boolean(),
  /** v1.7.0 节省 token 模式：用户离开（闲置 ≥30 分钟）或锁屏时整跳暂停（默认关）。 */
  tokenSaver: z.boolean(),
  /** v1.8.0 账本工具：向所有日常会话 agent 注册共享账本工具（默认开）。 */
  ledgerTool: z.boolean().default(true),
  /** v1.9.0 素材报账工具：投递后由陪伴 agent 主动报账（默认开）。 */
  seedReportTool: z.boolean().default(true),
  /** v2.0.0 心事匣工具：留给下一跳的一句便签（默认开）。 */
  notepadTool: z.boolean().default(true),
  /** v2.0.0 摘抄本工具：留句子和小事的地方（默认开）。 */
  excerptTool: z.boolean().default(true),
  /** v2.5.0 项目状态工具：陪伴会话的 list/close/wake（默认开）。 */
  projectsTool: z.boolean().default(true),
  /** v1.8.0 引擎室追加工具：逗号分隔的全局工具名，存在才加入白名单（bili 压缩工具自动探测，无需手填）。 */
  extraTools: z.string().default(''),
  /**
   * 视觉识别引擎（v2.2.1-native.1）：`auto` / `native` / `modlens`。
   * 留空 = 跟随 `data/settings/vision.json` 的 engine，再回落到内置默认 auto。
   * 这里给一个正式设置项，是为了让"默认走哪条路"可以不改代码就调——
   * 例如想保守地维持 v2.2.1 行为（只用 ModLens）就填 `modlens`。
   */
  visionEngine: z.string().default(''),
});

export interface HeartbeatConfig {
  dataDir?: string | null;
  intervalMin?: number;
  maxDailySend?: number;
  agentPreset?: string;
  installPreset?: boolean;
  timeInjectMin?: number;
  timeZone?: string;
  statusbar?: boolean;
  idleMode?: boolean;
  tokenSaver?: boolean;
  ledgerTool?: boolean;
  seedReportTool?: boolean;
  notepadTool?: boolean;
  excerptTool?: boolean;
  projectsTool?: boolean;
  extraTools?: string;
  /** v2.2.1-native.1: vision engine ('' = vision.json → built-in auto). */
  visionEngine?: string;
}

export function apply(ctx: OrchestratorDeps['ctx'] & {
  get(name: string): unknown;
  /** Cordis lazy service declaration: callback runs once the named services mount. */
  inject(services: string[], callback: (scoped: unknown) => void): void;
  /** Cordis event subscription (pre-step waterfall etc.); returns a disposer. */
  on(event: string, listener: (payload: never, next: () => Promise<unknown>) => Promise<unknown>, opts?: { prepend?: boolean }): unknown;
}, config: HeartbeatConfig = {}): void {
  const paths = initWorkspace(config.dataDir ? { dataDir: config.dataDir } : {});
  const guard = createPathGuard(paths.dataDir);

  // 2.3.0 P0-2: one-time move of legacy inline done rows into the archives.
  // Marker-guarded (data/settings/state.json), so restarts and CLI-only beats
  // cannot replay it; a failure audits and leaves the books untouched.
  try {
    runBookDoneMigrations(guard, paths.dataDir, paths.settingsDir, (entry) => {
      try {
        appendAuditLine(guard.assert(paths.logsDir + '/heartbeat.jsonl'), entry);
      } catch { /* audit must never break startup */ }
    });
  } catch (e) {
    try {
      appendAuditLine(guard.assert(paths.logsDir + '/heartbeat.jsonl'), {
        event: 'book_done_migration_failed',
        error: String(e).slice(0, 160),
      });
    } catch { /* same rule */ }
  }

  let policy = loadPolicy(guard, paths.configDir, paths.settingsDir);

  // Card-edited rhythm values (v1.7.0, data/settings/ui.json): the settings
  // card writes these over RPC. Precedence: policy layers < ui.json < the
  // composition-entry config below.
  const ui = loadUiConfig(guard, paths.settingsDir);
  if (ui.intervalMin && ui.intervalMin >= 1) {
    policy = { ...policy, heartbeat: { ...policy.heartbeat, intervalMin: ui.intervalMin } };
  }
  if (ui.maxDailySend && ui.maxDailySend >= 1) {
    policy = { ...policy, gate: { ...policy.gate, maxDailySend: ui.maxDailySend } };
  }

  // Composition-entry overrides (the patch row's config block).
  if (config.intervalMin && config.intervalMin >= 1) {
    policy = { ...policy, heartbeat: { ...policy.heartbeat, intervalMin: config.intervalMin } };
  }
  if (config.maxDailySend && config.maxDailySend >= 1) {
    policy = { ...policy, gate: { ...policy.gate, maxDailySend: config.maxDailySend } };
  }

  const deps: OrchestratorDeps = {
    ctx, paths, guard, policy,
    agentPreset: config.agentPreset || 'heartbeat',
    extraTools: (config.extraTools ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    presetRegistration: () => presetRegistration ?? Promise.resolve(),
  };

  // ── v2.4.0 引擎室 person 工具：老宿主回退注册（DEV-PLAN §二.1）─────────
  // 常规路径在 orchestrator.ts attachPersonTools：person_write / person_read
  // 挂在引擎室 agent 自身作用域（注册位置即边界，别的会话收不到）。这里只接
  // 回退：宿主不支持作用域注册（无 ToolRuntime / register 抛错 / 无 disposer）
  // 时改走全局注册 + `when` 判「当前会话是不是 home session」，并落一条
  // person_tool_when_unsupported 审计；连 when 都不认识的最老宿主再退到
  // execute-time gate（工具内部判 session，见 person-tool.ts isHomeSession）。
  // buildEngineRoomAllowList 不改：作用域注册自带 restrict 豁免。
  // R3 (rework attempt 2)：幂等守卫。老宿主上 attachPersonTools 每次
  // 创建/复用引擎室都会失败并走到这里，没有守卫就是轮换 N 次、全局层叠 N 份
  // person_write/person_read（2026-10-17 62 工具泄漏同类问题）。守卫逻辑
  // （同步置位 + already 审计）抽到 profile/fallback-guard.ts，行为由
  // tests/person-fallback.test.ts 守着；同步置位的纪律不变——inject 回调是
  // 异步挂的，靠它置位会漏掉连续两次 fallback。生命周期 dispose 复位
  // （personFallback.reset()），重载后可重新注册（与 preset dispose 同一纪律）。
  const performPersonFallbackRegister = (why: string): void => {
    ctx.inject(['tools'], (scoped: unknown) => {
      const audit = (entry: Record<string, unknown>): void => {
        try {
          appendAuditLine(guard.assert(paths.logsDir + '/heartbeat.jsonl'), entry);
        } catch { /* audit must never break startup */ }
      };
      try {
        const tools = (scoped as {
          tools?: { register(definition: unknown, options?: { when?: (context: unknown) => boolean }): () => void };
        }).tools;
        if (!tools || typeof tools.register !== 'function') throw new Error('ToolRuntime.register unavailable on this host');
        const homeOnly = (context: unknown): boolean =>
          (context as { agent?: { session?: { id?: string } } }).agent?.session?.id === homeSessionId(guard, paths);
        const gate = {
          isHomeSession: (session: { id?: string }): boolean => homeOnly({ agent: { session } }),
          onBlocked: (sessionId: string | null): void => {
            try {
              appendAuditLine(guard.assert(paths.logsDir + '/heartbeat.jsonl'), { event: 'person_blocked', sessionId });
            } catch { /* audit must never break the tool */ }
          },
        };
        const defs = createProfileTools({ guard, dataDir: paths.dataDir, policy, getNow: () => Date.now(), ...gate });
        // v2.5.0 a3 兼容：注册循环与 mode 判定搬进 tools-compat 的
        // registerPersonToolsFallback（同一段代码，行为逐字不变，只是变得
        // 可测——a3 上 auditor 里 mode 的真值必须能被断言，不能只看源码文本）。
        registerPersonToolsFallback(tools, defs, homeOnly, why, audit);
      } catch (e) {
        audit({ event: 'person_tool_register_failed', error: String(e).slice(0, 160) });
      }
    });
  };
  // R3 守卫本体（fallback-guard.ts）：第一次 → 同步置位 + 一次注册动作；
  // 重复 → 只落 person_tool_fallback_already（带 reason）。审计落盘失败
  // 不得破坏启动（工厂内 try/catch，guard.assert 抛错也吞掉——原语义）。
  const personFallback = createPersonFallbackGuard({
    audit: (entry: Record<string, unknown>): void => {
      appendAuditLine(guard.assert(paths.logsDir + '/heartbeat.jsonl'), entry);
    },
    performRegister: performPersonFallbackRegister,
  });
  deps.personToolsFallback = (why: string): void => { personFallback.register(why); };
  setRuntime({
    paths,
    guard,
    policy,
    flags: {
      statusbarEnabled: () => statusbarEnabledRef,
      timeInjectMin: () => timeInjectMinRef,
      idleMode: () => idleModeRef,
      tokenSaver: () => tokenSaverRef,
      // v2.2.1-native.1: card / composition engine choice ('' = vision.json).
      // Lazy on purpose: the refs below are declared after this call.
      visionEngine: () => effectiveVisionEngine(),
      // 2.3.0 experimental (default off): silent report concludes the turn.
      // Same lazy pattern as the refs above.
      concludeSilentTurn: () => concludeSilentTurnRef,
    },
  });

  // Runtime preset registration (issue #2). The `agentPresets` inject below
  // assigns it; the acquire path awaits it before mounting the preset.
  let presetRegistration: Promise<void> | undefined;
  /** HB-17: registry undo hook + whether dispose already ran (a reload must
   *  not leave the preset behind, and an in-flight registration must still be
   *  undone if dispose wins the race). */
  let presetDisposer: (() => Promise<void>) | undefined;
  let presetDisposed = false;

  // ── Preset: runtime registration + filesystem install (C13 / issue #2) ───
  // The preset is what lets the heartbeat agent see `web_search` at all, so
  // the plugin owns it in both senses:
  //
  //  1. RUNTIME REGISTRATION (0.1.7+). The registry takes a definition
  //     straight from the declaring plugin (`AgentPresetRegistry.register`),
  //     so nothing in the composition has to name
  //     `@deepseek-ai/dsh-agent-preset`. That matters: a profile cannot always
  //     resolve it, and its peer closure contains Cordis's own loader — a
  //     profile that ships those by hand double-instances the machinery, and
  //     then every session refuses to resume ("prompt section
  //     deployment:persona-prefix is already registered"), while one that
  //     cannot resolve the package fails the WHOLE plugin tree at load
  //     (reported 2026-10-10, both with reproductions). A host whose registry
  //     has no `register` degrades to an audit line, never a throw.
  //  2. FILESYSTEM INSTALL, kept for hosts that still scan the roster's user
  //     root (`agentPresets.roots`, trust === "user"): first run writes the
  //     bundled template under the roster's OWN root instead of a guessed
  //     `~/.dsh`, so `$DSH_HOME`/a configured home are honoured; an existing
  //     preset is never overwritten.
  //
  // `installPreset: false` means "the operator manages the preset by hand", so
  // it switches BOTH off. Audit lines: `preset_register`, `preset_install`.
  ctx.inject(['agentPresets'], (presetCtx: unknown) => {
    const service = (presetCtx as {
      agentPresets?: { roots?: Array<{ path?: string; trust?: string }> };
    }).agentPresets;
    const presetId = config.agentPreset || 'heartbeat';
    const installEnabled = config.installPreset !== false;
    const audit = (entry: Record<string, unknown>): void => {
      try {
        appendAuditLine(guard.assert(paths.logsDir + '/heartbeat.jsonl'), entry);
      } catch (e) {
        ctx.logger.warn('heartbeat: preset audit failed (%s)', String(e).slice(0, 120));
      }
    };

    presetRegistration = registerHeartbeatPreset(service, presetId, installEnabled).then((result) => {
      audit({ event: 'preset_register', ...result });
      if (typeof result.disposer === 'function') {
        if (presetDisposed) {
          // dispose already ran while registration was in flight: undo now.
          void Promise.resolve(result.disposer()).catch((e) => {
            ctx.logger.warn('heartbeat: preset dispose failed (%s)', String(e).slice(0, 120));
          });
        } else {
          presetDisposer = result.disposer;
        }
      }
      if (result.action === 'error') {
        ctx.logger.warn('heartbeat: preset register failed (%s) — the engine room runs without it', result.detail ?? '');
      } else if (result.action === 'registered') {
        ctx.logger.info('heartbeat: preset %s registered at runtime', result.id);
      } else if (result.action === 'already-registered') {
        // HB-31: the previous instance still owns the id (same definition).
        ctx.logger.info('heartbeat: preset %s already registered — reusing it', result.id);
      } else {
        ctx.logger.info('heartbeat: preset registration skipped (%s)', result.action);
      }
    });

    const root = userPresetRoot(service?.roots);
    const result = installBundledPreset({
      moduleUrl: import.meta.url,
      id: presetId,
      ...(root === undefined ? { rosterKnown: service !== undefined } : { root }),
      enabled: installEnabled,
    });
    audit({ event: 'preset_install', ...result });
    const line = describeInstall(result);
    if (result.action === 'error' || result.action === 'skipped-no-root') {
      ctx.logger.warn('heartbeat: %s', line);
    } else {
      ctx.logger.info('heartbeat: %s', line);
    }
  });

  // M6: settings section (namespace 'heartbeat') - the web card edits this
  // namespace; resolved values apply live (interval reschedules the timer).
  let sectionSource: (() => HeartbeatConfig) | null = null;
  let timeInjectMinRef = ui.timeInjectMin ?? (config.timeInjectMin ?? 25);
  // Factory default is OFF (v1.9.3); `=== true` so an UNSET config no longer
  // reads as "not false = on" now that the schema leaves it optional.
  let statusbarEnabledRef = ui.statusbar ?? (config.statusbar === true);
  let idleModeRef = ui.idleMode ?? (config.idleMode === true);
  let tokenSaverRef = ui.tokenSaver ?? (config.tokenSaver === true);
  // v2.2.1-native.1: vision engine has TWO inputs and one effective value.
  //   · the card's setting (ui.json) is what the user edits — the normal path;
  //   · the composition/plugin config can pin it for a deployment, and wins
  //     over the card exactly like the rhythm fields above do;
  //   · '' follows data/settings/vision.json, then the built-in default (auto).
  // Invalid values are neutralised in resolveVisionEnginePrecedence, so a typo
  // can never crash a beat or override a deliberate vision.json.
  let visionEngineConfigRef = config.visionEngine ?? '';
  let visionEngineUiRef = ui.visionEngine ?? '';
  // N3/N18: ONE dedup memory per distinct source:value, alive across beats —
  // a typo is audited exactly once (see auditInvalidVisionEngines).
  const invalidEnginesAudited = new Set<string>();
  // 2.3.0 experimental: silent report concludes the turn. Card-only, default
  // OFF; ui.json sanitize already maps unset/invalid to false.
  let concludeSilentTurnRef = ui.concludeSilentTurn === true;
  const effectiveVisionEngine = (): VisionEngineChoice => {
    const resolved = resolveVisionEngineSetting(visionEngineConfigRef, visionEngineUiRef);
    auditInvalidVisionEngines(resolved.invalid, invalidEnginesAudited, (entry) =>
      // a3 中3: forward the success verdict — `false` means the line did NOT
      // land and the typo must stay unconsumed for the next beat's retry.
      appendAuditLine(guard.assert(paths.logsDir + '/heartbeat.jsonl'), entry));
    return resolved.value;
  };

  // H-48: ONE setter table for the live-settable fields. The settings section
  // and the RPC uiSet path used to carry a copy each of the same six ifs, so a
  // new field had to be added twice — and the two copies had already drifted
  // (timeInjectMin's lower bound, tokenSaver's absence from the section path).
  const applyLiveSettings = (v: {
    intervalMin?: number;
    maxDailySend?: number;
    timeInjectMin?: number;
    statusbar?: boolean;
    idleMode?: boolean;
    tokenSaver?: boolean;
  }): void => {
    if (v.intervalMin && v.intervalMin >= 1) applyHeartbeatInterval(deps, v.intervalMin);
    if (v.maxDailySend && v.maxDailySend >= 1) getRuntime().policy.gate.maxDailySend = v.maxDailySend;
    if (typeof v.timeInjectMin === 'number' && v.timeInjectMin >= 0) timeInjectMinRef = v.timeInjectMin;
    if (typeof v.statusbar === 'boolean') statusbarEnabledRef = v.statusbar;
    if (typeof v.idleMode === 'boolean') {
      idleModeRef = v.idleMode;
      getRuntime().policy.heartbeat.idleMode = v.idleMode;
    }
    if (typeof v.tokenSaver === 'boolean') tokenSaverRef = v.tokenSaver;
  };

  const applySettingsOverrides = (): void => {
    try {
      const v = sectionSource?.();
      if (!v) return;
      applyLiveSettings(v);
      visionEngineConfigRef = typeof v.visionEngine === 'string' ? v.visionEngine : '';
      ctx.logger.info('heartbeat: settings overrides live (interval %s, cap %s, timeInject %s)', v.intervalMin ?? '-', v.maxDailySend ?? '-', v.timeInjectMin ?? '-');
    } catch (e) {
      ctx.logger.warn('heartbeat: settings override failed (%s)', String(e).slice(0, 120));
    }
  };
  // M6: settings form (namespace 'heartbeat'). Attached lazily through
  // `ctx.inject` because the service is no longer in the module-level `inject`
  // (see above): the callback runs once `settings` exists and its effects are
  // disposed if the service ever goes away, while the heartbeat itself keeps
  // running on `agents` alone.
  //
  // DSH 0.1.7 and later expose `SettingsForms`: plugin config forms render from
  // the Config schema on the Plugins page, and an edit RELOADS this plugin (timers
  // dispose via ctx.effect, so reloads are safe) — nothing to register here, the
  // apply-time `config` is already the live source. The 0.1.5 `installSection`
  // generation and the 0.1.1/0.1.2 free-function fallback are gone: they were
  // reachable only on hosts the package no longer supports (README: DSH 0.2.1+),
  // and they were the only reason `@deepseek-ai/dsh-settings` was a dependency.
  ctx.inject(['settings'], (settingsCtx: unknown) => {
    try {
      const settingsService = (settingsCtx as { get(name: string): unknown }).get('settings') as
        | { describe?(options?: unknown): unknown }
        | undefined;
      if (settingsService && typeof settingsService.describe === 'function') {
        sectionSource = () => config;
        applySettingsOverrides();
        ctx.logger.info('heartbeat: config served by the profile settings form (edits reload the plugin)');
        return;
      }
      ctx.logger.warn('heartbeat: settings service present but not a SettingsForms instance; policy file values only');
    } catch (e) {
      ctx.logger.warn('heartbeat: settings form unavailable (%s)', String(e).slice(0, 120));
    }
  });

  appendAuditLine(
    guard.assert(paths.logsDir + '/heartbeat.jsonl'),
    { event: 'plugin_init', dataDir: paths.dataDir },
  );

  // issue #2: a package-local data dir is moved out of the package on first
  // sight. The audit line is the only durable trace; a failed move keeps
  // serving the legacy tree (and never deletes it).
  if (paths.relocation) {
    const auditFile = guard.assert(paths.logsDir + '/heartbeat.jsonl');
    if (paths.relocation.action === 'relocated') {
      appendAuditLine(auditFile, {
        event: 'data_dir_relocated',
        from: paths.relocation.srcDir,
        to: paths.relocation.dstDir,
        files: paths.relocation.files,
        bytes: paths.relocation.bytes,
        warnings: paths.relocation.warnings,
        leftovers: paths.relocation.leftovers,
      });
      ctx.logger.info(
        'heartbeat: data dir moved out of the package (%s files, %s bytes)',
        paths.relocation.files,
        paths.relocation.bytes,
      );
    } else if (paths.relocation.action === 'failed') {
      appendAuditLine(auditFile, {
        event: 'data_dir_relocate_failed',
        stage: paths.relocation.stage,
        problems: paths.relocation.problems,
      });
      ctx.logger.warn(
        'heartbeat: data dir relocation failed (%s); continuing in the package dir',
        paths.relocation.stage,
      );
    }
  }

  // ── M6 拓展：正式 RPC 通道（决策 1 = B 方案，探针已验证）──────────
  // connection 晚挂载 → ctx.inject(['connection'], ...) 声明式等待；
  // 端点分发见 src/rpc.ts（bindings/seeds/status/profile/ledger/config）。
  // ui.get/uiSet：节律配置的活视图与"落盘+即时生效"（v1.7.0，data/settings/ui.json）。
  // psyEnabled 例外：它是 policy 字段，写 data/settings/policy.json 用户层。
  const uiGet = () => ({
    intervalMin: getRuntime().policy.heartbeat.intervalMin,
    maxDailySend: getRuntime().policy.gate.maxDailySend,
    timeInjectMin: timeInjectMinRef,
    statusbar: statusbarEnabledRef,
    idleMode: idleModeRef,
    tokenSaver: tokenSaverRef,
    // card-stored choice ('' = follow vision.json); the effective engine also
    // honours a composition-level config pin (see effectiveVisionEngine).
    visionEngine: visionEngineUiRef,
    concludeSilentTurn: concludeSilentTurnRef,
    psyEnabled: getRuntime().policy.profile.psyEnabled,
    // 项目活跃 TTL（批次5，DESIGN §9-B3）：policy 用户层字段，每次现读，
    // 所以这里直接给 resolver 的现值而不是内存 ref。
    projectsTtlDays: resolveProjectsTtlDays(guard, paths.dataDir),
    quietStart: getRuntime().policy.gate.quietHours.start,
    quietEnd: getRuntime().policy.gate.quietHours.end,
    // v2.5: focus-following observation lives in the user policy layer, so the
    // card reads it off the live policy rather than ui.json.
    autoObserve: getRuntime().policy.bindings?.autoObserve === true,
  });
  const uiSet = (patch: UiConfig & { psyEnabled?: boolean; quietStart?: string; quietEnd?: string; projectsTtlDays?: number ; autoObserve?: boolean}): void => {
    // 项目活跃 TTL（批次5，DESIGN §9-B3）：与 psyEnabled 同理走 policy 用户层。
    // 非整数或不在 [1,60] 直接 throw —— rpc 'config.set' 的 catch 会转成
    // bad-request。TTL 每次计算现读，落盘即生效，无需内存 ref。
    if (patch.projectsTtlDays !== undefined) {
      const ttl = patch.projectsTtlDays;
      if (typeof ttl !== 'number' || !Number.isInteger(ttl) || ttl < 1 || ttl > 60) {
        throw new Error('projectsTtlDays must be an integer within [1, 60]');
      }
      updateUserPolicy(guard, paths.settingsDir, { profile: { projectsTtlDays: ttl } });
    }
    if (typeof patch.psyEnabled === 'boolean') {
      updateUserPolicy(guard, paths.settingsDir, { profile: { psyEnabled: patch.psyEnabled } });
      getRuntime().policy.profile.psyEnabled = patch.psyEnabled;
    }
    // 自动跟随观察（v2.5）：policy 用户层字段，与 psyEnabled 同理不写 ui.json。
    // 自动绑定钩子每次 pre-step 重读 policy，所以改内存对象即下一次用户轮生效。
    if (typeof patch.autoObserve === 'boolean') {
      updateUserPolicy(guard, paths.settingsDir, { bindings: { autoObserve: patch.autoObserve } });
      const live = getRuntime().policy;
      live.bindings = { ...(live.bindings ?? {}), autoObserve: patch.autoObserve };
      // Turning the switch OFF must also drop the row the mechanism added:
      // leaving it behind keeps observing the last session behind a switch the
      // user just turned off (and the row looks manual, so nothing explains it).
      if (!patch.autoObserve) {
        try {
          const released = releaseFocusBindings(guard, paths.settingsDir);
          if (released.length) {
            appendAuditLine(guard.assert(paths.logsDir + '/heartbeat.jsonl'), {
              event: 'binding_auto_release',
              reason: 'switch-off',
              released: released.slice(0, 5),
            });
          }
        } catch (e) {
          ctx.logger.warn('heartbeat: auto release skipped (%s)', String(e).slice(0, 120));
        }
      }
    }
    // 静默时段（v2.2）：policy 用户层字段，与 psyEnabled 同理不写 ui.json。
    // runtime policy 是活引用（evaluateGate 每跳读它），改内存对象即下一跳生效。
    if (patch.quietStart !== undefined || patch.quietEnd !== undefined) {
      const next = resolveQuietHours(patch.quietStart, patch.quietEnd, getRuntime().policy.gate.quietHours);
      if (!next) throw new Error('quiet hours must be HH:MM (00:00-23:59)');
      updateUserPolicy(guard, paths.settingsDir, { gate: { quietHours: next } });
      const q = getRuntime().policy.gate.quietHours;
      q.start = next.start;
      q.end = next.end;
    }
    const merged = saveUiConfig(guard, paths.settingsDir, patch);
    visionEngineUiRef = merged.visionEngine ?? '';
    // Saved-now-effective: a fresh snapshot from config.set already carries
    // this value, and the next beat reads the same ref.
    concludeSilentTurnRef = merged.concludeSilentTurn === true;
    applyLiveSettings(merged);
  };
  installHeartbeatRpc(ctx, { paths, guard, policy, ui: { get: uiGet, set: uiSet } });

  // 2.3.0 P0-3/P0-5: one delivery-session verdict shared by the notepad tool
  // and both statusbar transports (session-gate + bindings.deliver).
  const deliverySessionVerdict = (session: HostSession): DeliverySessionVerdict =>
    checkDeliverySession({ sessionId: session.id, session, guard, settingsDir: paths.settingsDir });

  // H-49: the ledger (v1.8.0) and seed_report (v1.9.0) registrations were two
  // copies of one block — same audit closure, same try/catch, same degradation
  // to an audit line on a host without a registerable ToolRuntime. One factory
  // now covers both; the audit event names are unchanged. `when` (2.3.0) is the
  // host's ToolRegistrationOptions condition — a failing predicate hides the
  // tool's declaration entirely.
  const registerGlobalTool = (
    name: string,
    build: () => unknown,
    when?: (context: unknown) => boolean,
  ): void => {
    ctx.inject(['tools'], (scoped: unknown) => {
      const audit = (entry: Record<string, unknown>): void => {
        try {
          appendAuditLine(guard.assert(paths.logsDir + '/heartbeat.jsonl'), entry);
        } catch { /* audit must never break startup */ }
      };
      try {
        const tools = (scoped as {
          tools?: { register(definition: unknown, options?: { when?: (context: unknown) => boolean }): () => void };
        }).tools;
        // v2.5.0 a3：判据改成能力指纹（有 schemas = rc5 = 吃 options）。
        // 老写法靠「多传参数会不会抛错」探测，a3 上第二个参数被静默忽略、
        // 不抛错 → `when` 无声消失。分支与审计顺序搬进 tools-compat 的
        // executeToolRegistration（同一段代码，只是变得可测）；外层 catch
        // 仍在这里落 `${name}_tool_register_failed`。
        executeToolRegistration(tools, { name, build, when }, audit);
      } catch (e) {
        audit({ event: `${name}_tool_register_failed`, error: String(e).slice(0, 160) });
      }
    });
  };

  // ── Ledger as a model tool (v1.8.0) ─────────────────────────────────────
  // Registers a shared `ledger` tool in the GLOBAL tool layer so every chat
  // agent can record/complete todos without being commanded to. The engine
  // room never sees it (its preset allow-list masks global tools). Definition
  // is a plain object (no dsh-tools import); a host without a registerable
  // ToolRuntime degrades to an audit line only.
  if (config.ledgerTool !== false) {
    // N16①: the chat tools are the MAIN markDone path — a completion the
    // archive dedupes away (retry window) must still leave an audit line.
    const auditBookLine = (entry: Record<string, unknown>): void => {
      try {
        appendAuditLine(guard.assert(paths.logsDir + '/heartbeat.jsonl'), entry);
      } catch { /* audit must never break the tool call */ }
    };
    registerGlobalTool('ledger', () => buildLedgerTool(guard, ledgerFilePath(paths.dataDir), auditBookLine));
    // 错题本 as a model tool (v2.3.0) — same registration pattern and the SAME
    // switch: a user who turns the ledger tool off expects no model-visible
    // books, and this book is one of them. No new schema field.
    registerGlobalTool('corrections', () => buildCorrectionsTool(guard, correctionsFilePath(paths.dataDir), auditBookLine));
  }

  // ── Seed report tool (v1.9.0): the persona files ONE report per delivery ─
  // spoken / seed_ids / profile_ids / reason — the unified bookkeeping channel
  // that replaced containment-match attribution. Same global-layer pattern as
  // the ledger tool; the engine room never sees it.
  if (config.seedReportTool !== false) {
    // The audit sink is passed in (rather than the file path) to match the other
    // tools and to keep report.ts free of I/O beyond its own ring.
    const auditReportLine = (entry: Record<string, unknown>): void => {
      try {
        appendAuditLine(guard.assert(paths.logsDir + '/heartbeat.jsonl'), entry);
      } catch {
        // same rule as in the tool: an audit write must never fail the beat
      }
    };
    registerGlobalTool('seed_report', () =>
      buildSeedReportTool(
        guard,
        reportFilePath(paths.dataDir),
        () => concludeSilentTurnRef,
        auditReportLine,
        () => getCurrentDeliveryId(),
        // P1-1 (2.3.0, 账本 #d891e0): the lock is unconditional inside the
        // tool — a self-invented or repeated delivery id is always rejected;
        // this wiring only supplies the live-id getter and the audit sink.
        { onRejected: auditReportLine },
      ));
  }

  // ── 心事匣 (v2.0.0): one note she leaves for the next beat ──────────────
  // 2.3.0 P0-3: registered CONDITIONALLY — the host's `when` hides the tool's
  // declaration outside delivery sessions (AGENTS.md §2.1's "deliver: true
  // receives 4 tools"). The engine room never sees it either way (preset
  // restrict stays). A host without `when` falls back to the execute-time
  // check inside the tool. The note reaches the next beat through the delivery
  // package (material.ts notepadLines), which the engine room builds but never
  // authors. Storage is encrypted (it is more private than the ledger).
  if (config.notepadTool !== false) {
    const notepadAuditFile = paths.logsDir + '/heartbeat.jsonl';
    const notepadAllowed = (session: { id?: string } | undefined): boolean => {
      if (!session?.id) return false;
      return deliverySessionVerdict(session as HostSession).allowed;
    };
    registerGlobalTool(
      'notepad',
      () => buildNotepadTool(guard, notepadFilePath(paths.dataDir), {
        isDeliverySession: (session) => notepadAllowed(session),
        onBlocked: (sessionId) => {
          try {
            appendAuditLine(guard.assert(notepadAuditFile), { event: 'notepad_blocked', sessionId });
          } catch { /* audit must never break the tool */ }
        },
      }),
      (context) => notepadAllowed((context as { agent?: { session?: { id?: string } } }).agent?.session),
    );
  }

  // ── 摘抄本 (v2.0.0): a line worth keeping, kept in plain text ───────────
  // Same global-layer pattern. Unlike the notepad this one is plaintext on
  // purpose: the settings card opens the file for the user, and a notebook
  // nobody can read is not a notebook. The ledger is the other plaintext file.
  if (config.excerptTool !== false) {
    registerGlobalTool('excerpt', () => buildExcerptTool(guard, excerptFilePath(paths.dataDir)));
  }

  // ── 项目状态 (v2.5.0 批次5 s1): list/close/wake for the COMPANION session ─
  // DESIGN-NEXT §8 (批次5 第 211 行) / §9-B7 (第 285 行)：结案入口之一是陪伴
  // 会话的工具（panel/rpc 在 s2/s3），引擎室不做结案——它的 preset allow-list
  // 是白名单制（buildEngineRoomAllowList，agent-runtime.ts:152），全局新工具
  // 默认不在名单里；即便 extraTools 硬塞 projects 进来，门禁也会按
  // homeSessionId 一律拒绝（isProjectsCompanionSession 的硬约束）。
  // 每次改变写 CLOSE/WAKE/TOUCH（journal 权威 + 加密投影）。
  // 2.3.0 P0-3 同款双层门禁：`when` 判「bindings 目标会话且非子代理」，
  // 老宿主没有 ToolRegistrationOptions 时退化为执行期检查（deps.isCompanionSession）。
  if (config.projectsTool !== false) {
    const projectsAllowed = (session: { id?: string } | undefined): boolean =>
      isProjectsCompanionSession(guard, paths, session);
    registerGlobalTool(
      'projects',
      () => buildProjectsTool({
        guard,
        dataDir: paths.dataDir,
        policy,
        getNow: () => Date.now(),
        isCompanionSession: (session) => projectsAllowed(session),
        onBlocked: (sessionId) => {
          try {
            appendAuditLine(guard.assert(paths.logsDir + '/heartbeat.jsonl'), { event: 'projects_tool_blocked', sessionId });
          } catch { /* audit must never break the tool */ }
        },
      }),
      (context) => projectsAllowed((context as { agent?: { session?: { id?: string } } }).agent?.session),
    );
  }

  // §7 main loop: dedicated session/agent + timer (first beat after 15s).
  startOrchestrator(deps);

  // ── Bilibili watch-history source (v2.2, ledger #f575a6) ────────────────
  // A passive 闲逛素材 feed on its OWN 2h timer — deliberately outside the
  // beat phases (the orchestrator must not gain a network dependency): the
  // source throttles itself from a persisted timestamp, fails silent (at most
  // one debug line) and never touches the heartbeat main flow. The disposer
  // clears the timer so a plugin reload cannot leak it.
  ctx.effect(() => {
    const audit = (entry: Record<string, unknown>): void => {
      try {
        appendAuditLine(guard.assert(paths.logsDir + '/heartbeat.jsonl'), entry);
      } catch { /* audit must never break the source */ }
    };
    const debug = (msg: string): void => {
      try {
        (ctx.logger as { debug?: (msg: string, ...a: unknown[]) => void }).debug?.('heartbeat: %s', msg);
      } catch { /* debug sink is best-effort */ }
    };
    return startBilibiliSource({ guard, paths, policy: getRuntime().policy, audit, debug });
  }, 'heartbeat: bilibili source');

  // ── M7b: self-built time injection (D20, §17.6) ────────────────────────
  // Gate: step===1 AND user-initiated AND ≥ timeInjectMin since the last
  // injection for that session. Official dsh-time-context is disabled via the
  // user patch (B9 superseded by D20 — single owner). The interval is
  // live-settable: `timeInjectMinRef` is re-read on every gate check.
  // ── M7c: statusbar two tracks (D19, §17.4–17.5) ─────────────────────────
  // Track A (in-history models) rides a dynamic system-prompt section; Track B
  // rides the same pre-step message as the time injection (§17.5 combined).
  const statusReader = new StatusReader();
  registerStatusbarSection(ctx, guard, paths, {
    enabled: () => statusbarEnabledRef,
    reader: statusReader,
    isDeliverSession: deliverySessionVerdict,
  });
  ctx.effect(() => {
    registerTimeInjection(ctx, guard, paths.dataDir, {
      getTimeInjectMin: () => timeInjectMinRef,
      timeZone: config.timeZone || undefined,
      paths,
      logger: ctx.logger,
      onError: (e) => ctx.logger.warn('heartbeat: time injection skipped (%s)', String(e).slice(0, 120)),
      pinTrack: (sessionId, session) => {
        const track = pinTrack(sessionId, session);
        noteTrack(paths.logsDir + '/heartbeat.jsonl', sessionId, track);
        return track;
      },
      getStatusLine: (session, track) => {
        if (!statusbarEnabledRef) {
          noteTrack(paths.logsDir + '/heartbeat.jsonl', session.id, 'off');
          return '';
        }
        return track === 'pre-step' ? renderStatusText(statusReader.read(guard, paths)) : '';
      },
      isDeliverSession: deliverySessionVerdict,
    });
    return undefined;
  }, 'heartbeat: time injection');

  // ── v2.5 auto-focus binding: observe the session being talked in ────────
  // Off unless `policy.bindings.autoObserve` is on. The hook only reports the
  // focus (first real user turn of a session); bindings.ts owns what "exactly
  // one auto binding" means, including releasing the previous one.
  ctx.effect(() => {
    registerAutoBinding(ctx, {
      guard,
      paths,
      enabled: () => getRuntime().policy.bindings?.autoObserve === true,
      logger: ctx.logger,
    });
    return undefined;
  }, 'heartbeat: auto binding');

  // Host effect contract: fn runs immediately, returns the disposer.
  ctx.effect(() => {
    return () => {
      presetDisposed = true;
      // v2.4.0: drop the engine-room person-tool hook with the plugin (the
      // orchestrator re-attaches on the next agent acquisition). R3: the
      // fallback guard resets too, so a reload re-registers instead of
      // silently never doing it again.
      detachEngineRoomPersonTools();
      personFallback.reset();
      const undoPreset = presetDisposer;
      presetDisposer = undefined;
      if (typeof undoPreset === 'function') {
        void Promise.resolve(undoPreset()).catch((e) => {
          ctx.logger.warn('heartbeat: preset dispose failed (%s)', String(e).slice(0, 120));
        });
      }
      ctx.logger.info('heartbeat: disposed, timers cleaned up');
    };
  }, 'heartbeat: lifecycle');
}

// deepMerge is re-exported for the CLI status command layering.
export { deepMerge };
