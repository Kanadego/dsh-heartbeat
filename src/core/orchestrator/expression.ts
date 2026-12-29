// Expression decision (batch 3 / D8): the decision/expression phase pair — the
// gate verdict, the engine-room rumination turn, the target-session delivery —
// the decision JSON reader and the dropped-material streak. Moved verbatim out
// of src/core/orchestrator.ts.
//
// ONE deliberate body change: runScreenVision now pulls describeScreenVision in
// with a dynamic import inside the closure. ../screen/vision.js statically
// imports ../core/orchestrator.js (vision.ts:41), so a top-level import here would
// close the orchestrator → expression → vision → orchestrator cycle that
// probe-cycles reports; the dynamic form keeps the static graph acyclic.

import type { AgentCancelCause, BeatContext } from './types.js';
import { throwIfAborted } from './abort.js';
import { ledgerDoneHintTextKey, noteBeat, readBeatState, readLastExclude, writeBeatState } from './home/beat-state.js';
import { deliverPackage } from './delivery.js';
import { agentTurn, nativeVisionTurn, IDLE_WAIT_TIMEOUT_MS } from './turn.js';
import { assembleCandidates, buildRuminationPrompt, freshnessNote, seedCandidateLine, type MaterialInput } from '../material.js';
import { getRuntime } from '../runtime.js';
import { runGate } from '../../gate/gate.js';
import { ledgerDoneFilePath, ledgerDoneStampMs, ledgerFilePath, recentDone, scanPending, type LedgerEntry } from '../../ledger/ledger.js';
import { buildDigest, profileTopicEntries } from '../../profile/digest.js';
import { loadProfile, profileFilePath } from '../../profile/store.js';
import { readScreenJson } from '../../screen/screenpulse.js';
import { activeSeeds, loadPool, seedsFilePath } from '../../seeds/pool.js';
import { appendAuditLine } from '../audit-log.js';
import { buildCommBoundary } from '../../profile/comm-boundary.js';
import { deriveStyleHint, filterCandidates, parseExcludeClaims, type ExcludeClaim } from '../decision-filter.js';

/** Tool-call markup leaked into assistant text is a deferred decision turn,
 * not a delivery failure. Any left brace vetoes the heuristic so malformed or
 * valid JSON keeps the normal parser path. */
export function looksLikeToolCallMarkup(raw: string): boolean {
  if (raw.includes('{')) return false;
  return raw.includes('\uFF5C') || /parameter\s+name\s*=/.test(raw);
}

/** Parse the model's JSON object, tolerating the shapes a chat model actually
 * emits: ```json fences, prose before/after, or a repeated object. Scan every
 * brace-bounded candidate (left edge ascending, right edge descending) and take
 * the first slice that parses — a naive first-`{`-to-last-`}` slice spans two
 * objects and throws. */
export function parseJsonBlock(raw: string): unknown {
  const text = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start + 1)) {
    for (let end = text.lastIndexOf('}'); end > start; end = text.lastIndexOf('}', end - 1)) {
      try {
        return JSON.parse(text.slice(start, end + 1));
      } catch { /* try a shorter slice */ }
    }
  }
  throw new Error(text.includes('{') ? 'unparseable JSON object in model output' : 'no JSON object in model output');
}

/** 批次9/s2: one hint line's cap, in CODEPOINTS (whole line, including the
 *  `- ` bullet and the stamp) — a hint is a nudge, not a re-read of the book. */
export const LEDGER_DONE_HINT_LINE_MAX = 30;
/** The whole block's cap, in codepoints (sum of lines + the newline separators). */
export const LEDGER_DONE_HINT_MAX = 120;
/** How far BEFORE the watermark the scan reaches. markDone stamps rows in whole
 *  minutes while the watermark is a precise instant, so a row completed later in the
 *  same minute as the last beat lands up to 59s EARLIER than the watermark. Without
 *  this slack such a row would never satisfy t > sinceMs and would be lost forever;
 *  it is picked up here instead and de-duplicated by TEXT (see below). 60s covers
 *  the truncation exactly. */
export const LEDGER_DONE_HINT_SLACK_MS = 60_000;
/** Scan cap: how many candidates one beat reads at most. It must cover EVERY entry a
 *  single slack window can hold, otherwise the oldest of them fall out of the read itself
 *  (recentDone returns the newest N) and are lost without ever being seen. 12 lines is a
 *  generous ceiling for one minute of completions. */
export const LEDGER_DONE_HINT_SCAN_MAX = 12;
/** 一跳最多提示几条：提示是「接着说一句」，不是补账；剩下的下一跳接着提示。 */
export const LEDGER_DONE_HINT_PER_BEAT = 2;

/** One rendered hint line (`- 正文（日期 勾掉）`). */
function ledgerDoneHintLine(e: LedgerEntry): string {
  return '- ' + e.text + '（' + e.date + ' 勾掉）';
}

/** What one beat does with the candidates it read. */
export interface LedgerDoneHintPlan {
  /** 真正进提示词的条目（≤ PER_BEAT，时间正序：先补最早的）。 */
  shown: LedgerEntry[];
  /** 永久不可展示的条目（整行超 LINE_MAX）：一次性记为已处理，不必每跳重试。 */
  dropped: LedgerEntry[];
  /** 还能展示、但本跳没轮到的候选：水位不许越过它们（留到下一跳）。 */
  pending: LedgerEntry[];
  /** 渲染好的块；一条都没进 → null（整节消失，老路径字节不变）。 */
  block: string | null;
}

/** 拼块：把选定的条目渲染成提示词里那几行。「选条」与「拼块」分开：选条结果同时
 *  供渲染与记账——a2 的丢条就是因为记账记的是整个窗口、渲染只取前两条。 */
export function renderLedgerDoneHint(entries: LedgerEntry[]): string | null {
  return entries.length === 0 ? null : entries.map(ledgerDoneHintLine).join('\n');
}

/** 「选条 + 拼块」的单一实现：给定的顺序就是展示顺序，最多 maxLines 条。
 *  整行超 LINE_MAX 的一律 **整条丢**（不截半句），并单独归到 dropped：它永远展示
 *  不出来，但也不能每跳重试，所以调用方会把它记进去重表。一行都放不下 → null。 */
function packLedgerDoneHint(entries: LedgerEntry[], maxLines: number): LedgerDoneHintPlan {
  const shown: LedgerEntry[] = [];
  const dropped: LedgerEntry[] = [];
  const pending: LedgerEntry[] = [];
  let used = 0;
  for (const e of entries) {
    const line = ledgerDoneHintLine(e);
    const len = [...line].length;
    if (len > LEDGER_DONE_HINT_LINE_MAX) { dropped.push(e); continue; }
    if (shown.length >= maxLines) { pending.push(e); continue; }
    const cost = shown.length === 0 ? len : len + 1; // +1 for the newline separator
    if (used + cost > LEDGER_DONE_HINT_MAX) { pending.push(e); continue; }
    shown.push(e);
    used += cost;
  }
  return { shown, dropped, pending, block: renderLedgerDoneHint(shown) };
}

/** 兼容入口（既有单测 / 纯拼块规则）：按给定顺序、不设条数上限地打包。 */
export function buildLedgerDoneHint(entries: LedgerEntry[]): string | null {
  return packLedgerDoneHint(entries, Number.POSITIVE_INFINITY).block;
}

/** 一跳的选条：**时间正序**（旧 → 新）挑，最多 PER_BEAT 条。
 *
 *  为什么必须正序：水位只能推进到「本轮最后一条真正展示的条目」的时间戳（R3b），
 *  还没轮到的候选必须严格晚于水位，下一跳的 t > since 才捞得到它们。若先展示最新的
 *  两条、水位落在旧的那条上，比它更旧的候选就被永久过滤掉了——这正是 a2 的丢条。 */
export function planLedgerDoneHint(entries: LedgerEntry[]): LedgerDoneHintPlan {
  return packLedgerDoneHint([...entries].reverse(), LEDGER_DONE_HINT_PER_BEAT);
}

/** ISO → epoch ms; undefined / unparseable → null (a missing watermark means
 *  "don't echo history": the caller then snaps `since` to this beat's now). */
function toMs(iso: string | undefined): number | null {
  if (typeof iso !== 'string') return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
}

/** ③ 闸门 → ④ Digest → ⑤ 决策（引擎室）→ ⑥ 表达（投递目标会话出声）→ ⑦ 留痕
 *  两轮设计（r5）：决策轮的机器输出留在正身（引擎室），开口的表达轮改在
 *  投递目标会话的 agent 上执行——话只出现在用户读的会话里。 */
export async function expressionPhases(bc: BeatContext): Promise<void> {
  throwIfAborted(bc.signal, 'expression');
  const { deps, now } = bc;
  const { guard, paths, policy } = deps;
  // B4（DESIGN-NEXT §4.2「每跳无条件覆盖」）: lastExclude 只表示「那一轮不递」。
  // 本跳一进来先把上一跳的值读出来（只喂本跳 styleHint），随后立刻清空 gate.json：
  // 于是解析失败 / looksLikeToolCallMarkup / 决策轮超时 deferred / 无候选 silent
  // 这些**提前 return** 的终态路径也自动覆盖，不会再让下一跳 deriveStyleHint
  // 消费跨跳残留。正常路径在决策轮后把本轮 claims 写回（见文件末尾）。
  // 读写都 fail-open：读不出当没有；写不进最多是下一跳多一句风格提示，绝不阻断本跳。
  let previousExclude: ExcludeClaim[] = [];
  try {
    previousExclude = readLastExclude(guard, paths);
    if (previousExclude.length > 0) writeBeatState(guard, paths, { lastExclude: [] });
  } catch { /* fail-open: 下一跳最多少一句风格提示 */ }
  const decision = await runGate(guard, policy, paths, now, bc.signal);
  if (decision.verdict === 'SILENT') {
    appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'silent', reason: decision.reason });
    noteBeat('silent', { reason: decision.reason });
    return;
  }
  if (!bc.agent) {
    appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'spoke_failed', reason: 'no heartbeat agent' });
    noteBeat('spoke_failed', { reason: 'no heartbeat agent' });
    return;
  }
  const digest = buildDigest(guard, paths, policy, { windowClass: decision.window.cls });
  // Native vision runs on this same agent (nativeVisionTurn); the guard above
  // already proved it exists.
  const visionAgent = bc.agent;
  // N2: the screenshot is now spent only AFTER this beat has decided it will
  // speak. Vision used to run before the empty-pool check, so a beat that then
  // went silent ("no candidates") still burned a full native model round on a
  // picture nobody would ever use. The idleMode fallback below (画像兜底) is a
  // speaking path too, so it keeps its screen.
  const runScreenVision = async (): Promise<{ vision: string; windows: string[] } | undefined> => {
    // spec ①② (2026-09-18): per-beat vision. v2.2.1-native.1: the agent reads the
    // shot itself (`engine=native`, the default `auto`), ModLens stays the
    // fallback (`engine=modlens`) — see data/settings/vision.json. Only when
    // vision SUCCEEDED do the screen summary and taskbar titles reach the
    // rumination agent; on failure `screen` stays undefined — no image, no titles,
    // no invented "我在干嘛".
    // 静态 import 会合成 orchestrator → expression → vision → orchestrator 的环
    // （vision.ts:41 反向静态 import 了 orchestrator.js），probe-cycles 只统计静态
    // 边，所以这里放函数体内动态取。moduleUrl 语义不变：createRequire(import.meta.url)
    // 从包内任意文件向上都能找到 node_modules；本文件仍在 src/core/orchestrator/ 下。
    const { describeScreenVision } = await import('../../screen/vision.js');
    const screenVision = await describeScreenVision(guard, paths, {
      moduleUrl: import.meta.url,
      signal: bc.signal,
      now: Date.now(),
      // Settings-page / composition `visionEngine` (v2.2.1-native.1): '' follows
      // data/settings/vision.json, then the built-in default (auto).
      configuredEngine: getRuntime().flags.visionEngine(),
      turn: (shot, prompt, o) => nativeVisionTurn(deps, visionAgent, shot, prompt, {
        timeoutMs: o.timeoutMs,
        ...(o.signal === undefined ? {} : { signal: o.signal }),
        label: 'vision',
      }),
    });
    let screen: { vision: string; windows: string[] } | undefined;
    if (screenVision.ok && screenVision.summary) {
      const sj = readScreenJson(guard, paths);
      const titles = sj ? [sj.title, ...sj.windows.map((w) => w.title)].filter((t) => t && t.trim()) : [];
      screen = { vision: screenVision.summary, windows: titles.map((t) => t.trim().slice(0, 40)).slice(0, 10) };
    }
    appendAuditLine(paths.logsDir + '/heartbeat.jsonl', {
      event: 'screen_vision', ok: screenVision.ok,
      // engine names the engine behind the result (native / modlens); the event
      // keeps its old name and keys, and never carries the picture or its path.
      ...(screenVision.engine === undefined ? {} : { engine: screenVision.engine }),
      // N4: when `auto` fell back to ModLens, keep WHY the native read failed —
      // the native engine already scrubs the shot path and caps the text (160);
      // the old audit line lost it entirely, so a native-only problem (no
      // attachments service, model refuses images) was indistinguishable from a
      // ModLens problem.
      ...(screenVision.nativeError === undefined ? {} : { nativeError: screenVision.nativeError }),
      ...(screenVision.ok ? {} : { error: (screenVision.error ?? '').slice(0, 100) }),
    });
    return screen;
  };

  // spec ③ (2026-09-18): candidates are assembled by code — topic random 4 +
  // chat newest-evidence 2, complemented, cap 6. Empty package = no model call
  // at all (全空不投递), and since N2 no vision round either.
  const offered = assembleCandidates(activeSeeds(loadPool(guard, seedsFilePath(paths.dataDir))));
  if (offered.length === 0) {
    // v1.6.3 闲着模式：素材池为空时，若开启 idleMode，用本跳 digest 的话题切面兜底，
    // 仍复用投递链路（闸门已在上面通过）；未开启则照旧沉默。
    if (policy.heartbeat.idleMode && bc.agent) {
      const idleEntries = profileTopicEntries(loadProfile(guard, profileFilePath(paths.dataDir)), 3);
      if (idleEntries.length > 0) {
        // 兜底素材携带真实画像条目 id（2026-10-06）：seed_report 才能把"聊了画像"
        // 记到具体条目上（旧 idle-N 伪 id 无处落账）。
        const fallback: MaterialInput[] = idleEntries.map((e) => ({
          id: e.id,
          text: `${e.partition === 'projects' ? '进行中' : '兴趣'} ${e.topic}/${e.subTopic}: ${e.content}`.slice(0, 60),
          used: 0,
        }));
        appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'idle_fallback', topics: fallback.length });
        // 画像兜底同样携带"我在干嘛"（vision 成功时才有；失败不编造）。
        const screen = await runScreenVision();
        return deliverPackage(bc, fallback, {
          seedIds: [],
          doing: screen ? screen.windows.slice(0, 3).join('、').slice(0, 80) : undefined,
        });
      }
    }
    appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'silent', reason: 'no candidates' });
    noteBeat('silent', { reason: 'no candidates' });
    return;
  }
  const screen = await runScreenVision();
  // 2026-12-13: freshness is composed HERE, not baked into the caption — a
  // seed that waited 20 hours in the pool must not read as 「刚看完」.
  const seedsTop = offered.map((s) => seedCandidateLine(s, now)).join('\n');
  const staleLedger = scanPending(guard, ledgerFilePath(paths.dataDir), now).slice(0, 5)
    .map((e) => `- ${e.text}（${e.date}）`).join('\n');
  // 批次9/s2（DESIGN-NEXT §8 批次4 第3条）：勾掉一条账本 → 下一跳备料里提示一次。
  // 水位 = gate.json 的 lastLedgerDoneHintAt（上一跳提示到哪一刻）；缺失时 since 取
  // 本跳 now，不回显历史。整段 fail-open：读不到归档 / 水位坏了都只是「本跳没有提示」，
  // 绝不因此沉默、报错或改变闸门结论。
  // 硬不变量：这条通路只读 ledger-done.md、只往提示词里塞几行——不写 projects-state.json、
  // 不写 journal、不产生任何 CLOSE/WAKE 事件。结案权限永远在面板/RPC/陪伴会话工具那边。
  let recentLedgerDone: string | null = null;
  let ledgerHintPlan: LedgerDoneHintPlan | null = null;
  let hintSeenBefore: string[] = [];
  try {
    const state = readBeatState(guard, paths);
    const hintAt = toMs(state.lastLedgerDoneHintAt);
    const seen = state.lastLedgerDoneHintTexts ?? [];
    hintSeenBefore = seen;
    // 没有水位 = 不回显历史：since 取 now 且不回退（首次运行不该把旧完成翻出来）。
    const scanFrom = hintAt === null ? now : hintAt - LEDGER_DONE_HINT_SLACK_MS;
    // 去重按**归一化键**比：写入侧截到 TEXT_MAX 码点，这里必须用同一个键，
    // 否则超长文本永远比不中 → 每跳重试。
    const window = recentDone(guard, ledgerDoneFilePath(paths.dataDir), scanFrom, LEDGER_DONE_HINT_SCAN_MAX, now)
      .filter((e) => {
        const key = ledgerDoneHintTextKey(e.text);
        return key === null || !seen.includes(key);
      });
    ledgerHintPlan = planLedgerDoneHint(window);
    recentLedgerDone = ledgerHintPlan.block;
  } catch {
    recentLedgerDone = null;
    ledgerHintPlan = null;
  }

  // ⑤a 反刍备料（2026-09-16 改版）：引擎室只备料，不决定说不说。
  // 从素材池候选里挑 ≤3 条；D23 已简化（2026-11-08，账本 #7f7603）：JSON 只剩
  // {seed_ids,doing}；「此刻说不说、说哪条」移给 ⑤b 的投递会话。
  // 素材只从 activeSeeds 候选里挑，不从归档区捞。
  // 8b/s1: 决策轮前算两样**只进提示词**的东西——
  //   boundary：他的沟通边界（comm 分区派生，纯只读、内建 fail-open）；
  //   styleHint：上一跳 exclude 派生的一句 ≤15 码点提示（没有就是 null）。
  // 两者都只是建议，不参与闸门判定；任何异常一律当「没有」（fail-open）。
  let boundary: string[] = [];
  let styleHint: string | null = null;
  try {
    boundary = buildCommBoundary(guard, paths);
    styleHint = deriveStyleHint({ claims: previousExclude, idle: decision.window.cls === 'idle' });
  } catch {
    boundary = [];
    styleHint = null;
  }
  const ruminationPrompt = buildRuminationPrompt({
    digestTact: digest.tact,
    digestTopic: digest.topic,
    staleLedger,
    candidates: seedsTop,
    max: 3,
    ...(screen ? { screen } : {}),
    // 条件展开（而不是传 undefined）：老路径的字节流必须与 8b 之前完全一致。
    ...(boundary.length > 0 ? { boundary } : {}),
    ...(styleHint !== null ? { styleHint } : {}),
    ...(recentLedgerDone !== null ? { recentLedgerDone } : {}),
  });
  // 水位推进：拿到 ruminationPrompt 就算「本跳提示过了」，不必等模型返回——
  // 决策轮超时 / 被取消时再推进也不会重现旧完成（提示只为「接着说一句」，不是账）。
  // 写失败照旧吞掉：提示是锦上添花，绝不阻断心跳。
  try {
    // 记账与水位（a3 的关键改动）：
    //   · 记账只收「本轮真正进块」的 + 「整行超长、永久不可展示」的——收整个窗口就会
    //     把没展示的条目也标成已提示（a2 的 G1：同分钟第 3 条起永久丢失）；
    //   · 水位只推进到「本轮最后一条真正展示的条目」的时间戳；一条都没展示就不推进。
    //     剩下的候选比水位新，下一跳照样捞得到，靠文本去重跳过已展示的，直到窗口清空。
    //     **不许用 now 硬推**——那就是 a2 丢 3 条起的根因。
    //   · 永远不收未展示的条目，也永远不写空表：本跳没有可记的东西就整个不动，
    //     旧表原样留着（清掉会让同分钟的旧行下一跳重播）。
    const shown = ledgerHintPlan?.shown ?? [];
    const dropped = ledgerHintPlan?.dropped ?? [];
    const fresh = [...shown, ...dropped]
      .map((e) => ledgerDoneHintTextKey(e.text))
      .filter((k): k is string => k !== null);
    if (fresh.length > 0) {
      const merged = [...fresh.filter((k) => !hintSeenBefore.includes(k)), ...hintSeenBefore];
      const patch: { lastLedgerDoneHintAt?: string; lastLedgerDoneHintTexts: string[] } = {
        lastLedgerDoneHintTexts: merged,
      };
      const pending = ledgerHintPlan?.pending ?? [];
      if (pending.length === 0) {
        // 窗口已经清空（没有「能展示但没轮到」的候选）：推进到 now，下一跳不再回扫。
        // 记进去重表的那些键足够挡住同分钟窗口里的重复。
        patch.lastLedgerDoneHintAt = new Date(now).toISOString();
      } else if (shown.length > 0) {
        // 还有欠账：水位只推进到本轮最后一条**真正展示**的条目（选条按时间正序，
        // shown 的最后一条就是它）。一条都没展示就一个字都不写（保持旧水位）。
        const stamp = ledgerDoneStampMs(shown[shown.length - 1]!);
        if (stamp !== null) patch.lastLedgerDoneHintAt = new Date(stamp).toISOString();
      }
      writeBeatState(guard, paths, patch);
    }
  } catch { /* fail-open: 下一跳可能再提示一次，方向安全 */ }
  const raw = await (async () => {
    try {
      return await agentTurn(bc.deps, bc.agent!, ruminationPrompt, 'decision', IDLE_WAIT_TIMEOUT_MS, bc.signal);
    } catch (e) {
      // N18-a3 中2: a cancellation landing in the decision turn is NOT a
      // timeout — booking it as decision_deferred + noteBeat('silent') made a
      // cancelled beat close normally (status written, no beat_aborted line),
      // the audit telling the opposite of what happened. Let it unwind.
      if (bc.signal.aborted) throw e;
      // A slow/hung decision turn used to kill the whole beat as beat_error
      // (2026-09-19: `decision: whenIdle timeout` right after vision succeeded
      // — most likely the model wandering off into web_search over the new
      // screen description). Same graceful semantics as the expression turn:
      // defer to the next beat, cancel the orphan turn so it stops burning
      // tokens, and surface as silence rather than an error.
      try {
        (bc.agent as { cancel?: (cause: AgentCancelCause) => unknown }).cancel?.({ kind: 'hook', reason: 'heartbeat-orphan-turn' });
      } catch { /* best effort */ }
      appendAuditLine(paths.logsDir + '/heartbeat.jsonl', {
        event: 'decision_deferred', reason: String(e).slice(0, 160),
      });
      noteBeat('silent', { reason: '决策轮超时，素材留到下一跳' });
      return null;
    }
  })();
  if (raw === null) return;
  let parsed: { seed_ids?: string[]; doing?: string; exclude?: unknown };
  try {
    parsed = parseJsonBlock(raw) as typeof parsed;
  } catch (e) {
    if (looksLikeToolCallMarkup(raw)) {
      appendAuditLine(paths.logsDir + '/heartbeat.jsonl', {
        event: 'decision_markup',
        reason: 'tool-call markup as text',
        length: raw.length,
        flags: {
          uff5c: raw.includes('\uFF5C'),
          paramName: /parameter\s+name\s*=/.test(raw),
        },
      });
      noteBeat('silent', { reason: '决策轮输出工具调用标记，素材留到下一跳' });
      return;
    }
    appendAuditLine(paths.logsDir + '/heartbeat.jsonl', {
      event: 'spoke_failed',
      reason: 'unparseable decision output',
      length: raw.length,
      error: String(e).slice(0, 120),
    });
    noteBeat('spoke_failed', { reason: 'unparseable decision output' });
    return;
  }
  // 8b/s1: 排除声明。模型可以在同一个 JSON 里给可选 exclude:[{id,why}]，代码只做
  // 三件事——① 只认 id 在本轮 offered 里的（越权 id 只计数、绝不按 id 删素材）；
  // ② 用 kept 副本继续往下映射，parsed.seed_ids 里指向被排除 id 的一并剔除；
  // ③ 无论有没有 claims 都把本轮 claims 写回 beat-state（没给就写空数组，清掉
  // 上一跳的旧提示，免得风格提示跨跳漂移）。本跳开头已经无条件清空过一次（B4），
  // 这里写的是本轮**校验后**的结果；两条路都走同一个 writeBeatState 合并写。
  // 这一段整体 fail-open：解析/过滤任何异常都当「没筛」，绝不让本跳因此沉默或报错。
  let kept = offered;
  let claims: ExcludeClaim[] = [];
  const excludedIds = new Set<string>();
  try {
    const proposed = parseExcludeClaims(parsed.exclude);
    const offeredIds = new Set(offered.map((s) => s.id));
    const accepted = proposed.filter((c) => offeredIds.has(c.id));
    const filtered = filterCandidates(offered, accepted);
    kept = filtered.kept;
    for (const gone of filtered.dropped) excludedIds.add(gone.id);
    // 审计只记计数与原因码：绝不写素材 id 列表，也绝不写正文。
    const why: Record<string, number> = {};
    for (const c of accepted) {
      if (excludedIds.has(c.id)) why[c.why] = (why[c.why] ?? 0) + 1;
    }
    const invalid = proposed.length - accepted.length;
    if (filtered.dropped.length > 0 || invalid > 0) {
      appendAuditLine(paths.logsDir + '/heartbeat.jsonl', {
        event: 'decision_exclude',
        dropped: filtered.dropped.length,
        why,
        ...(invalid > 0 ? { invalid } : {}),
      });
    }
    claims = accepted;
  } catch {
    kept = offered;
    claims = [];
    excludedIds.clear();
  }
  // 跨跳记忆：写的是本轮**校验后**的那份；写盘失败不影响本跳（fail-open）。
  try {
    writeBeatState(guard, paths, { lastExclude: claims });
  } catch { /* fail-open: 下一跳最多少一句风格提示 */ }

  // 一条素材都不合适 → 本轮不投递。
  // H-04 / 拍板（2026-10-07）：⑤a 只备料，「此刻说不说、说哪条」由 ⑤b 的投递
  // 会话决定 —— 决策轮返回的 `speak:false` 不再否决整包素材（旧行为与 2026-09-16
  // 改版的设计意图正相反）。只有 seed_ids 缺失或为空才是"这轮真的没有可递的东西"。
  // 事件同时从 `silent` 拆出来：主动沉默与"素材被丢掉"必须分得开，否则周报上的
  // 沉默次数会把前者算成后者。
  // 排除声明优先于模型提名：seed_ids 里指向被排除 id 的一并剔除。
  const requestedIds = Array.isArray(parsed.seed_ids)
    ? parsed.seed_ids.filter((id): id is string => typeof id === 'string')
    : [];
  const seedIds = requestedIds.filter((id) => !excludedIds.has(id));
  if (kept.length === 0 || seedIds.length === 0) {
    // kept 空了（候选整包被排除），或剔除后一条不剩 → 既有 no-material / silent
    // 收尾；why 与「模型自己没挑」分开记，周报才分得清是被边界筛空还是没挑。
    const why = kept.length === 0 || requestedIds.length > 0
      ? 'all candidates excluded'
      : 'no seed_ids from the decision turn';
    appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'expression_dropped', why });
    noteDroppedStreak(paths.logsDir + '/heartbeat.jsonl', why);
    noteBeat('silent', { reason: 'no material' });
    return;
  }
  // 素材 = seed_ids 映射回 activeSeeds（压缩过的 text 在此包就是给目标会话看的一条）。
  const materials: MaterialInput[] = [];
  for (const s of kept) {
    if (seedIds.includes(s.id)) {
      materials.push({
        id: s.id,
        text: s.text + freshnessNote(s.observedAt, now),
        used: s.used,
        ...(s.bvid ? { bvid: s.bvid } : {}),
      });
      if (materials.length >= 3) break;
    }
  }
  // 素材必须真有内容；一条都没有（seed_ids 匹配失败）→ 不投递。
  if (materials.length === 0) {
    appendAuditLine(paths.logsDir + '/heartbeat.jsonl', {
      event: 'expression_dropped',
      why: 'seed_ids matched no active material',
      requested: seedIds,
    });
    noteDroppedStreak(paths.logsDir + '/heartbeat.jsonl', 'seed_ids matched no active material');
    noteBeat('silent', { reason: 'seed_ids matched no active material' });
    return;
  }
  // ⑤b 表达轮：投递目标会话出声 + 归账 + 留痕（v1.6.3 抽出 deliverPackage，素材池与画像兜底共用）。
  droppedStreak = 0; // H-04: a package made it out — the warning streak resets.
  return deliverPackage(bc, materials, {
    seedIds,
    doing: (typeof parsed.doing === 'string' && parsed.doing.trim() && screen)
      ? parsed.doing.trim().slice(0, 80)
      : undefined,
  });
}

/** H-04: consecutive beats whose material package was dropped before delivery.
 *  Process-local on purpose — it only sharpens a warning, and losing the count
 *  to a DSH restart is harmless (the audit trail keeps the history). */
let droppedStreak = 0;
const DROPPED_STREAK_ALERT = 3;

/** H-04: escalate a dropped material package. The per-drop event is already
 *  written by the caller (so a single drop is visible in its own right); this
 *  only adds the "this is not a one-off any more" signal. */
function noteDroppedStreak(auditFile: string, why: string): void {
  droppedStreak += 1;
  if (droppedStreak < DROPPED_STREAK_ALERT) return;
  appendAuditLine(auditFile, { event: 'expression_dropped_streak', consecutive: droppedStreak, why });
}

/** H-02: the disposer drops the streak with the rest of the module state, so a
 *  host reload can never inherit a half-counted snowball. */
export function resetDroppedStreak(): void {
  droppedStreak = 0;
}
