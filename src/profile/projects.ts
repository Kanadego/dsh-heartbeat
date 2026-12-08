// 进行中项目状态（projects-state.json）的**形状与纯逻辑**。
//
// 三条必须记住的边界（DESIGN-NEXT §3.1 / §7 / §9-F20）：
//
// 1. 本文件不是权威。journal 才是权威；projects-state.json 只是带 seq 水位的
//    **可重建投影**——落后就重放尾部、损坏就丢弃重建、没有 journal 就视为空项目集。
//    所以这里没有任何回放/落盘编排，只有形状、校验与纯函数。
// 2. 画像条目（ProfileDoc / ProfileEntry）一个字段都不动：不在 ProfileEntry 上加
//    activeUntil / 结案标记。寿命状态全部住在本模块的状态文件里。
// 3. TTL：满档常量 PROJECTS_TTL_DAYS（批次4 写死的值）仍是默认；批次5 已按
//    批次5 计划接线——policy 用户层 profile.projectsTtlDays（1–60，见
//    resolveProjectsTtlDays），screen/browse 半档 HALF_TTL_DAYS 保持写死。
//
// 另外两条实现口径（评审会按这里查）：
//
// 4. **模型自产内容不续期**。本模块不认识「谁说的」——它只执行一个前提：调用方传入的
//    touches 已经过 TOUCH 入口的五条校验（本项目/本轮授权的 evidence、可信时间戳、
//    允许的来源 kind）。模块内部不编造、也不猜测来源可信度，否则同一份证据会在两处
//    各有一套判定。时间取证据时间，不取调用方时间。
// 5. 到期只休眠，永不写 closedAt；结案只走显式入口（面板 / RPC / 陪伴会话工具）。

import fs from 'node:fs';
import path from 'node:path';
import type { PathGuard } from '../core/path-guard.js';
import type { ProjectEvent } from './types.js';
import { loadJson, saveJson } from '../vault/vault.js';
import { USER_POLICY_FILE } from '../config/load.js';

/** 数据文件名（dataDir 相对）——burn-list / migrate / store 都会引用这个常量，别写成内联字符串。 */
export const PROJECTS_STATE_FILE = 'projects-state.json';
export const PROJECTS_STATE_VERSION = 1;

/** 完整 TTL：chat / hand / ledger（DESIGN §9-B4）。 */
export const PROJECTS_TTL_DAYS = 14;
/** 半 TTL：screen / browse，且不参与结案判断（DESIGN §9-B4）。 */
export const HALF_TTL_DAYS = 7;
/** 面板可调的项目活跃 TTL 缺省（DESIGN-NEXT §9-B3）：即 PROJECTS_TTL_DAYS 的值，
 *  单独导出给 resolveProjectsTtlDays 当回默认用——一处口径，两处引用。 */
export const PROJECTS_TTL_DEFAULT = PROJECTS_TTL_DAYS;
/** policy 用户层可调上限（DESIGN-NEXT §9-B3）：[1, 60]，越界一律回默认。 */
const PROJECTS_TTL_MAX_DAYS = 60;
/** 单轮 TOUCH 上限（DESIGN §9-B5），TOUCH 入口直接引用它。 */
export const MAX_TOUCHES_PER_RUN = 3;

const DAY_MS = 86_400_000;

export const PROJECT_SOURCES = ['chat', 'hand', 'ledger', 'screen', 'browse'] as const;
export type ProjectSource = (typeof PROJECT_SOURCES)[number];

/**
 * 面板可调的项目活跃 TTL（DESIGN-NEXT §9-B3）：读 policy 用户层
 * profile.projectsTtlDays，[1, 60]，越界/损坏/缺失一律回默认 14。
 * 读法照 `src/profile/snapshot.ts` 的 resolveRetentionDays——不进 Policy
 * 类型、不过 assertPolicy，fail-open：TTL 档位错误只影响窗口计算，不值得
 * fail-closed 拦启动（批次4 在头注释里预留的就是这条路）。
 */
export function resolveProjectsTtlDays(guard: PathGuard, dataDir: string): number {
  const file = path.join(dataDir, 'settings', USER_POLICY_FILE);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(guard.assert(file), 'utf8'));
  } catch {
    return PROJECTS_TTL_DEFAULT;
  }
  const v = (raw as { profile?: { projectsTtlDays?: unknown } } | null)?.profile?.projectsTtlDays;
  if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v) || v < 1 || v > PROJECTS_TTL_MAX_DAYS) {
    return PROJECTS_TTL_DEFAULT;
  }
  return v;
}

/** 该来源计几天 TTL。批次5 起 chat/hand/ledger 读 policy 现值（screen/browse 恒半档）。 */
export function ttlDaysFor(source: ProjectSource, guard: PathGuard, dataDir: string): number {
  switch (source) {
    case 'chat':
    case 'hand':
    case 'ledger':
      return resolveProjectsTtlDays(guard, dataDir);
    case 'screen':
    case 'browse':
      // 半档不参与面板调节（DESIGN-NEXT §9-B4 没给调节项），保持写死。
      return HALF_TTL_DAYS;
    default:
      // 越界输入（JSON 里混进的未知来源）不抛，按满 TTL 兜底；真来源永远走上面两支。
      return resolveProjectsTtlDays(guard, dataDir);
  }
}

export type ProjectClosedBy = 'panel' | 'rpc' | 'chat-tool';

const CLOSED_BY = ['panel', 'rpc', 'chat-tool'] as const;

export interface ProjectState {
  /** 画像条目 id（projects 分区的 ProfileEntry.id）——不复制正文。 */
  id: string;
  /** 每来源最近一次有效提及的时间（ISO 8601）。缺来源就是没有该键。 */
  lastBySource: Partial<Record<ProjectSource, string>>;
  /** 最近一次真正发起搜索的时间（ISO），从未搜过为 null。批次4 只存不用。 */
  lastWanderedAt: string | null;
  /** 结案时间；null = 未结案。到期只休眠，永不写这里。 */
  closedAt: string | null;
  closedBy: ProjectClosedBy | null;
  /** 真实发起过搜索的时间戳（ISO，升序）。批次4 只存不用，给批次5 的 3 次/14 天、2 次/24h 口径。 */
  searches: string[];
}

export interface ProjectsState {
  version: number;
  /** 已消费的 journal 记录条数（自基端起算），投影落后/重放的判据。 */
  seq: number;
  /** 按 id 升序，保证序列化确定。 */
  projects: ProjectState[];
}

export type ProjectStatus = 'active' | 'dormant' | 'closed';

/** 状态文件里只认这一种时间形状：ISO 8601，必须带时区（Z 或 ±hh:mm）。 */
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function asTimeMs(value: unknown): number | null {
  if (typeof value !== 'string' || !ISO_RE.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function isProjectSource(value: unknown): value is ProjectSource {
  return typeof value === 'string' && (PROJECT_SOURCES as readonly string[]).includes(value);
}

function isClosedBy(value: unknown): value is ProjectClosedBy {
  return typeof value === 'string' && (CLOSED_BY as readonly string[]).includes(value);
}

function orderedLastBySource(input: Partial<Record<ProjectSource, string>>): Partial<Record<ProjectSource, string>> {
  const out: Partial<Record<ProjectSource, string>> = {};
  for (const source of PROJECT_SOURCES) {
    const at = input[source];
    if (typeof at === 'string') out[source] = at;
  }
  return out;
}

function byIdAsc(a: ProjectState, b: ProjectState): number {
  // 不locale：序列化确定性要求与运行环境的 locale 无关。
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

/** 把一条项目规约成固定键序（键序 = 接口声明序）。 */
function canonicalProject(project: ProjectState): ProjectState {
  return {
    id: project.id,
    lastBySource: orderedLastBySource(project.lastBySource),
    lastWanderedAt: project.lastWanderedAt,
    closedAt: project.closedAt,
    closedBy: project.closedBy,
    searches: [...project.searches],
  };
}

/** 序列化确定：projects 按 id 升序、lastBySource 键序按 PROJECT_SOURCES。写盘与解析都过它。 */
function canonicalState(state: ProjectsState): ProjectsState {
  return {
    version: PROJECTS_STATE_VERSION,
    seq: state.seq,
    projects: state.projects.map(canonicalProject).sort(byIdAsc),
  };
}

export function emptyProjectsState(): ProjectsState {
  return { version: PROJECTS_STATE_VERSION, seq: 0, projects: [] };
}

interface ParsedProject {
  project: ProjectState | null;
  notes: string[];
}

/** 单条解析：坏条目 → project:null（丢弃，不算错误）。 */
function parseProject(entry: unknown): ParsedProject {
  const notes: string[] = [];
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    return { project: null, notes: ['丢了一条非对象条目'] };
  }
  const raw = entry as Record<string, unknown>;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) return { project: null, notes: ['丢了一条缺 id 的条目'] };

  const lastBySource: Partial<Record<ProjectSource, string>> = {};
  const rawTimes = raw.lastBySource;
  if (rawTimes !== undefined && rawTimes !== null) {
    if (typeof rawTimes !== 'object' || Array.isArray(rawTimes)) {
      notes.push(`${id}: lastBySource 不是对象，按无来源处理`);
    } else {
      const table = rawTimes as Record<string, unknown>;
      for (const [key, value] of Object.entries(table)) {
        // 未知来源键静默丢弃，且不因此 ok:false（前向兼容：新版本写的来源老版本要能读）。
        if (!isProjectSource(key)) continue;
        if (asTimeMs(value) === null) {
          // 这里的选择是「丢该键」而不是「丢整条」：一条坏时间只损失一个来源的 TTL，
          // 不至于把一个项目从活跃窗口里整个抹掉。
          notes.push(`${id}: 丢弃无法解析的 ${key} 时间`);
          continue;
        }
        lastBySource[key] = value as string;
      }
    }
  }

  let lastWanderedAt: string | null = null;
  if (raw.lastWanderedAt !== undefined && raw.lastWanderedAt !== null) {
    if (asTimeMs(raw.lastWanderedAt) === null) notes.push(`${id}: lastWanderedAt 不可解析，置 null`);
    else lastWanderedAt = raw.lastWanderedAt as string;
  }

  let closedAt: string | null = null;
  if (raw.closedAt !== undefined && raw.closedAt !== null) {
    // 同样选择「丢该键」：坏闭案时间按未结案处理（宁可多留一个活跃条目，
    // 也不要凭一个读不懂的时间戳把它标成已结案）。
    if (asTimeMs(raw.closedAt) === null) notes.push(`${id}: closedAt 不可解析，按未结案处理`);
    else closedAt = raw.closedAt as string;
  }

  let closedBy: ProjectClosedBy | null = null;
  if (closedAt !== null && isClosedBy(raw.closedBy)) closedBy = raw.closedBy;
  else if (closedAt !== null && raw.closedBy !== undefined && raw.closedBy !== null) {
    notes.push(`${id}: closedBy 不是面板/RPC/陪伴会话之一，置 null`);
  }

  const searches: string[] = [];
  if (raw.searches !== undefined && raw.searches !== null) {
    if (!Array.isArray(raw.searches)) {
      notes.push(`${id}: searches 不是数组，按空数组处理`);
    } else {
      const kept: { at: string; ms: number }[] = [];
      for (const item of raw.searches) {
        const ms = asTimeMs(item);
        if (ms === null) {
          notes.push(`${id}: 丢弃无法解析的搜索时间`);
          continue;
        }
        kept.push({ at: item as string, ms });
      }
      kept.sort((a, b) => a.ms - b.ms).forEach((k) => searches.push(k.at));
    }
  }

  return {
    project: { id, lastBySource: orderedLastBySource(lastBySource), lastWanderedAt, closedAt, closedBy, searches },
    notes,
  };
}

/**
 * 严格解析：任意 unknown → 合法状态 + 诊断。未知字段丢弃、坏条目丢弃、不算错误。
 *
 * ok=false 只留给「这份文件整体不可信」的情形：不是对象、版本号不认识、seq 不是
 * 非负整数、projects 不是数组。其余（坏条目、未知来源键、坏时间、坏 searches、重复 id）
 * 走诊断通道（reason / notes），不改 ok——条目级损坏只丢那一条，不该让整份状态作废。
 * 任何情况下都不抛异常。
 */
export function parseProjectsState(raw: unknown): { state: ProjectsState; ok: boolean; reason?: string } {
  const issues: string[] = [];
  const notes: string[] = [];
  const reasonOf = () => {
    const all = [...issues, ...notes];
    return all.length ? all.join('；') : undefined;
  };
  const fail = (reason: string) => ({ state: emptyProjectsState(), ok: false, reason });

  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return fail('状态文件不是 JSON 对象');

  const obj = raw as Record<string, unknown>;
  if (obj.version !== PROJECTS_STATE_VERSION) {
    return fail(`未知版本 ${String(obj.version)}（当前支持 ${PROJECTS_STATE_VERSION}），按空态处理`);
  }

  let seq = 0;
  if (obj.seq !== undefined) {
    const value = obj.seq;
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0) seq = value;
    else {
      seq = 0;
      issues.push(`seq 不是非负整数（${String(value)}），已归 0`);
    }
  }

  const projects: ProjectState[] = [];
  const seen = new Set<string>();
  let duplicates = 0;
  if (obj.projects !== undefined) {
    if (!Array.isArray(obj.projects)) {
      issues.push('projects 不是数组，按空集处理');
    } else {
      for (const entry of obj.projects) {
        const parsed = parseProject(entry);
        notes.push(...parsed.notes);
        const project = parsed.project;
        if (!project) continue;
        if (seen.has(project.id)) {
          duplicates += 1;
          continue; // 保留第一条
        }
        seen.add(project.id);
        projects.push(project);
      }
      // 重复 id 只在 reason 里记一句、不改 ok：文件仍可用，保留第一条即可。
      if (duplicates > 0) notes.push(`出现 ${duplicates} 个重复 id，已保留第一条`);
    }
  }

  return {
    state: canonicalState({ version: PROJECTS_STATE_VERSION, seq, projects }),
    ok: issues.length === 0,
    reason: reasonOf(),
  };
}

/** 读盘：不存在 → 空态 ok:true；解析失败 → 空态 ok:false（调用方负责审计一行并重建）。 */
export function loadProjectsState(
  guard: PathGuard,
  dataDir: string,
): { state: ProjectsState; ok: boolean; exists: boolean; reason?: string } {
  const file = path.join(dataDir, PROJECTS_STATE_FILE);
  let exists = false;
  try {
    exists = fs.existsSync(file);
  } catch {
    exists = false;
  }
  if (!exists) return { state: emptyProjectsState(), ok: true, exists: false };

  // loadJson 对「明文坏 JSON」返回 null，对「KHBV2 容器损坏 / 换了主密钥」会抛；
  // 两种都是「文件在、但读不出状态」，一律按 ok:false 上报，别当成空库覆盖掉。
  let raw: unknown = null;
  try {
    raw = loadJson<unknown>(guard, file);
  } catch (err) {
    return {
      state: emptyProjectsState(),
      ok: false,
      exists: true,
      reason: `状态文件读取失败：${(err as Error).message}`,
    };
  }
  if (raw === null || raw === undefined) {
    return { state: emptyProjectsState(), ok: false, exists: true, reason: '状态文件不是可解析的 JSON' };
  }
  const parsed = parseProjectsState(raw);
  return { state: parsed.state, ok: parsed.ok, exists: true, ...(parsed.reason ? { reason: parsed.reason } : {}) };
}

/** 加密原子写（vault.loadJson / saveJson 即 KHBV2），只写这一个文件。
 *
 *  LOCK: 本函数不拿锁 —— projects-state.json 是 journal 的投影，写它与写
 *  journal / profile.json 必须同一把锁（store.ts 的 profile 写锁）。入口要么是
 *  persistWithJournal / rebuildProfile / restoreAt / snapshotProfile（已持锁），
 *  要么是 syncProjectsState 的 tryProfileWriteLock（忙则降级跳过）。新调用点
 *  必须先确认自己在这两条路径之一，别直接裸调。 */
export function saveProjectsState(guard: PathGuard, dataDir: string, state: ProjectsState): void {
  saveJson(guard, path.join(dataDir, PROJECTS_STATE_FILE), canonicalState(state));
}

/** 该项目的活跃截止时刻（epoch ms）= max(每个已记来源的 lastBySource + 该来源 TTL)。无来源 → 0。
 *  批次5：TTL 档位现读 policy（guard+dataDir 必传，编译期挡住漏传的调用点）。 */
export function activeUntilOf(project: ProjectState, guard: PathGuard, dataDir: string): number {
  let until = 0;
  for (const source of PROJECT_SOURCES) {
    const at = project.lastBySource[source];
    const ms = asTimeMs(at);
    if (ms === null) continue;
    const candidate = ms + ttlDaysFor(source, guard, dataDir) * DAY_MS;
    if (candidate > until) until = candidate;
  }
  return until;
}

/** 未结案 && now < activeUntilOf（相等即休眠）。 */
export function isActive(project: ProjectState, now: number, guard: PathGuard, dataDir: string): boolean {
  if (isClosed(project)) return false;
  return now < activeUntilOf(project, guard, dataDir);
}

/** 未结案 && now >= activeUntilOf（等于就是休眠，别再留一格歧义）。 */
export function isDormant(project: ProjectState, now: number, guard: PathGuard, dataDir: string): boolean {
  if (isClosed(project)) return false;
  return now >= activeUntilOf(project, guard, dataDir);
}

export function isClosed(project: ProjectState): boolean {
  return project.closedAt !== null;
}

export function statusOf(project: ProjectState, now: number, guard: PathGuard, dataDir: string): ProjectStatus {
  if (isClosed(project)) return 'closed';
  return isActive(project, now, guard, dataDir) ? 'active' : 'dormant';
}

/**
 * 纯函数：把一次有效提及写进 lastBySource（只认本函数列入的来源，时间取证据时间而非调用方时间）。
 *
 * 只取 max：同一来源给一个更早的时间不会把已有时间改小。其它字段（closedAt /
 * lastWanderedAt / searches）一个都不碰，也不新增键。
 */
export function applyTouch(
  project: ProjectState,
  touches: { source: ProjectSource; at: string }[],
): ProjectState {
  if (!Array.isArray(touches) || touches.length === 0) return project;
  let changed = false;
  const next: Partial<Record<ProjectSource, string>> = { ...project.lastBySource };
  for (const touch of touches) {
    if (!touch || !isProjectSource(touch.source)) continue;
    const atMs = asTimeMs(touch.at);
    if (atMs === null) continue;
    const prevMs = asTimeMs(next[touch.source]);
    if (prevMs !== null && prevMs >= atMs) continue;
    next[touch.source] = touch.at;
    changed = true;
  }
  if (!changed) return project;
  return { ...project, lastBySource: orderedLastBySource(next) };
}

/** 纯函数：结案。已结案时原样返回（幂等），不清 lastBySource。 */
export function applyClose(project: ProjectState, at: string, by: ProjectClosedBy): ProjectState {
  if (isClosed(project)) return project;
  return { ...project, closedAt: at, closedBy: by };
}

/** 纯函数：唤醒。未结案时原样返回（幂等），保留 id / lastBySource / lastWanderedAt / searches。 */
export function applyWake(project: ProjectState, at: string): ProjectState {
  // 唤醒时刻属于 journal 事件，投影里没有 wokenAt 字段（不新增字段），所以 at 只做接口对齐。
  void at;
  if (!isClosed(project)) return project;
  return { ...project, closedAt: null, closedBy: null };
}

/**
 * 纯函数：记录一次真实发起的搜索。
 *
 * 批次6 的契约（DESIGN-NEXT §9 的 3 次/14 天、2 次/24h 口径在读取时算）：
 *  - 已结案 → 原样返回（结案后不再刷搜索记录，与 applyTouch 一致）；
 *  - at 不是合法 ISO（复用 asTimeMs）→ 原样返回；
 *  - lastWanderedAt = max(现有, at)，按毫秒比，相等保持不变（不改字符串形态）；
 *  - searches：按时间升序插入；同一毫秒已存在则**幂等不重复**；**不裁剪**旧记录
 *    ——窗口在读取时算，这样重放不依赖「写入时的 now」，状态可确定性重建；
 *  - 其它字段（lastBySource / closedAt / closedBy）一个都不碰，也不新增键；
 *  - 不改入参：无变化返回原引用，有变化返回浅拷贝（searches 是新数组）。
 */
export function applyWander(project: ProjectState, at: string): ProjectState {
  if (isClosed(project)) return project;
  const atMs = asTimeMs(at);
  if (atMs === null) return project;

  let changed = false;
  const prevMs = asTimeMs(project.lastWanderedAt);
  const lastWanderedAt = prevMs !== null && prevMs >= atMs ? project.lastWanderedAt : at;
  if (lastWanderedAt !== project.lastWanderedAt) changed = true;

  // 已存 searches 由 parse/canonical 保证升序；此处只找插入点并判重。
  const searches = [...project.searches];
  let insertAt = searches.length;
  let duplicate = false;
  for (let i = 0; i < searches.length; i++) {
    const ms = asTimeMs(searches[i]);
    if (ms === null) continue; // 防御：坏条目留在原位，不因它改变判重
    if (ms === atMs) {
      duplicate = true;
      break;
    }
    if (ms > atMs) {
      insertAt = i;
      break;
    }
  }
  if (!duplicate) {
    searches.splice(insertAt, 0, at);
    changed = true;
  }

  if (!changed) return project;
  return { ...project, lastWanderedAt, searches };
}

export function findProject(state: ProjectsState, id: string): ProjectState | undefined {
  return state.projects.find((project) => project.id === id);
}

/**
 * 纯函数归约：把一批事件应用到 state，返回新 state（不改入参）。
 *
 * live 写路径与 journal replay **必须共用这一个函数**，否则两条路会分叉。
 *  - touch：state 里没有该 id → 新建一条空 ProjectState（lastBySource 只含本次来源，
 *    lastWanderedAt=null，closedAt=null，closedBy=null，searches=[]）；已结案的 id 忽略该事件。
 *    时间用事件里代码取好的 at，本函数不碰 now、不判未来时间。
 *  - close：已结案 → 忽略（幂等）；未结案 → closedAt=at、closedBy=by。id 不存在 → 忽略。
 *  - wake：未结案 → 忽略（幂等）；已结案 → closedAt=null、closedBy=null。id 不存在 → 忽略。
 *  - wander：id 不存在 → 忽略（搜索记录只给已存在的项目，不新建空条目）；
 *    存在 → applyWander（结案/坏时间由它自己忽略）。
 *
 * seq 不在这里动：它是「已消费的 journal 记录条数」水位，由写入方（persistWithJournal）
 * 与重放方各自按同一条语义推进。本函数只归约项目内容。
 */
export function applyProjectEvents(state: ProjectsState, events: ProjectEvent[]): ProjectsState {
  if (!Array.isArray(events) || events.length === 0) return state;

  let byId = new Map<string, ProjectState>(state.projects.map((project) => [project.id, project]));
  let changed = false;

  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    const id = typeof (event as { id?: unknown }).id === 'string' ? (event as { id: string }).id.trim() : '';
    if (!id) continue;
    const current = byId.get(id);

    switch (event.type) {
      case 'touch': {
        if (current && isClosed(current)) break; // 已结案：忽略该事件
        const touches = Array.isArray(event.touches) ? event.touches : [];
        const base: ProjectState = current ?? {
          id,
          lastBySource: {},
          lastWanderedAt: null,
          closedAt: null,
          closedBy: null,
          searches: [],
        };
        // applyTouch 只取 max、不碰其它字段；来源/时间形状由它自己再筛一遍。
        const next = applyTouch(
          base,
          touches.map((touch) => ({ source: touch.source, at: touch.at })),
        );
        if (next !== base || !current) {
          byId.set(id, next);
          changed = true;
        }
        break;
      }
      case 'close': {
        if (!current) break; // id 不存在：忽略
        const next = applyClose(current, event.at, event.by);
        if (next !== current) {
          byId.set(id, next);
          changed = true;
        }
        break;
      }
      case 'wake': {
        if (!current) break; // id 不存在：忽略
        const next = applyWake(current, event.at);
        if (next !== current) {
          byId.set(id, next);
          changed = true;
        }
        break;
      }
      case 'wander': {
        if (!current) break; // id 不存在：忽略（不新建空条目）
        const next = applyWander(current, event.at);
        if (next !== current) {
          byId.set(id, next);
          changed = true;
        }
        break;
      }
      default:
        break; // 未知事件类型：前向兼容，忽略
    }
  }

  if (!changed) return state;
  return canonicalState({
    version: PROJECTS_STATE_VERSION,
    seq: state.seq,
    projects: [...byId.values()],
  });
}
