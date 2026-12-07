// 项目搜索记录的唯一写入口（v2.5 批次6 · w2）。
//
// 批次4 把 ProjectState.searches / lastWanderedAt 建好了却一直「只存不用」——
// 没有任何写入路径。本模块补上这条通道：**调用一次 = journal 恰多一行，投影
// seq +1，重放得到同一状态**。冷却/额度/3 次 14 天这类 eligibility 判断属于
// 调用方（s1），本模块只负责「确实发起了一次搜索」这一个事实的落盘。
//
// 三条硬边界（评审会按这里查）：
// 1. 只走 commitOps——journal 先落、投影后跟，与其它写路径共用同一条链；
//    applyProjectEvents 是 live 与 replay 唯一的归约函数，这里不许另开实现。
// 2. at 一律由调用方给 epoch ms，转成 ISO 再进事件；模型碰不到时间字段。
// 3. 审计只记 event/runId/id，**绝不写关键词/查询词**——审计文件是明文。

import path from 'node:path';
import type { PathGuard } from '../core/path-guard.js';
import { appendAuditLine } from '../core/audit-log.js';
import type { Policy } from '../config/schema.js';
import type { ProfileSchema } from './schema.js';
import { commitOps } from './commit.js';
import { applyWander, findProject, isClosed, loadProjectsState } from './projects.js';
import type { ProjectEvent } from './types.js';

export type RecordProjectSearchResult =
  | { ok: true; changed: boolean }
  | { ok: false; reason: string };

export interface RecordProjectSearchOptions {
  /** 搜索发生的时刻（epoch ms）。由调用方（编排层）传入，本模块不取 now。 */
  at: number;
  runId: string;
  policy: Policy;
  /** 画像 schema 白名单；本调用不带画像 op，仅透传给 commitOps 的既有签名。 */
  schema?: ProfileSchema;
}

/**
 * 记录一次真实发起的项目搜索。
 *
 * 拒绝面（一律 **不写 journal**，也不硬造项目条目）：
 *  - id 为空 / at 不是有限数；
 *  - projects-state.json 不可用（loadProjectsState ok:false）——脏状态下写搜索
 *    记录会污染权威账；
 *  - 目标项目不存在，或已结案（applyWander 本来也会忽略，这里提前给出原因）。
 *
 * journal 落盘失败时让 commitOps 的异常原样抛出，不吞。
 */
export function recordProjectSearch(
  guard: PathGuard,
  dataDir: string,
  id: string,
  opts: RecordProjectSearchOptions,
): RecordProjectSearchResult {
  const projectId = typeof id === 'string' ? id.trim() : '';
  if (!projectId) return { ok: false, reason: '项目 id 为空' };
  const { at } = opts;
  if (typeof at !== 'number' || !Number.isFinite(at)) {
    return { ok: false, reason: `搜索时间不可用：${String(at)}` };
  }

  const loaded = loadProjectsState(guard, dataDir);
  if (!loaded.ok) {
    return { ok: false, reason: `项目状态不可用：${loaded.reason ?? '状态文件无法解析'}` };
  }
  const project = findProject(loaded.state, projectId);
  if (!project) return { ok: false, reason: `项目不存在：${projectId}` };
  if (isClosed(project)) return { ok: false, reason: `项目已结案：${projectId}` };

  const atIso = new Date(at).toISOString();
  // 投影是否真的变化（同一 at 重复调用 → false），用于调用方观测幂等。
  const changed = applyWander(project, atIso) !== project;
  const event: ProjectEvent = { type: 'wander', id: projectId, at: atIso };
  commitOps(guard, dataDir, [], {
    runId: opts.runId,
    policy: opts.policy,
    now: at,
    ...(opts.schema ? { schema: opts.schema } : {}),
    projectEvents: [event],
  });

  // 审计：只记事件名 / runId / 项目 id。绝不写关键词（查询词只存在于调用方，
  // 本模块连字段都不接受）。
  appendAuditLine(path.join(dataDir, 'logs', 'heartbeat.jsonl'), {
    event: 'project_wander',
    runId: opts.runId,
    id: projectId,
  });

  return { ok: true, changed };
}
