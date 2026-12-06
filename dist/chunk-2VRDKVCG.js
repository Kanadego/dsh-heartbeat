import {
  ARCHIVE_PREFIX,
  SNAPSHOT_ARCHIVE_NAME_RE,
  SNAPSHOT_ARCHIVE_PREFIX,
  journalFilePath,
  listSnapshots,
  replayJournal,
  snapshotFilePath
} from "./chunk-ERRPMYKB.js";
import {
  saveJson
} from "./chunk-GOLMRQRW.js";
import {
  atomicWriteFileSync
} from "./chunk-66IUDHCY.js";

// src/profile/snapshot.ts
import fs3 from "fs";
import path3 from "path";

// src/core/audit-log.ts
import fs from "fs";
import path from "path";
function appendAuditLine(file, event) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const line = JSON.stringify({ ts: event.ts ?? (/* @__PURE__ */ new Date()).toISOString(), ...event });
    fs.appendFileSync(file, line + "\n", "utf8");
    return true;
  } catch (e) {
    process.stderr.write(`[heartbeat] audit append failed: ${file}: ${String(e)}
`);
    return false;
  }
}
function readAuditLines(file) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  const raw = fs.readFileSync(file, "utf8");
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      out.push({ ts: "", corrupt: true, raw: trimmed.slice(0, 200) });
    }
  }
  return out;
}
function pruneAuditFile(file, maxAgeMs, now = Date.now()) {
  if (!fs.existsSync(file)) return 0;
  const lines = readAuditLines(file);
  const kept = lines.filter((e) => {
    const ev = e;
    const ts = Date.parse(ev.ts ?? "");
    if (!Number.isFinite(ts)) return true;
    return now - ts <= maxAgeMs;
  });
  const removed = lines.length - kept.length;
  if (removed === 0) return 0;
  const body = kept.map((e) => JSON.stringify(e)).join("\n");
  atomicWriteFileSync(file, body ? body + "\n" : "");
  return removed;
}

// src/config/load.ts
import fs2 from "fs";
import path2 from "path";

// src/config/schema.ts
var HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
function isPlainObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function fail(msg) {
  throw new Error(`policy: ${msg}`);
}
function assertPolicy(input) {
  if (!isPlainObject(input)) fail("root must be an object");
  const p = input;
  const hb = p.heartbeat;
  if (!isPlainObject(hb)) fail("heartbeat missing");
  if (typeof hb.intervalMin !== "number" || hb.intervalMin < 1 || hb.intervalMin > 1440) {
    fail("heartbeat.intervalMin must be a number in [1, 1440]");
  }
  if (typeof hb.idleMode !== "boolean") fail("heartbeat.idleMode must be boolean");
  if (typeof hb.archiveRotatedHome !== "boolean") fail("heartbeat.archiveRotatedHome must be boolean");
  if (hb.intervalJitterPct !== void 0 && (typeof hb.intervalJitterPct !== "number" || hb.intervalJitterPct < 0 || hb.intervalJitterPct > 50)) {
    fail("heartbeat.intervalJitterPct must be a number in [0, 50]");
  }
  const g = p.gate;
  if (!isPlainObject(g)) fail("gate missing");
  if (typeof g.maxDailySend !== "number" || g.maxDailySend < 0) fail("gate.maxDailySend must be >= 0");
  if (typeof g.cooldownMinutes !== "number" || g.cooldownMinutes < 0) fail("gate.cooldownMinutes must be >= 0");
  const qh = g.quietHours;
  if (!isPlainObject(qh)) fail("gate.quietHours missing");
  if (typeof qh.start !== "string" || !HHMM.test(qh.start) || typeof qh.end !== "string" || !HHMM.test(qh.end)) {
    fail('gate.quietHours must be {start:"HH:MM", end:"HH:MM"}');
  }
  const b = p.browse;
  if (!isPlainObject(b)) fail("browse missing");
  if (!Array.isArray(b.windows) || b.windows.length === 0) fail("browse.windows must be a non-empty array");
  for (const w of b.windows) {
    if (!isPlainObject(w)) fail("browse.windows entries must be objects");
    if (typeof w.start !== "string" || !HHMM.test(w.start) || typeof w.end !== "string" || !HHMM.test(w.end)) {
      fail('browse.windows entries must be {start:"HH:MM", end:"HH:MM"}');
    }
  }
  if (typeof b.minIntervalHours !== "number" || b.minIntervalHours <= 0) fail("browse.minIntervalHours must be > 0");
  if (typeof b.maxSeedsPerVisit !== "number" || b.maxSeedsPerVisit < 1) fail("browse.maxSeedsPerVisit must be >= 1");
  const s = p.seeds;
  if (!isPlainObject(s)) fail("seeds missing");
  if (typeof s.maxActive !== "number" || s.maxActive < 1) fail("seeds.maxActive must be >= 1");
  if (!isPlainObject(s.ttlDays)) fail("seeds.ttlDays missing");
  for (const k of ["news", "fandom", "scene", "promise"]) {
    if (typeof s.ttlDays[k] !== "number") fail(`seeds.ttlDays.${k} missing`);
  }
  if (typeof s.coldBenchDays !== "number") fail("seeds.coldBenchDays missing");
  if (typeof s.archiveCap !== "number" || s.archiveCap < 1) fail("seeds.archiveCap must be >= 1");
  if (typeof s.retireAfterUsed !== "number" || s.retireAfterUsed < 1) fail("seeds.retireAfterUsed must be >= 1");
  if (!isPlainObject(s.scoreWeights)) fail("seeds.scoreWeights missing");
  const pr = p.profile;
  if (!isPlainObject(pr)) fail("profile missing");
  const c = pr.consolidation;
  if (!isPlainObject(c)) fail("profile.consolidation missing");
  if (typeof c.minIntervalHours !== "number" || typeof c.inboxBacklog !== "number") fail("profile.consolidation fields missing");
  if (typeof pr.partitionCap !== "number" || pr.partitionCap < 1) fail("profile.partitionCap must be >= 1");
  if (typeof pr.maxOpsPerRun !== "number" || pr.maxOpsPerRun < 1) fail("profile.maxOpsPerRun must be >= 1");
  const cc = pr.confidenceCap;
  if (!isPlainObject(cc)) fail("profile.confidenceCap missing");
  if (typeof cc.chat !== "number" || typeof cc.screen !== "number" || typeof cc.browse !== "number") {
    fail("profile.confidenceCap fields missing");
  }
  if (typeof pr.volatileDays !== "number" || pr.volatileDays < 1) fail("profile.volatileDays must be >= 1");
  if (typeof pr.stableLowActivityDays !== "number" || pr.stableLowActivityDays < 1) fail("profile.stableLowActivityDays must be >= 1");
  if (typeof pr.psyEnabled !== "boolean") fail("profile.psyEnabled must be boolean");
  const ob = p.observe;
  if (!isPlainObject(ob)) fail("observe missing");
  if (typeof ob.maxChars !== "number" || ob.maxChars < 20 || ob.maxChars > 2e3) fail("observe.maxChars must be in [20, 2000]");
  if (typeof ob.perBeat !== "number" || ob.perBeat < 1 || ob.perBeat > 100) fail("observe.perBeat must be in [1, 100]");
  if (p.bindings !== void 0) {
    if (!isPlainObject(p.bindings)) fail("bindings must be an object when present");
    if (p.bindings.autoObserve !== void 0 && typeof p.bindings.autoObserve !== "boolean") {
      fail("bindings.autoObserve must be boolean when present");
    }
  }
  if (!isPlainObject(p.weekly)) fail("weekly missing");
  if (typeof p.weekly.enabled !== "boolean") fail("weekly.enabled must be boolean");
  if (typeof p.weekly.keepReports !== "number" || p.weekly.keepReports < 1 || p.weekly.keepReports > 52) {
    fail("weekly.keepReports must be a number in [1, 52]");
  }
  const r = p.retention;
  if (!isPlainObject(r)) fail("retention missing");
  if (typeof r.envPulseHours !== "number" || typeof r.decisionLogDays !== "number") fail("retention fields missing");
  if (p.sources !== void 0) {
    if (!isPlainObject(p.sources)) fail("sources must be an object when present");
    const bili = p.sources.bilibili;
    if (bili !== void 0) {
      if (!isPlainObject(bili)) fail("sources.bilibili must be an object when present");
      if (bili.enabled !== void 0 && typeof bili.enabled !== "boolean") {
        fail("sources.bilibili.enabled must be boolean when present");
      }
      if (bili.cookieFile !== void 0 && typeof bili.cookieFile !== "string") {
        fail("sources.bilibili.cookieFile must be a string when present");
      }
    }
  }
}
function deepMerge(base, override) {
  if (!isPlainObject(base) || !isPlainObject(override)) {
    return override === void 0 ? base : override;
  }
  const out = { ...base };
  for (const [k, v] of Object.entries(override)) {
    out[k] = v === void 0 ? base[k] : deepMerge(base[k], v);
  }
  return out;
}

// src/config/load.ts
var USER_POLICY_FILE = "policy.json";
function loadPolicy(guard, configDir, settingsDir) {
  const factoryPath = path2.join(configDir, "policy.json");
  let factoryRaw;
  try {
    factoryRaw = JSON.parse(fs2.readFileSync(factoryPath, "utf8"));
  } catch (e) {
    throw new Error(`factory policy unreadable at ${factoryPath}: ${String(e)}`);
  }
  assertPolicy(factoryRaw);
  const userPath = guard.assert(path2.join(settingsDir, USER_POLICY_FILE));
  let merged = factoryRaw;
  if (fs2.existsSync(userPath)) {
    try {
      const userRaw = JSON.parse(fs2.readFileSync(userPath, "utf8"));
      merged = deepMerge(factoryRaw, userRaw);
    } catch (e) {
      throw new Error(`user policy layer unparseable at ${userPath}: ${String(e)}`);
    }
  }
  assertPolicy(merged);
  return merged;
}
function updateUserPolicy(guard, settingsDir, patch) {
  const userPath = guard.assert(path2.join(settingsDir, USER_POLICY_FILE));
  let user = {};
  try {
    user = JSON.parse(fs2.readFileSync(userPath, "utf8"));
    if (!user || typeof user !== "object" || Array.isArray(user)) user = {};
  } catch {
    user = {};
  }
  const merged = deepMerge(user, patch);
  fs2.mkdirSync(path2.dirname(userPath), { recursive: true });
  atomicWriteFileSync(userPath, JSON.stringify(merged, null, 2) + "\n");
  return merged;
}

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
  const file = path3.join(dataDir, "settings", USER_POLICY_FILE);
  let raw;
  try {
    raw = JSON.parse(fs3.readFileSync(guard.assert(file), "utf8"));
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
    const raw = fs3.readFileSync(guard.assert(journalFilePath(dataDir)), "utf8");
    lines = raw.split("\n").filter((l) => l.trim()).length;
  } catch {
    return { needed: false, lines: 0 };
  }
  return { needed: lines >= threshold, lines };
}
function snapshotProfile(guard, dataDir, now = Date.now()) {
  const journalFile = journalFilePath(dataDir);
  let raw = "";
  try {
    raw = fs3.readFileSync(guard.assert(journalFile), "utf8");
  } catch {
    return { ok: false, reason: "no journal" };
  }
  const liveRecords = raw.split("\n").filter((l) => l.trim());
  if (liveRecords.length === 0) return { ok: false, reason: "journal empty, nothing to fold" };
  const replayed = replayJournal(guard, dataDir);
  const lastTs = lastRecordTs(raw) ?? new Date(now).toISOString();
  const snapshot = {
    version: 1,
    baselineTs: lastTs,
    recordsFolded: replayed.records,
    doc: replayed.doc
  };
  saveJson(guard, snapshotFilePath(dataDir), snapshot);
  const parsedTs = Date.parse(lastTs);
  const baselineMs = Number.isFinite(parsedTs) ? parsedTs : now;
  const archiveName = `${SNAPSHOT_ARCHIVE_PREFIX}${baselineMs}.json`;
  saveJson(guard, path3.join(dataDir, archiveName), snapshot);
  try {
    const keepDay = localDayKey(new Date(baselineMs));
    for (const f of fs3.readdirSync(guard.assert(dataDir))) {
      if (f === archiveName || !SNAPSHOT_ARCHIVE_NAME_RE.test(f)) continue;
      const ms = Number(f.slice(SNAPSHOT_ARCHIVE_PREFIX.length, -".json".length));
      if (Number.isFinite(ms) && localDayKey(new Date(ms)) === keepDay) {
        fs3.rmSync(guard.assert(path3.join(dataDir, f)), { force: true });
      }
    }
  } catch {
  }
  const stamp = new Date(now).toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const archiveFile = `${ARCHIVE_PREFIX}${stamp}.jsonl`;
  fs3.writeFileSync(path3.join(dataDir, archiveFile), liveRecords.join("\n") + "\n", "utf8");
  fs3.writeFileSync(guard.assert(journalFile), "", "utf8");
  return {
    ok: true,
    baselineTs: lastTs,
    folded: replayed.records,
    archiveFile,
    liveRemaining: 0,
    snapshotArchive: archiveName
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
    for (const f of fs3.readdirSync(guard.assert(dataDir))) {
      if (!SNAPSHOT_ARCHIVE_NAME_RE.test(f)) continue;
      const ms = Number(f.slice(SNAPSHOT_ARCHIVE_PREFIX.length, -".json".length));
      if (!Number.isFinite(ms) || ms >= cutoff) continue;
      try {
        fs3.rmSync(guard.assert(path3.join(dataDir, f)), { force: true });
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
  appendAuditLine,
  readAuditLines,
  pruneAuditFile,
  deepMerge,
  loadPolicy,
  updateUserPolicy,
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
//# sourceMappingURL=chunk-2VRDKVCG.js.map