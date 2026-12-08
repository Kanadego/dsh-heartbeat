// Journal snapshot + shard rotation (v1.8.0, design doc §14 ③). The journal
// grows without bound; past the threshold the maintenance phase folds it into
// a DPAPI snapshot and moves the folded records into a timestamped archive
// shard, so replay cost stays bounded while the raw history survives on disk.
//
// v2.4.0 (dev plan §二3): each fold additionally keeps a DATED archive copy
// `profile_snapshot.<baselineTs>.json` (epoch-ms name), so every fold is a
// named restore point for `profile restore`. Same local day keeps only the
// last copy; pruneSnapshots drops archives past policy.profile.retentionDays
// (default 30). The canonical profile_snapshot.json keeps its name and its
// role as replayJournal's basepoint — replay semantics are untouched.
//
// v2.5.0 (DESIGN-NEXT §7 / §9-F26): each fold also carries a PROJECT STATE
// BASELINE under the optional `projects` field of the snapshot payload. The
// baseline is the REPLAY — the journal is the authority, and the on-disk
// `projects-state.json` is only a projection that can be stale or missing — so
// a fold can never freeze a wrong view into a restore point. A snapshot without
// the field is legal (old snapshots) and means "no baseline". A fold where the
// replay holds no projects writes no field, and a projection left behind the
// journal by a failed write is healed here (best effort; a heal failure must
// never fail the fold).
//
// Safety: replayJournal (store.ts) is the single authority reader and already
// understands snapshot → archives → live journal, so verify/rebuild keep
// working across rotations with no special-casing.

import fs from 'node:fs';
import path from 'node:path';
import { appendAuditLine } from '../core/audit-log.js';
import type { PathGuard } from '../core/path-guard.js';
import { USER_POLICY_FILE } from '../config/load.js';
import { localDayKey } from '../core/time-window.js';
import { saveJson } from '../vault/vault.js';
import {
  journalFilePath,
  replayJournal,
  snapshotFilePath,
  SNAPSHOT_ARCHIVE_PREFIX,
  SNAPSHOT_ARCHIVE_NAME_RE,
  ARCHIVE_PREFIX,
  listSnapshots,
  restoreInEffect,
  tryProfileWriteLock,
  type ProfileSnapshot,
} from './store.js';
import { loadProjectsState, saveProjectsState } from './projects.js';

// Vault layers (burn-list / migrate) match these archive files by name — the
// constants live in store.ts next to the snapshot format, re-exported here as
// the public face for them (dev plan: "导出归档文件名正则/前缀常量").
export { SNAPSHOT_ARCHIVE_PREFIX, SNAPSHOT_ARCHIVE_NAME_RE };

/** Fold the journal once the live file reaches this many records. */
export const SNAPSHOT_THRESHOLD = 5000;

/** Snapshot archive retention (dev plan §二3): archives older than this many
 *  days are pruned. Default — used when data/settings/policy.json does not
 *  set profile.retentionDays (see resolveRetentionDays below). */
export const SNAPSHOT_RETENTION_DAYS = 30;

/** Defensible upper bound for a hand-edited retentionDays: anything above is
 *  treated as a typo and falls back to the default instead of disabling
 *  pruning for years. */
const RETENTION_MAX_DAYS = 3650;

const DAY_MS = 86_400_000;

/** profile.retentionDays from the USER policy layer (data/settings/policy.json)
 *  — the Policy type deliberately does not carry it, so this reads the layer
 *  directly instead of forcing a key through the schema. Tolerant by design:
 *  a missing/unparseable/out-of-range value falls back to the default, because
 *  pruning rides the maintenance beat and must never break it. */
export function resolveRetentionDays(guard: PathGuard, dataDir: string): number {
  const file = path.join(dataDir, 'settings', USER_POLICY_FILE);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(guard.assert(file), 'utf8'));
  } catch {
    return SNAPSHOT_RETENTION_DAYS;
  }
  const v = (raw as { profile?: { retentionDays?: unknown } } | null)?.profile?.retentionDays;
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v > RETENTION_MAX_DAYS) {
    return SNAPSHOT_RETENTION_DAYS;
  }
  return v;
}

export interface SnapshotReport {
  ok: boolean;
  reason?: string;
  baselineTs?: string;
  folded?: number;
  archiveFile?: string;
  liveRemaining?: number;
  /** Dated archive copy written for this fold (restore point). */
  snapshotArchive?: string;
  /** Whether this fold carried a NON-EMPTY project-state baseline (v2.5.0).
   *  The baseline is the journal replay, so this answers "did the memory hold
   *  projects at fold time", not "did a file exist on disk". Empty memory folds
   *  without the field, exactly like an old snapshot. */
  projectsBaseline?: boolean;
}

/** How far the live journal is from the snapshot threshold. */
export function snapshotDue(guard: PathGuard, dataDir: string, threshold = SNAPSHOT_THRESHOLD): { needed: boolean; lines: number } {
  let lines = 0;
  try {
    const raw = fs.readFileSync(guard.assert(journalFilePath(dataDir)), 'utf8');
    lines = raw.split('\n').filter((l) => l.trim()).length;
  } catch {
    return { needed: false, lines: 0 };
  }
  return { needed: lines >= threshold, lines };
}

/** Fold the live journal into a snapshot and shard the folded records into an
 *  archive file (plus a project-state baseline when one exists). Also writes
 *  the dated snapshot archive (the restore point)
 *  and collapses same-day archives to this one. Returns a report; never throws
 *  on missing data (nothing to fold is a no-op, reported as such). */
export function snapshotProfile(
  guard: PathGuard,
  dataDir: string,
  now = Date.now(),
  opts: { lockWaitMs?: number } = {},
): SnapshotReport {
  // The fold READS the live journal and then TRUNCATES it after moving the
  // records into a shard, so an append landing in between would be lost
  // outright (the record is neither folded nor left in the live file). One
  // lock therefore covers read → replay → snapshot/projections → shard →
  // truncate. A fold is maintenance, so a busy lock degrades to a skip
  // (audited by tryProfileWriteLock) instead of failing the beat.
  const report = tryProfileWriteLock(guard, dataDir, () => snapshotProfileLocked(guard, dataDir, now), {
    reason: 'snapshot fold',
    waitMs: opts.lockWaitMs,
  });
  if (report === null) return { ok: false, reason: 'locked out' };
  return report;
}

/** Body of snapshotProfile; the caller holds the profile write lock (the
 *  projection write below relies on that and must not take the lock again). */
function snapshotProfileLocked(guard: PathGuard, dataDir: string, now: number): SnapshotReport {
  const journalFile = journalFilePath(dataDir);
  let raw = '';
  try {
    raw = fs.readFileSync(guard.assert(journalFile), 'utf8');
  } catch {
    return { ok: false, reason: 'no journal' };
  }
  const liveRecords = raw.split('\n').filter((l) => l.trim());
  if (liveRecords.length === 0) return { ok: false, reason: 'journal empty, nothing to fold' };

  // Replay the CURRENT live journal only — prior snapshots + shards are
  // already inside the accumulated view; the live tail is what we fold.
  const replayed = replayJournal(guard, dataDir);
  // v2.5 rework (R5): a fold while a restore is in effect is NOT allowed. The
  // persona replays to "now" while the projects view is deliberately as-of, so
  // folding would freeze two different instants into one restore point — and
  // worse, folding moves those records into a shard and stamps baselineTs at
  // the live tail, so the project events between untilTs and now would be
  // filtered out of every later replay: permanently lost, with verify still
  // reporting ok. Refuse the fold and say why; the caller (snapshotIfDue) puts
  // the report in the audit line and the beat carries on. The journal keeps
  // growing and the fold happens once restore --at now retires the marker.
  const restored = restoreInEffect(guard, dataDir);
  if (restored) return { ok: false, reason: 'restore in effect' };
  const lastTs = lastRecordTs(raw) ?? new Date(now).toISOString();
  // Project-state baseline (v2.5.0): folded in alongside the profile doc so a
  // restore point describes the WHOLE memory of that moment, not just the
  // persona. The baseline is replayed.projects — the JOURNAL's word, not
  // whatever the on-disk projection happens to say: a fold that read the file
  // would freeze a stale (or mid-restore) view into a restore point forever.
  // Empty project memory omits the field, so an install that never used
  // projects keeps producing snapshots byte-identical to the old format.
  const baseline = replayed.projects;
  const projectsBaseline = baseline.projects.length > 0;
  const snapshot: ProfileSnapshot = {
    version: 1,
    baselineTs: lastTs,
    recordsFolded: replayed.records,
    doc: replayed.doc,
    ...(projectsBaseline ? { projects: baseline } : {}),
  };
  saveJson(guard, snapshotFilePath(dataDir), snapshot);

  // Heal a projection that fell behind the journal (a lost write, or a restore
  // that intentionally rewound the view). Best effort only: the snapshot is
  // already durable and a derived file must never fail a fold — the maintenance
  // sync revisits it next beat anyway.
  try {
    const disk = loadProjectsState(guard, dataDir);
    if (!disk.ok || JSON.stringify(disk.state) !== JSON.stringify(baseline)) {
      // saveProjectsState is the raw projection write — no lock of its own, the
      // fold's lock is already held here.
      saveProjectsState(guard, dataDir, baseline);
    }
  } catch { /* the projection is rebuildable; the journal is the authority */ }

  // Dated archive copy (v2.4.0): the restore point this fold creates. Named
  // after the baseline in epoch ms so listSnapshots/restore can find it
  // without decrypting; written through the same encrypted-container path as
  // the canonical file.
  const parsedTs = Date.parse(lastTs);
  const baselineMs = Number.isFinite(parsedTs) ? parsedTs : now;
  const archiveName = `${SNAPSHOT_ARCHIVE_PREFIX}${baselineMs}.json`;
  saveJson(guard, path.join(dataDir, archiveName), snapshot);

  // Same local day keeps exactly ONE archive: drop the day's earlier copies
  // (never overwrite in place — the survivor's name carries its own baseline).
  // A failure here only leaves an extra restore point behind; cleanup settles
  // it later, so it must not fail the fold.
  try {
    const keepDay = localDayKey(new Date(baselineMs));
    for (const f of fs.readdirSync(guard.assert(dataDir))) {
      if (f === archiveName || !SNAPSHOT_ARCHIVE_NAME_RE.test(f)) continue;
      const ms = Number(f.slice(SNAPSHOT_ARCHIVE_PREFIX.length, -'.json'.length));
      if (Number.isFinite(ms) && localDayKey(new Date(ms)) === keepDay) {
        fs.rmSync(guard.assert(path.join(dataDir, f)), { force: true });
      }
    }
  } catch { /* listing failed: extra archives survive until pruned */ }

  // Shard: move the folded records out of the live journal. The shard is a
  // closed file (never appended again); the live journal restarts empty. A
  // torn shard write is tolerated by replay (corrupt lines are skipped).
  // stamp used to slice(0,15), keeping the ISO milliseconds' dot — shard names
  // came out `archive-<14digits>..jsonl` and migrate's import whitelist
  // (/^profile_journal\.archive-\d+\.jsonl$/) could never match them. 14
  // digits = seconds precision, same convention as the migrate backup stamps.
  const stamp = new Date(now).toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const archiveFile = `${ARCHIVE_PREFIX}${stamp}.jsonl`;
  fs.writeFileSync(path.join(dataDir, archiveFile), liveRecords.join('\n') + '\n', 'utf8');
  fs.writeFileSync(guard.assert(journalFile), '', 'utf8');

  return {
    ok: true,
    baselineTs: lastTs,
    folded: replayed.records,
    archiveFile,
    liveRemaining: 0,
    snapshotArchive: archiveName,
    projectsBaseline,
  };
}

function lastRecordTs(raw: string): string | null {
  const lines = raw.split('\n').filter((l) => l.trim());
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      return String((JSON.parse(lines[i]!) as { ts?: string }).ts ?? '') || null;
    } catch { /* skip a torn tail line */ }
  }
  return null;
}

/** Delete snapshot archives whose baseline is older than `retentionDays` days
 *  (v2.4.0, dev plan §二3). The canonical snapshot is NEVER touched — it is
 *  the basepoint replayJournal replays from regardless of age. Returns the
 *  removed file names (dataDir-relative). */
export function pruneSnapshots(guard: PathGuard, dataDir: string, retentionDays: number, now = Date.now()): string[] {
  const cutoff = now - Math.max(0, retentionDays) * DAY_MS;
  const removed: string[] = [];
  try {
    for (const f of fs.readdirSync(guard.assert(dataDir))) {
      if (!SNAPSHOT_ARCHIVE_NAME_RE.test(f)) continue;
      const ms = Number(f.slice(SNAPSHOT_ARCHIVE_PREFIX.length, -'.json'.length));
      if (!Number.isFinite(ms) || ms >= cutoff) continue;
      try {
        fs.rmSync(guard.assert(path.join(dataDir, f)), { force: true });
        removed.push(f);
      } catch { /* already gone */ }
    }
  } catch { /* no dataDir listing: nothing to prune */ }
  return removed;
}

/** Maintenance hook: fold when over the threshold, or when the newest snapshot
 *  is not from today (v2.4.0「每日至少一份」— a quiet day still leaves a daily
 *  restore point). An empty live journal never fires: without journal records
 *  the accumulated state cannot have changed, and folding would only audit
 *  "nothing to fold" every beat. Audits + never throws.
 *  After a successful fold, archives past `opts.retentionDays` are pruned
 *  (folds only add archive files, pruning only removes — the two never race,
 *  dev plan §七). */
export function snapshotIfDue(
  guard: PathGuard,
  dataDir: string,
  auditFile: string,
  why: string,
  now = Date.now(),
  opts: { retentionDays?: number } = {},
): void {
  try {
    const { needed, lines } = snapshotDue(guard, dataDir);
    let daily = false;
    if (!needed && lines > 0) {
      const refs = listSnapshots(guard, dataDir);
      const latest = refs.length > 0 ? refs[refs.length - 1]!.baselineTs : Number.NaN;
      daily = !Number.isFinite(latest) || localDayKey(new Date(latest)) !== localDayKey(new Date(now));
    }
    if (!needed && !daily) return;
    const report = snapshotProfile(guard, dataDir, now);
    appendAuditLine(auditFile, { event: 'profile_snapshot', why, lines, daily: !needed, ...report });
    if (report.ok) {
      const pruned = pruneSnapshots(guard, dataDir, opts.retentionDays ?? resolveRetentionDays(guard, dataDir), now);
      if (pruned.length > 0) {
        appendAuditLine(auditFile, { event: 'profile_snapshot_pruned', why, pruned: pruned.length, files: pruned.slice(0, 20) });
      }
    }
  } catch (e) {
    try {
      appendAuditLine(auditFile, { event: 'profile_snapshot_failed', why, error: String(e).slice(0, 160) });
    } catch { /* audit must never break the beat */ }
  }
}
