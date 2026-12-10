// projects list/close/wake as a MODEL TOOL (批次5 s1, DESIGN-NEXT §8 第211行 /
// §9-B7 第285行): the COMPANION session(s) — the targets in
// data/settings/bindings.json that the heartbeat observes or delivers into —
// can see ongoing projects, close one (写 CLOSE), wake a closed one (写 WAKE)
// and refresh a dormant one (写 TOUCH 续期). The ENGINE ROOM never gets this
// tool: its preset allow-list is a whitelist (agent-runtime.ts:152) AND the
// gate below rejects homeSessionId outright, even if extraTools forces
// `projects` into its preset (DESIGN-NEXT §9-B7: 引擎室不做结案判定)。
// homeSessionId 就是引擎室（agent-runtime.ts:402 rotateHome、person-tool.ts:182
// 同一把锁）；陪伴会话是 bindings 里的目标（delivery.ts:150 把 home 排除在
// 投递目标外）——这两把锁以前写反了，别再写回去。
//
// Same plain-object registration shape as the excerpt tool (excerpt/tool.ts):
// no @deepseek-ai/dsh-tools import. Writes go through commitOps — the single
// write exit — with EMPTY profile ops and only projectEvents, so CLOSE/WAKE
// land as journal events (the authority) and the encrypted projects-state.json
// projection follows via persistWithJournal → writeProjectsProjection
// (store.ts:650). The model NEVER passes time: at comes from deps.getNow().

import type { PathGuard } from '../core/path-guard.js';
import type { Policy } from '../config/schema.js';
import { isSubagentSession } from '../core/session-gate.js';
import { loadBindings } from '../core/bindings.js';
import { homeSessionId, type HostSession } from '../core/orchestrator.js';
import type { WorkspacePaths } from '../core/paths.js';
import { appendAuditLine } from '../core/audit-log.js';
import { commitOps } from './commit.js';
import { loadProfile, profileFilePath } from './store.js';
import {
  activeUntilOf,
  findProject,
  loadProjectsState,
  statusOf,
  type ProjectClosedBy,
  type ProjectState,
} from './projects.js';
import { PARTITIONS } from './types.js';

export interface ProjectsToolDeps {
  guard: PathGuard;
  dataDir: string;
  /** commitOps needs the live policy (same precedent as person-tool
   *  ProfileToolDeps, src/profile/person-tool.ts:52). */
  policy: Policy;
  getNow: () => number;
  /** 执行期门禁（P0-3 模式，与 person-tool 的执行期检查同构）。The tool serves
   *  the COMPANION session, so the gate is "a bindings.json target session
   *  (observe or deliver) AND not a subagent" — NOT the engine room's verdict;
   *  the engine room (homeSessionId) is rejected even when it is bound.
   *  Omitted on hosts that cannot resolve a session — then a session-less
   *  execute keeps working (tests, direct callers). */
  isCompanionSession?(session: { id?: string }): boolean;
  /** 拒绝时审计（event: 'projects_tool_blocked'）。 */
  onBlocked?(sessionId: string | null): void;
}

interface ProjectsToolArgs {
  action?: unknown;
  id?: unknown;
  includeClosed?: unknown;
  limit?: unknown;
}

interface ExecContext {
  agent?: { session?: { id?: string } };
}

const RUN_ID = 'projects-tool';
/** List clamping (person_read 同款): default 20, hard cap 50. */
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

function fail(reason: string, hint?: string): { ok: false; reason: string; hint?: string; message: string } {
  return { ok: false, reason, ...(hint ? { hint } : {}), message: hint ? `${reason}。${hint}` : reason };
}

function clean(v: unknown): string {
  return String(v ?? '').trim();
}

/** Audit sink that must never break the tool (charter: stable metadata only —
 *  只写 id 与 by，绝不写 topic/content）。 */
function audit(deps: ProjectsToolDeps, entry: Record<string, unknown>): void {
  try {
    appendAuditLine(deps.dataDir + '/logs/heartbeat.jsonl', entry);
  } catch { /* audit must never break the tool */ }
}

/** 画像 doc 现读（不许缓存），在 projects 分区找条目；同 id 落在别的分区也
 *  要报出来，别静默当不存在。 */
function findEntry(deps: ProjectsToolDeps, id: string):
  | { entry: { validTo: string | null }; partition: string }
  | { missing: true }
  | { wrongPartition: string } {
  const doc = loadProfile(deps.guard, profileFilePath(deps.dataDir));
  for (const partition of PARTITIONS) {
    const entry = doc.partitions[partition]?.entries.find((e) => e.id === id);
    if (!entry) continue;
    if (partition !== 'projects') return { wrongPartition: partition };
    return { entry, partition };
  }
  return { missing: true };
}

/** 把一条 ProjectState + 画像条目拼成一行 list 输出（activeUntil 0 → null）。 */
function rowOf(project: ProjectState, now: number, guard: PathGuard, dataDir: string, entry?: { topic: string; subTopic: string; content: string }): Record<string, unknown> {
  const until = activeUntilOf(project, guard, dataDir);
  return {
    id: project.id,
    status: statusOf(project, now, guard, dataDir),
    topic: entry?.topic ?? '',
    subTopic: entry?.subTopic ?? '',
    content: entry?.content ?? '',
    closedAt: project.closedAt,
    closedBy: project.closedBy,
    activeUntil: until === 0 ? null : until,
  };
}

/** 门禁判定（注册块 `when` 与执行期 deps.isCompanionSession 共用同一条
 *  规则，导出成函数是让门禁可以单测）：该会话是 bindings.json 里的目标
 *  （observe 或 deliver 任一为 true）且不是子代理。
 *  额外硬约束：即便 extraTools 把 projects 塞进引擎室的 preset，
 *  `session.id === homeSessionId` 也一律拒绝——引擎室不得结案或唤醒。
 *  与引擎室的 person 工具相反：本工具是给陪伴会话用的，引擎室反而看不见
 *  它（preset allow-list 白名单制，agent-runtime.ts:152）。 */
export function isProjectsCompanionSession(
  guard: PathGuard,
  paths: WorkspacePaths,
  session: { id?: string } | undefined,
): boolean {
  if (!session?.id) return false;
  // 硬约束先判：homeSessionId 是引擎室，绑定关系再怎么配都不放行。
  if (session.id === homeSessionId(guard, paths)) return false;
  if (isSubagentSession(session as HostSession)) return false;
  return loadBindings(guard, paths.settingsDir).bindings
    .some((b) => b.sessionId === session.id && (b.observe || b.deliver));
}

export function buildProjectsTool(deps: ProjectsToolDeps): unknown {
  return {
    name: 'projects',
    description:
      '进行中项目状态工具（陪伴会话专用）。action=list 列出项目及其状态' +
      '（active 活跃 / dormant 休眠 / closed 已结案，含每条的 activeUntil 与结案信息，' +
      'includeClosed=true 才带已结案的行，limit 默认 20、最多 50）；' +
      'action=close 结案一个项目（id 必填，已结案的重复 close 幂等成功，不改变什么）；' +
      'action=wake 唤醒已结案或休眠的项目（id 必填：已结案=撤销结案，休眠=手动续期，' +
      '活跃=幂等不动）。' +
      '结案与唤醒都会写进项目日志并可在以后回放；时间由系统取，不要自己编时间。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'close', 'wake'], description: 'list=列出，close=结案，wake=唤醒' },
        id: { type: 'string', description: 'action=close/wake 时必填：项目条目 id（list 可查）' },
        includeClosed: { type: 'boolean', description: 'action=list 可选：true=连已结案的项目一起返回' },
        limit: { type: 'number', description: `action=list 可选：返回条数上限（默认 ${DEFAULT_LIMIT}，最多 ${MAX_LIMIT}）` },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          reason: { type: 'string' },
          hint: { type: 'string' },
          message: { type: 'string' },
          changed: { type: 'boolean' },
          rows: { type: 'array' },
          counts: { type: 'object' },
        },
        required: ['ok'],
        additionalProperties: false,
      },
      render: (_args: unknown, value: unknown) => {
        const v = value as { message?: string };
        return [{ type: 'text', text: String(v.message ?? '') }];
      },
    },
    timeoutMs: 5000,
    // close/wake go through commitOps (read-modify-write on profile.json +
    // the projection); never parallel.
    isConcurrencySafe: () => false,
    async execute(rawArgs: unknown, exec?: unknown): Promise<unknown> {
      // Execute-time gate (hosts without `when`; P0-3 兜底). A missing session
      // keeps the gate open — direct callers/tests have none.
      const session = (exec as ExecContext | undefined)?.agent?.session;
      if (deps.isCompanionSession && session?.id && !deps.isCompanionSession(session)) {
        try {
          deps.onBlocked?.(session.id);
        } catch { /* audit must never break the tool */ }
        return fail('projects 工具只在陪伴主会话可用');
      }
      const a = (rawArgs ?? {}) as ProjectsToolArgs;
      const action = clean(a.action);
      if (action === 'list') return runList(a);
      if (action === 'close') return runClose(a);
      if (action === 'wake') return runWake(a);
      return fail(`未知 action：${action || '（空）'}`, '可选值：list / close / wake');
    },
  };

  /** action=list：投影 + 画像现读，逐条 statusOf。休眠行必须回（TOUCH 能把
   *  它唤回，面板要看得见）；closed 行默认不带（includeClosed 才带），但带的
   *  时候 content 也要回——面板靠它确认结案对象没找错。 */
  function runList(a: ProjectsToolArgs): unknown {
    const now = deps.getNow();
    const loaded = loadProjectsState(deps.guard, deps.dataDir);
    if (!loaded.ok) {
      return fail('项目状态读取失败：' + String(loaded.reason ?? 'unreadable'), '状态文件损坏时先走 profile 侧的重建入口，不要反复重试');
    }
    const doc = loadProfile(deps.guard, profileFilePath(deps.dataDir));
    const entries = new Map((doc.partitions.projects?.entries ?? []).map((e) => [e.id, e] as const));
    const counts = { active: 0, dormant: 0, closed: 0 };
    for (const project of loaded.state.projects) counts[statusOf(project, now, deps.guard, deps.dataDir)] += 1;
    const includeClosed = a.includeClosed === true;
    let limit = Number(a.limit);
    if (!Number.isFinite(limit) || limit <= 0) limit = DEFAULT_LIMIT;
    limit = Math.min(Math.floor(limit), MAX_LIMIT);
    const rows = loaded.state.projects
      .filter((project) => includeClosed || project.closedAt === null)
      .slice(0, limit)
      .map((project) => rowOf(project, now, deps.guard, deps.dataDir, entries.get(project.id)));
    return {
      ok: true,
      rows,
      counts,
      message: `项目 ${loaded.state.projects.length} 条（活跃 ${counts.active} / 休眠 ${counts.dormant} / 已结案 ${counts.closed}），返回 ${rows.length} 行`,
    };
  }

  /** action=close：画像条目必须存在、在 projects 分区、未作废（loadProfile
   *  现读）；已结案的 id 幂等成功。CLOSE 由 commitOps 落 journal（权威），
   *  投影经 persistWithJournal 跟进。时间取 getNow()，模型不可传时间。 */
  function runClose(a: ProjectsToolArgs): unknown {
    const id = clean(a.id);
    if (!id) return fail('close 需要 id（用 projects list 查）');
    // ① 目标存在 + 分区 + 未作废 —— 一律从磁盘现读，不许缓存 doc。
    const found = findEntry(deps, id);
    if ('missing' in found) return fail(`close 目标不存在：${id}（用 projects list 查）`);
    if ('wrongPartition' in found) return fail(`close 只给 projects 分区的条目结案：${id} 在 ${found.wrongPartition} 分区`);
    if (found.entry.validTo !== null) {
      return fail(`close 目标已作废：${id}（validTo=${found.entry.validTo}）`, '作废条目不用结案');
    }
    // ② 幂等：投影里已结案的 id 直接成功，不再写第二条 CLOSE。
    const loaded = loadProjectsState(deps.guard, deps.dataDir);
    if (!loaded.ok) return fail('项目状态读取失败：' + String(loaded.reason ?? 'unreadable'));
    const project = findProject(loaded.state, id);
    // ②b 从未 TOUCH 过的 id：projects-state 里没有行，CLOSE 会被
    // applyProjectEvents 静默忽略（projects.ts:541-542），必须在这里就拒绝，
    // 不许报一个 journal 有、投影没有的假成功。
    if (!project) {
      return fail(`project_not_tracked: ${id} 还没有任何进行中记录，先 TOUCH 再 close`);
    }
    if (project && project.closedAt !== null) {
      return { ok: true, changed: false, id, message: '已结案，无需重复操作' };
    }
    // ③ CLOSE 落 journal（by 由代码定死，模型碰不到）。
    const now = deps.getNow();
    const outcome = commitOps(deps.guard, deps.dataDir, [], {
      runId: RUN_ID,
      policy: deps.policy,
      now,
      projectEvents: [{ type: 'close', id, at: new Date(now).toISOString(), by: 'chat-tool' }],
    });
    if (outcome.rejected.length !== 0) {
      return fail(outcome.rejected[0]?.reason ?? 'store 拒绝了这条操作');
    }
    audit(deps, { event: 'project_close', runId: RUN_ID, id, by: 'chat-tool' satisfies ProjectClosedBy });
    return { ok: true, changed: true, id, message: `已结案：${id}（closedBy=chat-tool，之后可以用 wake 唤醒）` };
  }

  /** action=wake：三个分支（DESIGN-NEXT §9-B9 手动唤醒）——
   *  closed → 写 WAKE 撤销结案（行为与旧版一致）；
   *  dormant → 写一条 hand 来源的 TOUCH 把活跃窗口推后（手动续期）；
   *  active → 幂等 ok/changed:false，不写事件。
   *  投影里没有的 id 依旧拒绝：没有可续期的活跃窗口。 */
  function runWake(a: ProjectsToolArgs): unknown {
    const id = clean(a.id);
    if (!id) return fail('wake 需要 id（用 projects list 查）');
    const loaded = loadProjectsState(deps.guard, deps.dataDir);
    if (!loaded.ok) return fail('项目状态读取失败：' + String(loaded.reason ?? 'unreadable'));
    const project = findProject(loaded.state, id);
    if (!project) {
      return { ok: false, reason: '该项目未结案，无需唤醒' };
    }
    const now = deps.getNow();
    if (project.closedAt === null) {
      if (statusOf(project, now, deps.guard, deps.dataDir) === 'active') {
        return { ok: true, changed: false, id, message: '项目正活跃，无需续期' };
      }
      // dormant：手动续期。时间由代码取（getNow），来源固定 hand。
      const at = new Date(now).toISOString();
      const refreshed = commitOps(deps.guard, deps.dataDir, [], {
        runId: RUN_ID,
        policy: deps.policy,
        now,
        projectEvents: [{ type: 'touch', id, touches: [{ source: 'hand', at, ref: 'chat-tool' }] }],
      });
      if (refreshed.rejected.length !== 0) {
        return fail(refreshed.rejected[0]?.reason ?? 'store 拒绝了这条操作');
      }
      audit(deps, { event: 'project_refresh', runId: RUN_ID, id, by: 'chat-tool' });
      return { ok: true, changed: true, id, message: `已续期：${id}（活跃窗口从 ${at} 起重新计算）` };
    }
    const outcome = commitOps(deps.guard, deps.dataDir, [], {
      runId: RUN_ID,
      policy: deps.policy,
      now,
      projectEvents: [{ type: 'wake', id, at: new Date(now).toISOString() }],
    });
    if (outcome.rejected.length !== 0) {
      return fail(outcome.rejected[0]?.reason ?? 'store 拒绝了这条操作');
    }
    audit(deps, { event: 'project_wake', runId: RUN_ID, id, by: 'chat-tool' });
    return { ok: true, changed: true, id, message: `已唤醒：${id}（回到未结案状态，续期照旧走 person_write 的 TOUCH）` };
  }
}
