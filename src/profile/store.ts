// Profile store: materialized view + journal (the journal is the ONLY
// authority; profile.json is a pure projection - r2 §14 verify/rebuild).
// Every LLM-proposed op passes deterministic guards here (LLM nominates,
// code decides - §3.3).

import path from 'node:path';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { PathGuard } from '../core/path-guard.js';
import { loadJson, saveJson, readText, writeText } from '../vault/vault.js';
import type { Policy } from '../config/schema.js';
import {
  CONFIDENCE_CAP,
  emptyProfile,
  JOURNAL_VERSION,
  PARTITIONS,
  type ApplyReport,
  type Evidence,
  type EvidenceKind,
  type InboxItem,
  type JournalRecord,
  type Partition,
  type ProfileDoc,
  type ProfileEntry,
  type ProfileOp,
  type ProjectEvent,
} from './types.js';
import { checkAddAgainstSchema, type ProfileSchema } from './schema.js';
import { tryParseJournalRecord } from './shapes.js';
import {
  applyProjectEvents,
  emptyProjectsState,
  loadProjectsState,
  parseProjectsState,
  saveProjectsState,
  PROJECTS_STATE_FILE,
  type ProjectsState,
} from './projects.js';
import { matchFilesRecursive } from '../core/fs-walk.js';
import { appendAuditLine } from '../core/audit-log.js';
import { tryWithFileLock, withFileLock } from '../core/file-lock.js';

const DAY_MS = 86_400_000;

export function profileFilePath(dataDir: string): string {
  return path.join(dataDir, 'profile.json');
}

export function journalFilePath(dataDir: string): string {
  return path.join(dataDir, 'profile_journal.jsonl');
}

// ── the profile write lock (v2.5, DESIGN-NEXT §8 批次4 ⑥) ───────────────────
// profile_journal.jsonl / profile.json / projects-state.json are ONE state: the
// journal is the authority, the two projections are derived from it. Writers in
// this process (beat, panel/RPC tools) and in OTHER processes (the CLI is a
// second node process against the same files) all mutate the same three files,
// so every write path takes ONE lock — the journal's sibling lock file.
//
// Re-reading before every write (commitOps) fixed the "hold a doc across a
// turn" bug but not the read-modify-write itself: two interleaved
// load→mutate→save cycles still let the second overwrite the first. That is
// what file-lock.ts exists for, and the profile 三件套 used none of it.
//
// Call graph checked by grep before choosing the lock (2026-12-08):
//   appendJournalLine     → withFileLock(journal)          [entry point]
//   persistWithJournal    → withFileLock(journal)          [entry point]
//     ├ writeJournalLine       raw fd append, NO lock
//     ├ saveJson(profile)      vault container write; its ONLY other lock is
//     │                        the vault-key lock on first creation
//     │                        (order journal → key; never the reverse, no cycle)
//     └ writeProjectsProjection  load + save of the projection, NO lock
//   rebuildProfile        → withFileLock(journal) → replay + *Unlocked* writes
//   restoreAt             → withFileLock(journal) → backups + *Unlocked* writes
//   syncProjectsState     → tryProfileWriteLock  (a beat degrades, never fails)
//   snapshotProfile       → tryProfileWriteLock  (the fold TRUNCATES the live
//                           journal, so read→replay→truncate must be one lock)
//   panel/RPC close+wake  → projects-tool → commitOps → persistWithJournal
//   profile wipe          → withFileLock(journal)
//
// DISCIPLINE: the lock is NOT re-entrant. Anything called while it is held must
// use the *Unlocked* / raw helpers (writeJournalLine, rewriteProjectProjection
// Unlocked, saveProjectsState). Wrapping a locking entry point inside another
// lock in this file just stalls for the wait window and then fails.

/** Lock options; tests pass a few tens of ms instead of the production wait. */
function lockOpts(waitMs?: number): { waitMs?: number } {
  return waitMs === undefined ? {} : { waitMs };
}

/** One durable journal line over an exclusive fd: open('a') → write → fsync →
 *  close. fsync is what makes the append survive a crash or power loss — before
 *  this the line could sit in the page cache while the caller believed the
 *  authoritative write had landed.
 *
 *  Any failure closes the fd (best effort) and rethrows: a journal write must
 *  NEVER look successful when it did not land. NO lock of its own — callers
 *  either take it (appendJournalLine) or already hold it (persistWithJournal).
 */
function writeJournalLine(guard: PathGuard, file: string, line: string, fsImpl: typeof fs = fs): void {
  const abs = guard.assert(file);
  let fd: number | null = null;
  try {
    fd = fsImpl.openSync(abs, 'a');
    fsImpl.writeSync(fd, line + '\n');
    fsImpl.fsyncSync(fd);
    fsImpl.closeSync(fd);
    fd = null;
  } catch (e) {
    if (fd !== null) {
      try {
        fsImpl.closeSync(fd);
      } catch { /* best effort: the original error is the truth */ }
    }
    throw e;
  }
}

/** Append one durable journal line UNDER THE PROFILE LOCK.
 *
 *  The lock is what keeps a CLI/RPC append from interleaving with the beat's
 *  (the byte append is small, but "no lock" also meant no ordering guarantee
 *  against a concurrent truncating fold). A missing parent directory is created
 *  first, so a first-run append does not race the mkdir.
 *
 *  fsImpl exists ONLY so tests can pin the open→write→fsync→close order;
 *  production callers pass the default (node:fs). */
export function appendJournalLine(guard: PathGuard, file: string, line: string, fsImpl: typeof fs = fs): void {
  fs.mkdirSync(path.dirname(guard.assert(file)), { recursive: true });
  withFileLock(file, () => writeJournalLine(guard, file, line, fsImpl));
}

/** Run fn under THE profile write lock, degrading to a skip when another
 *  writer holds it. This is the answer for write paths whose loss does not cost
 *  authority (the projects projection and the snapshot fold): a beat must never
 *  be blocked by a derived file, so a timeout audits one
 *  profile_write_locked_out line (stable metadata only — never entry content)
 *  and returns null. The caller must SKIP its write; retrying it unlocked would
 *  be the lock that exists only in name (file-lock.ts HB-03). */
export function tryProfileWriteLock<T>(
  guard: PathGuard,
  dataDir: string,
  fn: () => T,
  opts: { waitMs?: number; reason: string },
): T | null {
  const result = tryWithFileLock(journalFilePath(dataDir), fn, lockOpts(opts.waitMs));
  if (result === null) {
    appendAuditLine(path.join(dataDir, 'logs', 'heartbeat.jsonl'), {
      event: 'profile_write_locked_out',
      reason: opts.reason,
      ...(opts.waitMs !== undefined ? { waitMs: opts.waitMs } : {}),
    });
  }
  return result;
}

// ── snapshot basepoint (v1.8.0, design doc §14 ③) ─────────────────────────
// The journal grows forever; the snapshot folds its history into one DPAPI
// document and moves the folded records into a timestamped archive shard.
// Replay order: snapshot → archives (name order) → live journal, skipping
// records at or before the snapshot baseline — so verify/rebuild stay correct
// without knowing whether a snapshot exists.

export const SNAPSHOT_FILE = 'profile_snapshot.json';
export const ARCHIVE_PREFIX = 'profile_journal.archive-';

// ── snapshot versioning (v2.4.0, dev plan §二3) ────────────────────────────
// Each fold now also keeps a dated archive `profile_snapshot.<baselineTs>.json`
// (epoch-ms name, written by profile/snapshot.ts) so restore points survive
// later folds. Defined here because store owns the snapshot format; re-exported
// by profile/snapshot.ts for the vault layers (burn/migrate). MUST stay in sync
// with the name snapshot.ts writes.
export const SNAPSHOT_ARCHIVE_PREFIX = 'profile_snapshot.';
export const SNAPSHOT_ARCHIVE_NAME_RE = /^profile_snapshot\.\d+\.json$/;

export interface ProfileSnapshot {
  version: 1;
  /** ts of the LAST journal record folded into `doc`. */
  baselineTs: string;
  recordsFolded: number;
  doc: ProfileDoc;
  /** v2.5: the project-state baseline as REPLAYED at fold time (never a copy
   *  of whatever the projection file happened to hold — a lagging projection
   *  must not be frozen into the basepoint). Optional: a snapshot written
   *  before v2.5, or one taken while no project was in flight, carries no key
   *  and means "no project baseline". Readers validate it via
   *  parseProjectsState, so unknown shapes degrade to the empty state. */
  projects?: unknown;
}

export function snapshotFilePath(dataDir: string): string {
  return path.join(dataDir, SNAPSHOT_FILE);
}

/** Load + validate a snapshot document (canonical or dated archive). Null when
 *  absent or malformed — every caller treats that as "no snapshot". */
export function readSnapshotFile(guard: PathGuard, file: string): ProfileSnapshot | null {
  const snap = loadJson<ProfileSnapshot>(guard, file);
  if (!snap || snap.version !== 1 || typeof snap.baselineTs !== 'string' || !snap.doc?.partitions) return null;
  return snap;
}

function loadSnapshot(guard: PathGuard, dataDir: string): ProfileSnapshot | null {
  return readSnapshotFile(guard, snapshotFilePath(dataDir));
}

/** Every restore point on disk: the canonical snapshot plus the dated archive
 *  copies, ascending by baseline (v2.4.0 restore). Archives are listed by name
 *  (the epoch-ms is the filename — content is only decrypted when actually
 *  used as a basepoint). Ties sort the archive before the canonical file; same
 *  state either way. */
export interface SnapshotRef {
  /** Snapshot baseline as epoch ms. */
  baselineTs: number;
  /** Absolute path of the snapshot file. */
  path: string;
}

export function listSnapshots(guard: PathGuard, dataDir: string): SnapshotRef[] {
  const refs: SnapshotRef[] = [];
  const canonical = loadSnapshot(guard, dataDir);
  if (canonical) {
    refs.push({ baselineTs: Date.parse(canonical.baselineTs) || 0, path: snapshotFilePath(dataDir) });
  }
  try {
    for (const f of fs.readdirSync(guard.assert(dataDir))) {
      if (!SNAPSHOT_ARCHIVE_NAME_RE.test(f)) continue;
      const ms = Number(f.slice(SNAPSHOT_ARCHIVE_PREFIX.length, -'.json'.length));
      if (!Number.isFinite(ms)) continue;
      refs.push({ baselineTs: ms, path: path.join(dataDir, f) });
    }
  } catch { /* no dataDir listing: no archives */ }
  refs.sort((a, b) => a.baselineTs - b.baselineTs);
  return refs;
}

function listArchiveFiles(guard: PathGuard, dataDir: string): string[] {
  try {
    return fs.readdirSync(guard.assert(dataDir))
      .filter((f) => f.startsWith(ARCHIVE_PREFIX) && f.endsWith('.jsonl'))
      .sort(); // timestamped names sort chronologically
  } catch {
    return [];
  }
}

/** Apply the project events carried by ONE journal record.
 *
 *  口径 (must match persistWithJournal's write path): a record that carries a
 *  non-empty `projects` array advances the projection watermark by exactly one
 *  step; a record without one never moves seq — that is why a plain profile
 *  write cannot make the projection look "behind".
 *
 *  The events arrive already validated: shapes.ts owns that boundary for every
 *  foreign shape, and a malformed event array makes the WHOLE line unreadable
 *  (counted once in badRecords by the caller). Applying them is therefore the
 *  only thing left to do here — and it still cannot throw the replay. */
function applyCarriedProjects(
  projects: ProjectsState,
  events: ProjectEvent[] | undefined,
  stats: { badRecords: number },
): ProjectsState {
  if (!events || events.length === 0) return projects;
  try {
    const reduced = applyProjectEvents(projects, events);
    return { ...reduced, seq: reduced.seq + 1 };
  } catch {
    stats.badRecords += 1;
    return projects;
  }
}

/** Project-state basepoint for a replay: the snapshot's own baseline, parsed and
 *  seq preserved (the watermark is a fold-time fact, not something a replay may
 *  invent). Absent, or a payload that does not parse as a state, means "no
 *  baseline" — seq 0 — exactly like a snapshot written before v2.5. */
function projectsBasepoint(snap: ProfileSnapshot | null): ProjectsState {
  if (!snap || snap.projects === undefined || snap.projects === null) return emptyProjectsState();
  const parsed = parseProjectsState(snap.projects);
  return parsed.ok ? parsed.state : emptyProjectsState();
}

/** Replay one JSONL text into `doc`, skipping records at/before the baseline.
 *  `untilTs` (v2.4.0 restore) additionally drops records NEWER than the bound —
 *  undefined keeps the historical behaviour byte-for-byte.
 *  Returns the project-state accumulator (v2.5): the caller threads the same
 *  object across the archive shards and the live journal. */
function replayText(
  doc: ProfileDoc,
  text: string,
  baselineTs: string,
  stats: { records: number; truncatedTail: number; badRecords: number; isLive: boolean },
  untilTs: number | undefined,
  projects: ProjectsState,
  /** v2.5 rework (R6): when set, only records STRICTLY AFTER this instant feed
   *  project events — the profile doc still replays the whole window. Expresses
   *  "start from this project state, then add what was written since". */
  projectsAfterTs?: number,
): ProjectsState {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    // A torn tail only counts on the LIVE journal — archives are closed files.
    const tornTail = (): boolean => {
      const isLast = lines.slice(i + 1).every((l) => !l.trim());
      if (stats.isLive && isLast) {
        stats.truncatedTail = lines.length - i;
        return true;
      }
      return false;
    };
    let rec: JournalRecord | null = null;
    try {
      rec = tryParseJournalRecord(JSON.parse(trimmed));
    } catch {
      rec = null;
    }
    if (!rec) {
      if (tornTail()) break;
      // mid-file unreadable record: count it and keep going (the journal is
      // append-only/immutable, so a bad line is never rewritten).
      stats.badRecords += 1;
      continue;
    }
    // Baseline skip: only records CARRYING a ts can be proven folded. A
    // ts-less record is always applied (applyOpPermissive tolerates it).
    if (baselineTs && rec.ts && String(rec.ts) <= baselineTs) continue;
    // untilTs bound: a record with a usable ts beyond the restore target is not
    // part of the as-of state. Ts-less records stay applied — same policy as
    // the baseline skip above.
    if (untilTs !== undefined && rec.ts) {
      const t = Date.parse(String(rec.ts));
      if (Number.isFinite(t) && t > untilTs) continue;
    }
    try {
      if (rec.v === JOURNAL_VERSION && rec.entries) {
        // v2 (③A): the record carries each touched entry's FULL final state,
        // so replay is an upsert; live and replay share one state machine (HB-09).
        for (const entry of rec.entries) upsertEntry(doc, entry);
      } else {
        for (const op of rec.applied ?? []) applyOpPermissive(doc, op, rec.ts);
      }
      stats.records += 1;
    } catch {
      stats.badRecords += 1;
    }
    // Project events ride the SAME filtering (baseline skip + untilTs bound
    // above): a record outside the window contributes neither profile nor
    // project state, and a restore must roll both back together. The one extra
    // bound: a caller that supplied its own project basepoint also supplied the
    // instant it describes, and records at or before it are already inside it.
    const carriedByBase = projectsAfterTs !== undefined && rec.ts
      ? Date.parse(String(rec.ts)) <= projectsAfterTs
      : false;
    if (!carriedByBase) projects = applyCarriedProjects(projects, rec.projects, stats);
  }
  return projects;
}

function bucketFor(doc: ProfileDoc, partition: Partition): { entries: ProfileEntry[] } {
  let bucket = doc.partitions[partition];
  if (!bucket) {
    bucket = { entries: [] };
    doc.partitions[partition] = bucket;
  }
  return bucket;
}

/** Journal v2 replay: `entry` is the entry's final state, so replay is an
 *  upsert by id (position preserved for updates, appended for new entries). */
function upsertEntry(doc: ProfileDoc, entry: ProfileEntry): void {
  const next = structuredClone(entry);
  for (const p of PARTITIONS) {
    const list = doc.partitions[p]?.entries;
    if (!list) continue;
    const at = list.findIndex((e) => e.id === next.id);
    if (at < 0) continue;
    if (p === next.partition) {
      list[at] = next;
    } else {
      list.splice(at, 1);
      bucketFor(doc, next.partition).entries.push(next);
    }
    return;
  }
  bucketFor(doc, next.partition).entries.push(next);
}

export interface ReplayOptions {
  /** Upper time bound (epoch ms): only records with `ts <= untilTs` are
   *  applied. Omit for the historical full replay — the result is unchanged. */
  untilTs?: number;
  /** v2.5 rework (R6): replay PROJECT state from this basepoint instead of the
   *  snapshot's — `projects` is taken as-is and only records strictly after
   *  `after` contribute events. The doc half is untouched (it still replays
   *  the whole window), which is exactly what a restore-in-effect needs: an
   *  as-of project view plus everything written since. Omit for the ordinary
   *  replay — the result is unchanged. */
  projects?: { state: ProjectsState; after: number };
}

/** Latest snapshot whose baseline is at or before `untilTs` (content-validated,
 *  newest first). Null when none qualifies or none parses. */
function basepointFor(guard: PathGuard, dataDir: string, untilTs: number): ProfileSnapshot | null {
  const refs = listSnapshots(guard, dataDir);
  for (let i = refs.length - 1; i >= 0; i--) {
    const snap = readSnapshotFile(guard, refs[i]!.path);
    if (snap && Date.parse(snap.baselineTs) <= untilTs) return snap;
  }
  return null;
}

/** Full replay: snapshot basepoint + archive shards + live journal. With
 *  `opts.untilTs` (v2.4.0 restore) it is an as-of replay: the basepoint is the
 *  latest snapshot at or before the bound, and only records `ts <= untilTs`
 *  are applied on top. */
export function replayJournal(guard: PathGuard, dataDir: string, opts: ReplayOptions = {}): ReplayResult {
  const untilTs = opts.untilTs;
  const snap = untilTs === undefined ? loadSnapshot(guard, dataDir) : basepointFor(guard, dataDir, untilTs);
  const doc = snap ? snap.doc : emptyProfile();
  const baselineTs = snap?.baselineTs ?? '';
  const stats = { records: snap?.recordsFolded ?? 0, truncatedTail: 0, badRecords: 0, isLive: false };
  // Project state replays on the SAME window as the profile: basepoint from the
  // snapshot's own baseline (seq preserved), then every record the filters let
  // through contributes its events. Archive-shard bad records count too (a bad
  // batch is a bad batch whether or not it was folded yet).
  let projects = opts.projects ? opts.projects.state : projectsBasepoint(snap);
  const projectsAfterTs = opts.projects?.after;
  // Shard record COUNTS stay unreported (the snapshot already folded them),
  // but a bad record inside a shard is a bad batch exactly like one in the live
  // journal — the completeness判据 downstream must see it. One shared stats
  // object: a fresh one per shard silently dropped those counts.
  const shardStats = { records: 0, truncatedTail: 0, badRecords: 0, isLive: false };
  let unreadableShards = 0;
  for (const file of listArchiveFiles(guard, dataDir)) {
    try {
      projects = replayText(doc, fs.readFileSync(path.join(dataDir, file), 'utf8'), baselineTs, shardStats, untilTs, projects, projectsAfterTs);
    } catch {
      // A shard we cannot read is missing history, not "no history": count it
      // so every completeness判据 downstream sees the hole (R5).
      unreadableShards += 1;
    }
  }
  stats.badRecords += shardStats.badRecords;
  stats.isLive = true;
  projects = replayText(doc, readText(guard, journalFilePath(dataDir), ''), baselineTs, stats, untilTs, projects, projectsAfterTs);
  return { doc, truncatedTail: stats.truncatedTail, records: stats.records, badRecords: stats.badRecords, unreadableShards, projects };
}

/** Every plaintext journal text in chronological order: archive shards first,
 *  then the live journal — the RAW record timeline, for callers that need the
 *  history itself rather than the accumulated doc (the weekly report counts
 *  the week's ADD ops). A rotation must not hide history from them (H-01). */
export function readJournalTexts(guard: PathGuard, dataDir: string): string[] {
  const texts: string[] = [];
  for (const file of listArchiveFiles(guard, dataDir)) {
    try {
      texts.push(fs.readFileSync(path.join(dataDir, file), 'utf8'));
    } catch { /* unreadable shard: skip */ }
  }
  texts.push(readText(guard, journalFilePath(dataDir), ''));
  return texts;
}

export function loadProfile(guard: PathGuard, file: string): ProfileDoc {
  const doc = loadJson<ProfileDoc>(guard, file);
  if (!doc || !doc.partitions) return emptyProfile();
  // ensure all partitions exist
  for (const p of PARTITIONS) {
    if (!doc.partitions[p]) doc.partitions[p] = { entries: [] };
  }
  return doc;
}

function parseIso(v: string): number {
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : 0;
}

/** ref format "<datafile>#<locator>": the referenced file must exist under data/. */
function refExists(guard: PathGuard, dataDir: string, ref: string): boolean {
  const base = ref.split('#')[0] ?? '';
  if (!base) return false;
  const target = path.join(dataDir, base);
  try {
    return fs.existsSync(guard.assert(target));
  } catch {
    return false;
  }
}

function capForKinds(kinds: EvidenceKind[]): number {
  if (kinds.length === 0) return 0.4;
  return Math.min(...kinds.map((k) => CONFIDENCE_CAP[k] ?? 0.4));
}

function findActive(doc: ProfileDoc, id: string): ProfileEntry | undefined {
  for (const p of PARTITIONS) {
    const hit = doc.partitions[p]!.entries.find((e) => e.id === id && e.validTo === null);
    if (hit) return hit;
  }
  return undefined;
}

/**
 * Apply validated ops to the doc (mutates). Returns applied/rejected.
 * Guards (§3.3): whitelist, evidence gate, per-run ops cap is enforced by the
 * caller, confidence caps by evidence kind, psy gating, INVALIDATE ownership:
 * volatile expiry is code-driven (LLM may not), stable invalidation needs a
 * contradicting observation attached.
 */
export function applyOpsToDoc(
  guard: PathGuard,
  dataDir: string,
  doc: ProfileDoc,
  ops: ProfileOp[],
  schema: ProfileSchema | undefined,
  policy: Policy,
  now: number,
): ApplyReport {
  const applied: ProfileOp[] = [];
  const rejected: { op: ProfileOp; reason: string }[] = [];
  // Journal v2 events: one FULL snapshot per touched entry (HB-09).
  const entries: ProfileEntry[] = [];
  const nowIso = new Date(now).toISOString();

  for (const op of ops) {
    if (op.op === 'NOOP') {
      applied.push(op);
      continue;
    }
    if (op.op === 'ADD') {
      if (op.partition === 'psy' && !policy.profile.psyEnabled) {
        rejected.push({ op, reason: 'psy partition is disabled' });
        continue;
      }
      let temporal: 'stable' | 'volatile' = 'stable';
      if (schema) {
        const check = checkAddAgainstSchema(schema, op.partition, op.topic, op.subTopic, op.temporal);
        if (!check.ok) {
          rejected.push({ op, reason: check.reason! });
          continue;
        }
        temporal = check.temporal;
      } else if (!(op.partition in doc.partitions)) {
        // H-17: no usable schema — the partition set is the only boundary left.
        rejected.push({ op, reason: `unknown partition: ${op.partition}` });
        continue;
      } else {
        temporal = op.temporal === 'volatile' ? 'volatile' : 'stable';
      }
      if (!op.evidence || op.evidence.length === 0) {
        rejected.push({ op, reason: 'ADD without evidence (no provenance, axiom 1)' });
        continue;
      }
      const badRef = op.evidence.find((e) => !refExists(guard, dataDir, e.ref));
      if (badRef) {
        rejected.push({ op, reason: `evidence ref does not resolve: ${badRef.ref}` });
        continue;
      }
      const cap = capForKinds(op.evidence.map((e) => e.kind));
      const active = doc.partitions[op.partition]!.entries.filter((e) => e.validTo === null);
      if (active.length >= policy.profile.partitionCap) {
        rejected.push({ op, reason: `partition ${op.partition} at cap (${policy.profile.partitionCap}); converge first` });
        continue;
      }
      // v2.5 B3: the turn buffers ops in memory and re-applies them on top of a
      // FRESH disk read at turn close. Re-applying an op that already carries an
      // id (assigned by the first pass) must reuse it — otherwise the id the
      // model was told, and any later UPDATE in the same turn citing it, would
      // point at an entry that no longer exists.
      let assigned = op.assignedId;
      if (!assigned) {
        dbSeq += 1;
        assigned = `p${dbSeq.toString(36)}${randomUUID().slice(0, 4)}`;
      }
      const entry: ProfileEntry = {
        id: assigned,
        partition: op.partition,
        topic: op.topic,
        subTopic: op.subTopic,
        content: op.content.trim(),
        confidence: Math.min(op.confidence ?? cap, cap),
        temporal,
        validFrom: nowIso,
        validTo: null,
        supersededBy: null,
        evidence: op.evidence,
        createdAt: nowIso,
        updatedAt: nowIso,
        updateCount: 0,
      };
      op.assignedId = entry.id; // journal replay must reproduce this id
      doc.partitions[op.partition]!.entries.push(entry);
      entries.push(structuredClone(entry));
      applied.push(op);
      continue;
    }
    if (op.op === 'UPDATE') {
      const entry = findActive(doc, op.id);
      if (!entry) {
        rejected.push({ op, reason: `unknown or inactive entry: ${op.id}` });
        continue;
      }
      // HB-04 (2026-10-17): validate BEFORE mutating. The old order wrote
      // `content` first and then bailed out on the confidence rule, so an
      // UPDATE that was reported as REJECTED had already changed the text.
      let nextConfidence: number | null = null;
      if (op.changes.confidence !== undefined) {
        const cap = capForKinds(entry.evidence.map((e) => e.kind));
        // confidence upgrades need a second confirming observation (§3.3):
        // only allowed up to cap, and only when the entry already has 2+ evidence
        if (op.changes.confidence > entry.confidence && entry.evidence.length < 2) {
          rejected.push({ op, reason: 'confidence upgrade requires a second confirming observation' });
          continue;
        }
        nextConfidence = Math.min(op.changes.confidence, cap);
      }
      if (op.changes.content !== undefined) entry.content = op.changes.content.trim();
      if (nextConfidence !== null) entry.confidence = nextConfidence;
      entry.updatedAt = nowIso;
      entry.updateCount += 1;
      entries.push(structuredClone(entry));
      applied.push(op);
      continue;
    }
    if (op.op === 'INVALIDATE') {
      const entry = findActive(doc, op.id);
      if (!entry) {
        rejected.push({ op, reason: `unknown or inactive entry: ${op.id}` });
        continue;
      }
      if (entry.temporal === 'volatile') {
        rejected.push({ op, reason: 'volatile expiry is code-owned (time-driven), not LLM-nominated' });
        continue;
      }
      // stable: rebuttal-driven; requires a contradicting observation attached
      const hasNewObservation = (op.evidence ?? []).length > 0
        && (op.evidence ?? []).some((e) => parseIso(e.at) > parseIso(entry.evidence[entry.evidence.length - 1]?.at ?? ''));
      if (!hasNewObservation) {
        rejected.push({ op, reason: 'stable INVALIDATE requires a newer contradicting observation' });
        continue;
      }
      entry.validTo = nowIso;
      entry.supersededBy = null;
      entry.updatedAt = nowIso;
      entry.updateCount += 1;
      if (op.evidence) entry.evidence.push(...op.evidence);
      entries.push(structuredClone(entry));
      applied.push(op);
      continue;
    }
  }
  return { applied, rejected, entries };
}

let dbSeq = 0;

/** Deterministic aging (D9): volatile expiry + stable low-activity marking. */
export function runDeterministicAging(
  doc: ProfileDoc,
  policy: Policy,
  now: number,
): { volatileExpired: number; lowActivityMarked: number; entries: ProfileEntry[] } {
  const nowIso = new Date(now).toISOString();
  const entries: ProfileEntry[] = [];
  let volatileExpired = 0;
  let lowActivityMarked = 0;
  for (const p of PARTITIONS) {
    for (const e of doc.partitions[p]!.entries) {
      if (e.validTo !== null) continue;
      const lastEvidence = Math.max(...e.evidence.map((x) => parseIso(x.at)), parseIso(e.updatedAt));
      if (e.temporal === 'volatile') {
        if (now - lastEvidence > policy.profile.volatileDays * DAY_MS) {
          e.validTo = nowIso;
          e.updatedAt = nowIso;
          e.updateCount += 1;
          volatileExpired += 1;
          entries.push(structuredClone(e));
        }
      } else if (!e.lowActivity && now - lastEvidence > policy.profile.stableLowActivityDays * DAY_MS) {
        e.lowActivity = true;
        lowActivityMarked += 1;
        entries.push(structuredClone(e));
      }
    }
  }
  return { volatileExpired, lowActivityMarked, entries };
}

export interface PersistWithJournalResult {
  /** The authoritative journal record really landed on disk. */
  journalAppended: boolean;
  /** The materialized view was rewritten after the journal append. */
  projectionWritten: boolean;
  /** v2.5: projects-state.json was rewritten after the journal append.
   *  Absent/false also covers "this record carried no project events" — in that
   *  case the file is not touched at all (not even its seq). */
  projectsProjectionWritten: boolean;
}

export interface PersistWithJournalOpts {
  /** Audit sink for a failed projection write; defaults to
   *  `<dataDir>/logs/heartbeat.jsonl`. Tests use it to prove it fired. */
  onProjectionError?: (e: unknown) => void;
  /** Override the lock wait (production default 3 s). Tests use a few tens of
   *  ms so a contended-lock case does not sit in the retry loop. */
  lockWaitMs?: number;
}

/** Journal FIRST, projection second (DESIGN-NEXT §8 批次4 ④ / §9-F20).
 *  The journal is the ONLY authority: a record carrying `entries` (every
 *  touched entry's final state) is written as v2 so replay is an upsert; a
 *  record without them stays v1 and replays permissively, so old journals keep
 *  working unchanged.
 *
 *  Order matters: appending first means a journal failure leaves NO projection
 *  behind (we throw — an authoritative write must never look successful), while
 *  a projection failure after a successful append only loses the derived view,
 *  which rebuild/verify regrow from the journal. That case audits and returns
 *  instead of throwing: it must never block a beat. */
export function persistWithJournal(
  guard: PathGuard,
  dataDir: string,
  doc: ProfileDoc,
  record: Omit<JournalRecord, 'ts'>,
  opts?: PersistWithJournalOpts,
): PersistWithJournalResult {
  const v = record.entries === undefined ? undefined : JOURNAL_VERSION;
  const line = JSON.stringify({ ts: new Date().toISOString(), ...record, v });
  const journal = journalFilePath(dataDir);
  // The lock file lives next to the journal, so the directory has to exist
  // before the first acquisition (first run, empty dataDir).
  fs.mkdirSync(dataDir, { recursive: true });
  // ONE lock for the WHOLE commit: journal append → profile projection →
  // project projection. A lock timeout means the AUTHORITATIVE write did not
  // happen, so it propagates as FileLockTimeoutError (fail-closed, HB-03) —
  // never "waited it out, then wrote anyway".
  return withFileLock(
    journal,
    (): PersistWithJournalResult => {
      // 1) Authority first: a journal failure throws and leaves NO projection
      //    behind, so a torn commit can never look successful.
      writeJournalLine(guard, journal, line);
      // 2) Derived views after: a failure here audits and returns — it must
      //    never block a beat.
      try {
        saveJson(guard, profileFilePath(dataDir), doc);
      } catch (e) {
        // Stable metadata only — never entry content, never chat text.
        const entry = {
          event: 'profile_projection_write_failed',
          runId: record.runId,
          error: String(e).slice(0, 160),
          journalAppended: true,
        };
        if (opts?.onProjectionError) {
          try {
            opts.onProjectionError(entry);
          } catch { /* an audit sink must never break a beat */ }
        } else {
          appendAuditLine(path.join(dataDir, 'logs', 'heartbeat.jsonl'), entry);
        }
        return { journalAppended: true, projectionWritten: false, projectsProjectionWritten: false };
      }
      return {
        journalAppended: true,
        projectionWritten: true,
        projectsProjectionWritten: writeProjectsProjectionUnlocked(guard, dataDir, record, opts?.onProjectionError),
      };
    },
    lockOpts(opts?.lockWaitMs),
  );
}

/**
 * Feed this record's project events into the derived projects-state view.
 *
 * Contract (DESIGN-NEXT §9-F20, w2 replay must implement the same rule):
 *  - NOTHING is touched when the record carries no project events. A plain
 *    profile write must not move seq — the replay watermark compares it.
 *  - On success seq goes up by exactly 1 (one journal record, one step).
 *  - ANY failure is swallowed and audited; a beat must never be blocked by a
 *    derived view. A corrupt/unreadable state file restarts from the empty
 *    state (audited as projects_state_rebuild_pending) before the events land.
 *
 *  LOCK: no lock of its own — the only caller is persistWithJournal, which
 *  already holds the profile write lock for the journal+projections commit.
 */
function writeProjectsProjectionUnlocked(
  guard: PathGuard,
  dataDir: string,
  record: Omit<JournalRecord, 'ts'>,
  onProjectionError?: (e: unknown) => void,
): boolean {
  const events = record.projects;
  if (!Array.isArray(events) || events.length === 0) return false;

  const audit = (entry: Record<string, unknown>): void => {
    if (onProjectionError) {
      try {
        onProjectionError(entry);
        return;
      } catch { /* an audit sink must never break a beat */ }
      return;
    }
    appendAuditLine(path.join(dataDir, 'logs', 'heartbeat.jsonl'), entry);
  };

  try {
    const loaded = loadProjectsState(guard, dataDir);
    if (!loaded.ok) {
      // v2.5 B6 (2026-12-09): an unreadable projection is a DERIVED view that
      // lied — the journal is the authority, so rebuild from it instead of
      // continuing on an empty base. Continuing empty (the old behaviour)
      // dropped every historical project from the view and restarted seq at
      // 1, which made closed projects look unknown (and thus touchable) until
      // the next full heal.
      //
      // The rebuild is the state AS OF NOW: the journal already carries THIS
      // record (journal first, projection second), so replaying it lands the
      // current events exactly once — never apply them on top again. A restore
      // in effect defines the wanted view (as-of + everything written since),
      // so honour it instead of resurrecting the events the restore undid.
      appendAuditLine(path.join(dataDir, 'logs', 'heartbeat.jsonl'), {
        event: 'projects_state_rebuild_pending',
        runId: record.runId,
        reason: String(loaded.reason ?? (loaded.exists ? 'unreadable' : 'missing')).slice(0, 160),
      });
      const restored = restoreInEffect(guard, dataDir);
      if (restored) {
        // R5: the restore view goes through the same completeness gate — an
        // incomplete as-of state must never be written as a clean projection.
        if (!restored.ok) {
          audit({
            event: 'projects_state_rebuild_incomplete',
            runId: record.runId,
            view: 'restore',
            truncatedTail: restored.truncatedTail,
            badRecords: restored.badRecords,
            unreadableShards: restored.unreadableShards,
          });
          return false;
        }
        saveProjectsState(guard, dataDir, restored.projects);
        return true;
      }
      const replayed = replayJournal(guard, dataDir);
      // Same completeness判据 as authoritativeProjectsState (R1): an incomplete
      // replay must NOT be written as if it were a clean as-of state. Report
      // the write as skipped and leave the heal to syncProjectsState.
      const bad = replayed.badRecords ?? 0;
      const unreadable = replayed.unreadableShards ?? 0;
      if (replayed.truncatedTail > 0 || bad > 0 || unreadable > 0) {
        audit({
          event: 'projects_state_rebuild_incomplete',
          runId: record.runId,
          truncatedTail: replayed.truncatedTail,
          badRecords: bad,
          unreadableShards: unreadable,
        });
        return false;
      }
      saveProjectsState(guard, dataDir, replayed.projects);
      return true;
    }
    const reduced = applyProjectEvents(loaded.state, events);
    saveProjectsState(guard, dataDir, { ...reduced, seq: reduced.seq + 1 });
    return true;
  } catch (e) {
    // Stable metadata only — never entry content, never chat text.
    audit({
      event: 'projects_projection_write_failed',
      runId: record.runId,
      error: String(e).slice(0, 160),
      journalAppended: true,
    });
    return false;
  }
}

// ── journal replay (verify / rebuild, r2 §14) ───────────────────────────

function applyOpPermissive(doc: ProfileDoc, op: ProfileOp, ts: string): void {
  // Journal is trusted history: replay applies without revalidation.
  if (op.op === 'ADD') {
    dbSeq += 1;
    doc.partitions[op.partition]!.entries.push({
      id: op.assignedId ?? `r${dbSeq.toString(36)}${randomUUID().slice(0, 4)}`,
      partition: op.partition,
      topic: op.topic,
      subTopic: op.subTopic,
      content: op.content,
      confidence: op.confidence ?? 0.5,
      temporal: op.temporal ?? 'stable',
      validFrom: ts,
      validTo: null,
      supersededBy: null,
      evidence: op.evidence,
      createdAt: ts,
      updatedAt: ts,
      updateCount: 0,
    });
    return;
  }
  if (op.op === 'UPDATE') {
    const e = [...PARTITIONS].flatMap((p) => doc.partitions[p]!.entries).find((x) => x.id === op.id);
    if (e) {
      if (op.changes.content !== undefined) e.content = op.changes.content;
      if (op.changes.confidence !== undefined) e.confidence = op.changes.confidence;
      e.updatedAt = ts;
      e.updateCount += 1;
    }
    return;
  }
  if (op.op === 'INVALIDATE') {
    const e = [...PARTITIONS].flatMap((p) => doc.partitions[p]!.entries).find((x) => x.id === op.id);
    if (e) {
      e.validTo = ts;
      e.updatedAt = ts;
      e.updateCount += 1;
    }
  }
  // NOOP: nothing
}

export interface ReplayResult {
  doc: ProfileDoc;
  truncatedTail: number;
  records: number;
  /** Journal lines that neither parsed nor replayed (counted, never fatal). */
  badRecords?: number;
  /** Archive shards that could not be read at all (R5): a hole in the story,
   *  not an empty shard — completeness判据 treats > 0 as incomplete. */
  unreadableShards?: number;
  /** v2.5: the project state as replayed off the same basepoint/window as
   *  `doc`. Always present — an empty state (seq 0) means "no project events in
   *  this window", never "unknown". This is the ONLY authoritative read path
   *  for projects-state.json; the file itself is a derived projection. */
  projects: ProjectsState;
}

export interface VerifyReport {
  ok: boolean;
  firstDivergence?: { id: string; expected: string; actual: string };
  truncatedTail: number;
  records: number;
}

/** Canonical JSON of a project state for comparison: both sides come out of
 *  parseProjectsState, which already sorts projects by id and fixes the key
 *  order, so a plain stringify is a faithful normalized compare. */
function canonicalProjectsJson(state: ProjectsState): string {
  return JSON.stringify({ version: state.version, seq: state.seq, projects: state.projects });
}

/** Project-state divergence between the journal replay and the disk projection.
 *
 *  Rules (DESIGN-NEXT §9-F20):
 *  - no file at all + nothing replayed → equal (older installs are NOT broken
 *    by v2.5);
 *  - the projection exists but cannot be parsed → divergence: it is a broken
 *    derived view, and saying "ok" would hide that;
 *  - otherwise compare version + seq + projects by value.
 *  The reported id names the first differing project, so an operator can tell
 *  WHICH project drifted without seeing any content. */
function projectsDivergence(replayed: ProjectsState, disk: ReturnType<typeof loadProjectsState>): { id: string; expected: string; actual: string } | null {
  if (!disk.exists) {
    const empty = canonicalProjectsJson(replayed) === canonicalProjectsJson(emptyProjectsState());
    return empty
      ? null
      : {
          id: '(projects)',
          expected: 'present in journal replay',
          actual: 'projects-state.json missing on disk',
        };
  }
  if (!disk.ok) {
    return { id: '(projects)', expected: 'a readable project state', actual: 'projects-state.json unreadable' };
  }
  if (canonicalProjectsJson(disk.state) === canonicalProjectsJson(replayed)) return null;
  if (disk.state.seq !== replayed.seq) {
    return { id: '(projects)', expected: `seq ${replayed.seq}`, actual: `seq ${disk.state.seq}` };
  }
  const diskById = new Map(disk.state.projects.map((p) => [p.id, JSON.stringify(p)]));
  const replayById = new Map(replayed.projects.map((p) => [p.id, JSON.stringify(p)]));
  for (const [id, json] of replayById) {
    const at = diskById.get(id);
    if (at === undefined) return { id: `(projects:${id})`, expected: 'present in journal replay', actual: 'absent on disk' };
    if (at !== json) return { id: `(projects:${id})`, expected: 'differs from journal replay', actual: 'differs on disk' };
  }
  for (const id of diskById.keys()) {
    if (!replayById.has(id)) return { id: `(projects:${id})`, expected: 'absent in journal replay', actual: 'present on disk' };
  }
  return { id: '(projects)', expected: 'state equal to journal replay', actual: 'state differs on disk' };
}

/** profile verify: replay vs disk, report first divergence, never fix.
 *  v2.5 verifies the project projection too — it is memory about the user that
 *  can silently rot, and the journal is the only thing that can prove it. */
export function verifyProfile(guard: PathGuard, dataDir: string): VerifyReport {
  const replayed = replayJournal(guard, dataDir);
  const onDisk = loadProfile(guard, profileFilePath(dataDir));
  // Timestamps legitimately differ (journal record ts >= op ts); identity
  // fields are also normalized. Compare semantic content only.
  const strip = (doc: ProfileDoc): string =>
    JSON.stringify(doc.partitions, (k, v) => (['id', 'supersededBy', 'validFrom', 'createdAt', 'updatedAt', 'retiredAt'].includes(k) ? '<norm>' : v));
  const ok = strip(replayed.doc) === strip(onDisk);
  const projectsIssue = ok ? projectsDivergence(replayed.projects, loadProjectsState(guard, dataDir)) : null;
  if (ok && !projectsIssue) return { ok: true, truncatedTail: replayed.truncatedTail, records: replayed.records };
  if (!ok) {
    // first divergence: first entry id present in only one view
    const diskIds = new Set([...PARTITIONS].flatMap((p) => onDisk.partitions[p]!.entries.map((e) => e.content)));  const replayIds = new Set([...PARTITIONS].flatMap((p) => replayed.doc.partitions[p]!.entries.map((e) => e.content)));
    const onlyDisk = [...diskIds].find((c) => !replayIds.has(c));
    const onlyReplay = [...replayIds].find((c) => !diskIds.has(c));
    return {
      ok: false,
      firstDivergence: {
        id: onlyDisk ?? onlyReplay ?? '(content)',
        expected: onlyReplay ? 'absent in journal replay' : 'present in journal replay',
        actual: onlyDisk ? 'present on disk' : 'absent on disk',
      },
      truncatedTail: replayed.truncatedTail,
      records: replayed.records,
    };
  }
  return {
    ok: false,
    firstDivergence: projectsIssue!,
    truncatedTail: replayed.truncatedTail,
    records: replayed.records,
  };
}

/** Absolute path of the project-state projection for `dataDir`. */
function projectsAbs(dataDir: string): string {
  return path.join(dataDir, PROJECTS_STATE_FILE);
}

/** First free `<base>.before-restore-<stamp>[-N]` path. Callers pass either the
 *  profile's or the projection's file name; same-second restores get a suffix,
 *  never an overwrite. */
function freeBackupPath(guard: PathGuard, dataDir: string, base: string, stamp: string): string {
  let candidate = path.join(dataDir, `${base}.before-restore-${stamp}`);
  let n = 1;
  while (fs.existsSync(guard.assert(candidate))) {
    candidate = path.join(dataDir, `${base}.before-restore-${stamp}-${n}`);
    n += 1;
  }
  return candidate;
}

/** "Non-empty" project state: it holds at least one project OR the watermark
 *  moved off zero (a batch of events that reduced to nothing still means the
 *  projection has consumed records). */
function hasProjectState(state: ProjectsState): boolean {
  return state.projects.length > 0 || state.seq > 0;
}

/** Rewrite projects-state.json from a replay result, but only when there is
 *  something to write: a non-empty replay, or a file already on disk that is
 *  now stale. An install that never used projects must not acquire a new empty
 *  file just because someone ran rebuild/restore.
 *
 *  Never throws: the projection is derived, so a failed write is a missed
 *  self-heal, not a failed rebuild — the next successful write or a beat's
 *  syncProjectsState heals it.
 *
 *  LOCK: no lock of its own. Callers either hold the profile write lock
 *  (rebuildProfile / restoreAt) or wrap the call in tryProfileWriteLock
 *  (syncProjectsState). Taking it here would self-deadlock the former. */
function rewriteProjectProjectionUnlocked(
  guard: PathGuard,
  dataDir: string,
  replayed: ProjectsState,
  disk: ReturnType<typeof loadProjectsState>,
): { wrote: boolean } {
  if (!hasProjectState(replayed) && !disk.exists) return { wrote: false };
  try {
    saveProjectsState(guard, dataDir, replayed);
    return { wrote: true };
  } catch (e) {
    try {
      appendAuditLine(path.join(dataDir, 'logs', 'heartbeat.jsonl'), {
        event: 'projects_projection_write_failed',
        error: String(e).slice(0, 160),
        journalAppended: true,
      });
    } catch { /* audit must never break the caller */ }
    return { wrote: false };
  }
}

export interface RebuildReport {
  ok: boolean;
  truncatedTail: number;
  records: number;
  wrote: boolean;
  /** v2.5: the project projection was (re)written from the replay. */
  projectsWrote?: boolean;
  /** seq the written project projection carries (the replay watermark). */
  projectsSeq?: number;
}

/** profile rebuild: journal is authoritative; atomic replace; torn tail reported.
 *  The replay and BOTH projection writes run under the profile write lock: a
 *  rebuild is a full read-modify-write of the derived view, so an append landing
 *  between the replay and the write would be silently overwritten by it.
 *  `--check` only reads, so it takes no lock. */
export function rebuildProfile(
  guard: PathGuard,
  dataDir: string,
  opts: { check?: boolean; lockWaitMs?: number } = {},
): RebuildReport & { diffSummary?: string } {
  const run = (): RebuildReport & { diffSummary?: string } => {
    const replayed = replayJournal(guard, dataDir);
    const target = profileFilePath(dataDir);
    const diskProjects = loadProjectsState(guard, dataDir);
    if (opts.check) {
      const onDisk = loadProfile(guard, target);
      const profileSame = JSON.stringify(onDisk) === JSON.stringify(replayed.doc);
      // The project projection is part of "the materialized view": a rebuild must
      // be able to prove the WHOLE derived state matches the journal, not just
      // the persona half. Missing file + nothing replayed is still "same".
      const projectsIssue = projectsDivergence(replayed.projects, diskProjects);
      const same = profileSame && projectsIssue === null;
      return {
        ok: same,
        truncatedTail: replayed.truncatedTail,
        records: replayed.records,
        wrote: false,
        diffSummary: !profileSame
          ? 'materialized view differs from journal replay'
          : projectsIssue
            ? `project projection differs from journal replay (${projectsIssue.id})`
            : 'no diff',
      };
    }
    saveJson(guard, target, replayed.doc);
    if (replayed.truncatedTail > 0) {
      // explicit audit: never silently rebuild a view that lost its tail
      writeText(
        guard,
        path.join(dataDir, 'logs', 'rebuild-report.txt'),
        `rebuild truncated ${replayed.truncatedTail} torn line(s) at journal tail; ${replayed.records} records applied\n`,
      );
    }
    const projects = rewriteProjectProjectionUnlocked(guard, dataDir, replayed.projects, diskProjects);
    return {
      ok: true,
      truncatedTail: replayed.truncatedTail,
      records: replayed.records,
      wrote: true,
      projectsWrote: projects.wrote,
      projectsSeq: replayed.projects.seq,
    };
  };
  if (opts.check) return run(); // read-only: nothing to lock
  return withFileLock(journalFilePath(dataDir), run, lockOpts(opts.lockWaitMs));
}

// ── point-in-time restore (v2.4.0, dev plan §二3 / §四9-11) ────────────────
// The journal already IS the version chain: every record carries each touched
// entry's full final state, and each fold leaves a dated snapshot behind. So a
// restore is just a replay with an upper time bound over the newest basepoint
// at or before the target — no change-log layer, no new interpreter (the same
// replayText/upsert machinery does the work).
//
// The journal stays the authority: a restore rewrites only the materialized
// view (profile.json), never the journal — so `profile verify` will report a
// divergence afterwards until the next rebuild back to now. That is the
// feature, not a bug: profile.json holds the as-of state, the journal still
// holds everything.

export interface RestoreDiff {
  entriesNow: number;
  entriesAt: number;
  /** ids on disk now but absent at the target instant. */
  added: number;
  /** ids at the target instant but absent now (forgotten since). */
  removed: number;
  /** present in both but content differs. */
  changed: number;
}

export interface RestoreReport {
  restoredTo: number;
  /** Absolute path of the pre-restore backup; '' when none was written
   *  (dry-run, genuine no-op, or no profile.json yet). */
  backupPath: string;
  wrote: boolean;
  /** True when the target instant is at/after the newest record ("restore to
   *  now") — the as-of state is the full replay state. */
  toNow: boolean;
  /** Disk view vs as-of view (informational; always computed). */
  diff: RestoreDiff;
  /** v2.5: the project projection was rolled back with the profile. */
  projectsWrote?: boolean;
  /** Pre-restore backup of the project projection; '' when none was written
   *  (dry-run, no file to back up, or genuinely nothing written). */
  projectsBackupPath?: string;
}

const isNoDiff = (d: RestoreDiff): boolean => d.added === 0 && d.removed === 0 && d.changed === 0;

/** Disk view vs as-of view, compared by entry id / content. */
function diffAgainstDisk(nowDoc: ProfileDoc, atDoc: ProfileDoc): RestoreDiff {
  const nowIds = new Map<string, string>();
  const atIds = new Map<string, string>();
  for (const p of PARTITIONS) {
    for (const e of nowDoc.partitions[p]!.entries) nowIds.set(e.id, e.content);
    for (const e of atDoc.partitions[p]!.entries) atIds.set(e.id, e.content);
  }
  let added = 0;
  let removed = 0;
  let changed = 0;
  for (const [id, content] of nowIds) {
    if (!atIds.has(id)) added += 1;
    else if (atIds.get(id) !== content) changed += 1;
  }
  for (const id of atIds.keys()) {
    if (!nowIds.has(id)) removed += 1;
  }
  return { entriesNow: nowIds.size, entriesAt: atIds.size, added, removed, changed };
}

/** ts (epoch ms) of the newest journal record with `ts <= bound`, 0 when none. */
function maxRecordTsAtMost(guard: PathGuard, dataDir: string, bound: number): number {
  let max = 0;
  for (const text of readJournalTexts(guard, dataDir)) {
    for (const line of text.split('\n')) {
      const s = line.trim();
      if (!s) continue;
      let ts = '';
      try {
        ts = String((JSON.parse(s) as { ts?: unknown }).ts ?? '');
      } catch {
        continue;
      }
      if (!ts) continue;
      const t = Date.parse(ts);
      if (Number.isFinite(t) && t <= bound && t > max) max = t;
    }
  }
  return max;
}

/** Restore the materialized view to its state at `iso` (v2.4.0).
 *  - target at/after the newest record → "restore to now": a true no-op only
 *    when the disk view already equals the as-of-now replay; a stale view
 *    (e.g. right after a restore to the past) IS restored back to latest;
 *  - dry-run → compute + diff only, never touches disk;
 *  - otherwise → back up profile.json to `profile.json.before-restore-<ts>`
 *    (atomic, byte-identical copy) and write the as-of view back.
 *  Throws on an unparseable `iso`.
 *
 *  A real restore rewrites BOTH projections off one journal read, so it runs
 *  under the profile write lock: an append landing between the replay and the
 *  write would otherwise be overwritten by the as-of view. Dry-run writes
 *  nothing, so it takes no lock. */
export function restoreAt(
  guard: PathGuard,
  dataDir: string,
  iso: string,
  opts: { dryRun?: boolean; lockWaitMs?: number } = {},
): RestoreReport {
  const tMs = Date.parse(iso);
  if (!Number.isFinite(tMs)) throw new Error(`restore: invalid ISO timestamp: ${iso}`);
  if (opts.dryRun) return restoreAtLocked(guard, dataDir, tMs, true);
  return withFileLock(journalFilePath(dataDir), () => restoreAtLocked(guard, dataDir, tMs, false), lockOpts(opts.lockWaitMs));
}

/** Body of restoreAt with the ISO already parsed. The caller holds the profile
 *  write lock unless `dryRun` — the *Unlocked* projection helper below expects
 *  it held (the lock is not re-entrant). */
function restoreAtLocked(guard: PathGuard, dataDir: string, tMs: number, dryRun: boolean): RestoreReport {
  const newest = maxRecordTsAtMost(guard, dataDir, Number.MAX_SAFE_INTEGER);
  const toNow = newest > 0 && tMs >= newest;
  const disk = loadProfile(guard, profileFilePath(dataDir));
  // One replay, one diff: replayJournal({ untilTs }) already knows how to pick
  // the basepoint and bound the records — restore must not re-implement it.
  let target: ProfileDoc;
  let diff: RestoreDiff;
  // Project state follows the same bound: the as-of view is a replay, so it
  // carries the project state that was true at that instant — never the
  // current one (a restore that rewound the persona but not the project list
  // would leave the two halves describing different moments).
  let targetProjects: ProjectsState;
  const diskProjects = loadProjectsState(guard, dataDir);
  if (toNow) {
    const asOf = replayJournal(guard, dataDir, { untilTs: newest });
    target = asOf.doc;
    targetProjects = asOf.projects;
    diff = diffAgainstDisk(disk, target);
    if (isNoDiff(diff) && projectsDivergence(targetProjects, diskProjects) === null) {
      // genuinely current: report and return without writing anything — but a
      // restore-to-now still retires the marker, or a stale one would keep
      // telling the heal that a restore is in effect.
      try { fs.rmSync(guard.assert(path.join(dataDir, RESTORE_MARKER_FILE)), { force: true }); } catch { /* hint only */ }
      return { restoredTo: newest, backupPath: '', wrote: false, toNow, diff };
    }
  } else {
    const asOf = replayJournal(guard, dataDir, { untilTs: tMs });
    target = asOf.doc;
    targetProjects = asOf.projects;
    diff = diffAgainstDisk(disk, target);
  }
  const report: RestoreReport = {
    restoredTo: maxRecordTsAtMost(guard, dataDir, tMs),
    backupPath: '',
    wrote: false,
    toNow,
    diff,
  };
  if (dryRun) return report;

  const profileAbs = profileFilePath(dataDir);
  let backupPath = '';
  if (fs.existsSync(guard.assert(profileAbs))) {
    // pre-restore backup first (atomic plaintext copy of the encrypted
    // container — byte-identical, still DPAPI-readable on this machine)
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const candidate = freeBackupPath(guard, dataDir, 'profile.json', stamp);
    writeText(guard, candidate, fs.readFileSync(guard.assert(profileAbs), 'utf8'));
    backupPath = candidate;
  }
  saveJson(guard, profileAbs, target);

  // Project projection: same backup-first discipline as profile.json, and only
  // when the as-of state has something to say (or a file is already there).
  // A backup failure must not abort the restore — the profile half is the
  // primary payload and the projection is rebuildable from the journal.
  let projectsBackupPath = '';
  let projectsWrote = false;
  if (hasProjectState(targetProjects) || diskProjects.exists) {
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    if (fs.existsSync(guard.assert(projectsAbs(dataDir)))) {
      try {
        const candidate = freeBackupPath(guard, dataDir, PROJECTS_STATE_FILE, stamp);
        writeText(guard, candidate, fs.readFileSync(guard.assert(projectsAbs(dataDir)), 'utf8'));
        projectsBackupPath = candidate;
      } catch { /* backup is a courtesy: proceed with the write */ }
    }
    projectsWrote = rewriteProjectProjectionUnlocked(guard, dataDir, targetProjects, diskProjects).wrote;
  }
  // The marker tells the heal path that this "behind" view is intentional.
  // Now-retires it (the view is current again); a past restore arms it. Both
  // are best effort: a lost marker only costs one skipped heal.
  try {
    if (toNow) {
      fs.rmSync(guard.assert(path.join(dataDir, RESTORE_MARKER_FILE)), { force: true });
    } else {
      // `at` is the WALL-CLOCK instant this restore ran, and it is what splits
      // the journal into "undone by this restore" (untilTs..at) and "written
      // afterwards" (after at). Journal ts values are write times, so that
      // split is exact — see restoreInEffect.
      saveJson(guard, path.join(dataDir, RESTORE_MARKER_FILE), {
        untilTs: tMs,
        at: new Date().toISOString(),
      });
    }
  } catch { /* hint only: never fail a restore over it */ }
  report.backupPath = backupPath;
  report.wrote = true;
  report.projectsWrote = projectsWrote;
  report.projectsBackupPath = projectsBackupPath;
  return report;
}

// ── projection self-heal (v2.5, DESIGN-NEXT §9-F20) ──────────────────────
// projects-state.json is a pure projection of the journal's project events, and
// the write path is deliberately lossy (a beat must never fail because a
// derived file did not): a write can fail, and a restore legitimately rewinds
// the view. Something has to notice and heal it — that is this function, run on
// the maintenance beat right after the fold.

export interface ProjectsSyncReport {
  /** none: nothing to do (cheap gate went no); unchanged: disk already equals
   *  the replay; rewritten: disk was behind, now healed; rebuilt: disk missing
   *  or unreadable, recreated from the journal; failed: the write threw. */
  action: 'none' | 'unchanged' | 'rewritten' | 'rebuilt' | 'failed';
  /** Watermark on disk BEFORE the sync (absent when there was no file). */
  seqDisk?: number;
  /** Watermark the journal replay produces. */
  seqReplay?: number;
  reason?: string;
}

// ── restore marker (v2.5, rework R1) ─────────────────────────────────────
// A restore DOES change the materialized view on purpose (the journal never
// moves), so after one the projection is "behind" the replay by definition.
// Without a marker the beat heal cannot tell that apart from a lost write and
// would happily undo the restore. The marker records "a view restore is in
// effect, up to this instant"; restore --at now is what retires it.
//
// It is a HINT, never authority: a missing/corrupt marker costs one skipped
// heal, so every access is try/catch and collapses to null.

export const RESTORE_MARKER_FILE = 'profile.restore-marker.json';

/** The as-of instant a restore left in effect, or null. Never throws.
 *
 *  `at` is when the restore RAN, and it is what separates "the history this
 *  restore undid" from "work done since": journal timestamps are write times,
 *  so a record newer than `at` was written after the restore and belongs on
 *  top of the as-of view, while a record between untilTs and at was undone on
 *  purpose. Absent/unusable -> callers fall back to untilTs. */
export function readRestoreMarker(guard: PathGuard, dataDir: string): { untilTs: number; at?: number } | null {
  try {
    const raw = loadJson<{ untilTs?: unknown; at?: unknown }>(guard, path.join(dataDir, RESTORE_MARKER_FILE));
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const untilTs = Number((raw as { untilTs?: unknown }).untilTs);
    if (!Number.isFinite(untilTs)) return null;
    const stated = typeof (raw as { at?: unknown }).at === 'string' ? Date.parse((raw as { at: string }).at) : Number.NaN;
    // Legacy/hand-written marker without a usable `at`: the file's own mtime
    // is when the restore wrote it, i.e. the same instant, one stat away.
    if (Number.isFinite(stated)) return { untilTs, at: stated };
    try {
      const mtime = fs.statSync(guard.assert(path.join(dataDir, RESTORE_MARKER_FILE))).mtimeMs;
      if (Number.isFinite(mtime)) return { untilTs, at: mtime };
    } catch { /* no stat: the caller falls back to untilTs */ }
    return { untilTs };
  } catch {
    return null;
  }
}

/** The project state a restore in effect WANTS: the as-of view, plus every
 *  project event written after it. That is a window, not a global compare —
 *  a user who keeps working after a restore keeps their new project events,
 *  and the events the restore deliberately undid stay undone (comparing
 *  against the FULL replay would let one new touch re-arm marker invalidation
 *  and resurrect the undone close on the next beat).
 *
 *  Returns null when no restore is in effect. Never throws. */
export function restoreInEffect(
  guard: PathGuard,
  dataDir: string,
): {
  projects: ProjectsState;
  untilTs: number;
  /** false = one of the two replays is incomplete (torn tail / bad records /
   *  unreadable shard): the restore view is NOT authoritative (R5). */
  ok: boolean;
  truncatedTail: number;
  badRecords: number;
  unreadableShards: number;
} | null {
  const marker = readRestoreMarker(guard, dataDir);
  if (marker === null) return null;
  const after = marker.at ?? marker.untilTs;
  try {
    // Both replays decide what the restore view SAYS, so both decide whether
    // it is complete: a torn tail in either one is a hole in the story.
    const asOfReplay = replayJournal(guard, dataDir, { untilTs: marker.untilTs });
    const expectedReplay = replayJournal(guard, dataDir, {
      projects: { state: asOfReplay.projects, after },
    });
    const truncatedTail = asOfReplay.truncatedTail + expectedReplay.truncatedTail;
    const badRecords = (asOfReplay.badRecords ?? 0) + (expectedReplay.badRecords ?? 0);
    const unreadableShards = (asOfReplay.unreadableShards ?? 0) + (expectedReplay.unreadableShards ?? 0);
    return {
      projects: expectedReplay.projects,
      untilTs: marker.untilTs,
      ok: truncatedTail === 0 && badRecords === 0 && unreadableShards === 0,
      truncatedTail,
      badRecords,
      unreadableShards,
    };
  } catch {
    return null;
  }
}

export interface AuthoritativeProjectsState {
  /** The best project view the disk can offer. When ok is false this is the
   *  empty state and MUST NOT be treated as "no such project". */
  state: ProjectsState;
  /** false = the authoritative story is INCOMPLETE, not merely unreadable: the
   *  projection is unusable AND the replay that replaces it reported a torn
   *  tail, bad records or unreadable shards (a restore-in-effect view counts
   *  the same way). The caller must fail closed rather than guess. */
  ok: boolean;
  /** true = the disk projection was unusable and the state came from the journal. */
  rebuilt: boolean;
  reason?: string;
}

/**
 * The project state a VALIDATOR should judge against (v2.5 B6, 2026-12-09).
 *
 * projects-state.json is a derived projection and may be missing/corrupt at any
 * moment; reading it raw and treating "no project" as "not closed" lets a TOUCH
 * renew a closed project for as long as the file stays broken. The journal is
 * the authority, so this returns the disk view when it parses and REBUILDS it
 * (full replay, restore-aware -- the same wanted view syncProjectsState uses)
 * when it does not. It never writes: the write path heals the file itself
 * (writeProjectsProjectionUnlocked / syncProjectsState), and a validator must
 * not take the profile lock just to look.
 */
export function authoritativeProjectsState(
  guard: PathGuard,
  dataDir: string,
): AuthoritativeProjectsState {
  const disk = loadProjectsState(guard, dataDir);
  if (disk.ok) return { state: disk.state, ok: true, rebuilt: false, ...(disk.reason ? { reason: disk.reason } : {}) };
  const why = '投影不可读：' + (disk.reason ?? 'unknown');
  try {
    // A restore in effect IS the authority (as-of + everything since) — no
    // replay needed, and its completeness was decided when the restore landed.
    const restored = restoreInEffect(guard, dataDir);
    if (restored) {
      // R5: a restore view is only authoritative when BOTH of its replays were
      // complete — otherwise it is a story with a hole and must fail closed.
      if (!restored.ok) {
        return {
          state: emptyProjectsState(),
          ok: false,
          rebuilt: false,
          reason: `${why}；journal 不完整（restore 视图）：truncatedTail=${restored.truncatedTail} / badRecords=${restored.badRecords} / unreadableShards=${restored.unreadableShards}`,
        };
      }
      return { state: restored.projects, ok: true, rebuilt: true, reason: why };
    }
    const replayed = replayJournal(guard, dataDir);
    // v2.5 rework R1: a replay that dropped records is NOT a clean rebuild.
    // truncatedTail/badRecords/unreadableShards > 0 means the authoritative
    // story is incomplete, and TOUCH must fail closed instead of续期 on a
    // half-history.
    const bad = replayed.badRecords ?? 0;
    const unreadable = replayed.unreadableShards ?? 0;
    if (replayed.truncatedTail > 0 || bad > 0 || unreadable > 0) {
      return {
        state: emptyProjectsState(),
        ok: false,
        rebuilt: false,
        reason: `${why}；journal 不完整：truncatedTail=${replayed.truncatedTail} / badRecords=${bad} / unreadableShards=${unreadable}`,
      };
    }
    return { state: replayed.projects, ok: true, rebuilt: true, reason: why };
  } catch (e) {
    return { state: emptyProjectsState(), ok: false, rebuilt: false, reason: why + '；journal 重放失败：' + String(e).slice(0, 120) };
  }
}
/** Does any journal text mention a project event array? The live journal is a
 *  single decrypt; a plaintext record always names the key literally, so this
 *  is a cheap pre-filter, not a parser. */
const PROJECTS_KEY_RE = /"projects"\s*:\s*\[/;

/** Compare the disk projection against a KNOWN-GOOD expected state and heal it
 *  if it differs. "Which instant is good" is the caller's decision — the beat
 *  passes the full replay, a restore-in-effect passes its as-of window — and
 *  this is the only place the comparison + write rule lives.
 *
 *  `restoreReason` is set when the expected state came from a restore: in that
 *  case an already-matching file reports 'none' (the restore is in effect and
 *  nothing needs doing) instead of 'unchanged'. */
function reconcileAgainst(
  guard: PathGuard,
  dataDir: string,
  disk: ReturnType<typeof loadProjectsState>,
  expected: ProjectsState,
  restoreReason: string | undefined,
  audit: (entry: Record<string, unknown>) => void,
  lockWaitMs?: number,
): ProjectsSyncReport {
  const seqReplay = expected.seq;
  const seqDisk = disk.exists && disk.ok ? disk.state.seq : undefined;
  const watermarks = seqDisk === undefined ? { seqReplay } : { seqDisk, seqReplay };
  if (projectsDivergence(expected, disk) === null) {
    const action = restoreReason ? 'none' : 'unchanged';
    audit({
      event: 'projects_state_reconciled',
      ...watermarks,
      action,
      ...(restoreReason ? { reason: restoreReason } : {}),
    });
    return restoreReason ? { action, seqReplay, reason: restoreReason } : { action, ...watermarks };
  }
  const action: 'rebuilt' | 'rewritten' = !disk.exists || !disk.ok ? 'rebuilt' : 'rewritten';
  // The projection is now known to be missing/broken/stale, so the write is
  // unconditional — hasProjectState's 'nothing to say' rule must not veto a
  // heal that was explicitly requested by a file being there.
  //
  // A heal is a DERIVED write, so a busy lock degrades to a skip (audited by
  // tryProfileWriteLock as profile_write_locked_out): the next beat revisits
  // it. Writing anyway after the timeout would be the unlock that file-lock.ts
  // HB-03 removed.
  const written = tryProfileWriteLock(guard, dataDir, () => rewriteProjectProjectionUnlocked(guard, dataDir, expected, { ...disk, exists: true }), {
    reason: 'projects projection heal',
    waitMs: lockWaitMs,
  });
  if (written === null) {
    audit({ event: 'projects_state_reconciled', action: 'failed', ...watermarks, reason: 'locked out' });
    return { action: 'failed', ...watermarks, reason: 'locked out' };
  }
  if (!written.wrote) {
    audit({ event: 'projects_state_reconciled', action: 'failed', ...watermarks, reason: 'write failed' });
    return { action: 'failed', ...watermarks, reason: 'write failed' };
  }
  audit({ event: 'projects_state_reconciled', action, ...watermarks });
  return { action, ...watermarks };
}

/** Reconcile the on-disk project projection with the journal.
 *
 *  Cheap gate first: no file on disk AND no project events in the LIVE journal
 *  → nothing can have moved, so answer 'none' without reading a single shard
 *  or parsing a record. (Archive shards are already folded: their events live
 *  in the snapshot baseline, which the disk file — if any — was derived from.
 *  A missing file whose events exist only in shards is rebuild's business, not
 *  this beat's.)
 *
 *  Past the gate the journal is authoritative: one full replay, one comparison,
 *  one write. NEVER throws — a beat's maintenance phase must survive a broken
 *  projection, which is the whole reason this function exists.
 *
 *  Audits exactly one line, `projects_state_reconciled`, carrying the action and
 *  the two watermarks. Never project ids, never content: the audit file is
 *  plaintext. */
export function syncProjectsState(
  guard: PathGuard,
  dataDir: string,
  opts: { force?: boolean; lockWaitMs?: number } = {},
): ProjectsSyncReport {
  const audit = (entry: Record<string, unknown>): void => {
    try {
      appendAuditLine(path.join(dataDir, 'logs', 'heartbeat.jsonl'), entry);
    } catch { /* audit must never break the beat */ }
  };
  try {
    const disk = loadProjectsState(guard, dataDir);
    if (!opts.force) {
      let live = '';
      try {
        live = readText(guard, journalFilePath(dataDir), '');
      } catch {
        live = '';
      }
      if (!disk.exists && !PROJECTS_KEY_RE.test(live)) {
        audit({ event: 'projects_state_reconciled', action: 'none' });
        return { action: 'none' };
      }
      // A restore leaves the projection deliberately behind the journal, so
      // "behind" here is the POINT, not damage. What the projection SHOULD say
      // is the as-of view plus everything written after it (restoreInEffect),
      // never the full replay — the events the restore undid must stay undone
      // while new work keeps landing. force skips this entirely.
      const restored = restoreInEffect(guard, dataDir);
      if (restored) {
        // R5: never heal the projection to a restore view that is itself
        // incomplete — skip (state 'failed') and let the next beat retry.
        if (!restored.ok) return { action: 'failed', reason: 'restore in effect but journal incomplete' };
        return reconcileAgainst(guard, dataDir, disk, restored.projects, 'restore in effect', audit, opts.lockWaitMs);
      }
    }

    const replayed = replayJournal(guard, dataDir);
    return reconcileAgainst(guard, dataDir, disk, replayed.projects, undefined, audit, opts.lockWaitMs);
  } catch (e) {
    const reason = String(e).slice(0, 160);
    audit({ event: 'projects_state_reconciled', action: 'failed', reason });
    return { action: 'failed', reason };
  }
}
// ── wipe (HB-21, 2026-10-17) ───────────────────────────────────────────────
// `profile wipe` used to delete three files: the materialized view, the inbox
// and the live journal. The journal is the authority, and its history lives on
// in profile_snapshot.json plus the archive shards — so a rebuild after a wipe
// replayed the whole memory back, and a user who asked to forget got the
// profile regrown instead. Migration backups (HB-07) and crash leftovers carry
// copies of the same data.
//
// Wipe therefore removes every file the profile can be rebuilt from, and only
// that: settings, seeds, weekly reports and audit logs are not profile data and
// stay (burn is the tool for a full shred). Shredding remains burn's job — wipe
// is a delete, not a destroy.
//
// v2.5.0 (DESIGN-NEXT §7 / §9-F26): the project state projection holds no
// persona prose, but it does carry in-flight project ids and renewal times —
// rebuildable memory about the user, so it wipes with the rest.

// v2.5 rework: the restore marker is memory too — a wipe that left it behind
// would tell the beat that a (now nonexistent) restore is still in effect.
const WIPE_FILES = ['profile.json', 'profile_inbox.jsonl', 'profile_journal.jsonl', SNAPSHOT_FILE, 'projects-state.json', RESTORE_MARKER_FILE];
const WIPE_PATTERNS: RegExp[] = [
  /^profile_journal\.archive-/,
  // v2.4.0: the dated snapshot archives (profile/snapshot.ts) are restore
  // basepoints — a wipe that left them behind let `profile restore` regrow the
  // memory (the HB-21 hole, second time around). Same for the pre-restore
  // backups restoreAt writes. Keep in sync with SNAPSHOT_ARCHIVE_NAME_RE above.
  /^profile_snapshot\.\d+\.json$/,
  /^profile\.json\.before-restore-\d{14}(-\d+)?$/,
  // v2.5: restoreAt backs the project projection up the same way, and those
  // backups are rebuildable project memory — same hole, same fix.
  /^projects-state\.json\.before-restore-\d{14}(-\d+)?$/,
  /\.bak-migrate-\d{14}$/,
  /\.incoming-\d{14}$/,
];

/** Delete every file the profile can be rebuilt from; returns what was removed
 *  (relative to dataDir, sorted per family). */
export function wipeProfile(guard: PathGuard, dataDir: string, opts: { lockWaitMs?: number } = {}): string[] {
  // Wiping touches the same 三件套: hold the profile lock so a beat mid-commit
  // cannot recreate the journal/projections the user just asked to forget, and
  // no projection gets written against a half-deleted set.
  if (!fs.existsSync(guard.assert(dataDir))) return [];
  return withFileLock(journalFilePath(dataDir), () => wipeProfileLocked(guard, dataDir), lockOpts(opts.lockWaitMs));
}

/** Body of wipeProfile; the caller holds the profile write lock. */
function wipeProfileLocked(guard: PathGuard, dataDir: string): string[] {
  const removed: string[] = [];
  for (const f of WIPE_FILES) {
    const abs = guard.assert(path.join(dataDir, f));
    if (fs.existsSync(abs)) {
      fs.rmSync(abs, { force: true });
      removed.push(f);
    }
  }
  for (const re of WIPE_PATTERNS) {
    let rels: string[] = [];
    try {
      rels = matchFilesRecursive(guard.assert(dataDir), re);
    } catch {
      rels = [];
    }
    for (const rel of rels) {
      try {
        fs.rmSync(guard.assert(path.join(dataDir, rel)), { force: true });
        removed.push(rel);
      } catch {
        /* already gone */
      }
    }
  }
  return removed;
}
