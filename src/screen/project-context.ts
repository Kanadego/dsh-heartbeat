// 活跃项目弱上下文（批次7 · s1）：把「进行中的项目名」压成一行弱线索，交给识图提示。
//
// 本模块是**纯派生层**——读画像与项目状态，输出一个字符串（或 null）。三条边界：
//
//  1. 只读：不写文件、不写审计、不调模型、不动任何全局状态。测试会对 dataDir
//     做前后比对（文件列表 + mtime）来钉死这一点。
//  2. fail-open：buildProjectContext 吞掉所有读盘/解析异常，返回 null。项目线索
//     只是锦上添花，绝不因为一份坏状态文件把识图链路打断。
//  3. 绝不硬套：引导句与结尾句都写明「只作弱线索」，模型必须优先按画面描述。
//
// 过滤口径（顺序即优先级）：partition 不是 projects → 丢；psy/comm 显式丢
// （防御性契约，防止调用方混入）；closedAt 非空 → 丢；isActive() 为 false
// （休眠/过期）→ 丢；id 在 ProjectsState.projects 里找不到（未登记）→ 丢。
//
// 接线由 s2 负责；这里不 import 任何调用方。

import type { PathGuard } from '../core/path-guard.js';
import type { WorkspacePaths } from '../core/paths.js';
import type { ProfileEntry } from '../profile/types.js';
import { isActive, loadProjectsState, type ProjectsState } from '../profile/projects.js';
import { loadProfile, profileFilePath } from '../profile/store.js';

/** 整行（引导句 + 名字 + 结尾句）的码点上限。 */
export const PROJECT_CONTEXT_MAX_CHARS = 80;
/** 最多列出几个项目。 */
export const PROJECT_CONTEXT_MAX_ITEMS = 3;
/** 单个项目名（含省略号）的码点上限。 */
export const PROJECT_CONTEXT_MAX_NAME_CHARS = 24;

/** 引导句：明确「弱线索」定位，不让模型把项目名当成画面事实。 */
export const PROJECT_CONTEXT_INSTRUCTION = '近期项目只作弱线索：';
/** 结尾句：画面优先，画面不支持时不硬套。 */
export const PROJECT_CONTEXT_TAIL = '。先按画面如实描述，画面不支持时不要硬套。';

/** 名字之间的分隔符。 */
const ITEM_SEPARATOR = '、';
/** 超长名字的截断标记（一个码点）。 */
const ELLIPSIS = '…';

/** 码点长度（不是 UTF-16 code unit；emoji/代理对按 1 计）。 */
function codePointLength(value: string): number {
  return Array.from(value).length;
}

/**
 * 清洗一段候选名字：换行/制表先转空格，再去掉控制字符（\p{Cc}）与
 * 零宽/格式字符（\p{Cf}），连续空白折成一个，首尾 trim。
 * 不删花括号、反引号——它们不是控制字符，删了反而改内容。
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

/** 按码点截断：>24 码点 → 前 23 + '…'（总长 24）；不得劈开代理对。 */
function truncateName(value: string): string {
  const cps = Array.from(value);
  if (cps.length <= PROJECT_CONTEXT_MAX_NAME_CHARS) return value;
  return cps.slice(0, PROJECT_CONTEXT_MAX_NAME_CHARS - 1).join('') + ELLIPSIS;
}

/**
 * 一条画像条目的显示名：content 的第一个短句（按 。！？；换行切）→ subTopic
 * → topic → 空串（调用方据此丢弃该条）。每一级候选都先清洗再判空。
 */
function labelOfEntry(entry: ProfileEntry): string {
  const content = typeof entry.content === 'string' ? entry.content : '';
  const firstSentence = content.split(/[。！？；\n\r]/u)[0] ?? '';
  const fromContent = cleanLabel(firstSentence);
  if (fromContent) return truncateName(fromContent);

  const fromSubTopic = cleanLabel(entry.subTopic);
  if (fromSubTopic) return truncateName(fromSubTopic);

  const fromTopic = cleanLabel(entry.topic);
  if (fromTopic) return truncateName(fromTopic);

  return '';
}

/**
 * 从画像条目里挑出「当前活跃项目」的名字。
 *
 * - entries 按调用方给的项目分区顺序处理；最多返回 PROJECT_CONTEXT_MAX_ITEMS 条
 *   （总量上限在 compose 里还会再落实一次，两处同一常量）。
 * - state 里的项目按 id 关联；条目 id 未登记 → 不算活跃。
 * - 只读：isActive 会读 policy（settings/policy.json），TTL 缺省回落 14 天；
 *   它不会写任何文件。
 */
export function selectActiveProjectLabels(
  entries: ProfileEntry[],
  state: ProjectsState,
  now: number,
  guard: PathGuard,
  dataDir: string,
): string[] {
  const labels: string[] = [];
  if (!Array.isArray(entries)) return labels;

  const projects = Array.isArray(state?.projects) ? state.projects : [];

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;

    // 1) 分区不是 projects → 丢。psy/comm 先显式拒绝：即使调用方把别的分区
    //    混进 projects.entries，这里也不允许它们变成项目线索。
    const partition = (entry as { partition?: unknown }).partition;
    if (partition === 'psy' || partition === 'comm') continue;
    if (partition !== 'projects') continue;

    // 2) 取状态。未登记（找不到 id）→ 丢：画像里有条目不代表项目在进行中。
    const id = (entry as { id?: unknown }).id;
    if (typeof id !== 'string' || !id) continue;
    const project = projects.find((candidate) => candidate && candidate.id === id);
    if (!project) continue;

    // 3) 显式结案 → 丢（closedAt 非空；到期休眠不写 closedAt，所以这一步只认显式结案）。
    if (typeof project.closedAt === 'string' && project.closedAt.length > 0) continue;

    // 4) 休眠/过期 → 丢（now 恰好等于 activeUntil 也算休眠，由 isActive 保证）。
    let active = false;
    try {
      active = isActive(project, now, guard, dataDir);
    } catch {
      active = false; // 纯派生层不抛：单条判活失败只丢这一条
    }
    if (!active) continue;

    // 5) 名字派生；三级候选全空 → 该条无输出。
    const label = labelOfEntry(entry);
    if (!label) continue;

    labels.push(label);
    if (labels.length >= PROJECT_CONTEXT_MAX_ITEMS) break;
  }

  return labels;
}

/**
 * 把名字拼成一行弱线索。整行按**码点**限长（不是 UTF-16 长度）：
 * 按顺序拼接，拼上后超过 PROJECT_CONTEXT_MAX_CHARS 就停止——整条丢弃，
 * 绝不截半条；一条都放不下 → null。
 */
export function composeProjectContext(labels: string[]): string | null {
  const items: string[] = [];
  if (!Array.isArray(labels)) return null;

  for (const raw of labels) {
    if (items.length >= PROJECT_CONTEXT_MAX_ITEMS) break;
    if (typeof raw !== 'string') continue;
    const label = raw.trim();
    if (!label) continue;

    const nextBody = items.length === 0 ? label : items.join(ITEM_SEPARATOR) + ITEM_SEPARATOR + label;
    const nextLine = PROJECT_CONTEXT_INSTRUCTION + nextBody + PROJECT_CONTEXT_TAIL;
    if (codePointLength(nextLine) > PROJECT_CONTEXT_MAX_CHARS) break;

    items.push(label);
  }

  if (items.length === 0) return null;
  return PROJECT_CONTEXT_INSTRUCTION + items.join(ITEM_SEPARATOR) + PROJECT_CONTEXT_TAIL;
}

/**
 * 读盘 → 过滤 → 拼行。任何异常（文件读不出、状态 ok:false、画像损坏导致抛错）
 * 一律返回 null，绝不向调用方抛。严格只读。
 */
export function buildProjectContext(
  guard: PathGuard,
  paths: WorkspacePaths,
  now: number,
): string | null {
  try {
    if (!paths || typeof paths.dataDir !== 'string' || !paths.dataDir) return null;

    const doc = loadProfile(guard, profileFilePath(paths.dataDir));
    const loaded = loadProjectsState(guard, paths.dataDir);
    // 状态整体不可信（坏 JSON / 版本不认识 / 容器损坏）→ fail-open。
    // 条目级损坏由 loadProjectsState 自己降级成「丢那一条」，仍可继续。
    if (!loaded || loaded.ok === false) return null;

    const entries = doc?.partitions?.projects?.entries;
    const labels = selectActiveProjectLabels(
      Array.isArray(entries) ? entries : [],
      loaded.state,
      now,
      guard,
      paths.dataDir,
    );
    return composeProjectContext(labels);
  } catch {
    return null;
  }
}
