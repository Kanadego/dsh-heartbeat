// 进行中项目驱动的闲逛候选（批次6 / v2.5）。
//
// 纯函数层：把 projects 分区的画像条目派生成本轮搜索词、从 ProjectState
// 现算候选集、再用 effAge 确定性地挑一个。这里不落盘、不新增 keywords 字段、
// 不改画像结构；冷却与次数全部从 ProjectState.searches 现算（不在 browse.json
// 另存一套账），旧记录也不裁剪。
//
// 抽样公式刻意保留「真实年龄 × 1.5 加权」而不是排序后的加权平均：近 7 天续期
// 过的项目真实年龄被放大，8 天 × 1.5 = 12 天 > 10 天，允许真实插队（见 §5 的
// 验收口径）。

import type { PathGuard } from '../core/path-guard.js';
import type { ProfileDoc, ProfileEntry } from '../profile/types.js';
import { isActive, isClosed, type ProjectState, type ProjectsState } from '../profile/projects.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** 项目冷却：最近一次搜索后 72h 内不再作为候选。 */
export const PROJECT_COOLDOWN_HOURS = 72;
/** 单项目滚动窗口内最多的搜索次数。 */
export const PROJECT_MAX_PER_PROJECT = 3;
/** 「滚动窗口」的天数（14 天）。 */
export const PROJECT_WINDOW_DAYS = 14;
/** 每日（滚动 24h）最多发起的项目候选次数——所有项目合计。 */
export const PROJECT_MAX_PER_DAY = 2;
/** 近 N 天内续期过 -> effAge 加权。 */
export const PROJECT_RENEW_BOOST_DAYS = 7;
export const PROJECT_BOOST = 1.5;
/** 兴趣候选非空时，进入项目分支的概率。 */
export const PROJECT_PICK_P = 0.25;
/** 单个搜索词上限（按 code point 计，避免切坏代理对）。 */
export const KEYWORD_MAX_CHARS = 20;
/** 同一项目最多取几个词。 */
export const KEYWORD_MAX_PER_PROJECT = 2;

export interface ProjectKeywordSource {
  topic?: unknown;
  subTopic?: unknown;
  content?: unknown;
}

export interface ProjectCandidate {
  /** 画像条目 id（projects 分区）。 */
  id: string;
  /** 派生搜索词，顺序即画像字段优先级；至少 1 个。 */
  keywords: string[];
  /** 最近一次搜索的 epoch ms；从未搜过为 0（自然排最前）。 */
  lastWanderedMs: number;
  /** 近 PROJECT_RENEW_BOOST_DAYS 天内有过任意来源续期。 */
  renewedWithin7d: boolean;
}

export interface ProjectDailyUsage {
  used: number;
  exhausted: boolean;
}

export interface ProjectCandidateResult {
  candidates: ProjectCandidate[];
  daily: ProjectDailyUsage;
}

const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/g;
const ZERO_WIDTH = /[\u200B-\u200F\uFEFF]/g;
const QUOTES = /["'`\u2018\u2019\u201C\u201D]/g;
/** 首尾的空白与标点（Unicode P*）一起去掉；emoji 属于 S*，保留。 */
const EDGE_PUNCT = /^[\s\p{P}]+|[\s\p{P}]+$/gu;

/**
 * 单个画像字段 -> 一个干净搜索词。空/只剩标点 -> ''。
 * 清洗顺序：控制字符 -> 零宽 -> 引号/反引号 -> 折叠空白 -> 去首尾标点|空白
 * -> 按 code point 截断 -> 再修一次尾部（截断可能留下空格或标点）。
 */
export function cleanProjectKeyword(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let s = raw.replace(CONTROL_CHARS, ' ').replace(ZERO_WIDTH, '').replace(QUOTES, '');
  s = s.replace(/\s+/g, ' ').trim();
  s = s.replace(EDGE_PUNCT, '').trim();
  if (!s) return '';
  const points = Array.from(s);
  if (points.length > KEYWORD_MAX_CHARS) s = points.slice(0, KEYWORD_MAX_CHARS).join('');
  return s.replace(EDGE_PUNCT, '').trim();
}

/**
 * 派生搜索词：topic -> subTopic -> content，取前 KEYWORD_MAX_PER_PROJECT 个
 * 清洗后非空且互不相同的词，顺序保留。整条 0 词 = 该项目本轮不进候选。
 */
export function deriveProjectKeywords(entry: ProjectKeywordSource | null | undefined): string[] {
  if (!entry) return [];
  const out: string[] = [];
  for (const raw of [entry.topic, entry.subTopic, entry.content]) {
    const word = cleanProjectKeyword(raw);
    if (!word) continue;
    if (out.includes(word)) continue;
    out.push(word);
    if (out.length >= KEYWORD_MAX_PER_PROJECT) break;
  }
  return out;
}

function parseMs(value: unknown): number | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** lastWanderedAt 优先；缺失/坏值退回 searches 里最晚的一条；都没有 -> null。 */
function lastWanderMs(project: ProjectState): number | null {
  const direct = parseMs(project.lastWanderedAt);
  if (direct !== null) return direct;
  let last: number | null = null;
  for (const value of project.searches) {
    const ms = parseMs(value);
    if (ms !== null && (last === null || ms > last)) last = ms;
  }
  return last;
}

function renewedWithin(project: ProjectState, since: number): boolean {
  for (const value of Object.values(project.lastBySource)) {
    const ms = parseMs(value);
    if (ms !== null && ms >= since) return true;
  }
  return false;
}

/**
 * 候选集（按 id 升序，不截断）。过滤顺序固定：
 * 已结案 -> 休眠 -> 画像条目缺失/作废/非 projects 分区 -> 72h 冷却
 * -> 滚动 14 天满 3 次 -> 关键词派生为空。
 *
 * 每日额度与候选集分开算且不受上述过滤影响：口径是所有项目 searches 里落在
 * 最近 24h 的时间戳总数（只读，不写）。
 */
export function projectCandidates(
  state: ProjectsState,
  profile: ProfileDoc,
  now: number,
  guard: PathGuard,
  dataDir: string,
): ProjectCandidateResult {
  const byId = new Map<string, ProfileEntry>();
  for (const entry of profile.partitions?.projects?.entries ?? []) {
    if (!byId.has(entry.id)) byId.set(entry.id, entry);
  }

  const windowStart = now - PROJECT_WINDOW_DAYS * DAY_MS;
  const dayStart = now - DAY_MS;
  const boostStart = now - PROJECT_RENEW_BOOST_DAYS * DAY_MS;

  let dailyUsed = 0;
  const candidates: ProjectCandidate[] = [];

  for (const project of state.projects) {
    const searched = project.searches.map(parseMs).filter((ms): ms is number => ms !== null);
    for (const ms of searched) {
      if (ms > dayStart) dailyUsed += 1;
    }

    if (isClosed(project)) continue;
    if (!isActive(project, now, guard, dataDir)) continue;

    const entry = byId.get(project.id);
    if (!entry || entry.partition !== 'projects' || entry.validTo !== null) continue;

    const lastMs = lastWanderMs(project);
    if (lastMs !== null && now - lastMs < PROJECT_COOLDOWN_HOURS * HOUR_MS) continue;

    let recent = 0;
    for (const ms of searched) {
      if (ms > windowStart) recent += 1;
    }
    if (recent >= PROJECT_MAX_PER_PROJECT) continue;

    const keywords = deriveProjectKeywords(entry);
    if (keywords.length === 0) continue;

    candidates.push({
      id: project.id,
      keywords,
      lastWanderedMs: lastMs ?? 0,
      renewedWithin7d: renewedWithin(project, boostStart),
    });
  }

  candidates.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  return {
    candidates,
    daily: { used: dailyUsed, exhausted: dailyUsed >= PROJECT_MAX_PER_DAY },
  };
}

/**
 * 抽样：effAge = (now - lastWanderedMs) × (近 7 天续期 ? 1.5 : 1)，取最大。
 * 完全并列按 id 升序取第一个（同输入两次同结果）。rng 参数为接口预留，
 * 本项目选择是确定性的，不消费随机数。
 */
export function chooseProject(
  candidates: ProjectCandidate[],
  now: number,
  _rng: () => number = Math.random,
): ProjectCandidate | null {
  void _rng;
  let best: ProjectCandidate | null = null;
  let bestAge = Number.NEGATIVE_INFINITY;
  for (const candidate of candidates) {
    const effAge = (now - candidate.lastWanderedMs) * (candidate.renewedWithin7d ? PROJECT_BOOST : 1);
    if (effAge > bestAge || (effAge === bestAge && best !== null && candidate.id < best.id)) {
      best = candidate;
      bestAge = effAge;
    }
  }
  return best;
}
