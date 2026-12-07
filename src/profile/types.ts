// User profile types (design doc §3). Fourth store: warm, structured,
// slow-evolving model of the user. Not the material pool (hot cache), not
// DSH long-term memory (conversation-validated layer).

import type { ProjectClosedBy, ProjectSource } from './projects.js';

export type Partition = 'interest' | 'projects' | 'comm' | 'psy';
export type Temporal = 'volatile' | 'stable';
export type EvidenceKind = 'chat' | 'screen' | 'browse' | 'hand' | 'ledger';

export interface Evidence {
  kind: EvidenceKind;
  at: string;
  /** Pointer to an existing audit/log location, e.g. "heartbeat.jsonl#2026-09-06T12:00:00Z". */
  ref: string;
  /** At most ONE short quote (<=1 sentence). Never raw conversation/screen text. */
  quote?: string;
}

export interface ProfileEntry {
  id: string;
  partition: Partition;
  topic: string;
  subTopic: string;
  content: string;
  /** 0..1; capped per source kind (chat .6 / screen .4 / browse .4). */
  confidence: number;
  temporal: Temporal;
  validFrom: string;
  validTo: string | null;
  supersededBy: string | null;
  evidence: Evidence[];
  createdAt: string;
  updatedAt: string;
  updateCount: number;
  /** stable-tier audit flag (180d without observation): digest deprioritizes. */
  lowActivity?: boolean;
}

export interface ProfileDoc {
  version: number;
  partitions: Record<Partition, { entries: ProfileEntry[] }>;
}

export interface InboxItem {
  id?: string;
  kind: EvidenceKind;
  at: string;
  ref: string;
  /** <= 1 short sentence; never raw conversation/screen text (truncated by writer). */
  note: string;
}

export type ProfileOp =
  | {
      op: 'ADD';
      partition: Partition;
      topic: string;
      subTopic: string;
      content: string;
      temporal?: Temporal;
      confidence?: number;
      why: string;
      evidence: Evidence[];
      /** Assigned by the store at apply time so journal replay preserves ids. */
      assignedId?: string;
    }
  | { op: 'UPDATE'; id: string; changes: { content?: string; confidence?: number }; why: string }
  | { op: 'INVALIDATE'; id: string; why: string; evidence?: Evidence[] }
  | { op: 'NOOP'; why: string };

/**
 * Journal line schema version. Absent = v1: replay applies the applied ops
 * permissively. v2 adds entries — the canonical, code-written post-run entry
 * states (aging included) — and replay upserts those verbatim. That is what
 * makes the live write path and replay ONE state machine (review ③A / HB-09).
 */
export const JOURNAL_VERSION = 2;

/**
 * 一条项目生命周期事件。与画像 op 同笔 journal 记录，是 CLOSE/WAKE 的唯一权威来源。
 * 事件里的 `at` 一律由代码从已验证的证据取好再写进来——模型永远碰不到时间字段。
 */
export type ProjectEvent =
  | { type: 'touch'; id: string; touches: { source: ProjectSource; at: string; ref: string }[] }
  | { type: 'close'; id: string; at: string; by: ProjectClosedBy }
  | { type: 'wake'; id: string; at: string }
  /** v2.5 批次6：一次真实发起的搜索（时间由代码取 epoch ms 再转 ISO，模型碰不到）。 */
  | { type: 'wander'; id: string; at: string };

export interface JournalRecord {
  v?: number;
  ts: string;
  runId: string;
  /** The model's original intent: audit mirror + the v1 replay path. */
  applied: ProfileOp[];
  rejected: { op: unknown; reason: string }[];
  /** v2 replay path: one full entry snapshot per entry this run touched.
   *  Written by code; the model can never reach this field. */
  entries?: ProfileEntry[];
  /** v2.5: project lifecycle events carried by THIS record. Absent = none.
   *  Additive on purpose: a journal line written before v2.5 has no such key
   *  and must keep parses/replays exactly as it did. */
  projects?: ProjectEvent[];
}

export interface ApplyReport {
  applied: ProfileOp[];
  rejected: { op: unknown; reason: string }[];
  /** v2 journal events: the full post-state of every entry this run touched. */
  entries?: ProfileEntry[];
}

export const PARTITIONS: readonly Partition[] = ['interest', 'projects', 'comm', 'psy'];

export const CONFIDENCE_CAP: Record<EvidenceKind, number> = {
  chat: 0.6,
  screen: 0.4,
  browse: 0.4,
  hand: 1.0,
  ledger: 0.6,
};

export function emptyProfile(): ProfileDoc {
  return {
    version: 1,
    partitions: { interest: { entries: [] }, projects: { entries: [] }, comm: { entries: [] }, psy: { entries: [] } },
  };
}
