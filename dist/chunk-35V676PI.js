import {
  ARCHIVE_PREFIX,
  SNAPSHOT_ARCHIVE_NAME_RE,
  SNAPSHOT_ARCHIVE_PREFIX,
  USER_POLICY_FILE,
  appendAuditLine,
  journalFilePath,
  listSnapshots,
  loadProjectsState,
  replayJournal,
  restoreInEffect,
  saveProjectsState,
  snapshotFilePath,
  tryProfileWriteLock
} from "./chunk-YAQRQ2AE.js";
import {
  saveJson
} from "./chunk-NIZMKK7U.js";

// src/profile/snapshot.ts
import fs from "fs";
import path from "path";

// src/core/time-window.ts
var HH_MM = /^(\d{1,2}):(\d{2})$/;
function parseHhMm(text) {
  const m = HH_MM.exec(String(text).trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isFinite(h) || !Number.isFinite(min) || h > 23 || min > 59) return null;
  return h * 60 + min;
}
function minutesOfDay(now) {
  return now.getHours() * 60 + now.getMinutes();
}
function inHhMmWindow(start, end, mins) {
  const s = parseHhMm(start);
  const e = parseHhMm(end);
  if (s === null || e === null) return false;
  if (s === e) return false;
  return s > e ? mins >= s || mins < e : mins >= s && mins < e;
}
function localDayKey(d = /* @__PURE__ */ new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// src/profile/snapshot.ts
var SNAPSHOT_THRESHOLD = 5e3;
var SNAPSHOT_RETENTION_DAYS = 30;
var RETENTION_MAX_DAYS = 3650;
var DAY_MS = 864e5;
function resolveRetentionDays(guard, dataDir) {
  const file = path.join(dataDir, "settings", USER_POLICY_FILE);
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(guard.assert(file), "utf8"));
  } catch {
    return SNAPSHOT_RETENTION_DAYS;
  }
  const v = raw?.profile?.retentionDays;
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || v > RETENTION_MAX_DAYS) {
    return SNAPSHOT_RETENTION_DAYS;
  }
  return v;
}
function snapshotDue(guard, dataDir, threshold = SNAPSHOT_THRESHOLD) {
  let lines = 0;
  try {
    const raw = fs.readFileSync(guard.assert(journalFilePath(dataDir)), "utf8");
    lines = raw.split("\n").filter((l) => l.trim()).length;
  } catch {
    return { needed: false, lines: 0 };
  }
  return { needed: lines >= threshold, lines };
}
function snapshotProfile(guard, dataDir, now = Date.now(), opts = {}) {
  const report = tryProfileWriteLock(guard, dataDir, () => snapshotProfileLocked(guard, dataDir, now), {
    reason: "snapshot fold",
    waitMs: opts.lockWaitMs
  });
  if (report === null) return { ok: false, reason: "locked out" };
  return report;
}
function snapshotProfileLocked(guard, dataDir, now) {
  const journalFile = journalFilePath(dataDir);
  let raw = "";
  try {
    raw = fs.readFileSync(guard.assert(journalFile), "utf8");
  } catch {
    return { ok: false, reason: "no journal" };
  }
  const liveRecords = raw.split("\n").filter((l) => l.trim());
  if (liveRecords.length === 0) return { ok: false, reason: "journal empty, nothing to fold" };
  const replayed = replayJournal(guard, dataDir);
  const restored = restoreInEffect(guard, dataDir);
  if (restored) return { ok: false, reason: "restore in effect" };
  const lastTs = lastRecordTs(raw) ?? new Date(now).toISOString();
  const baseline = replayed.projects;
  const projectsBaseline = baseline.projects.length > 0;
  const snapshot = {
    version: 1,
    baselineTs: lastTs,
    recordsFolded: replayed.records,
    doc: replayed.doc,
    ...projectsBaseline ? { projects: baseline } : {}
  };
  saveJson(guard, snapshotFilePath(dataDir), snapshot);
  try {
    const disk = loadProjectsState(guard, dataDir);
    if (!disk.ok || JSON.stringify(disk.state) !== JSON.stringify(baseline)) {
      saveProjectsState(guard, dataDir, baseline);
    }
  } catch {
  }
  const parsedTs = Date.parse(lastTs);
  const baselineMs = Number.isFinite(parsedTs) ? parsedTs : now;
  const archiveName = `${SNAPSHOT_ARCHIVE_PREFIX}${baselineMs}.json`;
  saveJson(guard, path.join(dataDir, archiveName), snapshot);
  try {
    const keepDay = localDayKey(new Date(baselineMs));
    for (const f of fs.readdirSync(guard.assert(dataDir))) {
      if (f === archiveName || !SNAPSHOT_ARCHIVE_NAME_RE.test(f)) continue;
      const ms = Number(f.slice(SNAPSHOT_ARCHIVE_PREFIX.length, -".json".length));
      if (Number.isFinite(ms) && localDayKey(new Date(ms)) === keepDay) {
        fs.rmSync(guard.assert(path.join(dataDir, f)), { force: true });
      }
    }
  } catch {
  }
  const stamp = new Date(now).toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const archiveFile = `${ARCHIVE_PREFIX}${stamp}.jsonl`;
  fs.writeFileSync(path.join(dataDir, archiveFile), liveRecords.join("\n") + "\n", "utf8");
  fs.writeFileSync(guard.assert(journalFile), "", "utf8");
  return {
    ok: true,
    baselineTs: lastTs,
    folded: replayed.records,
    archiveFile,
    liveRemaining: 0,
    snapshotArchive: archiveName,
    projectsBaseline
  };
}
function lastRecordTs(raw) {
  const lines = raw.split("\n").filter((l) => l.trim());
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      return String(JSON.parse(lines[i]).ts ?? "") || null;
    } catch {
    }
  }
  return null;
}
function pruneSnapshots(guard, dataDir, retentionDays, now = Date.now()) {
  const cutoff = now - Math.max(0, retentionDays) * DAY_MS;
  const removed = [];
  try {
    for (const f of fs.readdirSync(guard.assert(dataDir))) {
      if (!SNAPSHOT_ARCHIVE_NAME_RE.test(f)) continue;
      const ms = Number(f.slice(SNAPSHOT_ARCHIVE_PREFIX.length, -".json".length));
      if (!Number.isFinite(ms) || ms >= cutoff) continue;
      try {
        fs.rmSync(guard.assert(path.join(dataDir, f)), { force: true });
        removed.push(f);
      } catch {
      }
    }
  } catch {
  }
  return removed;
}
function snapshotIfDue(guard, dataDir, auditFile, why, now = Date.now(), opts = {}) {
  try {
    const { needed, lines } = snapshotDue(guard, dataDir);
    let daily = false;
    if (!needed && lines > 0) {
      const refs = listSnapshots(guard, dataDir);
      const latest = refs.length > 0 ? refs[refs.length - 1].baselineTs : Number.NaN;
      daily = !Number.isFinite(latest) || localDayKey(new Date(latest)) !== localDayKey(new Date(now));
    }
    if (!needed && !daily) return;
    const report = snapshotProfile(guard, dataDir, now);
    appendAuditLine(auditFile, { event: "profile_snapshot", why, lines, daily: !needed, ...report });
    if (report.ok) {
      const pruned = pruneSnapshots(guard, dataDir, opts.retentionDays ?? resolveRetentionDays(guard, dataDir), now);
      if (pruned.length > 0) {
        appendAuditLine(auditFile, { event: "profile_snapshot_pruned", why, pruned: pruned.length, files: pruned.slice(0, 20) });
      }
    }
  } catch (e) {
    try {
      appendAuditLine(auditFile, { event: "profile_snapshot_failed", why, error: String(e).slice(0, 160) });
    } catch {
    }
  }
}

export {
  minutesOfDay,
  inHhMmWindow,
  localDayKey,
  SNAPSHOT_THRESHOLD,
  SNAPSHOT_RETENTION_DAYS,
  resolveRetentionDays,
  snapshotDue,
  snapshotProfile,
  pruneSnapshots,
  snapshotIfDue
};
//# sourceMappingURL=chunk-35V676PI.js.map