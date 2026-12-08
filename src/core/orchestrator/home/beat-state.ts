// Beat-state persistence (batch 3 / D4): the last-beat verdict, the gate.json
// read/write pair and the current home session id, moved verbatim out of
// src/core/orchestrator.ts.
//
// Leaf module: it may import node:path, the vault helpers and the type layer
// only — never orchestrator.ts and never another orchestrator submodule (D6's
// home/agent-runtime.ts will import this one; the reverse would cycle).
// orchestrator.ts imports what it uses and re-exports getLastBeat /
// gateFilePath / homeSessionId so the 30 external import sites keep resolving
// unchanged. noteBeat / readBeatState / writeBeatState and resetLastBeat are
// exported for the later batch modules and deliberately NOT re-exported from
// it, so the runtime export surface stays identical.
//
// Batch 8b / s1 adds ONE cross-beat field: gate.json now also carries
// `lastExclude` — the exclude claims the decision turn made last time — so the
// next beat can derive a style hint from them. Three invariants:
//
// 1. MERGE ON WRITE. Four call sites in home/agent-runtime.ts write
//    `{ sessionId }` only (rotate / create / self-heal). A whole-file write would
//    wipe lastExclude on every home rotation, so writeBeatState does a
//    read-modify-write merge: a key absent from the patch is left alone.
// 2. VALIDATE ON BOTH SIDES. Only the four codes survive (reusing the pure
//    parseExcludeClaims leaf), ids are trimmed / deduped, and at most
//    LAST_EXCLUDE_MAX of them are kept. Reading re-applies the same filter, so a
//    hand-edited gate.json degrades instead of poisoning the prompt.
// 3. NEVER THROW ON READ. A missing / corrupt / wrongly-shaped file reads as
//    "no memory" — [] for lastExclude, no sessionId. Writing keeps the old
//    behaviour (a real disk error surfaces to the caller; the orchestrator
//    call sites are the ones that decide it is fail-open).
//
// Batch 9/s2 adds a second cross-beat field for the SAME reasons: `lastLedgerDoneHintAt`
// is the watermark of the 账本刚完成 hint. It must survive the four `{ sessionId }`
// writes (merge-on-write, invariant 1), it is validated on BOTH sides (a non-ISO
// string, or a stamp more than 5 minutes in the future, reads as "no watermark" —
// invariant 2), and reading never throws (invariant 3).

import path from 'node:path';
import { loadEncryptedText, saveEncryptedText } from '../../../vault/vault.js';
import type { LastBeat } from '../types.js';
import type { PathGuard } from '../../path-guard.js';
import type { WorkspacePaths } from '../../paths.js';
import { parseExcludeClaims, type ExcludeClaim } from '../../decision-filter.js';

let lastBeat: LastBeat | null = null;

/** Cap on the cross-beat exclude memory (independent of the per-beat claim cap). */
export const LAST_EXCLUDE_MAX = 8;

/** The gate.json payload. `lastExclude` is optional so old files stay valid. */
export interface BeatState {
  sessionId?: string;
  /** Last beat's accepted exclude claims — structurally { id: string; why: string }[], why restricted to EXCLUDE_REASONS. */
  lastExclude?: { id: string; why: string }[];
  /** 批次9/s2: the instant (ISO 8601) the 账本刚完成 hint was last offered. The
   *  next beat shows only completions strictly newer than it, so one completion
   *  is announced exactly once. Optional: a gate.json written before this batch
   *  carries only sessionId / lastExclude and reads back as undefined. */
  lastLedgerDoneHintAt?: string;
  /** 批次9/s2（a2）：上一跳窗口里已经提示过的完成条目文本（倒序，≤4 条，每条 ≤60
   *  码点）。markDone 只到分钟精度，水位却是毫秒——同分钟内完成的条目戳会落在水位
   *  之前，光靠时间戳最多漏 59 秒；用文本去重补上这个窗口。缺省 undefined = 没有记忆。 */
  lastLedgerDoneHintTexts?: string[];
}

export function getLastBeat(): LastBeat | null {
  return lastBeat;
}

export function noteBeat(verdict: NonNullable<LastBeat['verdict']>, detail?: { text?: string; reason?: string }): void {
  lastBeat = { at: new Date().toISOString(), verdict, ...detail };
}

/** The home-session record (machine-local): which session the beat speaks from. */
export function gateFilePath(paths: WorkspacePaths): string {
  return path.join(paths.dataDir, 'gate.json');
}

/** Trim / dedupe / code-check / cap one lastExclude payload. Never throws. */
function sanitizeLastExclude(raw: unknown): ExcludeClaim[] {
  return parseExcludeClaims(raw).slice(0, LAST_EXCLUDE_MAX);
}

/** A watermark more than 5 minutes in the FUTURE is not a real beat instant
 *  (clock skew or a hand edit). Accepting it would suppress every completion
 *  until the wall clock caught up; rejecting it re-anchors the next beat at
 *  `now`, which at worst announces one row twice — the safe direction for a
 *  hint. 5 minutes is far beyond any plausible beat-to-write latency. */
const LEDGER_DONE_HINT_FUTURE_MS = 5 * 60_000;
/** 去重表上限：账本窗口一口气可能给出 SCAN_MAX（12）条，去重表必须装得下整个窗口，
 *  否则记账表自己丢信息——被挤出去的已提示条目下一跳会重播。逐跳累积，旧的从尾部淘汰。 */
export const LEDGER_DONE_HINT_TEXTS_MAX = 16;
/** 单条文本保存上限（码点）。放宽到 200：整行上限 30 码点的可展示条目只有 13 码点正文，
 *  这里要装的是「整行超长、永久不可展示」的那些——记短了下一跳比对不上，等于每跳重试。 */
export const LEDGER_DONE_HINT_TEXT_MAX = 200;

/** 去重表的**归一化键**：trim + 按码点截断。写入（sanitize）与比对（expression 侧过滤）
 *  必须用同一个函数——两边口径不一致时，存进去的和要比的永远对不上。非法值 → null。 */
export function ledgerDoneHintTextKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (text.length === 0) return null;
  return [...text].slice(0, LEDGER_DONE_HINT_TEXT_MAX).join('');
}

/** Trim / validate one lastLedgerDoneHintAt. Never throws; undefined = no memory. */
function sanitizeLedgerDoneHintAt(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.trim().length === 0) return undefined;
  const t = Date.parse(raw);
  if (!Number.isFinite(t)) return undefined;
  if (t > Date.now() + LEDGER_DONE_HINT_FUTURE_MS) return undefined;
  return raw;
}

/** Trim / validate lastLedgerDoneHintTexts. Never throws; [] = no memory. */
function sanitizeLedgerDoneHintTexts(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const key = ledgerDoneHintTextKey(item);
    if (key === null) continue;
    if (!out.includes(key)) out.push(key);
    if (out.length >= LEDGER_DONE_HINT_TEXTS_MAX) break;
  }
  return out;
}

/** The parsed gate.json, degraded to {} on anything unexpected. Never throws. */
export function readBeatState(guard: PathGuard, paths: WorkspacePaths): BeatState {
  try {
    const raw: unknown = JSON.parse(loadEncryptedText(guard, gateFilePath(paths)) ?? '{}');
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const record = raw as Record<string, unknown>;
    const state: BeatState = {};
    if (typeof record.sessionId === 'string' && record.sessionId.length > 0) state.sessionId = record.sessionId;
    const lastExclude = sanitizeLastExclude(record.lastExclude);
    if (lastExclude.length > 0) state.lastExclude = lastExclude;
    const hintAt = sanitizeLedgerDoneHintAt(record.lastLedgerDoneHintAt);
    if (hintAt !== undefined) state.lastLedgerDoneHintAt = hintAt;
    const hintTexts = sanitizeLedgerDoneHintTexts(record.lastLedgerDoneHintTexts);
    if (hintTexts.length > 0) state.lastLedgerDoneHintTexts = hintTexts;
    return state;
  } catch {
    return {};
  }
}

/**
 * Read-modify-write merge into gate.json. A field missing from `patch` keeps its
 * stored value (that is what keeps the four `{ sessionId }` call sites from
 * wiping lastExclude); passing `lastExclude: []` explicitly clears it.
 */
export function writeBeatState(guard: PathGuard, paths: WorkspacePaths, patch: BeatState): void {
  const next: BeatState = readBeatState(guard, paths);
  if (Object.prototype.hasOwnProperty.call(patch, 'sessionId')
    && typeof patch.sessionId === 'string' && patch.sessionId.length > 0) {
    next.sessionId = patch.sessionId;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'lastExclude')) {
    const clean = sanitizeLastExclude(patch.lastExclude);
    if (clean.length > 0) next.lastExclude = clean;
    else delete next.lastExclude;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'lastLedgerDoneHintAt')) {
    // 非法值不写入 = 跳过这次写入，而不是把已存的水位抹掉：抹掉会让下一条
    // 旧完成再播一次，跳过只是少播一次，方向更安全。
    const clean = sanitizeLedgerDoneHintAt(patch.lastLedgerDoneHintAt);
    if (clean !== undefined) next.lastLedgerDoneHintAt = clean;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'lastLedgerDoneHintTexts')
    && Array.isArray(patch.lastLedgerDoneHintTexts)) {
    // 非数组 = 坏值：跳过这次写入、保留旧表（抹掉会让已提示的条目再播一遍，
    // 方向不安全）。是数组但全被过滤光（例如显式 []）= 明确清空。
    const cleanTexts = sanitizeLedgerDoneHintTexts(patch.lastLedgerDoneHintTexts);
    if (cleanTexts.length > 0) next.lastLedgerDoneHintTexts = cleanTexts;
    else delete next.lastLedgerDoneHintTexts;
  }
  saveEncryptedText(guard, gateFilePath(paths), JSON.stringify(next, null, 2));
}

/** The last beat's accepted exclude claims, [] when there is no memory. Never throws. */
export function readLastExclude(guard: PathGuard, paths: WorkspacePaths): ExcludeClaim[] {
  return sanitizeLastExclude(readBeatState(guard, paths).lastExclude);
}

/** The id of the session the beat currently speaks from, or null. */
export function homeSessionId(guard: PathGuard, paths: WorkspacePaths): string | null {
  return readBeatState(guard, paths).sessionId ?? null;
}

/** Disposer hook: forget the cached last-beat verdict. orchestrator.ts only. */
export function resetLastBeat(): void {
  lastBeat = null;
}
