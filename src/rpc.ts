// M6: settings-card RPC (decision 1 = Plan B; transport reworked in v1.2.1, C21).
//
// Host registers an exact Fetch route under /api via ctx.inject(['connection'], ...)
// once the connection service mounts; the web card calls
// connection.rpc.call('/api', 'heartbeat', { endpoint, ...payload }).
// (The original custom channel '/heartbeat' via rpc.handle() is unusable on
// DSH 0.1.5+: cordis pins the service's this.ctx to the provider context, so
// handle()'s internal owner.webServer.register always fails strict resolution.)
// Bindings authority = data/settings/bindings.json (decision 2); the card is
// just another client of the same host logic the CLI uses.
// Every endpoint runs inside the workspace guard; results are {ok,value} or
// {ok:false,error:{code,message,details}}. Verbs are dispatched through a Map
// and, when the host's /api gate is missing, only GATE_SAFE_ENDPOINTS serve
// (⑦A / HB-19, 2026-10-17).

import fs from 'node:fs';
import path from 'node:path';
import type { OrchestratorDeps } from './core/orchestrator.js';
import { getLastBeat, homeSessionId, resetHomeSession, pauseFocus, resumeFocus, getFocusUntil, formatFocusClock } from './core/orchestrator.js';
import { readFocusState, writeFocusState, clearFocusState } from './core/focus-store.js';
import { appendAuditLine } from './core/audit-log.js';
import type { UiConfig } from './config/ui-config.js';
import type { PathGuard } from './core/path-guard.js';
import { dshHomeDir } from './core/paths.js';
import { parseArchivedSessionIds, isArchivedSession } from './core/archived-sessions.js';
import { openPath } from './core/open-path.js';
import { localDayKey } from './core/time-window.js';
import type { WorkspacePaths } from './core/paths.js';
import { inQuietHours, readSentState } from './gate/gate.js';
import {
  activeSeeds,
  archivedSeeds,
  archiveSeedById,
  deleteSeed,
  loadPool,
  restoreSeed,
  seedsFilePath,
} from './seeds/pool.js';
import { loadProfile, profileFilePath } from './profile/store.js';
import { commitOps } from './profile/commit.js';
import {
  activeUntilOf,
  findProject,
  isClosed,
  loadProjectsState,
  statusOf,
} from './profile/projects.js';
import { buildDigest } from './profile/digest.js';
import {
  CORRECTIONS_DONE_HEADER,
  CORRECTIONS_HEADER,
  LEDGER_DONE_HEADER,
  LEDGER_HEADER,
  correctionsDoneFilePath,
  correctionsFilePath,
  ledgerDoneFilePath,
  ledgerFilePath,
  scanPending,
  seedBookFile,
} from './ledger/ledger.js';
import { EXCERPT_HEADER, excerptFilePath } from './excerpt/excerpt.js';
import { listWeeklyReports, readWeeklyReport } from './weekly/report.js';
import { addBinding, loadBindings, removeBinding } from './core/bindings.js';
import { addInterest, readEffective, removeInterest, setWanderWindows } from './browse/interests-edit.js';
import { writeText, loadJson } from './vault/vault.js';
import {
  bilibiliSessionFilePath,
  createBiliLoginService,
  saveBiliSession,
  type BiliSessionRecord,
} from './cli/bili-login.js';
import { readStatus } from './statusbar/store.js';
import { loadTimeInjectState } from './statusbar/time-inject.js';
import type { Policy } from './config/schema.js';

/** Exact Fetch route under /api (C21: custom rpc.handle channels are unusable
 * under 0.1.5's strict cordis service resolution — see installHeartbeatRpc). */
export const RPC_ROUTE_PATH = '/api/heartbeat';

/**
 * ⑦A (2026-10-17 review, tightening H-41): the host's `/api` prefix gate is the
 * only authentication this route has — the plugin holds no credential of its own.
 * When that gate cannot be found the route fails closed: every verb is refused
 * except this short list of read-only, low-sensitivity ones (liveness plus what
 * the settings card needs to render). H-41+HB-19 refused six "destructive" verbs
 * and served everything else, which left every memory-bearing read —
 * `profile.digest`, `profile.partitions`, `seeds.list`, `interests.list`,
 * `weekly.get`, `migrate.export` — open to anything that could POST to loopback.
 */
const GATE_SAFE_ENDPOINTS = new Set([
  'status',
  'config.get',
  'sessions.list',
  'bindings.get',
  'weekly.list',
]);

interface RpcDeps {
  ctx: OrchestratorDeps['ctx'] & {
    inject(services: string[], callback: (scoped: unknown) => void): void;
  };
  paths: WorkspacePaths;
  guard: PathGuard;
  policy: Policy;
  /** Card-edited rhythm values (v1.7.0): live view getter + persist-and-apply setter. */
  ui: {
    get(): {
      intervalMin: number;
      maxDailySend: number;
      timeInjectMin: number;
      statusbar: boolean;
      idleMode: boolean;
      tokenSaver: boolean;
      psyEnabled: boolean;
      /** v2.5: focus-following observation, stored in the user policy layer. */
      autoObserve: boolean;
    };
    set(patch: UiConfig & { psyEnabled?: boolean; autoObserve?: boolean }): void;
  };
}

type RpcResult = { ok: true; value: unknown } | { ok: false; error: { code: string; message: string; details: Record<string, never> } };

const ok = (value: unknown): RpcResult => ({ ok: true, value });
const err = (code: string, message: string): RpcResult => ({ ok: false, error: { code, message, details: {} } });

let cachedVersion: string | null = null;
/** Plugin version for the card's status block (read once from package.json). */
function pluginVersion(paths: WorkspacePaths): string {
  if (cachedVersion) return cachedVersion;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(paths.packageRoot, 'package.json'), 'utf8')) as { version?: string };
    cachedVersion = typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    cachedVersion = 'unknown';
  }
  return cachedVersion;
}

/** 素材池生命周期的审计出口（v1.9.0）：卡片上的归档/恢复/删除也留下痕迹。 */
function seedAuditSink(paths: WorkspacePaths): (entry: Record<string, unknown>) => void {
  return (entry) => {
    try {
      appendAuditLine(paths.logsDir + '/heartbeat.jsonl', entry);
    } catch { /* audit must never break the RPC call */ }
  };
}

/** 兴趣/时段卡片编辑的审计留痕（成功才记；失败原因走 RPC err 回给卡片）。 */
function auditInterests(paths: WorkspacePaths, action: string, r: { ok: boolean }, detail: unknown): void {
  try {
    appendAuditLine(paths.logsDir + '/heartbeat.jsonl', {
      event: `interests_${r.ok ? 'edit' : 'edit_failed'}`,
      action,
      detail: typeof detail === 'string' ? detail.slice(0, 80) : null,
    });
  } catch { /* audit must never break the RPC call */ }
}

/** Session titles from the host's projection cache. Titles are host data — the
 * client card merges them (client.js `nameOf`: title || id prefix).
 *
 * DSH 0.1.2 writes ONE RECORD PER SESSION under
 * `~/.dsh/storages/session_projcache/sessions/<sessionId>.json`
 * (`record.rows.title.val`). The single-file `session_projcache.json` we used
 * before is the older aggregate layout and goes stale: a session created after
 * the upgrade is simply absent from it, so `title` came back null and the card
 * printed the raw session id. Read the per-record layout FIRST, keep the
 * aggregate only as a legacy fallback. */
function loadSessionTitles(): Record<string, string> {
  const titles: Record<string, string> = {};
  const take = (id: string, value: unknown): void => {
    const t = value as { rows?: { title?: { val?: unknown } }; title?: { val?: unknown } } | undefined;
    const row = t?.rows?.title ?? t?.title;
    if (row && typeof row.val === 'string' && row.val && !titles[id]) titles[id] = row.val;
  };
  // 1) per-record layout (current).
  try {
    const dir = path.join(dshHomeDir(), 'storages', 'session_projcache', 'sessions');
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.json')) continue;
      const id = file.slice(0, -'.json'.length);
      if (!id.startsWith('session-')) continue;
      try {
        const record = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')) as { record?: unknown };
        take(id, record.record);
      } catch { /* skip a record we cannot read */ }
    }
  } catch { /* no per-record dir on older hosts */ }
  // 2) legacy aggregate fallback.
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dshHomeDir(), 'storages', 'session_projcache.json'), 'utf8')) as unknown;
    const walk = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
        if (key.startsWith('session-') && value && typeof value === 'object') {
          // Title lives at <session>.rows.title.val (host title service); the
          // val may be null while the title is still being generated.
          take(key, value);
        }
        walk(value);
      }
    };
    walk(raw);
    return titles;
  } catch {
    return titles;
  }
}

/** Host-side session registry (`~/.dsh/storages/workspace.json`) → the set of
 * session ids the USER actually sees in the sidebar.
 *
 * A persisted session is user-visible iff it belongs to some workspace's
 * `sessionIds` and is not in `archivedSessionIds`. Two exclusions fall out of
 * this for the bind picker (2026-09-30 user request):
 * - **archived** sessions (explicit `archivedSessionIds`, prefix formats are
 *   mixed on disk — some entries carry `session-`, some don't — so match
 *   both forms);
 * - **subagent child sessions**, which never join any workspace's
 *   `sessionIds` (observed: they only ever land in the archive list).
 *
 * Fail-open: a missing/corrupt registry returns `registryFound: false` and
 * the caller shows everything — an unreadable registry must not blank the
 * picker. The heartbeat home is always shown regardless (caller-side). */
export function loadVisibleSessionIds(registryFile?: string): { visible: Set<string>; registryFound: boolean } {
  try {
    const file = registryFile ?? path.join(dshHomeDir(), 'storages', 'workspace.json');
    const text = fs.readFileSync(file, 'utf8');
    // H-archived: the archived set + mixed-prefix match now come from the
    // shared module (same disk truth the delivery lane filters on). The outer
    // JSON.parse below still decides `registryFound`, so a valid registry with
    // a non-array archived field keeps reporting registryFound: true.
    const archived = parseArchivedSessionIds(text);
    const j = JSON.parse(text) as {
      tables?: { workspaces?: Record<string, { sessionIds?: unknown }> };
    };
    const visible = new Set<string>();
    for (const ws of Object.values(j.tables?.workspaces ?? {})) {
      const ids = Array.isArray(ws?.sessionIds) ? (ws.sessionIds as unknown[]) : [];
      for (const raw of ids) {
        const id = String(raw);
        if (!isArchivedSession(archived, id)) visible.add(id);
      }
    }
    return { visible, registryFound: true };
  } catch {
    return { visible: new Set(), registryFound: false };
  }
}

/** One RPC verb: payload in, envelope out. `guard` / `paths` / `policy` / `deps`
 *  come from the closure built by {@link buildEndpoints}. */
type Endpoint = (p: Record<string, unknown>) => RpcResult | Promise<RpcResult>;

/**
 * H-36: the endpoint table. This used to be a single `switch` at the bottom of
 * the route handler — 22 verbs and ~250 lines, with the guest list (which
 * endpoints exist) tangled up with the machinery (envelope validation, the
 * catch-all error wrapper). Adding a verb is now one entry here; the wrapper
 * stays in one place.
 */
function buildEndpoints(deps: Omit<RpcDeps, 'ctx'>, isLive: (sessionId: string) => boolean): Record<string, Endpoint> {
  const { guard, paths, policy } = deps;
  // Bilibili QR login for the panel (v2.3.0): production wiring of the same
  // service the CLI drives — real fetch + qrcode dataURL (no temp file) +
  // vault-backed save. The session Map lives in this process's memory.
  const biliLogin = createBiliLoginService({
    fetchImpl: fetch,
    renderQrDataUrl: async (url) => {
      const { default: QRCode } = await import('qrcode');
      return QRCode.toDataURL(url, { type: 'image/png', width: 400, margin: 2 });
    },
    now: () => Date.now(),
    saveCredential: (value) => saveBiliSession(guard, paths, value),
  });
  return {
    async status() {
      const now = Date.now();
      const sent = readSentState(guard, paths, now);
      const beat = getLastBeat();
      // M7 statusbar block (§17.8): store + throttle-state + live flags.
      let lastTimeInjectAt: number | null = null;
      try {
        const state = loadTimeInjectState(guard, paths.dataDir);
        for (const v of Object.values(state)) {
          if (typeof v === 'number' && v > (lastTimeInjectAt ?? 0)) lastTimeInjectAt = v;
        }
      } catch { /* missing state file = never injected */ }
      let flags = { statusbarEnabled: true, timeInjectMin: 25, idleMode: false };
      try {
        const { getRuntime } = await import('./core/runtime.js');
        const f = getRuntime().flags;
        flags = { statusbarEnabled: f.statusbarEnabled(), timeInjectMin: f.timeInjectMin(), idleMode: f.idleMode() };
      } catch { /* pre-init: report defaults */ }
      return ok({
        now: new Date(now).toISOString(),
        version: pluginVersion(paths),
        intervalMin: policy.heartbeat.intervalMin,
        idleMode: policy.heartbeat.idleMode,
        cap: { used: sent.items.length, max: policy.gate.maxDailySend },
        quiet: inQuietHours(policy, now),
        lastBeat: beat,
        homeSessionId: homeSessionId(guard, paths),
        bindings: loadBindings(guard, paths.settingsDir).bindings.length,
        statusbar: {
          enabled: flags.statusbarEnabled,
          timeInjectMin: flags.timeInjectMin,
          lastStatus: readStatus(guard, paths),
          lastTimeInjectAt: lastTimeInjectAt === null ? null : new Date(lastTimeInjectAt).toISOString(),
        },
      });
    },

    'sessions.list'() {
      const root = path.join(dshHomeDir(), 'sessions');
      const bindings = loadBindings(guard, paths.settingsDir).bindings;
      const home = homeSessionId(guard, paths);
      const titles = loadSessionTitles();
      // Bind picker visibility: hide archived and subagent sessions
      // (2026-09-30 user request). Fail-open when the registry is
      // unreadable; the home is always listed.
      const { visible, registryFound } = loadVisibleSessionIds();
      const out: Record<string, unknown>[] = [];
      if (fs.existsSync(root)) {
        for (const slug of fs.readdirSync(root)) {
          for (const id of fs.readdirSync(path.join(root, slug))) {
            if (registryFound && id !== home && !visible.has(id)) continue;
            const binding = bindings.find((b) => b.sessionId === id);
            out.push({
              id,
              title: titles[id] ?? null,
              cwdSlug: slug,
              live: isLive(id),
              home: id === home,
              deliver: binding?.deliver ?? false,
              observe: binding?.observe ?? false,
            });
          }
        }
      }
      return ok({ sessions: out });
    },

    'bindings.get': () => ok(loadBindings(guard, paths.settingsDir)),

    // Focus mode (v2.1.0 ①). The card and the CLI are two clients of the same
    // pause: module state gives the host an immediate answer, data/focus.json
    // carries it across processes (and survives a restart). `status` merges
    // both so the card shows a pause the CLI set and vice versa.
    'focus.status'() {
      const now = Date.now();
      const file = readFocusState(guard, paths, now);
      const mem = getFocusUntil();
      const until = Math.max(mem > now ? mem : 0, file?.until ?? 0);
      return ok({
        paused: until > now,
        until: until > now ? new Date(until).toISOString() : null,
        clock: until > now ? formatFocusClock(until) : null,
        minutes: file?.minutes ?? null,
        via: file?.via ?? (mem > now ? 'rpc' : null),
      });
    },

    'focus.pause'(p) {
      const raw = Number(p.minutes ?? 30);
      if (!Number.isFinite(raw) || raw <= 0) return err('bad-request', 'minutes must be a positive number (1-1440)');
      const now = Date.now();
      const mem = pauseFocus(raw); // this process answers immediately
      const file = writeFocusState(guard, paths, raw, now, 'settings-card');
      const until = Math.max(mem, file.until);
      return ok({
        paused: true,
        until: new Date(until).toISOString(),
        clock: formatFocusClock(until),
        minutes: file.minutes,
      });
    },

    'focus.resume'() {
      resumeFocus();
      const removed = clearFocusState(guard, paths);
      return ok({ paused: false, removed });
    },

    'bindings.add'(p) {
      const id = String(p.sessionId ?? '');
      if (!id.startsWith('session-')) return err('bad-request', 'sessionId must look like session-...');
      const home = homeSessionId(guard, paths);
      if (id === home) return err('bad-request', '该会话是心跳正身，无需绑定（决策轮次固定发生在正身）');
      // Callers send BOTH flags explicitly (the card's per-flag toggles), so
      // this stays a full-state write: deliver defaults on, observe off.
      const b = addBinding(guard, paths.settingsDir, id, {
        deliver: p.deliver !== false,
        observe: p.observe === true,
      });
      return ok(b);
    },

    'bindings.remove'(p) {
      const id = String(p.sessionId ?? '');
      // remember: a user unbind must survive the next message in that session
      // (v2.5 auto-focus would otherwise re-add it) — see removeBinding.
      const removed = removeBinding(guard, paths.settingsDir, id, { remember: true });
      // H-09/H-45: one shared release path — gate.json, the home_reset audit
      // line and the orchestrator's cached agent — instead of an inline delete
      // that silently left the in-memory home behind.
      const homeReset = resetHomeSession(guard, paths, id);
      return ok({ removed, homeReset });
    },

    'seeds.list'() {
      const db = loadPool(guard, seedsFilePath(paths.dataDir));
      return ok({
        active: activeSeeds(db),
        archived: archivedSeeds(db),
        cap: policy.seeds.maxActive,
      });
    },

    'seeds.archive'(p) {
      const s = archiveSeedById(guard, seedsFilePath(paths.dataDir), String(p.id ?? ''), 'completed', Date.now(), seedAuditSink(paths));
      return s ? ok(s) : err('not-found', 'active seed not found');
    },

    'seeds.restore'(p) {
      const r = restoreSeed(guard, seedsFilePath(paths.dataDir), policy, String(p.id ?? ''), Date.now(), seedAuditSink(paths));
      return r.ok ? ok(r.seed) : err('restore-failed', r.reason);
    },

    'seeds.delete'(p) {
      return ok({ deleted: deleteSeed(guard, seedsFilePath(paths.dataDir), String(p.id ?? ''), seedAuditSink(paths)) });
    },

    // ── Bilibili QR login (v2.3.0): the panel's entry to the same login the
    //    CLI drives. Failures come back as err(...) envelopes — nothing throws
    //    at the card; the card maps poll states onto its own i18n texts.
    'bili.status'() {
      try {
        const rec = loadJson<BiliSessionRecord>(guard, bilibiliSessionFilePath(paths));
        const loggedIn = typeof rec?.sessdata === 'string' && rec.sessdata.length > 0;
        return ok({
          loggedIn,
          savedAt: loggedIn && typeof rec!.savedAt === 'number' ? rec!.savedAt : null,
        });
      } catch {
        // A missing/damaged vault container reads as "not logged in" — the
        // card must still render, the CLI remains the repair path.
        return ok({ loggedIn: false, savedAt: null });
      }
    },

    async 'bili.login.start'() {
      try {
        return ok(await biliLogin.startBiliLogin());
      } catch (e) {
        return err('bili-login-failed', String(e instanceof Error ? e.message : e).slice(0, 200));
      }
    },

    async 'bili.login.poll'(p) {
      const sessionId = String(p.sessionId ?? '');
      if (!sessionId) return err('bad-request', 'sessionId is required');
      try {
        return ok(await biliLogin.pollBiliLogin(sessionId));
      } catch (e) {
        return err('bili-login-failed', String(e instanceof Error ? e.message : e).slice(0, 200));
      }
    },

    // ── 兴趣范围 / 浏览时段（v1.4.0；首编继承出厂，见 interests-edit.ts）──
    'interests.list': () => ok(readEffective(paths)),

    'interests.add'(p) {
      const r = addInterest(guard, paths, String(p.text ?? ''));
      auditInterests(paths, 'add', r, p.text);
      return r.ok ? ok(r.doc) : err('bad-request', r.reason ?? 'add failed');
    },

    'interests.remove'(p) {
      const r = removeInterest(guard, paths, String(p.text ?? ''));
      auditInterests(paths, 'remove', r, p.text);
      return r.ok ? ok(r.doc) : err('not-found', r.reason ?? 'remove failed');
    },

    'interests.setWindows'(p) {
      const r = setWanderWindows(guard, paths, p.windows);
      auditInterests(paths, 'set-windows', r, JSON.stringify(p.windows ?? null));
      return r.ok ? ok(r.doc) : err('bad-request', r.reason ?? 'setWindows failed');
    },

    'config.get': () => ok(deps.ui.get()),

    'config.set'(p) {
      const patch = p as UiConfig;
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        return err('bad-request', 'config.set needs a patch object');
      }
      const keys = Object.keys(patch).filter((k) =>
        ['intervalMin', 'maxDailySend', 'timeInjectMin', 'statusbar', 'idleMode', 'tokenSaver', 'visionEngine', 'concludeSilentTurn', 'psyEnabled', 'quietStart', 'quietEnd', 'projectsTtlDays', 'autoObserve'].includes(k),
      );
      if (keys.length === 0) return err('bad-request', 'config.set has no recognized field');
      try {
        deps.ui.set(patch);
      } catch (e) {
        return err('bad-request', String(e).slice(0, 120));
      }
      appendAuditLine(guard.assert(paths.logsDir + '/heartbeat.jsonl'), { event: 'ui_config_set', keys });
      return ok(deps.ui.get());
    },

    // ── 项目视图三端点（批次5，DESIGN-NEXT §8）───────────────────────────
    // 只读 list 携带画像 content，close/wake 是写操作 —— 都不进 GATE_SAFE，
    // 必须走 /api 门禁（与 profile.* 同一待遇）。

    'projects.list'(p) {
      const includeClosed = p.includeClosed === true;
      const rawLimit = p.limit === undefined ? 20 : Number(p.limit);
      if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 50) {
        return err('bad-request', 'limit 必须是 1-50 的整数（缺省 20）');
      }
      const now = Date.now();
      const proj = loadProjectsState(guard, paths.dataDir);
      const doc = loadProfile(guard, profileFilePath(paths.dataDir));
      const entryById = new Map(doc.partitions.projects.entries.map((e) => [e.id, e] as const));
      const rows = proj.state.projects
        .filter((pr) => includeClosed || !isClosed(pr))
        .map((pr) => {
          const entry = entryById.get(pr.id);
          const until = activeUntilOf(pr, guard, paths.dataDir);
          return {
            id: pr.id,
            status: statusOf(pr, now, guard, paths.dataDir),
            topic: entry?.topic ?? null,
            subTopic: entry?.subTopic ?? null,
            content: entry?.content ?? null,
            closedAt: pr.closedAt,
            closedBy: pr.closedBy,
            // 无任何来源 → activeUntilOf=0：用 null 表达「从未活跃」，不是 1970。
            activeUntil: until === 0 ? null : new Date(until).toISOString(),
          };
        });
      const counts = { active: 0, dormant: 0, closed: 0 };
      for (const pr of proj.state.projects) counts[statusOf(pr, now, guard, paths.dataDir)] += 1;
      return ok({ projects: rows.slice(0, rawLimit), total: rows.length, counts });
    },

    'projects.close'(p) {
      const id = typeof p.id === 'string' ? p.id.trim() : '';
      if (!id) return err('bad-request', 'projects.close 需要项目 id');
      // 目标必须是画像 projects 分区里的有效条目（不存在/已作废 → not-found）。
      const doc = loadProfile(guard, profileFilePath(paths.dataDir));
      const entry = doc.partitions.projects.entries.find((e) => e.id === id && e.validTo === null);
      if (!entry) return err('not-found', `画像 projects 分区没有这个有效条目：${id}`);
      const target = findProject(loadProjectsState(guard, paths.dataDir).state, id);
      if (!target) return err('not-found', `项目状态里没有这个进行中的项目：${id}`);
      // 幂等：已结案原样 ok，不重复写事件、不清 lastBySource（与陪伴会话工具同一套语义）。
      if (isClosed(target)) {
        return ok({ id, status: 'closed', closedAt: target.closedAt, closedBy: target.closedBy, already: true });
      }
      const at = new Date().toISOString();
      commitOps(guard, paths.dataDir, [], {
        runId: 'rpc',
        policy,
        now: Date.now(),
        projectEvents: [{ type: 'close', id, at, by: 'rpc' }],
      });
      // 审计只记 id/来源，不写正文。
      appendAuditLine(guard.assert(paths.logsDir + '/heartbeat.jsonl'), { event: 'project_close', runId: 'rpc', id, by: 'rpc' });
      return ok({ id, status: 'closed', closedAt: at, closedBy: 'rpc' });
    },

    'projects.wake'(p) {
      const id = typeof p.id === 'string' ? p.id.trim() : '';
      if (!id) return err('bad-request', 'projects.wake 需要项目 id');
      const doc = loadProfile(guard, profileFilePath(paths.dataDir));
      const entry = doc.partitions.projects.entries.find((e) => e.id === id && e.validTo === null);
      if (!entry) return err('not-found', `画像 projects 分区没有这个有效条目：${id}`);
      const target = findProject(loadProjectsState(guard, paths.dataDir).state, id);
      if (!target) return err('not-found', `项目状态里没有这个项目：${id}`);
      const now = Date.now();
      // 已结案 → 撤销结案（行为与旧版一致）；审计 event 仍为 project_wake。
      if (isClosed(target)) {
        const at = new Date(now).toISOString();
        commitOps(guard, paths.dataDir, [], {
          runId: 'rpc',
          policy,
          now,
          projectEvents: [{ type: 'wake', id, at }],
        });
        appendAuditLine(guard.assert(paths.logsDir + '/heartbeat.jsonl'), { event: 'project_wake', runId: 'rpc', id, by: 'rpc' });
        const after = findProject(loadProjectsState(guard, paths.dataDir).state, id);
        return ok({ id, status: after ? statusOf(after, now, guard, paths.dataDir) : 'active', changed: true });
      }
      // 未结案：休眠 → 手动续期（hand 来源 TOUCH，ref=panel）；活跃 → 幂等 ok。
      if (statusOf(target, now, guard, paths.dataDir) === 'active') {
        return ok({ id, status: 'active', changed: false });
      }
      const at = new Date(now).toISOString();
      commitOps(guard, paths.dataDir, [], {
        runId: 'rpc',
        policy,
        now,
        projectEvents: [{ type: 'touch', id, touches: [{ source: 'hand', at, ref: 'panel' }] }],
      });
      appendAuditLine(guard.assert(paths.logsDir + '/heartbeat.jsonl'), { event: 'project_refresh', runId: 'rpc', id, by: 'rpc' });
      return ok({ id, status: 'active', changed: true });
    },
    'profile.digest'() {
      const d = buildDigest(guard, paths, policy, {});
      return ok({
        tact: d.tact,
        topic: d.topic,
        wander: d.wander,
        withinBudget: d.withinBudget,
        // v2.0 (item 6): the card shows the budget and what the caps dropped.
        totalChars: d.totalChars,
        budgetChars: d.budgetChars,
        omitted: d.omitted,
      });
    },

    'profile.partitions'() {
      // v2.0 (item 6): the card shows ONE partition at a time, entry by entry.
      // The digest view was a wall of text and never showed what the profile
      // actually holds. Read-only, same data profile.export walks.
      const doc = loadProfile(guard, profileFilePath(paths.dataDir));
      const partitions: Record<string, { total: number; valid: number; entries: Record<string, unknown>[] }> = {};
      for (const part of ['interest', 'projects', 'comm', 'psy'] as const) {
        const all = doc.partitions[part]?.entries ?? [];
        const valid = all.filter((e) => e.validTo === null);
        partitions[part] = {
          total: all.length,
          valid: valid.length,
          entries: valid
            .slice()
            .sort((a, b) => b.confidence - a.confidence || (a.updatedAt < b.updatedAt ? 1 : -1))
            .map((e) => ({
              id: e.id,
              topic: e.topic,
              subTopic: e.subTopic,
              content: e.content,
              confidence: e.confidence,
              temporal: e.temporal,
              updatedAt: e.updatedAt,
              lowActivity: e.lowActivity === true,
            })),
        };
      }
      return ok({ partitions });
    },

    'profile.export'() {
      const doc = loadProfile(guard, profileFilePath(paths.dataDir));
      const lines = [`# 画像导出 ${new Date().toISOString()}`, ''];
      for (const part of ['interest', 'projects', 'comm', 'psy'] as const) {
        lines.push(`## ${part}`);
        for (const e of doc.partitions[part]!.entries) {
          if (e.validTo !== null) continue;
          lines.push(`- [${e.topic}/${e.subTopic}] ${e.content} (conf ${e.confidence.toFixed(2)}, ${e.temporal})`);
        }
      }
      const out = path.join(paths.exportsDir, `profile-export-${Date.now()}.md`);
      writeText(guard, out, lines.join('\n') + '\n');
      return ok({ path: out });
    },

    'ledger.open'() {
      const f = ledgerFilePath(paths.dataDir);
      seedBookFile(guard, f, LEDGER_HEADER);
      openPath(f);
      return ok({ path: f });
    },

    // 2.3.0: the live book only shows open rows; the archive is a read-only
    // companion (same button row in the card). Missing archive = empty file.
    'ledger.openDone'() {
      const f = ledgerDoneFilePath(paths.dataDir);
      seedBookFile(guard, f, LEDGER_DONE_HEADER);
      openPath(f);
      return ok({ path: f });
    },

    // 错题本 (v2.3.0): same two-button semantics as the ledger; `pending` is
    // the count of unreviewed rows in the live book.
    'corrections.open'() {
      const f = correctionsFilePath(paths.dataDir);
      seedBookFile(guard, f, CORRECTIONS_HEADER);
      openPath(f);
      return ok({ path: f, pending: scanPending(guard, f).length });
    },

    'corrections.openDone'() {
      const f = correctionsDoneFilePath(paths.dataDir);
      seedBookFile(guard, f, CORRECTIONS_DONE_HEADER);
      openPath(f);
      return ok({ path: f });
    },

    'excerpt.open'() {
      const f = excerptFilePath(paths.dataDir);
      if (!fs.existsSync(guard.assert(f))) fs.writeFileSync(f, EXCERPT_HEADER, 'utf8');
      openPath(f);
      return ok({ path: f });
    },

    'weekly.list': () => ok({ reports: listWeeklyReports(guard, paths.dataDir, policy.weekly.keepReports) }),

    'weekly.get'(p) {
      const file = String(p.file ?? '');
      const rep = readWeeklyReport(guard, paths.dataDir, file);
      if (!rep) return err('bad-request', `no such report: ${file}`);
      return ok(rep);
    },

    async 'migrate.export'(p) {
      // Card-side export (v1.8.0): same container as the CLI. The
      // passphrase lives only in this call — never audited, never logged.
      const passphrase = String(p.passphrase ?? '');
      if (!passphrase) return err('bad-request', '需要设置口令');
      const { collectMigrationEntries, encryptContainer } = await import('./vault/migrate.js');
      const { entries } = collectMigrationEntries(guard, paths);
      if (entries.length === 0) return err('bad-request', '没有可打包的记忆文件（data/ 是空的）');
      const out = path.join(paths.exportsDir, `heartbeat-memory-${localDayKey()}.hbmig`);
      writeText(guard, out, encryptContainer(entries, passphrase));
      appendAuditLine(guard.assert(paths.logsDir + '/heartbeat.jsonl'), { event: 'migrate_export', files: entries.length });
      return ok({ path: out, count: entries.length });
    },

    async 'migrate.import'(p) {
      const passphrase = String(p.passphrase ?? '');
      const file = String(p.file ?? '');
      if (!passphrase || !file) return err('bad-request', '需要容器路径与口令');
      const { decryptContainer, applyMigrationEntries } = await import('./vault/migrate.js');
      let text: string;
      try {
        // Read-only from a user-chosen path (likely OUTSIDE data/); the
        // path guard still gates every file we WRITE back.
        text = fs.readFileSync(file, 'utf8');
      } catch {
        return err('bad-request', `读不到迁移包：${file}`);
      }
      let container: ReturnType<typeof decryptContainer>;
      try {
        container = decryptContainer(text, passphrase);
      } catch (e) {
        return err('bad-request', String(e instanceof Error ? e.message : e));
      }
      const result = applyMigrationEntries(guard, paths, container.files);
      appendAuditLine(guard.assert(paths.logsDir + '/heartbeat.jsonl'), {
        event: 'migrate_import', restored: result.restored.length, backedUp: result.backedUp.length, skipped: result.skipped.length,
        rolledBack: result.rolledBack?.length ?? 0, error: result.error ?? null,
      });
      // HB-06: an import that wrote nothing is a failure, not a cheerful ok with
      // the reason buried in the payload.
      if (result.error) return err('migrate-failed', result.error);
      return ok(result);
    },
  };
}

export function installHeartbeatRpc(
  ctx: OrchestratorDeps['ctx'] & { inject(services: string[], callback: (scoped: unknown) => void): void },
  deps: Omit<RpcDeps, 'ctx'>,
): void {
  // ── 0.1.5 适配（C21）─────────────────────────────────────────────────
  // 自定义通道 rpc.handle('/heartbeat') 在 0.1.5 的 cordis 严格服务解析下不可
  // 用：Service 把 this.ctx 固定在 client-connection 自己的上下文（其模块
  // inject 只有 ['credentials']），handle() 内部 owner.webServer.register 是在
  // 别人的 fiber 上读 webServer → `cannot get property "webServer" without
  // inject`，调用方怎么声明都救不了（现场取证 2026-09-12：合并 inject 三件套
  // + effect 包裹仍是这个错）。改走 connection.fetch.register()：在 /api 下注册
  // 精确路由，只写 connection 内部路由表、不碰任何其他服务；0.1.2 与 0.1.5 的
  // /api 共享处理器都先查精确路由再落 interceptor，两代宿主通用。浏览器认证
  // 由 /api 前缀的 requestRejection 统一把关。客户端相应改为
  // rpc.call('/api', 'heartbeat', { endpoint, ...args })。
  ctx.inject(['connection'], (scoped: unknown) => {
    const remoteCtx = scoped as {
      connection: {
        fetch: { register(route: {
          path: string;
          methods: string[];
          requestBody?: string;
          fetch(request: Request): Promise<Response>;
        }): unknown };
      };
      agents: OrchestratorDeps['ctx']['agents'];
      effect(fn: () => unknown, label?: string): () => void;
    };

    const isLive = (sessionId: string): boolean => {
      try {
        return !!remoteCtx.agents.get(sessionId);
      } catch {
        return false;
      }
    };

    // HB-19 (2026-10-17): a Map, not an object literal. `endpoints[verb]` on a
    // plain object also resolves inherited keys ("constructor", "toString",
    // "__proto__"), so a crafted verb could reach something that was never
    // registered as an endpoint. Map.get has no prototype chain.
    const endpoints = new Map<string, Endpoint>(Object.entries(buildEndpoints(deps, isLive)));

    // ── H-41 (2026-10-07): explicit dependency on the host's /api gate ────
    // This route is mounted under the host's `/api` prefix, and that prefix's
    // check is the ONLY authentication it has — the plugin keeps no credential
    // of its own. The host implements it as `connection.admit(req)`, which
    // returns `requestRejection(req)`'s verdict (Host/Origin fence + the
    // browser-auth secret; the `/api` prefix route calls it before dispatching,
    // so this exact path can never be reached without it). If a future host
    // drops or renames that check, the destructive endpoints above would be
    // reachable by anything that can POST to loopback — so fail closed on them
    // instead of guessing, and say so in the audit log once at registration.
    const gate = remoteCtx.connection as unknown as { admit?: unknown; requestRejection?: unknown };
    const hostGuarded = typeof gate.admit === 'function' || typeof gate.requestRejection === 'function';
    if (!hostGuarded) {
      try {
        appendAuditLine(deps.guard.assert(deps.paths.logsDir + '/heartbeat.jsonl'), {
          event: 'rpc_host_gate_missing',
          detail: 'connection.admit/requestRejection absent; all but the low-sensitivity read-only verbs are refused (⑦A)',
          allowed: [...GATE_SAFE_ENDPOINTS],
        });
      } catch { /* 审计失败不影响注册 */ }
    }

    const handler = async (endpoint: unknown, payload: unknown): Promise<RpcResult> => {
      const p = (payload ?? {}) as Record<string, unknown>;
      const fn = typeof endpoint === 'string' ? endpoints.get(endpoint) : undefined;
      if (!fn) return err('bad-request', `unknown endpoint ${JSON.stringify(endpoint)}`);
      if (!hostGuarded && !GATE_SAFE_ENDPOINTS.has(endpoint as string)) {
        return err('forbidden', `host gate unavailable; ${endpoint} is refused (H-41, ⑦A)`);
      }
      try {
        return await fn(p);
      } catch (e) {
        return err('internal', String(e).slice(0, 200));
      }
    };

    // RPC 信封与 /api 通道的 client-request/server-response 同构（客户端仍是
    // connection.rpc.call），端点名改走 payload.endpoint 字段。
    remoteCtx.effect(
      () => remoteCtx.connection.fetch.register({
        path: RPC_ROUTE_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request: Request): Promise<Response> => {
          let envelope: { type?: unknown; rpcId?: unknown; payload?: unknown };
          try {
            envelope = await request.json() as typeof envelope;
          } catch {
            return new Response('body is not JSON', { status: 400 });
          }
          const rpcId = envelope?.rpcId;
          if (envelope?.type !== 'client-request' || typeof rpcId !== 'string' || typeof envelope.payload !== 'object' || envelope.payload === null) {
            return new Response('invalid envelope', { status: 400 });
          }
          const p = envelope.payload as Record<string, unknown>;
          const endpoint = typeof p.endpoint === 'string' ? p.endpoint : '(missing endpoint)';
          const result = await handler(endpoint, p);
          return Response.json({ type: 'server-response', rpcId, result });
        },
      }),
      'heartbeat: rpc route',
    );
    ctx.logger.info('heartbeat: rpc route ready (%s)', RPC_ROUTE_PATH);
    try {
      appendAuditLine(deps.guard.assert(deps.paths.logsDir + '/heartbeat.jsonl'), { event: 'rpc_registered', route: RPC_ROUTE_PATH });
    } catch { /* 审计失败不影响注册 */ }
  });
}
