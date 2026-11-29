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
  type ProfileSnapshot,
} from './store.js';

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
 *  archive file. Also writes the dated snapshot archive (the restore point)
 *  and collapses same-day archives to this one. Returns a report; never throws
 *  on missing data (nothing to fold is a no-op, reported as such). */
export function snapshotProfile(guard: PathGuard, dataDir: string, now = Date.now()): SnapshotReport {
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
  const lastTs = lastRecordTs(raw) ?? new Date(now).toISOString();
  const snapshot: ProfileSnapshot = {
    version: 1,
    baselineTs: lastTs,
    recordsFolded: replayed.records,
    doc: replayed.doc,
  };
  saveJson(guard, snapshotFilePath(dataDir), snapshot);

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
