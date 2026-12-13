import z from '@deepseek-ai/schemastery';

interface QuietHours {
    start: string;
    end: string;
}
interface BrowseWindow {
    start: string;
    end: string;
}
interface Policy {
    heartbeat: {
        intervalMin: number;
        idleMode: boolean;
        archiveRotatedHome: boolean;
        /** v2.1.0 interval jitter: each hop draws interval × (1 + u), u uniform in
         *  [-p, +p] with p = this/100. Range [0, 50]. OPTIONAL in the type so
         *  pre-existing policy layers still validate; when absent the runtime
         *  applies the factory default ±20 (clampJitterPct in src/core/orchestrator/interval.ts). */
        intervalJitterPct?: number;
    };
    gate: {
        maxDailySend: number;
        cooldownMinutes: number;
        quietHours: QuietHours;
    };
    browse: {
        windows: BrowseWindow[];
        minIntervalHours: number;
        maxSeedsPerVisit: number;
    };
    seeds: {
        maxActive: number;
        ttlDays: {
            news: number;
            fandom: number;
            scene: number;
            promise: number;
        };
        coldBenchDays: number;
        /** Archive-area cap (v1.9.0): gc trims archived seeds beyond this, oldest first. */
        archiveCap: number;
        retireAfterUsed: number;
        scoreWeights: {
            freshness: number;
            unused: number;
            confidence: number;
        };
    };
    profile: {
        consolidation: {
            minIntervalHours: number;
            inboxBacklog: number;
        };
        partitionCap: number;
        maxOpsPerRun: number;
        confidenceCap: {
            chat: number;
            screen: number;
            browse: number;
        };
        volatileDays: number;
        stableLowActivityDays: number;
        psyEnabled: boolean;
    };
    /** Observation depth (v1.8.0): how much of each user message enters the inbox. */
    observe: {
        maxChars: number;
        perBeat: number;
    };
    /** v2.5 auto-focus binding. OPTIONAL so pre-2.5 policy layers still
     *  validate; absent reads as off. When on, the session the user is talking
     *  in is observed automatically (one auto binding; the previous one is
     *  released when the focus moves). Manual bindings are never touched. */
    bindings?: {
        autoObserve?: boolean;
    };
    weekly: {
        enabled: boolean;
        /** v2.0 (item 5): how many past reports the store keeps and the card lists. */
        keepReports: number;
    };
    retention: {
        envPulseHours: number;
        decisionLogDays: number;
    };
    /** v2.2 optional per-source config. Absent = every source's own default
     *  behaviour (bilibili: on iff a credential exists). OPTIONAL so pre-2.2
     *  policy layers still validate. */
    sources?: {
        bilibili?: {
            /** false = hard-disable the source even with a credential. */
            enabled?: boolean;
            /** Fallback credential: text file whose content parses as SESSDATA. */
            cookieFile?: string;
        };
    };
}
/** Recursive merge: user values win; objects merge, arrays and scalars replace. */
declare function deepMerge<T>(base: T, override: unknown): T;

interface PathGuard {
    /** Canonical workspace boundary. */
    readonly workspace: string;
    /** Canonicalize then validate; returns the canonical path or throws. */
    assert(target: string): string;
    /** Canonicalize then validate; returns null instead of throwing. */
    check(target: string): string | null;
}

type RelocateResult = {
    action: 'relocated';
    /** Package-local tree the data came from (now deleted). */
    srcDir: string;
    dstDir: string;
    backupDir: string;
    files: number;
    bytes: number;
    /** Plaintext JSON/JSONL that does not parse (verified byte-identical). */
    warnings: string[];
    /** Paths that could not be deleted after the move (cosmetic leftovers). */
    leftovers: string[];
} | {
    action: 'skipped';
    reason: 'source-missing' | 'no-payload' | 'destination-exists';
} | {
    action: 'failed';
    stage: 'backup' | 'copy' | 'verify' | 'commit';
    problems: string[];
    /** Null when the backup itself could not be created. */
    backupDir: string | null;
};

interface WorkspacePaths {
    /** Guard boundary and the only writable tree at runtime. */
    dataDir: string;
    settingsDir: string;
    logsDir: string;
    tmpDir: string;
    exportsDir: string;
    /** Package root (where package.json lives). Read-only at runtime. */
    packageRoot: string;
    configDir: string;
    assetsDir: string;
    /**
     * Set only when a legacy package-local data dir was found: the outcome of
     * the one-time relocation. Absent for explicit dirs and fresh installs.
     */
    relocation?: RelocateResult;
}

interface OrchestratorDeps {
    ctx: {
        agents: {
            create(options: unknown): Promise<unknown>;
            resume(options: unknown): Promise<unknown>;
            roots(): unknown[];
            get(id: string): unknown;
        };
        logger: {
            info(msg: string, ...a: unknown[]): void;
            warn(msg: string, ...a: unknown[]): void;
            error(msg: string, ...a: unknown[]): void;
        };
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

declare const name = "heartbeat";
/** N3: the three engine literals a vision-engine setting may carry ('' = unset,
 *  follows data/settings/vision.json → built-in auto). */
declare const VISION_ENGINE_LITERALS: readonly ["native", "modlens", "auto"];
type VisionEngineChoice = (typeof VISION_ENGINE_LITERALS)[number] | '';
interface VisionEngineResolution {
    /** The effective setting: one of the three literals, or '' (unset). */
    value: VisionEngineChoice;
    /** Non-empty inputs that are NOT one of the three literals, in the order
     *  they were seen. An invalid value reads as unset — never as "has a value" —
     *  and the caller is expected to audit it so a typo is visible on the
     *  settings page's audit trail instead of silently ignored. */
    invalid: {
        source: 'config' | 'card';
        value: string;
    }[];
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
declare function auditInvalidVisionEngines(invalid: readonly {
    source: 'config' | 'card';
    value: string;
}[], alreadyAudited: Set<string>, write: (entry: Record<string, unknown>) => boolean | void): void;
/**
 * N3: resolve the two vision-engine inputs (composition-entry config first,
 * then the settings card) in precedence order, resolving EACH before picking.
 * The old one-liner (`config.trim() || ui.trim()`) treated any non-empty value
 * as "has a value": config='bogus' shadowed a deliberate card='modlens', and
 * downstream coercion then silently ran it as auto. Here an invalid value is
 * unset, so the next input in precedence applies.
 */
declare function resolveVisionEngineSetting(configured: string, card: string): VisionEngineResolution;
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
declare const inject: string[];
declare const Config: z<Schemastery.ObjectS<NoInfer<{
    /** Override the runtime data dir (workspace guard boundary). Empty = default (<packageRoot>/data). */
    dataDir: z<string, string, "defined">;
    /** UI-editable: heartbeat interval in minutes. 0 = use policy file / factory. */
    intervalMin: z<number, number, "defined">;
    /** UI-editable: daily expression cap. 0 = use policy file / factory. */
    maxDailySend: z<number, number, "defined">;
    /**
     * Agent preset the heartbeat agent joins (`<dshHome>/.agent-presets/<id>/`).
     * Without a preset the agent is a BARE agent: tools/prompt sections resolve
     * against the empty global layer, so it cannot even see `web_search`.
     */
    agentPreset: z<string, string, "defined">;
    /**
     * Install the bundled preset (see `agentPreset`) into the roster's user root
     * on first run, so setup needs no manual file copy. An existing preset is
     * never overwritten; set false to manage the preset entirely by hand.
     */
    installPreset: z<boolean, boolean, "defined">;
    /** Self-built time injection interval (D20, §17.6). 0 disables injection.
     *  Left OPTIONAL on purpose (2026-10-17): a schema default here is
     *  indistinguishable from an explicit choice, and `applySettingsOverrides`
     *  applies this value over ui.json — so a default would silently undo the
     *  card on every reload. Unset falls back at the refs below. */
    timeInjectMin: z<number, number, "plain">;
    /** IANA timezone for the injected clock; empty = process zone. */
    timeZone: z<string, string, "defined">;
    /** Statusbar master switch (D19). Off = no section/pre-step status; time injection unaffected. */
    statusbar: z<boolean, boolean, "plain">;
    /** v1.6.3 闲着模式：素材池为空时用画像话题兜底主动搭话（默认关）。 */
    idleMode: z<boolean, boolean, "plain">;
    /** v1.7.0 节省 token 模式：用户离开（闲置 ≥30 分钟）或锁屏时整跳暂停（默认关）。 */
    tokenSaver: z<boolean, boolean, "plain">;
    /** v1.8.0 账本工具：向所有日常会话 agent 注册共享账本工具（默认开）。 */
    ledgerTool: z<boolean, boolean, "defined">;
    /** v1.9.0 素材报账工具：投递后由陪伴 agent 主动报账（默认开）。 */
    seedReportTool: z<boolean, boolean, "defined">;
    /** v2.0.0 心事匣工具：留给下一跳的一句便签（默认开）。 */
    notepadTool: z<boolean, boolean, "defined">;
    /** v2.0.0 摘抄本工具：留句子和小事的地方（默认开）。 */
    excerptTool: z<boolean, boolean, "defined">;
    /** v2.5.0 项目状态工具：陪伴会话的 list/close/wake（默认开）。 */
    projectsTool: z<boolean, boolean, "defined">;
    /** v1.8.0 引擎室追加工具：逗号分隔的全局工具名，存在才加入白名单（bili 压缩工具自动探测，无需手填）。 */
    extraTools: z<string, string, "defined">;
    /**
     * 视觉识别引擎（v2.2.1-native.1）：`auto` / `native` / `modlens`。
     * 留空 = 跟随 `data/settings/vision.json` 的 engine，再回落到内置默认 auto。
     * 这里给一个正式设置项，是为了让"默认走哪条路"可以不改代码就调——
     * 例如想保守地维持 v2.2.1 行为（只用 ModLens）就填 `modlens`。
     */
    visionEngine: z<string, string, "defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    /** Override the runtime data dir (workspace guard boundary). Empty = default (<packageRoot>/data). */
    dataDir: z<string, string, "defined">;
    /** UI-editable: heartbeat interval in minutes. 0 = use policy file / factory. */
    intervalMin: z<number, number, "defined">;
    /** UI-editable: daily expression cap. 0 = use policy file / factory. */
    maxDailySend: z<number, number, "defined">;
    /**
     * Agent preset the heartbeat agent joins (`<dshHome>/.agent-presets/<id>/`).
     * Without a preset the agent is a BARE agent: tools/prompt sections resolve
     * against the empty global layer, so it cannot even see `web_search`.
     */
    agentPreset: z<string, string, "defined">;
    /**
     * Install the bundled preset (see `agentPreset`) into the roster's user root
     * on first run, so setup needs no manual file copy. An existing preset is
     * never overwritten; set false to manage the preset entirely by hand.
     */
    installPreset: z<boolean, boolean, "defined">;
    /** Self-built time injection interval (D20, §17.6). 0 disables injection.
     *  Left OPTIONAL on purpose (2026-10-17): a schema default here is
     *  indistinguishable from an explicit choice, and `applySettingsOverrides`
     *  applies this value over ui.json — so a default would silently undo the
     *  card on every reload. Unset falls back at the refs below. */
    timeInjectMin: z<number, number, "plain">;
    /** IANA timezone for the injected clock; empty = process zone. */
    timeZone: z<string, string, "defined">;
    /** Statusbar master switch (D19). Off = no section/pre-step status; time injection unaffected. */
    statusbar: z<boolean, boolean, "plain">;
    /** v1.6.3 闲着模式：素材池为空时用画像话题兜底主动搭话（默认关）。 */
    idleMode: z<boolean, boolean, "plain">;
    /** v1.7.0 节省 token 模式：用户离开（闲置 ≥30 分钟）或锁屏时整跳暂停（默认关）。 */
    tokenSaver: z<boolean, boolean, "plain">;
    /** v1.8.0 账本工具：向所有日常会话 agent 注册共享账本工具（默认开）。 */
    ledgerTool: z<boolean, boolean, "defined">;
    /** v1.9.0 素材报账工具：投递后由陪伴 agent 主动报账（默认开）。 */
    seedReportTool: z<boolean, boolean, "defined">;
    /** v2.0.0 心事匣工具：留给下一跳的一句便签（默认开）。 */
    notepadTool: z<boolean, boolean, "defined">;
    /** v2.0.0 摘抄本工具：留句子和小事的地方（默认开）。 */
    excerptTool: z<boolean, boolean, "defined">;
    /** v2.5.0 项目状态工具：陪伴会话的 list/close/wake（默认开）。 */
    projectsTool: z<boolean, boolean, "defined">;
    /** v1.8.0 引擎室追加工具：逗号分隔的全局工具名，存在才加入白名单（bili 压缩工具自动探测，无需手填）。 */
    extraTools: z<string, string, "defined">;
    /**
     * 视觉识别引擎（v2.2.1-native.1）：`auto` / `native` / `modlens`。
     * 留空 = 跟随 `data/settings/vision.json` 的 engine，再回落到内置默认 auto。
     * 这里给一个正式设置项，是为了让"默认走哪条路"可以不改代码就调——
     * 例如想保守地维持 v2.2.1 行为（只用 ModLens）就填 `modlens`。
     */
    visionEngine: z<string, string, "defined">;
}>>, "plain">;
interface HeartbeatConfig {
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
declare function apply(ctx: OrchestratorDeps['ctx'] & {
    get(name: string): unknown;
    /** Cordis lazy service declaration: callback runs once the named services mount. */
    inject(services: string[], callback: (scoped: unknown) => void): void;
    /** Cordis event subscription (pre-step waterfall etc.); returns a disposer. */
    on(event: string, listener: (payload: never, next: () => Promise<unknown>) => Promise<unknown>, opts?: {
        prepend?: boolean;
    }): unknown;
}, config?: HeartbeatConfig): void;

export { Config, type HeartbeatConfig, type VisionEngineChoice, type VisionEngineResolution, apply, auditInvalidVisionEngines, deepMerge, inject, name, resolveVisionEngineSetting };
