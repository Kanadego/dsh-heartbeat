// Delivery orchestration (batch 3 / D8): the delivery package — bring a bound
// target live, speak in that session, settle the seed / preference books and
// leave the trace — together with the notepad best-effort pair it calls and the
// expression turn's own idle budget. Moved verbatim out of src/core/orchestrator.ts.
//
// Imports only the leaf/sibling modules below (never orchestrator.ts, never a
// back edge into it): EXPRESSION_IDLE_WAIT_MS stays private because deliverPackage
// is its only reader. The bindings.js import lives INSIDE deliverPackage on
// purpose — it must not become a top-level edge.

import type { OrchestratorDeps, HostAgent, BeatContext } from './types.js';
import { throwIfAborted } from './abort.js';
import {
  classifySilentReason,
  seedAuditSink,
  silentAuditLine,
  spokeTextSince,
  turnEndKindSince,
} from './audit.js';
import { noteBeat } from './home/beat-state.js';
import { acquireTargetAgent } from './home/agent-runtime.js';
import { autoRemoveBinding } from './observe.js';
import { sessionEvents } from './session-view.js';
import { agentTurn } from './turn.js';
import {
  buildMaterialPrompt,
  deliveryVerdict,
  pickReport,
  reconcileReply,
  type DeliveryAccount,
  type DeliveryReportInput,
  type MaterialInput,
} from '../material.js';
import { getRuntime, setCurrentDeliveryId, getCurrentDeliveryId } from '../runtime.js';
import { gateBoundSession, recordUnreachableStrike } from '../session-gate.js';
import { canSendLive, confirmSend } from '../../gate/gate.js';
import {
  markDelivered,
  notepadFilePath,
  notepadView,
  readNotepad,
} from '../../notepad/store.js';
import { sendNewMessageHint } from '../../notify/notify.js';
import { loadProfile, profileFilePath } from '../../profile/store.js';
import { loadPool, seedsFilePath, surfaceSeed } from '../../seeds/pool.js';
import {
  readSeedReportsSince,
  reportFilePath,
  resetConcludeRequested,
  wasConcludeRequested,
} from '../../seeds/report.js';
import { preferenceFilePath, recordDelivery } from '../../browse/preference.js';
import { appendAuditLine } from '../audit-log.js';

/**
 * 表达轮的等待上限单独放宽（2026-09-10）：投递目标是用户自己的会话，他（或心跳正身）
 * 正在里面跑长回合时 `whenIdle()` 一直等不到空闲——那天 19:07 那句心声就是等了 4 分钟
 * 差 20 秒超时，整跳被打成 beat_error，话没送出去。10 分钟覆盖绝大多数长回合；
 * 超时也不再让整跳失败，只记一次 spoke_deferred 交给下一跳重来。
 */
const EXPRESSION_IDLE_WAIT_MS = 600_000;

/** 偏好记账（2026-10-06）：把一次投递折算成话题键写入偏好统计——offered = 包里
 * 全部素材/画像条目的话题，adopted = 对账后实际采用的话题。素材话题取 seed.topic，
 * 画像条目取 `topic/subTopic`。查询失败由调用方的 try 吞掉（审计 preference_record_failed）。
 *
 * v1.9.0 收紧了「什么算话题信号」：
 *   - 报账沉默只有在 reason=素材不搭 时才算——「不想说话 / 在忙或刚聊过」跟话题无关，
 *     算进去等于让好话题背锅（旧行为正是如此）；
 *   - 没报账（source==='none'）时调用方不记账：不知道她用了哪条，就不该把整包都算成
 *     「发了没人要」，只留一条 report_missing 审计。 */
function recordDeliveryFromAccount(
  deps: OrchestratorDeps,
  materials: MaterialInput[],
  account: DeliveryAccount,
): void {
  if (account.spoken === 'silent' && account.reason !== '素材不搭') return;
  const { guard, paths } = deps;
  const db = loadPool(guard, seedsFilePath(paths.dataDir));
  const doc = loadProfile(guard, profileFilePath(paths.dataDir));
  const seedTopic = new Map(db.seeds.map((s) => [s.id, s.topic] as const));
  const entryTopic = new Map(
    [...doc.partitions.interest!.entries, ...doc.partitions.projects!.entries]
      .map((e) => [e.id, `${e.topic}/${e.subTopic}`] as const),
  );
  const topicOf = (id: string): string | null =>
    seedTopic.get(id) ?? entryTopic.get(id) ?? null;
  const offered = [...new Set(materials.map((m) => topicOf(m.id)).filter((t): t is string => Boolean(t)))];
  const adopted = [...new Set([...account.seedIds, ...account.profileIds]
    .map(topicOf).filter((t): t is string => Boolean(t)))];
  recordDelivery(guard, preferenceFilePath(paths.dataDir), {
    offeredTopics: offered,
    adoptedTopics: adopted,
    now: Date.now(),
  });
}

/** 心事匣 read for a delivery package. Best-effort by contract: the note is a
 *  nicety and saying something is the point, so a damaged container logs and
 *  yields undefined (no note line) instead of failing the package. */
function readNotepadSafe(deps: OrchestratorDeps, where: string) {
  try {
    return notepadView(readNotepad(deps.guard, notepadFilePath(deps.paths.dataDir))) ?? undefined;
  } catch (e) {
    appendAuditLine(deps.paths.logsDir + '/heartbeat.jsonl', {
      event: 'notepad_read_failed', where, error: String(e).slice(0, 120),
    });
    return undefined;
  }
}

/** 心事匣 write. Same best-effort contract as the read. */
function markDeliveredSafe(deps: OrchestratorDeps, where: string): void {
  try {
    markDelivered(deps.guard, notepadFilePath(deps.paths.dataDir));
  } catch (e) {
    appendAuditLine(deps.paths.logsDir + '/heartbeat.jsonl', {
      event: 'notepad_write_failed', where, error: String(e).slice(0, 120),
    });
  }
}

/** ⑤b→⑥→⑦ 投递包（v1.6.3 从 expressionPhases 抽出）：在投递目标会话的 agent 上出声，
 * 归账素材、留痕。素材池路径与画像兜底路径共用；失败/沉默时把 resume 出来的 agent 还回去。
 * seedIds = 本轮素材的显式归账 id（画像兜底传空数组，其伪素材不归账）。 */
export async function deliverPackage(
  bc: BeatContext,
  materials: MaterialInput[],
  opts: { seedIds: string[]; doing?: string },
): Promise<void> {
  throwIfAborted(bc.signal, 'expression');
  const { deps, now } = bc;
  const { guard, paths, policy } = deps;
  const homeId = bc.agent?.session?.id ?? null;
  const { loadBindings, deliverTargets } = await import('../bindings.js');
  const data = loadBindings(guard, paths.settingsDir);
  const auditFile = paths.logsDir + '/heartbeat.jsonl';
  // 2.3.0 P0-4: one gate replaces the archived-only filter. The pre-pass can
  // only judge the archived registry (no session is live yet — and H-archived
  // says an archived target must not be brought live at all); the post-resume
  // pass below completes the verdict with subagent/broken. Removals follow the
  // same policy as observe: archived/subagent first sight, broken after 3 beats.
  // N17: a hand-edited bindings.json can carry the same sessionId twice —
  // deliverTargets passes both through, and the pre-pass / post-resume loops
  // below would then gate, resume and strike the SAME session twice in one
  // beat (two strikes from one beat broke the "removed on the third" contract).
  // De-duplicate; the first entry wins.
  const seenTargets = new Set<string>();
  const all = deliverTargets(data).filter((b) => {
    if (b.sessionId === homeId || seenTargets.has(b.sessionId)) return false;
    seenTargets.add(b.sessionId);
    return true;
  });
  const candidates: typeof all = [];
  for (const b of all) {
    const verdict = gateBoundSession({
      sessionId: b.sessionId,
      guard,
      settingsDir: paths.settingsDir,
      auditFile,
      now,
    });
    if (verdict.allowed) candidates.push(b);
    else if (verdict.removeBinding) await autoRemoveBinding(deps, b.sessionId, verdict.reason);
  }
  if (candidates.length === 0 && all.length > 0) {
    appendAuditLine(auditFile, { event: 'no_deliver_target', targets: all.map((t) => t.sessionId).join(',') });
    appendAuditLine(auditFile, { event: 'spoke_failed', reason: 'no deliver target' });
    noteBeat('spoke_failed', { reason: 'no deliver target' });
    return;
  }
  let liveTarget: { sessionId: string; agent: HostAgent; release: () => void } | null = null;
  for (const b of candidates) {
    const acquired = await acquireTargetAgent(deps, b.sessionId);
    if (!acquired) {
      // A resume was really attempted and failed: a session whose log cannot be
      // read can never pass the post-resume health probe, so this is the only
      // place its binding can ever accrue strikes. Observe's "not live right
      // now" is normal and stays uncounted.
      const strike = recordUnreachableStrike({
        sessionId: b.sessionId,
        guard,
        settingsDir: paths.settingsDir,
        now,
      });
      if (strike.removeBinding) await autoRemoveBinding(deps, b.sessionId, 'unreachable');
      continue;
    }
    const verdict = gateBoundSession({
      sessionId: b.sessionId,
      session: acquired.agent.session,
      guard,
      settingsDir: paths.settingsDir,
      auditFile,
      now,
    });
    if (!verdict.allowed) {
      acquired.release();
      if (verdict.removeBinding) await autoRemoveBinding(deps, b.sessionId, verdict.reason);
      continue;
    }
    liveTarget = { sessionId: b.sessionId, ...acquired };
    break;
  }
  if (!liveTarget && candidates.length > 0) {
    // Never silently reroute: an un-live target is the difference between
    // "she spoke to him" and "she spoke in her own room".
    appendAuditLine(auditFile, {
      event: 'spoke_fallback', reason: 'no deliver target could be brought live',
      targets: candidates.map((t) => t.sessionId).join(','),
    });
  }
  const voiceAgent = liveTarget?.agent ?? bc.agent;
  if (!voiceAgent) {
    appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'spoke_failed', reason: 'no voice agent' });
    noteBeat('spoke_failed', { reason: 'no voice agent' });
    return;
  }
  const voiceSessionId = voiceAgent.session?.id ?? null;
  // B2 rework a3 低2: the finally's ownership check needs THIS beat's delivery
  // id in scope — the id itself is const inside the try, so carry it here.
  let openedDeliveryId = '';
  // 投递全程包在 try 里：无论成功、沉默还是中途 return，都要把我们 resume 出来的
  // agent 还回去（acquireTargetAgent 的注释里写了为什么不能留）。
  try {
    // 投递文本 = 写法①（2026-09-10 定稿）：正文只留一句舞台提示，不点名插件/引擎室等机器细节。
    // 来源声明不进正文——它已在消息 source 元数据里（kind=plugin / plugin=heartbeat /
    // sections:[{name:'heartbeat', text:'expression'}]），轨迹视图按 messageSourceLabel() 标成 'plugin: heartbeat'。
    // 素材包三段式（2026-09-16 改版）：目标会话的 voiceAgent 收到素材包，自己判断
    // 要不要说、说哪条（或真心话）。buildMaterialPrompt 已含 ①②③（3条里≥2条 used>=1
    // 时自动加「也可以说一句真心话」）。它可以直接说素材里的一条，也可以顺着处境说
    // 想说的话；觉得没什么可说的可以沉默。
    // 本次投递编号（v1.9.0）：报账把它带回来，这一包的账才不会被上一包或下一包认领。
    const deliveryId = `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    openedDeliveryId = deliveryId; // a3 低2: visible to the finally's ownership check
    // 2.3.0 experimental: seed_report is global, so it can only conclude the
    // turn when the id it reports matches the package currently being
    // delivered (B2 rework 低6: the id check proves the caller HOLDS the id —
    // it does not prove the reporting turn is ours; see the early clear below).
    setCurrentDeliveryId(deliveryId);
    // B2 rework 低1: a fresh delivery turn starts with no conclude request.
    resetConcludeRequested();
    // 心事匣 (v2.0.0): the note left for this beat rides in the package, so the
    // engine room neither reads it nor needs to know it exists.
    const notepad = readNotepadSafe(deps, 'deliver_package');
    const phrasePrompt = buildMaterialPrompt(materials, {
      deliveryId,
      // 2.3.0 experimental (default off): switches the silence line between
      // "reply 本轮沉默" and "no body text at all, the plugin ends the turn".
      concludeSilent: getRuntime().flags.concludeSilentTurn?.() === true,
      // spec ②: the "我在干嘛" line rides on every delivery when vision
      // produced one this beat; absent otherwise (never invented).
      ...(typeof opts.doing === 'string' && opts.doing.trim()
        ? { doing: opts.doing.trim().slice(0, 80) }
        : {}),
      ...(notepad ? { notepad } : {}),
    });

    // H-67: run the quiet-hours / daily-cap check immediately before delivery.
    // The gate decision happened two model turns ago, so a stale "ok" could
    // speak into the night or spend a slot that no longer exists.
    // ⑤A: last cancellation gate before anything is said or spent. Past this
    // point the sentence exists and the books MUST settle (H-67).
    throwIfAborted(bc.signal, 'expression');
    // HB-14: re-check everything that decides "is this a good moment" - quiet
    // hours, cap, cooldown, busy window, actively typing - not just the first
    // two. The delivery happens minutes after the gate decision.
    const pre = await canSendLive(guard, policy, paths, Date.now(), bc.signal);
    if (!pre.ok) {
      appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'spoke_failed', reason: pre.reason });
      noteBeat('spoke_failed', { reason: pre.reason });
      return;
    }
    // 表达轮失败（目标忙 / 超时）不再把整跳打成 beat_error：那句话留在下一跳重来。
    const turnStart = Date.now(); // 报账对账窗口起点（2026-10-06）
    // H-67: watermark for the objective "did she speak" test below. `seq` is the
    // host's own log length, so scanning from it finds only what this turn added.
    const beforeSeq = voiceAgent.session?.seq ?? sessionEvents(voiceAgent.session).length;
    let spokenRaw: string;
    try {
      spokenRaw = await agentTurn(bc.deps, voiceAgent, phrasePrompt, 'expression', EXPRESSION_IDLE_WAIT_MS, bc.signal);
    } catch (e) {
      // N18-a3 中2: a cancellation is not a busy target — the spoke_deferred /
      // spoke_failed booking (and the late-text confirm path below it) made a
      // cancelled beat close as an ordinary silence. Let it unwind.
      if (bc.signal.aborted) throw e;
      // H-67: a timed-out idle wait is not proof she stayed silent — the answer
      // may already have been streamed into the session. Only defer when the
      // session really gained nothing.
      const late = spokeTextSince(voiceAgent.session, beforeSeq);
      if (!late) {
        appendAuditLine(paths.logsDir + '/heartbeat.jsonl', {
          event: 'spoke_deferred', reason: 'target session busy', error: String(e).slice(0, 120),
        });
        noteBeat('spoke_failed', { reason: '目标会话正忙，本轮未投递' });
        return;
      }
      appendAuditLine(paths.logsDir + '/heartbeat.jsonl', {
        event: 'spoke_late', reason: 'turn did not settle in time but her text is in the session',
        text: late.slice(0, 80),
      });
      spokenRaw = late;
    }
    // B2 rework 低6: the id's guard duty ends the moment THIS delivery turn
    // settles — seed_report can only fire DURING a model turn, and this one is
    // done. Clearing here (not only in the finally below) closes the
    // millisecond window where a USER chat turn opening between this point and
    // the sendNewMessageHint await could replay the historical id — it sits in
    // that session's context from the package — and, with the switch on,
    // conclude the USER's turn with a silent report. The duplicate clear in
    // the finally stays as the early-return safety net.
    // B2 rework a2 fix: the silent booking further down must judge "was the
    // turn concluded" from a SNAPSHOT taken BEFORE this clear — reading the
    // module flag after resetting it made noConclude always true, suffixing
    // the conclude path's silent line and contradicting DESIGN.md §B's
    // "收尾路径不带后缀". The snapshot dies with this local scope.
    const concludedThisTurn = wasConcludeRequested();
    setCurrentDeliveryId('');
    resetConcludeRequested();
    // 心事匣 (v2.0.0): the package did reach her turn, so this note now counts
    // as shown — the next beat will let it go unless she rewrites it. Placed
    // here on purpose: the two early returns above (quiet-hours refusal, a
    // deferred busy target) never handed her anything, and must not age it.
    markDeliveredSafe(deps, 'deliver_package');
    // 报账对账（2026-10-06）：陪伴 agent 的 seed_report 优先，决策轮 D23 seed_ids
    // 作后备，都没有就记零——宁可漏记不假记（包含匹配已删）。
    // v1.9.0：按投递编号取本次的那条（同窗口里点名了别的包的报账一律不用），
    // 只在对方没填编号时才退回「窗口内最新一条」。
    let report: DeliveryReportInput | null = null;
    try {
      const reports = readSeedReportsSince(guard, reportFilePath(paths.dataDir), turnStart);
      report = pickReport(reports, deliveryId);
    } catch (e) {
      appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'report_read_failed', error: String(e).slice(0, 120) });
    }
    // 沉默判定看整段原始输出，不是只看 pickSpokenLine 挑出的最后一行：先说了真话
    // 再补一行「本轮沉默」仍然是说话（那句真话已经显示在他的会话里），只有每一
    // 条非空行都只是这行字才算沉默。取行/判沉默/有效发声位/对账整条链在
    // material.reconcileReply（rework R-C），这里不再自己算中间量。
    const reply = reconcileReply(spokenRaw, report, opts.seedIds, materials);
    const { text, effectiveSpokeText, account, reportedSpoken, spokenMismatch } = reply;
    // P1-2 (2.3.0): the report's spoken is a REFERENCE — the facts settled the
    // account. One audit line when they disagree, zero noise when they match.
    if (spokenMismatch) {
      appendAuditLine(paths.logsDir + '/heartbeat.jsonl', {
        event: 'spoken_mismatch', reported: spokenMismatch.reported, actual: spokenMismatch.actual,
        ...(report?.deliveryId ? { deliveryId: report.deliveryId } : {}),
      });
    }
    // 兜底闸：陪伴者说中文；整段完全没有中文才判为泄漏的思考，不投递。
    // P1-2 (2.3.0, attempt 3): 事实（正文为空 / 只有沉默行）直接判 silent，不以
    // 「有没有报账」为前提——报账被拒或缺 id 的沉默跳同样是沉默，不能记成
    // spoke_failed。N15①/B2 中2：只有 completed 的结束才可能是发声事实，
    // blocked/error/aborted/interrupted/max-tokens/forked 全部走 spoke_failed。
    const turnEndKind = turnEndKindSince(voiceAgent.session, beforeSeq);
    const verdict = deliveryVerdict(reply, turnEndKind);
    if (!effectiveSpokeText) {
      if (verdict.factSilent) {
        // N15①/B2 中5: built by the exported silentAuditLine so the
        // reportedSpoken + turnEndKind fields stay test-pinned.
        // B2 rework 低2: turn_extraction_empty co-occurs exactly when the turn
        // was NOT concluded — switch off, or no conclude request reached the
        // host this turn. Suffix the silent reason so the audit reads as one
        // story (DESIGN.md pins the co-occurrence); the conclude path itself
        // stays unsuffixed.
        const noConclude = (() => {
          try {
            // B2 rework a2 fix: judged from the SNAPSHOT taken before the early
            // clear (the module flag is already reset by now), never re-read.
            return getRuntime().flags.concludeSilentTurn?.() !== true || !concludedThisTurn;
          } catch {
            return true;
          }
        })();
        appendAuditLine(paths.logsDir + '/heartbeat.jsonl', silentAuditLine(verdict, reportedSpoken, turnEndKind, noConclude));
        noteBeat('silent', {
          reason: report?.spoken === 'silent'
            ? '本人报账沉默'
            : verdict.bodyEmpty ? '正文为空，按事实记沉默' : '正文只有沉默行，按事实记沉默',
        });
        // 沉默也是投递结果，但偏好记账只在有报账时才做：reason=素材不搭 时把
        // 这一包记成 offered/未采用（recordDeliveryFromAccount 内部滤无关原因）。
        if (report) {
          try {
            recordDeliveryFromAccount(deps, materials, account);
          } catch (e) {
            appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'preference_record_failed', error: String(e).slice(0, 120) });
          }
        }
      } else {
        // H-archived: three-state reason — "the gate never opened" (blocked)
        // and "the model said nothing" are not language failures. Four days of
        // archived deliveries were misfiled as non-Chinese output before this.
        const silentReason = classifySilentReason(spokenRaw, turnEndKind);
        appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'spoke_failed', reason: silentReason });
        noteBeat('spoke_failed', { reason: silentReason });
      }
      return;
    }

    // ⑥ 投递 + ⑦ 留痕：表达已落在目标会话；确认计数、素材归账、偏好记账、toast 提示。
    // H-67: the pre-flight above already passed and the words are in her session
    // now, so the books are settled unconditionally. A refusal here only means a
    // second look (minutes later) found the state had moved on: record it and
    // carry on — refusing to book a sentence she did say is how the old code
    // lost deliveries it had actually made.
    // HB-13: book at the moment of speaking, not at the beat's start time — the
    // cooldown and the daily cap are anchored to when she actually spoke.
    const confirm = confirmSend(guard, policy, paths, 'topic', text, Date.now());
    if (!confirm.ok) {
      appendAuditLine(paths.logsDir + '/heartbeat.jsonl', {
        event: 'spoke_late', reason: `booked after the gate moved on: ${confirm.reason}`, text: text.slice(0, 80),
      });
    }
    // 素材归账：只认对账后的显式 id（报告 > 决策轮）。画像条目 id 不在池里，
    // surfaceSeed 安全返回 null，不会误归账；画像采用走偏好统计与报账流水。
    for (const id of account.seedIds) {
      surfaceSeed(guard, seedsFilePath(paths.dataDir), policy, id, now, seedAuditSink(paths));
    }
    // 偏好记账（2026-10-06）：投递的素材/画像话题 + 实际采用的话题。
    // v1.9.0：没有报账（source==='none'）时不记——不知道她用了哪条，就不该把整包
    // 都算成「发了没人要」（旧行为会把每条话题一路顶到 W_MIN），只留审计。
    if (account.source === 'none') {
      appendAuditLine(paths.logsDir + '/heartbeat.jsonl', {
        event: 'report_missing', offered: materials.map((m) => m.id).join(','),
      });
    } else {
      try {
        recordDeliveryFromAccount(deps, materials, account);
      } catch (e) {
        appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'preference_record_failed', error: String(e).slice(0, 120) });
      }
    }
    await sendNewMessageHint(paths);
    appendAuditLine(paths.logsDir + '/heartbeat.jsonl', {
      event: 'spoke', text: text.slice(0, 80), seeds: account.seedIds,
      profile_ids: account.profileIds, source: account.source, spoken: account.spoken,
      ...(account.reason ? { reason: account.reason } : {}),
      ...(reportedSpoken ? { reportedSpoken } : {}),
    });
    if (voiceSessionId && voiceSessionId !== homeId) {
      appendAuditLine(paths.logsDir + '/heartbeat.jsonl', { event: 'delivered', sessionId: voiceSessionId });
    }
    noteBeat('spoke', { text });

  } finally {
    // The delivery turn is over: a later chat turn must not reuse this id to
    // end itself, and a late duplicate report must not conclude anything.
    // (Early returns land here too — B2 rework 低6's id clear + 低1's flag
    // reset normally run right after agentTurn; these are the safety net.)
    // B2 rework a3 低2: only clear OUR OWN id. A watchdog-overlapped beat may
    // already have opened the NEXT delivery turn and set a fresh id + flag —
    // wiping those would unguard the new turn (an id-blind clear here was
    // exactly the stale-flag hazard 低1 closed at the front door). Paths:
    // early-return branches still arrive with our id → cleared normally; the
    // spoke path usually arrives with '' (early clear) → equality fails →
    // no-op; an overlapped beat arrives with someone else's id → skipped.
    if (getCurrentDeliveryId() === openedDeliveryId) {
      setCurrentDeliveryId('');
      resetConcludeRequested();
    }
    liveTarget?.release();
  }
}
