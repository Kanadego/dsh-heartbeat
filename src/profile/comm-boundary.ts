// 沟通边界派生（v2.5 批次8a · s1）：从画像 comm 分区里挑出「他明确反感的话题」，
// 压成短句数组，供决策轮当排除依据（「这条这轮别提」）。
//
// 本模块是**纯派生层**——读画像，输出一个短句数组。三条边界：
//
//  1. 只读：不写文件、不写审计、不调模型、不动任何全局状态。测试会对 dataDir
//     做前后比对（文件列表 + mtime）来钉死这一点。
//  2. fail-open：buildCommBoundary 吞掉所有读盘/解析异常，返回空数组 []。边界段
//     只是锦上添花，绝不因为一份坏画像把决策链路打断。
//  3. 绝不投递画像原文：输出是清洗 + 截断后的短句（每条 ≤ COMM_BOUNDARY_MAX_CHARS
//     码点），不是整份 comm 画像，也不是条目的 confidence/evidence 细节。
//
// 筛选口径（顺序即优先级）：partition 不是 comm → 丢；temporal 不是 stable → 丢；
// validTo 非 null → 丢；supersededBy 非空 → 丢；然后「约定优先 + 正则兜底」：
// subTopic === 'avoid' 直接认；否则 content 必须同时含回避标记、含话题对象词、
// 且不含行为指令语境词（三条件缺一不可）。这是**宁缺毋滥**的判据——长条目靠词表
// 硬匹配会误杀（972 字的技术条目能命中七个贬义词，纯粹因为长），所以话题词与
// 行为语境词是必须的护栏。
//
// 接线由 s3 负责；这里不 import 任何调用方。

import type { PathGuard } from '../core/path-guard.js';
import type { WorkspacePaths } from '../core/paths.js';
import type { ProfileDoc, ProfileEntry } from '../profile/types.js';
import { loadProfile, profileFilePath } from '../profile/store.js';

/** 最多几条边界。 */
export const COMM_BOUNDARY_MAX_ITEMS = 5;
/** 每条（含省略号）的码点上限。 */
export const COMM_BOUNDARY_MAX_CHARS = 60;

/** 超长短句的截断标记（一个码点）。 */
const ELLIPSIS = '…';

/**
 * 回避标记：他明确表达过「这条别再提」的词面。少一个词只让某条漏网（宁缺），
 * 多一个词才可能误杀（毋滥），所以只收足够明确的说法。
 */
const AVOID_MARKERS: readonly string[] = [
  '反感',
  '不喜欢',
  '讨厌',
  '厌恶',
  '回避',
  '忌讳',
  '不要再谈',
  '别谈',
  '不要提',
  '别提',
  '不想聊',
  '不想谈',
];

/**
 * 话题对象词：回避必须**落在话题上**才算沟通边界。没有这一条的条目多是
 * 「不喜欢他闷头干活不叫我」这类行为偏好/工作纪律，不能当成话题边界。
 */
const TOPIC_WORDS: readonly string[] = ['谈', '聊', '话题', '主题', '玩意', '番'];

/**
 * 行为指令语境词：出现即说明这条讲的是「怎么干活」而不是「别谈什么」。
 * 命中任意一个就整条丢弃——这是三条误杀防护里最关键的一条。
 */
const BEHAVIOR_WORDS: readonly string[] = [
  '干活',
  '叫我',
  '闷头',
  '改代码',
  '临时文件',
  '心事匣',
  'momo',
  '私自动手',
];

/** 约定口径：subTopic 就是这个值的条目直接认，不再过词表。 */
const AVOID_SUBTOPIC = 'avoid';

/** 码点长度（不是 UTF-16 code unit；emoji/代理对按 1 计）。 */
function codePointLength(value: string): number {
  return Array.from(value).length;
}

/** 安全取字符串字段（坏数据一律当空串，不抛）。 */
function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** 安全取数字字段（NaN/Infinity 一律当 0）。 */
function asNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** Date.parse，解析不出按 0（与需求第 7 条一致）。 */
function timeOf(value: unknown): number {
  const raw = asString(value);
  if (!raw) return 0;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * 清洗一段候选短句：换行/制表先转空格，再去掉控制字符（\p{Cc}）与
 * 零宽/格式字符（\p{Cf}），连续空白折成一个，首尾 trim。
 * 不删标点、不删括号——它们不是控制字符，删了反而改内容。
 */
function cleanLabel(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\n\r\t]+/gu, ' ')
    .replace(/\p{Cc}/gu, '')
    .replace(/\p{Cf}/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

/** 按码点截断：>60 码点 → 前 59 + '…'（总长 60）；不得劈开代理对。 */
function truncateLabel(value: string): string {
  const cps = Array.from(value);
  if (cps.length <= COMM_BOUNDARY_MAX_CHARS) return value;
  return cps.slice(0, COMM_BOUNDARY_MAX_CHARS - 1).join('') + ELLIPSIS;
}

/** 词表匹配：统一按小写比较（中文无影响，'momo' 这类拉丁词才用得上）。 */
function containsAny(haystack: string, needles: readonly string[]): boolean {
  const low = haystack.toLowerCase();
  return needles.some((needle) => low.includes(needle.toLowerCase()));
}

/**
 * 约定口径：subTopic 就是 'avoid'（严格相等，只容忍首尾空白）。
 * 不做前缀/模糊匹配——'avoidance'、'avoid-topic' 这类自定义词不算约定。
 */
function isConventionAvoid(entry: ProfileEntry): boolean {
  return asString((entry as { subTopic?: unknown }).subTopic).trim() === AVOID_SUBTOPIC;
}

/**
 * 正则兜底：回避标记 + 话题对象词 + 无行为指令语境词，三条件缺一不可。
 * 用 content 原文判（清洗只影响输出，不影响入选判断）。
 */
function matchesFallback(content: string): boolean {
  if (!content) return false;
  if (!containsAny(content, AVOID_MARKERS)) return false;
  if (!containsAny(content, TOPIC_WORDS)) return false;
  if (containsAny(content, BEHAVIOR_WORDS)) return false;
  return true;
}

/** 单条是否入选（不含排序/去重/截断）。 */
function isAvoidCandidate(entry: unknown): entry is ProfileEntry {
  if (!entry || typeof entry !== 'object') return false;
  const candidate = entry as Partial<ProfileEntry> & { partition?: unknown };

  // 1) 分区/2) 时效/3) 失效/4) 被取代：四道硬筛
  if (candidate.partition !== 'comm') return false;
  if (candidate.temporal !== 'stable') return false;
  if (candidate.validTo !== null) return false;
  if (candidate.supersededBy !== null && candidate.supersededBy !== undefined && candidate.supersededBy !== '') {
    return false;
  }

  // 5) 约定优先，6) 词表兜底
  if (isConventionAvoid(candidate as ProfileEntry)) return true;
  return matchesFallback(asString(candidate.content));
}

/**
 * 从文档里挑出「明确负面偏好」条目：已过滤、已去重（同 topic + subTopic 留最新）、
 * 已排序（confidence 降序，同值 updatedAt 降序）、已截到 COMM_BOUNDARY_MAX_ITEMS。
 * 只读，不抛：doc 为空/形状不对一律返回 []。
 */
export function selectAvoidPreferences(doc: ProfileDoc): ProfileEntry[] {
  const entries = doc?.partitions?.comm?.entries;
  if (!Array.isArray(entries)) return [];

  // 7) 冲突按最新：同 topic+subTopic 只留 updatedAt 最新的那条。
  const latest = new Map<string, ProfileEntry>();
  for (const entry of entries) {
    if (!isAvoidCandidate(entry)) continue;
    const key = JSON.stringify([asString(entry.topic), asString(entry.subTopic)]);
    const current = latest.get(key);
    if (!current || timeOf(entry.updatedAt) > timeOf(current.updatedAt)) latest.set(key, entry);
  }

  const picked = [...latest.values()];

  // 8) 排序：confidence 降序，同值 updatedAt 降序。
  picked.sort((a, b) => {
    const byConfidence = asNumber(b.confidence) - asNumber(a.confidence);
    if (byConfidence !== 0) return byConfidence;
    return timeOf(b.updatedAt) - timeOf(a.updatedAt);
  });

  // 9) 截到上限。
  return picked.slice(0, COMM_BOUNDARY_MAX_ITEMS);
}

/**
 * 一条条目的短句：content 的第一个短句（按 。！？；换行切）→ subTopic → topic
 * → 空串（调用方据此丢弃该条）。每一级候选都先清洗再判空。
 */
function labelOfEntry(entry: ProfileEntry): string {
  const content = asString((entry as { content?: unknown }).content);
  const firstSentence = content.split(/[。！？；\n\r]/u)[0] ?? '';
  const fromContent = cleanLabel(firstSentence);
  if (fromContent) return truncateLabel(fromContent);

  const fromSubTopic = cleanLabel((entry as { subTopic?: unknown }).subTopic);
  if (fromSubTopic) return truncateLabel(fromSubTopic);

  const fromTopic = cleanLabel((entry as { topic?: unknown }).topic);
  if (fromTopic) return truncateLabel(fromTopic);

  return '';
}

/**
 * 把条目压成短句数组：逐条做三级派生 + 码点截断，空句丢弃，最多
 * COMM_BOUNDARY_MAX_ITEMS 条。空数组输入返回 []（不是 null）——调用方据此
 * 完全不输出该节。
 */
export function composeCommBoundary(entries: ProfileEntry[]): string[] {
  const lines: string[] = [];
  if (!Array.isArray(entries)) return lines;

  for (const entry of entries) {
    if (lines.length >= COMM_BOUNDARY_MAX_ITEMS) break;
    if (!entry || typeof entry !== 'object') continue;
    const line = labelOfEntry(entry);
    if (!line) continue; // 三级候选全空 → 该条丢弃，不输出空串
    lines.push(line);
  }

  return lines;
}

/**
 * 读盘 → 过滤 → 压行。任何异常（文件读不出、画像损坏导致抛错）一律返回 []，
 * 绝不向调用方抛。严格只读。
 */
export function buildCommBoundary(guard: PathGuard, paths: WorkspacePaths): string[] {
  try {
    if (!paths || typeof paths.dataDir !== 'string' || !paths.dataDir) return [];
    const doc = loadProfile(guard, profileFilePath(paths.dataDir));
    return composeCommBoundary(selectAvoidPreferences(doc));
  } catch {
    return [];
  }
}
