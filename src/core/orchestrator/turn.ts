// Turn primitives (batch 3 / D7): the two model-turn wrappers — agentTurn
// (one prompt in, assistant text out, with the abort/timeout contract) and
// nativeVisionTurn (the host-native image path) — plus the idle-wait budget
// agentTurn defaults to. Moved verbatim out of src/core/orchestrator.ts.
//
// Leaf module: it may import node:fs and ../audit-log.js, ./abort.js,
// ./session-view.js, ./audit.js, ./home/agent-runtime.js, ../material.js,
// ../runtime.js, ../../seeds/report.js plus the type layer — never orchestrator.ts.
// IDLE_WAIT_TIMEOUT_MS is exported because the beat loop and the other movers
// keep passing it explicitly; the two neighbouring budgets it used to sit next
// to (TURN_TIMEOUT_MS / EXPRESSION_IDLE_WAIT_MS) stay in orchestrator.ts.
// orchestrator.ts imports the three names and re-exports the two public
// functions so the 30 external import sites keep resolving unchanged and the
// runtime export surface stays identical.

import fs from 'node:fs';
import type {
  OrchestratorDeps,
  HostAgent,
  AgentCancelCause,
  HostImageAttachmentStore,
  HostModelInfoSource,
} from './types.js';
import {
  abortText,
  throwIfAborted,
  withTimeout,
  DISPOSE_ABORT_TEXT,
} from './abort.js';
import {
  sessionEvents,
  sessionEventCount,
  assistantText,
  terminalTurnError,
  hostUserMessage,
} from './session-view.js';
import { turnEndKindSince } from './audit.js';
import { appendAuditLine } from '../audit-log.js';
import { markHomeRotateIfOverflow } from './home/agent-runtime.js';
import { TURN_END_SILENCE_KIND } from '../material.js';
import { getRuntime } from '../runtime.js';
import { wasConcludeRequested } from '../../seeds/report.js';

export const IDLE_WAIT_TIMEOUT_MS = 240_000;

/** Run one model turn on the heartbeat agent; returns the assistant text. */
export async function agentTurn(
  deps: OrchestratorDeps,
  agent: HostAgent,
  prompt: string,
  label: string,
  idleWaitMs: number = IDLE_WAIT_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<string> {
  throwIfAborted(signal, label);
  const before = sessionEventCount(agent.session);
  agent.followup(await hostUserMessage(prompt, label));
  await withTimeout(agent.whenIdle(), idleWaitMs, `${label}: whenIdle timeout`, {
    signal,
    stage: label,
    // ⑤A: a cancelled beat must not leave this turn running on the host — it
    // would keep burning tokens after the watchdog already called the beat off.
    // The cause follows the abort text: a dispose that lands before beatCancel
    // is wired must still surface as `disposed` (the goal round driver disarms
    // on it), everything else is a hook-level timeout.
    onAbort: () => {
      const cause: AgentCancelCause = signal && abortText(signal) === DISPOSE_ABORT_TEXT
        ? { kind: 'disposed' }
        : { kind: 'hook', reason: 'heartbeat-timeout' };
      try { (agent as { cancel?: (cause: AgentCancelCause) => unknown }).cancel?.(cause); } catch { /* best effort */ }
    },
  });
  const events = sessionEvents(agent.session);
  // Scan backwards: the LAST assistant text wins (final step over reasoning).
  for (let i = events.length - 1; i >= before; i--) {
    const e = events[i]!;
    if (!String(e.type || '').includes('assistant')) continue;
    const text = assistantText(e);
    if (text.trim()) return text;
  }
  // Nothing extracted: dump the window's shapes for diagnosis.
  const shapes = events.slice(before).map((e) => ({
    type: e.type,
    dataKeys: e.data && typeof e.data === 'object' ? Object.keys(e.data as object).slice(0, 6) : [],
  }));
  // P15-2 (2.3.0): with concludeSilentTurn ON, a silent EXPRESSION turn ends
  // NORMALLY with zero body text — the seed_report conclude request replaced
  // speech. That is the expected shape, not a failure. GATED FOUR WAYS
  // (review a1 / B2 中1+中2 / B2 rework 低1): ① the switch is on (default off);
  // ② this is the delivery turn's label ('expression'); ③ the end kind is the
  // completed allowlist value (aborted/interrupted/max-tokens/forked/... are
  // cut-short replies, never conclusions); ④ a conclude was ACTUALLY requested
  // this turn (seed_report called the host's concludeTurn — B2 rework 低1:
  // ownership of the id is judged by the id check in report.ts, not by this
  // label, and a reasoning-only zero-text turn must stay a fault line).
  // Runtime unset reads as off.
  const concludeSilentOn = (() => {
    try {
      return getRuntime().flags.concludeSilentTurn?.() === true;
    } catch {
      return false; // runtime not initialized — no live flags, default off
    }
  })();
  const endKind = turnEndKindSince(agent.session, before);
  if (concludeSilentOn && label === 'expression' && endKind === TURN_END_SILENCE_KIND && wasConcludeRequested()) {
    appendAuditLine(deps.paths.logsDir + '/heartbeat.jsonl', {
      event: 'turn_concluded', label, kind: endKind, window: shapes.slice(0, 12),
    });
    return '';
  }
  // A turn that dies on a provider/adapter/prompt-assembly error logs NO
  // assistant message at all, so the shapes alone never explain it. Surface the
  // terminal reason alongside them (2026-09-09: turns 46-48 were NO_ADAPTER and
  // a missing {{model}} prompt variable — both invisible in the old audit line).
  const turnError = terminalTurnError(events, before);
  appendAuditLine(deps.paths.logsDir + '/heartbeat.jsonl', {
    event: 'turn_extraction_empty', label, ...(turnError ? { turnError } : {}), window: shapes.slice(0, 12),
  });
  // Reactive home-rotation trigger: a turn that died of context overflow means
  // the home can no longer fit its own history — compaction cannot save it
  // (the summarization request overflows too). Rotate at the next beat.
  if (turnError) markHomeRotateIfOverflow(turnError);
  return '';
}

/**
 * 原生看图（v2.2.1-native.1，engine=native/auto）：让本机心跳 agent 自己看这一跳的截图。
 * 图片走宿主自己的通道——`attachments.saveImage` 换成持久图片引用，再
 * `createUserMessage` 带 image 内容块、`agent.followup` 投给这个 agent——和用户
 * 在会话里贴一张图完全同一条路，消息不手搓、会话记录不破坏。
 *
 * 失败就抛（调用方据此回退 ModLens），包括：
 *   - 没有 attachments 服务 / 模型路由不吃图片输入（`inputModalities` 缺 image）——
 *     后者必须提前拦：宿主会把图片换成一段"图片已省略"的占位文本，模型照样回话，
 *     结果是一条"看起来成功"的编造画面；
 *   - 这一轮报错 / 超时（超时与取消沿用 agentTurn 的 withTimeout + onAbort 契约）；
 *   - 这一轮没有任何 assistant 文本。
 */
export async function nativeVisionTurn(
  deps: OrchestratorDeps,
  agent: HostAgent,
  shotPath: string,
  prompt: string,
  opts: { timeoutMs: number; signal?: AbortSignal; label?: string },
): Promise<string> {
  const label = opts.label ?? 'vision';
  // N5: a turn that was already cancelled (dispose landed before this call, the
  // beat aborted between phases) must not spend a model round.
  throwIfAborted(opts.signal, label);
  const lookup = (name: string): unknown => {
    try {
      return deps.ctx.get?.(name);
    } catch {
      return undefined;
    }
  };
  const attachments = lookup('attachments') as HostImageAttachmentStore | undefined;
  if (!attachments || typeof attachments.saveImage !== 'function') {
    throw new Error('attachments service unavailable');
  }
  // 能力闸门：宿主自己也这么查（session prompt 端点），否则 image 会被投影成
  // "[image omitted because this model accepts text only ...]" 的占位文本。
  const provider = agent.options?.provider;
  const model = agent.options?.model;
  const llm = lookup('llm') as HostModelInfoSource | undefined;
  if (provider && model && typeof llm?.resolveModelInfo === 'function') {
    // N6: the registry is a host service and CAN throw (model list still
    // loading, registry jitter). The old code let that escape untyped and
    // unaudited, so every hop fell back to ModLens silently. Probe failures
    // are now visible, and — because an unverified route must never carry an
    // image — still fail the native read, which keeps the fallback talk-only.
    let info: { inputModalities?: readonly string[] } | undefined;
    try {
      info = await llm.resolveModelInfo(provider, model, opts.signal);
    } catch (e) {
      // N18: a cancellation that lands during the probe is not a probe FAILURE
      // — rethrow the original error untouched (it is the beat unwinding);
      // labelling it here wrote a misleading audit line for a healthy cancel.
      if (opts.signal?.aborted) throw e;
      appendAuditLine(deps.paths.logsDir + '/heartbeat.jsonl', {
        event: 'vision_modality_probe_failed', provider, model, error: String(e).slice(0, 160),
      });
      throw new Error(`model ${model}: modality probe failed (${String(e).slice(0, 120)})`);
    }
    if (info?.inputModalities !== undefined && !info.inputModalities.includes('image')) {
      throw new Error(`model ${model} does not accept image input`);
    }
  }
  // N18-a3 低5: the probe awaited above is a real await window — an abort that
  // lands there must stop BEFORE the screenshot is written into the home's
  // durable attachment store (an orphan picture nobody will ever read).
  throwIfAborted(opts.signal, label);
  const image = await attachments.saveImage({
    data: new Uint8Array(fs.readFileSync(shotPath)),
    mediaType: 'image/jpeg',
    name: 'heartbeat-screen.jpg',
  });
  // A6 低2: saveImage is itself an await window. An abort landing inside it used
  // to sail on into agent.followup and leave a cancelled heartbeat user message
  // referencing the fresh attachment. (The durable host copy already exists and
  // has no delete API; this guard keeps it out of the session.)
  throwIfAborted(opts.signal, label);
  const { createUserMessage } = await import('@deepseek-ai/dsh-llm');
  // dsh-attachment 不是本插件的依赖：图片引用在这里只是"宿主给的对象，原样交还"，
  // 所以只在建消息这一处透传（类型由宿主包拥有，形状见 ImageBlock.attachment）。
  const content = [
    { type: 'text', text: prompt },
    { type: 'image', attachment: image },
  ] as unknown as Parameters<typeof createUserMessage>[0]['content'];
  const message = createUserMessage({
    content,
    source: { kind: 'heartbeat', plugin: 'heartbeat', form: 'snapshot', sections: [{ name: 'heartbeat', text: label }] },
  });
  const before = sessionEventCount(agent.session);
  agent.followup(message);
  // issue #11 (2026-11-13): a bare agent.cancel() persists turn/end.reason as
  // null, which makes the WHOLE session unopenable ("failed to project
  // session: Cannot read properties of null"). The host wants an
  // AgentCancelCause, so this call site names one instead of repeating the
  // pre-existing bare calls. (The three older sites in agentTurn / the beat
  // watchdog belong to that issue, not to this change.)
  // N5: the parameter is the host's real AgentCancelCause union — the wide
  // `{ kind: string; reason: string }` shape used to let any kind slip through
  // to the host's assertNever.
  const cancelTurn = (cause: AgentCancelCause): void => {
    try {
      (agent as { cancel?: (cause: AgentCancelCause) => unknown }).cancel?.(cause);
    } catch { /* best effort */ }
  };
  try {
    await withTimeout(agent.whenIdle(), opts.timeoutMs, `${label}: whenIdle timeout`, {
      signal: opts.signal,
      stage: label,
      // ⑤A: a cancelled beat must not leave this turn running on the host.
      onAbort: () => cancelTurn({ kind: 'hook', reason: 'heartbeat-vision-aborted' }),
    });
  } catch (e) {
    // onAbort already cancelled this turn when the BEAT signal fired; a plain
    // vision TIMEOUT would otherwise leave the orphan turn burning tokens
    // beside the next phase.
    if (!opts.signal?.aborted) cancelTurn({ kind: 'hook', reason: 'heartbeat-vision-timeout' });
    throw e;
  }
  const events = sessionEvents(agent.session);
  for (let i = events.length - 1; i >= before; i--) {
    const e = events[i]!;
    if (!String(e.type || '').includes('assistant')) continue;
    const text = assistantText(e);
    if (text.trim()) return text;
  }
  return '';
}
