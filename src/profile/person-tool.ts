// person_write / person_read as MODEL TOOLS (v2.4.0, DEV-PLAN §二.1/§三): the
// engine room delivers profile verdicts through tool calls instead of a JSON
// array, and can look at what it just wrote. Same host-side pattern as the
// ledger/notepad tools (see notepad/tool.ts:1-15): plain objects, raw JSON
// Schema `parameters`, zero new runtime dependencies.
//
// Scope: these are registered on the ENGINE-ROOM AGENT's own scope (see
// orchestrator.ts attachPersonTools) — other sessions never receive them. The
// fallback for hosts without scoped registration is global + `when` (home
// session only), and on hosts without `when` either, the execute-time session
// gate below enforces the same boundary (P0-3 pattern).
//
// Write discipline: person_write goes through commitOps (the single write
// exit) — but ONLY while a consolidation turn is open (getTurnContext). Every
// validation failure returns {ok:false, reason, hint} WITHOUT touching the
// disk; the hint tells the model how to fix the call in its very next action
// (that is the whole point of v2.4.0: the old JSON pipeline bounced bad ops
// a full run later, in code the model never saw).

import type { PathGuard } from '../core/path-guard.js';
import type { Policy } from '../config/schema.js';
import { appendAuditLine } from '../core/audit-log.js';
import { commitOps } from './commit.js';
import { getTurnContext } from './turn-context.js';
import { loadProfile, profileFilePath } from './store.js';
import { materializeEvidence } from './shapes.js';
import { MAX_CHAT_SEEDS_PER_RUN } from './consolidate.js';
import { addSeed, seedsFilePath } from '../seeds/pool.js';
import { PARTITIONS, type Evidence, type InboxItem, type Partition, type ProfileOp, type ProjectEvent, type Temporal } from './types.js';
import {
  activeUntilOf,
  applyTouch,
  findProject,
  loadProjectsState,
  MAX_TOUCHES_PER_RUN,
  PROJECT_SOURCES,
  type ProjectSource,
} from './projects.js';

/** Minimal structural typing of the host shape — deliberately no dsh-tools
 *  import (same stance as ledger/tool.ts:37-39). */
export interface RegisterableProfileToolRuntime {
  register(definition: unknown): unknown;
}

export interface ProfileToolDeps {
  guard: PathGuard;
  dataDir: string;
  policy: Policy;
  getNow: () => number;
  /** Execute-time gate for hosts whose ToolRuntime ignores `when` (P0-3
   *  pattern). Omitted on hosts that cannot resolve a session — then a
   *  session-less execute keeps working (tests, direct callers). */
  isHomeSession?(session: { id?: string }): boolean;
  /** Audit sink for person_blocked (see isHomeSession). */
  onBlocked?(sessionId: string | null): void;
}

interface WriteToolArgs {
  op?: unknown;
  partition?: unknown;
  topic?: unknown;
  subTopic?: unknown;
  content?: unknown;
  temporal?: unknown;
  confidence?: unknown;
  id?: unknown;
  changes?: unknown;
  why?: unknown;
  evidenceRefs?: unknown;
  text?: unknown;
  topicHint?: unknown;
}

interface ReadToolArgs {
  partition?: unknown;
  keyword?: unknown;
  includeInvalidated?: unknown;
  limit?: unknown;
}

interface ExecContext {
  agent?: { session?: { id?: string } };
}

const PERSON_OPS = ['ADD', 'UPDATE', 'INVALIDATE', 'NOOP', 'CHAT_SEED', 'TOUCH'] as const;

/** Clock-skew tolerance for the TOUCH time gate (DESIGN-NEXT §3.2 ④). */
const TOUCH_FUTURE_GRACE_MS = 60_000;

function fail(reason: string, hint?: string): { ok: false; reason: string; hint?: string; message: string } {
  return { ok: false, reason, ...(hint ? { hint } : {}), message: hint ? `${reason}。${hint}` : reason };
}

function clean(v: unknown): string {
  return String(v ?? '').trim();
}

/** `person_write` — one verdict per call (ADD / UPDATE / INVALIDATE / NOOP /
 *  CHAT_SEED). Returns {ok:true, op, id?, changed} or {ok:false, reason, hint}. */
function buildPersonWriteTool(deps: ProfileToolDeps): unknown {
  return {
    name: 'person_write',
    description:
      '用户画像裁决工具（引擎室专用）。合并裁决轮里逐条提交裁决：op=ADD 新增画像条目' +
      '（partition 只能是 interest/projects/comm/psy 四者之一，topic/subTopic 必须逐字来自白名单，' +
      'evidenceRefs 填本轮观察编号如 o1）；op=UPDATE 修一条（id + changes）；' +
      'op=INVALIDATE 作废一条（id + evidenceRefs，stable 条目必须有更新观察）；' +
      'op=NOOP 表示本轮无画像变化；op=TOUCH 给一个已有的 projects 项目条目续期（id + evidenceRefs）；' +
      '不新建条目，不结案；op=CHAT_SEED 提交一条值得主动聊的话题素材。' +
      '填错字段会被当场退回并给出改法，按 hint 修改后重新调用即可。',
    parameters: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: [...PERSON_OPS], description: '裁决类型：ADD/UPDATE/INVALIDATE/NOOP/CHAT_SEED/TOUCH' },
        partition: { type: 'string', description: 'op=ADD 时必填：interest / projects / comm / psy 四选一' },
        topic: { type: 'string', description: 'op=ADD 时必填：该分区下的合法 topic（逐字）' },
        subTopic: { type: 'string', description: 'op=ADD 时必填：该 topic 下的合法 subTopic（逐字）' },
        content: { type: 'string', description: 'op=ADD 时必填：一句话画像内容' },
        temporal: { type: 'string', enum: ['stable', 'volatile'], description: 'op=ADD 可选：stable=长期，volatile=短期' },
        confidence: { type: 'number', description: 'op=ADD/UPDATE 可选：0..1 置信度' },
        id: { type: 'string', description: 'op=UPDATE/INVALIDATE/TOUCH 时必填：条目 id（person_read 可查）' },
        changes: {
          type: 'object',
          properties: {
            content: { type: 'string', description: '新的内容' },
            confidence: { type: 'number', description: '新的置信度（0..1）' },
          },
          description: 'op=UPDATE 时必填：要改的字段（至少一个）',
        },
        why: { type: 'string', description: '一句话依据（UPDATE 引用观察来处）' },
        evidenceRefs: { type: 'array', items: { type: 'string' }, description: 'op=ADD/INVALIDATE/TOUCH 时必填：本轮观察编号，如 ["o1"]' },
        text: { type: 'string', description: 'op=CHAT_SEED 时必填：一句话话题素材（<=60字）' },
        topicHint: { type: 'string', description: 'op=CHAT_SEED 可选：话题名' },
      },
      required: ['op'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          op: { type: 'string' },
          id: { type: 'string' },
          changed: { type: 'boolean' },
          reason: { type: 'string' },
          hint: { type: 'string' },
          message: { type: 'string' },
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
    // commitOps is a read-modify-write on profile.json; never parallel.
    isConcurrencySafe: () => false,
    async execute(rawArgs: unknown, exec?: unknown): Promise<unknown> {
      // One rejection counter for the settlement audit: EVERY ok:false leaving
      // this tool (validation, quota, store-level) counts against the turn.
      const ctx = getTurnContext();
      const out = await runVerdict(rawArgs, exec);
      if (ctx && (out as { ok?: boolean }).ok === false) ctx.rejected += 1;
      return out;
    },
  };

  /** The verdict ladder itself (validation order per DEV-PLAN §三: op enum →
   *  partition → topic/subTopic → evidenceRefs → quota → commit). */
  async function runVerdict(rawArgs: unknown, exec?: unknown): Promise<unknown> {
      // Execute-time gate (double-legacy hosts: no scoped register, no `when`).
      // A missing session keeps the gate open — direct callers/tests have none.
      const session = (exec as ExecContext | undefined)?.agent?.session;
      if (deps.isHomeSession && session?.id && !deps.isHomeSession(session)) {
        try {
          deps.onBlocked?.(session.id);
        } catch { /* audit must never break the tool */ }
        return fail('person_write 只在引擎室（画像裁决会话）可用');
      }
      const ctx = getTurnContext();
      if (!ctx) {
        return fail('没有进行中的裁决轮次', 'person_write 只能在画像合并裁决轮里调用（引擎室 consolidation 期间）');
      }
      const a = (rawArgs ?? {}) as WriteToolArgs;
      const op = clean(a.op).toUpperCase();

      // ① op 枚举
      if (!(PERSON_OPS as readonly string[]).includes(op)) {
        return fail(`未知 op：${op || '（空）'}`, `可选值：${PERSON_OPS.join(' / ')}`);
      }

      if (op === 'NOOP') {
        ctx.noop += 1;
        return { ok: true, op: 'NOOP', changed: false, message: '已收到：本轮画像无变化' };
      }

      if (op === 'CHAT_SEED') {
        const text = clean(a.text);
        if (!text) return fail('CHAT_SEED 需要非空 text');
        if (ctx.seeds >= MAX_CHAT_SEEDS_PER_RUN) {
          return fail(`本轮聊天种子已达上限（${MAX_CHAT_SEEDS_PER_RUN} 条），多余的不再收`);
        }
        const topic = clean(a.topicHint).slice(0, 24);
        try {
          const audit = (entry: Record<string, unknown>): void => {
            try {
              appendAuditLine(deps.dataDir + '/logs/heartbeat.jsonl', entry);
            } catch { /* audit must never break the tool */ }
          };
          addSeed(ctx.guard, seedsFilePath(ctx.dataDir), ctx.policy, {
            text: text.slice(0, 60),
            ...(topic ? { topic } : {}),
            source: 'chat',
            tag: 'scene',
          }, ctx.now, audit);
          ctx.seeds += 1;
          return { ok: true, op: 'CHAT_SEED', changed: true, message: `已收进话题池：${text.slice(0, 60)}` };
        } catch (e) {
          return fail(`聊天种子写入失败：${String(e).slice(0, 120)}`);
        }
      }

      if (op === 'TOUCH') {
        // 续期一个已有的 projects 条目（DESIGN-NEXT §3.2 五条校验，顺序固定）。
        // 不吃画像写入配额（ctx.wrote 不动），只吃本轮 3 条上限（ctx.touches）。
        const id = clean(a.id);
        if (!id) return fail('TOUCH 需要 id（用 person_read 查 projects 分区的条目）');

        // ① 目标存在、在 projects 分区、仍有效、未结案 —— 一律从磁盘现读，不许缓存 doc。
        const doc = loadProfile(ctx.guard, profileFilePath(ctx.dataDir));
        const entry = doc.partitions.projects?.entries.find((e) => e.id === id);
        if (!entry) {
          return fail(`TOUCH 目标不存在：${id}（用 person_read 查）`);
        }
        if (entry.partition !== 'projects') {
          return fail(`TOUCH 只给 projects 分区的条目续期：${id} 在 ${entry.partition} 分区`);
        }
        if (entry.validTo !== null) {
          return fail(`TOUCH 目标已作废：${id}（validTo=${entry.validTo}）`, '作废条目不再续期，需要的话另起一条 ADD');
        }
        const projectsState = loadProjectsState(ctx.guard, ctx.dataDir);
        const project = projectsState.ok ? findProject(projectsState.state, id) : undefined;
        if (project && project.closedAt !== null) {
          return fail(`TOUCH 目标已结案：${id}（closedAt=${project.closedAt}）`, '已结案的项目要先唤醒才能续期');
        }

        // ② evidenceRefs 必须是本轮授权批次里的观察编号
        const refs = evidenceRefsOf(a.evidenceRefs);
        if (refs.length === 0) {
          return fail('TOUCH 需要至少一个观察编号（evidenceRefs）', availableRefsHint(ctx.observations));
        }
        const evidence = materializeEvidence(refs, ctx.observations, 'person_touch');
        if (evidence.reason) {
          return fail(evidence.reason.replace(/^person_touch: /, ''), availableRefsHint(ctx.observations));
        }
        if (evidence.evidence.length === 0) {
          return fail('TOUCH 没有可用证据', availableRefsHint(ctx.observations));
        }

        // ③ 来源必须在允许名单（助手/模型自产内容不续期：只认 inbox 观察）
        const allowed = PROJECT_SOURCES as readonly string[];
        const badKind = evidence.evidence.find((e) => !allowed.includes(e.kind));
        if (badKind) {
          return fail(`TOUCH 不接受这种来源：${String(badKind.kind)}`, `可续期的来源只有：${PROJECT_SOURCES.join(' / ')}`);
        }

        // ④ 时间取证据时间（不是模型给的），并挡未来时间
        const touches: { source: ProjectSource; at: string; ref: string }[] = [];
        for (const e of evidence.evidence) {
          const atMs = Date.parse(e.at);
          if (!Number.isFinite(atMs)) {
            return fail(`TOUCH 证据时间不可解析：${String(e.at)}（观察 ${e.ref}）`);
          }
          if (atMs > ctx.now + TOUCH_FUTURE_GRACE_MS) {
            return fail(`TOUCH 证据时间在未来：${e.at}（观察 ${e.ref}）`, '模型正文里的日期不作时间依据，只认观察自带的时间戳');
          }
          touches.push({ source: e.kind as ProjectSource, at: e.at, ref: e.ref });
        }

        // ⑤ 单轮上限（成功落盘后才计数）
        const used = ctx.touches ?? 0;
        if (used >= MAX_TOUCHES_PER_RUN) {
          return fail(`本轮 TOUCH 已达上限（${MAX_TOUCHES_PER_RUN} 条），多余的不再收`, '剩余的留到下一轮');
        }

        // 同笔提交：TOUCH 没有画像 op，项目事件单独走一次 commitOps（journal 一行）。
        const event: ProjectEvent = { type: 'touch', id, touches };
        const outcome = commitOps(ctx.guard, ctx.dataDir, [], {
          runId: ctx.runId,
          policy: ctx.policy,
          now: ctx.now,
          ...(ctx.schema ? { schema: ctx.schema } : {}),
          projectEvents: [event],
        });
        if (outcome.applied.length !== 0 || outcome.rejected.length !== 0) {
          const reason = outcome.rejected[0]?.reason ?? 'store 拒绝了这条操作';
          return fail(reason);
        }
        ctx.touches = used + 1;
        // 审计只写 ID / 来源 / evidence ref —— 绝不写画像正文或聊天正文。
        try {
          appendAuditLine(deps.dataDir + '/logs/heartbeat.jsonl', {
            event: 'project_touch',
            runId: ctx.runId,
            id,
            sources: touches.map((t) => t.source),
            refs: touches.map((t) => t.ref),
          });
        } catch { /* audit must never break the tool */ }
        // 活跃至现算，方便模型自检。
        const summed = applyTouch(
          project ?? {
            id,
            lastBySource: {},
            lastWanderedAt: null,
            closedAt: null,
            closedBy: null,
            searches: [],
          },
          touches,
        );
        // 批次5：TTL 现读 policy，调用点带上轮次上下文的 guard/dataDir。
        const untilIso = new Date(activeUntilOf(summed, ctx.guard, ctx.dataDir)).toISOString();
        const sourceText = [...new Set(touches.map((t) => t.source))].join('、');
        return {
          ok: true,
          op: 'TOUCH',
          id,
          changed: true,
          message: `已续期：${id}（来源 ${sourceText}，活跃至 ${untilIso}）`,
        };
      }

      // ── ADD / UPDATE / INVALIDATE：写画像的三个型 ─────────────────────
      if (op === 'ADD') {
        // ② partition：先看是不是把三层路径填进了一个格子
        const partitionRaw = clean(a.partition);
        if (partitionRaw.includes('/')) {
          const segs = partitionRaw.split('/').map((s) => s.trim()).filter(Boolean);
          const [p, t, st] = segs;
          if (p && (PARTITIONS as readonly string[]).includes(p)) {
            return fail(
              `partition 不能填整条路径：${partitionRaw}`,
              `你要的是 partition=${p}、topic=${t ?? '?'}、subTopic=${st ?? '?'} 吗？请拆成三个参数分别填，再调用一次。`,
            );
          }
        }
        if (!(PARTITIONS as readonly string[]).includes(partitionRaw)) {
          // 二级名（stable / preference 这类）或自创词都落到这里：列出四个合法分区。
          return fail(`partition 不合法：${partitionRaw || '（空）'}`, `合法分区只有四个：${PARTITIONS.join(' / ')}`);
        }
        const partition = partitionRaw as Partition;
        const topic = clean(a.topic);
        const subTopic = clean(a.subTopic);
        const content = clean(a.content);
        const schema = ctx.schema;
        // ③ topic / subTopic 对照白名单，reason 里直接给出该层的合法值列表
        // （验收口径：模型看一条 reason 就能改，不用拼 hint）
        if (schema) {
          const p = schema.partitions[partition];
          if (p) {
            const topics = Object.keys(p.topics ?? {});
            if (!topic) {
              return fail(`topic 缺失（${partition} 分区合法 topic：${topics.join('、')}）`);
            }
            if (!topics.includes(topic)) {
              return fail(`topic 不在 ${partition} 分区下：${topic}（合法 topic：${topics.join('、')}）`);
            }
            const subtopics = Object.keys(p.topics[topic]?.subtopics ?? {});
            if (!subTopic) {
              return fail(`subTopic 缺失（${partition}/${topic} 下合法 subTopic：${subtopics.join('、')}）`);
            }
            if (!subtopics.includes(subTopic)) {
              return fail(`subTopic 不在 ${partition}/${topic} 下：${subTopic}（合法 subTopic：${subtopics.join('、')}）`);
            }
          }
        }
        if (!content) return fail('content 缺失', 'content 是一句话画像内容，必填');
        const temporal = clean(a.temporal).toLowerCase();
        if (temporal && temporal !== 'stable' && temporal !== 'volatile') {
          return fail(`temporal 不合法：${temporal}`, '只能填 stable 或 volatile');
        }
        const confidence = a.confidence === undefined || a.confidence === null ? undefined : Number(a.confidence);
        if (confidence !== undefined && (!Number.isFinite(confidence) || confidence < 0 || confidence > 1)) {
          return fail('confidence 必须在 0..1 之间');
        }
        // ④ evidenceRefs：只认本轮观察编号，证据由代码生成
        const refs = evidenceRefsOf(a.evidenceRefs);
        if (refs.length === 0) {
          return fail('ADD 需要至少一个观察编号（evidenceRefs）', availableRefsHint(ctx.observations));
        }
        const evidence = materializeEvidence(refs, ctx.observations, 'person_write');
        if (evidence.reason) {
          return fail(evidence.reason.replace(/^person_write: /, ''), availableRefsHint(ctx.observations));
        }
        // ⑤ 配额：落盘成功才计数；失败条不烧格子 —— 但已满时直接拒绝
        const quota = quotaCheck(ctx);
        if (quota) return quota;
        // ⑥ 单条提交
        const profileOp: ProfileOp = {
          op: 'ADD',
          partition,
          topic,
          subTopic,
          content,
          ...(temporal ? { temporal: temporal as Temporal } : {}),
          ...(confidence === undefined ? {} : { confidence }),
          why: clean(a.why),
          evidence: evidence.evidence,
        };
        return settleProfileOp(ctx, deps, profileOp, 'ADD');
      }

      if (op === 'UPDATE') {
        const id = clean(a.id);
        if (!id) return fail('UPDATE 需要 id（用 person_read 查）');
        const changesRaw = (a.changes ?? {}) as { content?: unknown; confidence?: unknown };
        const content = changesRaw.content === undefined ? undefined : clean(changesRaw.content);
        const confidence = changesRaw.confidence === undefined || changesRaw.confidence === null
          ? undefined
          : Number(changesRaw.confidence);
        if (content === undefined && confidence === undefined) {
          return fail('UPDATE.changes 至少要给 content 或 confidence');
        }
        if (content !== undefined && !content) return fail('UPDATE.changes.content 不能是空字符串');
        if (confidence !== undefined && (!Number.isFinite(confidence) || confidence < 0 || confidence > 1)) {
          return fail('changes.confidence 必须在 0..1 之间');
        }
        const quota = quotaCheck(ctx);
        if (quota) return quota;
        const profileOp: ProfileOp = {
          op: 'UPDATE',
          id,
          changes: {
            ...(content === undefined ? {} : { content }),
            ...(confidence === undefined ? {} : { confidence }),
          },
          why: clean(a.why),
        };
        return settleProfileOp(ctx, deps, profileOp, 'UPDATE');
      }

      // INVALIDATE
      const id = clean(a.id);
      if (!id) return fail('INVALIDATE 需要 id（用 person_read 查）');
      const refs = evidenceRefsOf(a.evidenceRefs);
      if (refs.length === 0) {
        return fail('INVALIDATE 需要观察编号（stable 条目必须有更新的矛盾观察）', availableRefsHint(ctx.observations));
      }
      const evidence: { evidence: Evidence[]; reason?: string } = materializeEvidence(refs, ctx.observations, 'person_write');
      if (evidence.reason) {
        return fail(evidence.reason.replace(/^person_write: /, ''), availableRefsHint(ctx.observations));
      }
      const quota = quotaCheck(ctx);
      if (quota) return quota;
      const profileOp: ProfileOp = {
        op: 'INVALIDATE',
        id,
        why: clean(a.why),
        evidence: evidence.evidence,
      };
      return settleProfileOp(ctx, deps, profileOp, 'INVALIDATE');
  }
}

function evidenceRefsOf(raw: unknown): string[] {
  if (typeof raw === 'string') {
    const one = raw.trim();
    return one ? [one] : [];
  }
  if (!Array.isArray(raw)) return [];
  return raw.map((v) => String(v ?? '').trim()).filter(Boolean);
}

function availableRefsHint(observations: Map<string, InboxItem>): string | undefined {
  const ids = [...observations.keys()];
  return ids.length > 0 ? `本轮可用观察编号：${ids.join('、')}` : '本轮没有可用观察编号';
}

/** ⑤ 配额闸：已写满 → 拒绝（成功条才计数，失败的格子没有被烧掉）。 */
function quotaCheck(ctx: NonNullable<ReturnType<typeof getTurnContext>>): { ok: false; reason: string; hint?: string; message: string } | null {
  const max = ctx.policy.profile.maxOpsPerRun;
  if (ctx.wrote >= max) {
    return fail(`本轮画像写入配额已用完（${max} 条）`, '多余的裁决留到下一轮，或改用 UPDATE 合并');
  }
  return null;
}

/** ⑥ commitOps 单条结算：成功 → wrote+1；store 层拒绝 → 原样带回。 */
function settleProfileOp(
  ctx: NonNullable<ReturnType<typeof getTurnContext>>,
  deps: ProfileToolDeps,
  profileOp: ProfileOp,
  label: string,
): { ok: true; op: string; id?: string; changed: boolean; message: string } | { ok: false; reason: string; hint?: string; message: string } {
  const outcome = commitOps(ctx.guard, ctx.dataDir, [profileOp], {
    runId: ctx.runId,
    policy: ctx.policy,
    now: ctx.now,
    ...(ctx.schema ? { schema: ctx.schema } : {}),
  });
  if (outcome.applied.length === 1) {
    ctx.wrote += 1;
    const id = outcome.applied[0]?.id;
    return {
      ok: true,
      op: label,
      ...(id ? { id } : {}),
      changed: true,
      message: `已写入画像（${label}${id ? ` id=${id}` : ''}）。用 person_read 可以马上核对。`,
    };
  }
  // rejected is counted once, in the execute wrapper — every ok:false lands there.
  const reason = outcome.rejected[0]?.reason ?? 'store 拒绝了这条操作';
  return fail(reason);
}

/** `person_read` — 写完立刻看见结果，写歪了自己发现。不是检索工具：按分区 /
 *  关键字 / 是否生效筛选，默认 20 条、上限 50；只回 id/partition/topic/
 *  subTopic/content/confidence/temporal，绝不回证据原文。 */
function buildPersonReadTool(deps: ProfileToolDeps): unknown {
  const DEFAULT_LIMIT = 20;
  const MAX_LIMIT = 50;
  return {
    name: 'person_read',
    description:
      '用户画像查看工具（引擎室专用）。刚用 person_write 写完一条后，用它马上核对结果：' +
      '可按 partition 过滤、按关键字匹配内容或 topic、includeInvalidated=true 连已作废条目一起看、limit 控制条数（默认 20，最多 50）。' +
      '只回条目字段，不含证据原文。',
    parameters: {
      type: 'object',
      properties: {
        partition: { type: 'string', enum: [...PARTITIONS], description: '只看这个分区' },
        keyword: { type: 'string', description: '关键字：匹配 content / topic / subTopic（包含即中）' },
        includeInvalidated: { type: 'boolean', description: 'true = 连已作废（validTo 非空）的条目一起返回' },
        limit: { type: 'number', description: `返回条数上限（默认 ${DEFAULT_LIMIT}，最多 ${MAX_LIMIT}）` },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          reason: { type: 'string' },
          message: { type: 'string' },
          rows: { type: 'array' },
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
    isConcurrencySafe: () => true, // read-only
    async execute(args: unknown, exec?: unknown): Promise<unknown> {
      const session = (exec as ExecContext | undefined)?.agent?.session;
      if (deps.isHomeSession && session?.id && !deps.isHomeSession(session)) {
        try {
          deps.onBlocked?.(session.id);
        } catch { /* audit must never break the tool */ }
        return fail('person_read 只在引擎室（画像裁决会话）可用');
      }
      const a = (args ?? {}) as ReadToolArgs;
      const partitionRaw = clean(a.partition);
      if (partitionRaw && !(PARTITIONS as readonly string[]).includes(partitionRaw)) {
        return fail(`partition 不合法：${partitionRaw}`, `合法分区只有四个：${PARTITIONS.join(' / ')}`);
      }
      const doc = loadProfile(deps.guard, profileFilePath(deps.dataDir));
      const keyword = clean(a.keyword).toLowerCase();
      const includeInvalidated = a.includeInvalidated === true;
      let rows = PARTITIONS.flatMap((p) =>
        doc.partitions[p]!.entries.map((e) => ({ entry: e, partition: p })))
        .filter(({ entry }) => includeInvalidated || entry.validTo === null)
        .filter(({ partition }) => !partitionRaw || partition === partitionRaw)
        .filter(({ entry }) => {
          if (!keyword) return true;
          return (
            entry.content.toLowerCase().includes(keyword)
            || entry.topic.toLowerCase().includes(keyword)
            || entry.subTopic.toLowerCase().includes(keyword)
          );
        });
      const total = rows.length;
      // Freshest first — the tool exists so the model can see what it JUST
      // wrote; recency is the ordering that serves that.
      rows.sort((x, y) => String(y.entry.updatedAt).localeCompare(String(x.entry.updatedAt)));
      let limit = Number(a.limit);
      if (!Number.isFinite(limit) || limit <= 0) limit = DEFAULT_LIMIT;
      limit = Math.min(Math.floor(limit), MAX_LIMIT);
      rows = rows.slice(0, limit);
      const payload = rows.map(({ entry }) => ({
        id: entry.id,
        partition: entry.partition,
        topic: entry.topic,
        subTopic: entry.subTopic,
        content: entry.content,
        confidence: entry.confidence,
        temporal: entry.temporal,
      }));
      const scope = [partitionRaw || '全部分区', keyword ? `关键字「${clean(a.keyword)}」` : '', includeInvalidated ? '含已作废' : '仅生效']
        .filter(Boolean).join('，');
      return {
        ok: true,
        rows: payload,
        message: `${scope}：匹配 ${total} 条，返回 ${payload.length} 条${payload.length === 0 ? '（画像里没有匹配的条目）' : ''}`,
      };
    },
  };
}

/** Build both tools. Registration order: person_write first (the verdict
 *  channel), person_read second (its mirror). */
export function createProfileTools(deps: ProfileToolDeps): unknown[] {
  return [buildPersonWriteTool(deps), buildPersonReadTool(deps)];
}
