import {
  inHhMmWindow,
  localDayKey,
  minutesOfDay
} from "./chunk-U6MFHXI6.js";
import {
  appendAuditLine,
  isActive,
  isClosed,
  loadProfile,
  loadProjectsState,
  profileFilePath
} from "./chunk-VTB5FOTT.js";
import {
  loadEncryptedText,
  loadJson,
  readText,
  saveEncryptedText,
  saveJson,
  withFileLock,
  workspace,
  writeText
} from "./chunk-NIZMKK7U.js";
import {
  atomicCreateFileSync,
  atomicWriteJsonSync
} from "./chunk-66IUDHCY.js";

// src/notify/notify.ts
import path from "path";

// src/core/ps.ts
import { execFile } from "child_process";
function runPowerShell(args, timeoutMs, signal) {
  if (signal?.aborted) return Promise.resolve({ status: 1, stdout: "", stderr: "aborted" });
  if (process.platform !== "win32") {
    return Promise.resolve({ status: 1, stdout: "", stderr: `powershell unavailable on ${process.platform}` });
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = (r) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve(r);
    };
    const onAbort = () => {
      try {
        child.kill();
      } catch {
      }
      done({ status: 1, stdout: "", stderr: "aborted" });
    };
    const child = execFile(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", ...args],
      { timeout: timeoutMs, encoding: "utf8", windowsHide: true },
      (err, stdout, stderr) => {
        const code = err?.code;
        const status = err ? typeof code === "number" ? code : 1 : 0;
        done({ status, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      }
    );
    child.on("error", () => {
    });
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
function runPowerShellFile(script, args, timeoutMs, signal) {
  return runPowerShell(["-File", script, ...args], timeoutMs, signal);
}

// src/notify/notify.ts
async function runNotify(paths, args) {
  const r = await runPowerShellFile(path.join(paths.assetsDir, "notify.ps1"), args, 2e4);
  return { status: r.status, out: `${r.stdout}${r.stderr}`.trim() };
}
async function ensureRegistered(paths) {
  const check = await runNotify(paths, ["-Check"]);
  if (/REGISTERED: yes/.test(check.out)) return true;
  const reg = await runNotify(paths, ["-RegisterOnly"]);
  return reg.status === 0;
}
async function sendNewMessageHint(paths) {
  const r = await runNotify(paths, ["-Title", "Heartbeat", "-Message", "\u6709\u65B0\u6D88\u606F"]);
  return r.status === 0 && /TOAST_SENT/.test(r.out);
}
async function sendWeeklyReadyHint(paths) {
  const r = await runNotify(paths, ["-Title", "\u5FC3\u8DF3\u5468\u62A5", "-Message", "\u672C\u671F\u5468\u62A5\u5DF2\u751F\u6210"]);
  return r.status === 0 && /TOAST_SENT/.test(r.out);
}

// src/seeds/pool.ts
import path2 from "path";

// src/seeds/types.ts
function emptySeedDb() {
  return { seq: 0, seeds: [] };
}
var SEED_SOURCE_DEFAULT_CONFIDENCE = {
  hand: 1,
  profile: 0.7,
  chat: 0.6,
  screen: 0.4,
  browse: 0.4,
  bilibili: 0.4
};

// src/seeds/pool.ts
var DAY_MS = 864e5;
var NO_AUDIT = () => {
};
function emit(audit, entry) {
  try {
    audit(entry);
  } catch {
  }
}
var SEED_CATEGORY_CAPS = { topic: 16, chat: 14 };
var SEED_SOURCE_CAPS = { bilibili: 6 };
var CATEGORY_VALUES = ["topic", "chat"];
function normalizeCategory(v) {
  return typeof v === "string" && CATEGORY_VALUES.includes(v) ? v : "topic";
}
var SEED_SIMILARITY_THRESHOLD = 0.85;
var DEDUP_ARCHIVE_WINDOW_MS = 30 * DAY_MS;
var DEDUP_ARCHIVE_MAX = 50;
var DEDUP_SIMILAR_MIN_CHARS = 12;
function normalizeSeedText(s) {
  return s.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}
function seedSimilarity(a, b) {
  const na = normalizeSeedText(a);
  const nb = normalizeSeedText(b);
  if (na === nb) return 1;
  if (na.length < 2 || nb.length < 2) return 0;
  const gramCount = (t) => {
    const m = /* @__PURE__ */ new Map();
    for (let i = 0; i < t.length - 1; i++) {
      const g = t.slice(i, i + 2);
      m.set(g, (m.get(g) ?? 0) + 1);
    }
    return m;
  };
  const A = gramCount(na);
  const B = gramCount(nb);
  let inter = 0;
  let sizeA = 0;
  let sizeB = 0;
  for (const c of A.values()) sizeA += c;
  for (const c of B.values()) sizeB += c;
  for (const [g, c] of A) inter += Math.min(c, B.get(g) ?? 0);
  return 2 * inter / (sizeA + sizeB);
}
function recentArchived(db, now) {
  return archivedSeeds(db).filter((s) => now - parseIso(s.retiredAt ?? "") <= DEDUP_ARCHIVE_WINDOW_MS).sort((a, b) => parseIso(b.retiredAt ?? "") - parseIso(a.retiredAt ?? "")).slice(0, DEDUP_ARCHIVE_MAX);
}
var TTL_KEYS = ["news", "fandom", "scene", "promise"];
function normalizeTag(tag) {
  if (tag && TTL_KEYS.includes(tag)) return tag;
  return "scene";
}
function parseIso(v) {
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : 0;
}
function seedsFilePath(dataDir) {
  return path2.join(dataDir, "seeds.jsonl");
}
function loadPool(guard, file) {
  const raw = loadEncryptedText(guard, file);
  if (raw === null) return emptySeedDb();
  const db = emptySeedDb();
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (typeof obj.id === "string" && obj.id.startsWith("s")) {
        obj.category = normalizeCategory(obj.category);
        db.seeds.push(obj);
        const n = Number(obj.id.slice(1));
        if (Number.isFinite(n) && n > db.seq) db.seq = n;
      }
    } catch {
    }
  }
  return db;
}
function savePool(guard, file, db) {
  const body = db.seeds.map((s) => JSON.stringify(s)).join("\n");
  saveEncryptedText(guard, file, body ? body + "\n" : "");
}
function update(guard, file, fn) {
  return withFileLock(file, () => fn(loadPool(guard, file)));
}
var activeSeeds = (db) => db.seeds.filter((s) => s.status === "active");
var archivedSeeds = (db) => db.seeds.filter((s) => s.status === "archived");
function evictionScore(seed, policy, now) {
  const ttlDays = policy.seeds.ttlDays[seed.tag] || 14;
  const daysStale = Math.max(0, (now - parseIso(seed.lastEvidenceAt)) / DAY_MS);
  const freshness = Math.max(0, 1 - daysStale / ttlDays);
  const unused = seed.used === 0 ? 1 : 1 / seed.used;
  const w = policy.seeds.scoreWeights;
  return freshness * w.freshness + unused * w.unused + seed.confidence * w.confidence;
}
function pickEvictionVictim(db, policy, now, category, source) {
  const actives = activeSeeds(db).filter(
    (s) => (category === void 0 || normalizeCategory(s.category) === category) && (source === void 0 || s.source === source)
  );
  if (actives.length === 0) return null;
  const unprotected = actives.filter((s) => !s.protected);
  const candidates = unprotected.length > 0 ? unprotected : actives;
  let worst = null;
  let worstScore = Number.POSITIVE_INFINITY;
  for (const s of candidates) {
    const score = evictionScore(s, policy, now);
    if (score < worstScore) {
      worstScore = score;
      worst = s;
    }
  }
  return worst;
}
function archiveSeed(seed, reason, now) {
  seed.status = "archived";
  seed.retireReason = reason;
  seed.retiredAt = new Date(now).toISOString();
}
function retireLimit(s, policy) {
  return normalizeCategory(s.category) === "chat" ? 1 : policy.seeds.retireAfterUsed;
}
function isConsumed(s, policy, prevUsedAt, sinceEvidence) {
  if (s.used < retireLimit(s, policy)) return false;
  return !(prevUsedAt > 0 && sinceEvidence > prevUsedAt);
}
function addSeed(guard, file, policy, input, now = Date.now(), audit = NO_AUDIT) {
  return withFileLock(file, () => addSeedLocked(guard, file, policy, input, now, audit));
}
function addSeedLocked(guard, file, policy, input, now, audit) {
  const db = loadPool(guard, file);
  const text = input.text.trim();
  if (!text) throw new Error("seed text must not be empty");
  const tag = normalizeTag(input.tag);
  const source = input.source ?? "chat";
  const category = normalizeCategory(input.category ?? (source === "chat" ? "chat" : "topic"));
  const confidence = input.confidence ?? SEED_SOURCE_DEFAULT_CONFIDENCE[source];
  const textNorm = normalizeSeedText(text);
  for (const cand of [...activeSeeds(db), ...recentArchived(db, now)]) {
    if (cand.text === text) {
      emit(audit, { event: "seed_duplicate", id: cand.id, reason: "exact" });
      return { kind: "duplicate", seed: cand, reason: "exact" };
    }
    const candNorm = normalizeSeedText(cand.text);
    if (candNorm === textNorm) {
      emit(audit, { event: "seed_duplicate", id: cand.id, reason: "normalized", similarity: 1 });
      return { kind: "duplicate", seed: cand, reason: "normalized" };
    }
    if (textNorm.length < DEDUP_SIMILAR_MIN_CHARS || candNorm.length < DEDUP_SIMILAR_MIN_CHARS) continue;
    const sim = seedSimilarity(cand.text, text);
    if (sim <= SEED_SIMILARITY_THRESHOLD) continue;
    emit(audit, { event: "seed_duplicate", id: cand.id, reason: "similar", similarity: Number(sim.toFixed(3)) });
    return { kind: "duplicate", seed: cand, reason: "similar" };
  }
  const nowIso = new Date(now).toISOString();
  const ttlDays = input.ttlDaysOverride ?? (policy.seeds.ttlDays[tag] || 14);
  const ttlMs = ttlDays * DAY_MS;
  const sameTopic = activeSeeds(db).filter((s) => s.topic === (input.topic ?? text.slice(0, 24)));
  let seed;
  if (sameTopic.length > 0 && !input.noMerge) {
    const kept = sameTopic[0];
    kept.text = text;
    kept.tag = tag;
    kept.source = source;
    kept.category = normalizeCategory(input.category ?? kept.category ?? category);
    kept.confidence = Math.max(kept.confidence, confidence);
    kept.used = sameTopic.reduce((acc, s) => acc + s.used, 0);
    kept.lastEvidenceAt = [kept.lastEvidenceAt, nowIso, ...sameTopic.map((s) => s.lastEvidenceAt)].reduce((a, b) => parseIso(b) > parseIso(a) ? b : a);
    kept.expiresAt = new Date(Math.max(parseIso(kept.expiresAt), now + ttlMs)).toISOString();
    if (input.observedAt && (!kept.observedAt || parseIso(input.observedAt) > parseIso(kept.observedAt))) {
      kept.observedAt = input.observedAt;
    }
    const mergeBvid = input.bvid?.trim();
    if (mergeBvid && !kept.bvid) kept.bvid = mergeBvid;
    kept.protected = kept.protected || source === "hand" || source === "profile" && confidence >= 0.7;
    for (const extra of sameTopic.slice(1)) {
      extra.status = "archived";
      extra.retireReason = "completed";
      extra.retiredAt = nowIso;
      emit(audit, { event: "seed_retired", id: extra.id, reason: "completed", via: "merge", into: kept.id });
    }
    seed = kept;
    if (activeSeeds(db).length > policy.seeds.maxActive) {
      const victim = pickEvictionVictim(db, policy, now, normalizeCategory(kept.category));
      if (victim && victim.id !== kept.id) {
        archiveSeed(victim, "pool_cap", now);
        emit(audit, { event: "seed_added", id: kept.id, kind: "merged", tag: kept.tag, source: kept.source, category: kept.category, confidence: kept.confidence, mergedFrom: sameTopic.length - 1 });
        emit(audit, { event: "seed_retired", id: victim.id, reason: "pool_cap", via: "merge", into: kept.id });
        savePool(guard, file, db);
        return { kind: "merged", seed: kept, evicted: victim };
      }
    }
    emit(audit, { event: "seed_added", id: kept.id, kind: "merged", tag: kept.tag, source: kept.source, category: kept.category, confidence: kept.confidence, mergedFrom: sameTopic.length - 1 });
    savePool(guard, file, db);
    return { kind: "merged", seed: kept };
  }
  const sourceVictims = [];
  const sourceCap = SEED_SOURCE_CAPS[source];
  if (sourceCap !== void 0) {
    while (activeSeeds(db).filter((s) => s.source === source).length >= sourceCap) {
      const victim = pickEvictionVictim(db, policy, now, void 0, source);
      if (!victim) break;
      archiveSeed(victim, "source_cap", now);
      sourceVictims.push(victim);
    }
  }
  let evicted;
  if (sourceVictims.length > 0) {
    evicted = sourceVictims[sourceVictims.length - 1];
  } else {
    const catCount = activeSeeds(db).filter((s) => normalizeCategory(s.category) === category).length;
    if (catCount >= SEED_CATEGORY_CAPS[category]) {
      const victim = pickEvictionVictim(db, policy, now, category);
      if (victim) {
        archiveSeed(victim, "pool_cap", now);
        evicted = victim;
      }
    }
    if (!evicted && activeSeeds(db).length >= policy.seeds.maxActive) {
      const victim = pickEvictionVictim(db, policy, now, category);
      if (victim) {
        archiveSeed(victim, "pool_cap", now);
        evicted = victim;
      }
    }
  }
  db.seq += 1;
  seed = {
    id: `s${db.seq}`,
    text,
    topic: input.topic ?? text.slice(0, 24),
    tag,
    source,
    category,
    confidence,
    protected: source === "hand" || source === "profile" && confidence >= 0.7,
    used: 0,
    bornAt: nowIso,
    expiresAt: new Date(now + ttlMs).toISOString(),
    ...input.ttlDaysOverride !== void 0 ? { ttlDaysOverride: input.ttlDaysOverride } : {},
    ...input.observedAt ? { observedAt: input.observedAt } : {},
    ...input.bvid?.trim() ? { bvid: input.bvid.trim() } : {},
    lastUsedAt: null,
    lastEvidenceAt: nowIso,
    status: "active"
  };
  db.seeds.push(seed);
  emit(audit, { event: "seed_added", id: seed.id, kind: "added", tag: seed.tag, source: seed.source, category: seed.category, confidence: seed.confidence });
  for (const victim of sourceVictims) {
    emit(audit, { event: "seed_retired", id: victim.id, reason: "source_cap", via: "add", into: seed.id });
  }
  if (evicted && sourceVictims.length === 0) {
    emit(audit, { event: "seed_retired", id: evicted.id, reason: "pool_cap", via: "add", into: seed.id });
  }
  savePool(guard, file, db);
  return { kind: "added", seed, evicted };
}
function gcPool(guard, file, policy, now = Date.now(), audit = NO_AUDIT) {
  return update(guard, file, (db) => {
    const report = { consumed: 0, expired: 0, coldBench: 0, activeAfter: 0, archiveTrimmed: 0 };
    for (const s of activeSeeds(db)) {
      const ageMs = now - parseIso(s.bornAt);
      const sinceEvidence = parseIso(s.lastEvidenceAt);
      const sinceUsed = s.lastUsedAt ? parseIso(s.lastUsedAt) : 0;
      if (isConsumed(s, policy, sinceUsed, sinceEvidence)) {
        archiveSeed(s, "consumed", now);
        report.consumed += 1;
        emit(audit, { event: "seed_retired", id: s.id, reason: "consumed", via: "gc", used: s.used });
      } else if (now > parseIso(s.expiresAt)) {
        archiveSeed(s, "expired", now);
        report.expired += 1;
        emit(audit, { event: "seed_retired", id: s.id, reason: "expired", via: "gc", used: s.used });
      } else if (s.used === 0 && ageMs >= policy.seeds.coldBenchDays * DAY_MS) {
        archiveSeed(s, "cold_bench", now);
        report.coldBench += 1;
        emit(audit, { event: "seed_retired", id: s.id, reason: "cold_bench", via: "gc", used: s.used });
      }
    }
    const archived = db.seeds.filter((s) => s.status === "archived");
    if (archived.length > policy.seeds.archiveCap) {
      const drop = [...archived].sort((a, b) => parseIso(a.retiredAt ?? "") - parseIso(b.retiredAt ?? "")).slice(0, archived.length - policy.seeds.archiveCap);
      const dropped = new Set(drop.map((s) => s.id));
      db.seeds = db.seeds.filter((s) => !dropped.has(s.id));
      report.archiveTrimmed = drop.length;
      emit(audit, { event: "seed_archive_trimmed", count: drop.length, ids: drop.slice(0, 50).map((s) => s.id) });
    }
    report.activeAfter = activeSeeds(db).length;
    savePool(guard, file, db);
    return report;
  });
}
function surfaceSeed(guard, file, policy, id, now = Date.now(), audit = NO_AUDIT) {
  return update(guard, file, (db) => {
    const s = db.seeds.find((x) => x.id === id && x.status === "active");
    if (!s) return null;
    const prevUsedAt = s.lastUsedAt ? parseIso(s.lastUsedAt) : 0;
    s.used += 1;
    s.lastUsedAt = new Date(now).toISOString();
    if (isConsumed(s, policy, prevUsedAt, parseIso(s.lastEvidenceAt))) {
      archiveSeed(s, "consumed", now);
      emit(audit, { event: "seed_retired", id: s.id, reason: "consumed", via: "surface", used: s.used });
    }
    savePool(guard, file, db);
    return s;
  });
}
function archiveSeedById(guard, file, id, reason = "completed", now = Date.now(), audit = NO_AUDIT) {
  return update(guard, file, (db) => {
    const s = db.seeds.find((x) => x.id === id && x.status === "active");
    if (!s) return null;
    archiveSeed(s, reason, now);
    emit(audit, { event: "seed_retired", id: s.id, reason, via: "manual" });
    savePool(guard, file, db);
    return s;
  });
}
function restoreSeed(guard, file, policy, id, now = Date.now(), audit = NO_AUDIT) {
  return update(guard, file, (db) => {
    const s = db.seeds.find((x) => x.id === id && x.status === "archived");
    if (!s) return { ok: false, reason: "archived seed not found" };
    const category = normalizeCategory(s.category);
    const catCap = SEED_CATEGORY_CAPS[category];
    const inCategory = activeSeeds(db).filter((x) => normalizeCategory(x.category) === category).length;
    if (inCategory >= catCap) {
      return { ok: false, reason: `category full (${category}: ${catCap}); archive something in it first` };
    }
    if (activeSeeds(db).length >= policy.seeds.maxActive) {
      return { ok: false, reason: `pool full (${policy.seeds.maxActive}); archive something first` };
    }
    s.status = "active";
    s.retireReason = void 0;
    s.retiredAt = void 0;
    s.bornAt = new Date(now).toISOString();
    const restoreTtlDays = s.ttlDaysOverride ?? (policy.seeds.ttlDays[s.tag] || 14);
    s.expiresAt = new Date(now + restoreTtlDays * DAY_MS).toISOString();
    s.lastEvidenceAt = new Date(now).toISOString();
    emit(audit, { event: "seed_restored", id: s.id });
    savePool(guard, file, db);
    return { ok: true, seed: s };
  });
}
function deleteSeed(guard, file, id, audit = NO_AUDIT) {
  return update(guard, file, (db) => {
    const before = db.seeds.length;
    db.seeds = db.seeds.filter((x) => x.id !== id);
    if (db.seeds.length === before) return false;
    emit(audit, { event: "seed_deleted", id });
    savePool(guard, file, db);
    return true;
  });
}

// src/ledger/ledger.ts
import path3 from "path";
import { randomUUID } from "crypto";
var DAY_MS2 = 864e5;
var LEDGER_HEADER = "# \u8D26\u672C\n";
var LEDGER_DONE_HEADER = "# \u8D26\u672C\u5F52\u6863\uFF08\u4E0D\u662F\u8D26\u672C\uFF1A\u8FD9\u91CC\u53EA\u653E\u5DF2\u5B8C\u6210\u7684\u6761\u76EE\uFF09\n\n> \u7531\u5FC3\u8DF3\u81EA\u52A8\u7EF4\u62A4\uFF1A\u8D26\u672C\u91CC\u52FE\u6389\u7684\u6761\u76EE\u4F1A\u4ECE ledger.md \u6458\u51FA\u6765\uFF0C\u539F\u6837\u8FFD\u52A0\u5230\u8FD9\u91CC\uFF1B\u624B\u7F16\u4E0D\u4F1A\u88AB\u8986\u76D6\u3002\n";
var CORRECTIONS_HEADER = "# \u9519\u9898\u672C\n";
var CORRECTIONS_DONE_HEADER = "# \u9519\u9898\u672C\u5F52\u6863\uFF08\u4E0D\u662F\u9519\u9898\u672C\uFF1A\u8FD9\u91CC\u53EA\u653E\u5DF2\u590D\u76D8\u7684\u6761\u76EE\uFF09\n\n> \u7531\u5FC3\u8DF3\u81EA\u52A8\u7EF4\u62A4\uFF1A\u9519\u9898\u672C\u91CC\u52FE\u6389\u7684\u6761\u76EE\u4F1A\u4ECE corrections.md \u6458\u51FA\u6765\uFF0C\u539F\u6837\u8FFD\u52A0\u5230\u8FD9\u91CC\uFF1B\u624B\u7F16\u4E0D\u4F1A\u88AB\u8986\u76D6\u3002\n";
function ledgerFilePath(dataDir) {
  return path3.join(dataDir, "ledger.md");
}
function ledgerDoneFilePath(dataDir) {
  return path3.join(dataDir, "ledger-done.md");
}
function correctionsFilePath(dataDir) {
  return path3.join(dataDir, "corrections.md");
}
function correctionsDoneFilePath(dataDir) {
  return path3.join(dataDir, "corrections-done.md");
}
function doneFilePathFor(file) {
  const ext = path3.extname(file);
  return `${file.slice(0, file.length - ext.length)}-done${ext}`;
}
function doneHeaderFor(file) {
  return path3.basename(file).toLowerCase().startsWith("corrections") ? CORRECTIONS_DONE_HEADER : LEDGER_DONE_HEADER;
}
var LINE_RE = /^- \[(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})\]\[(open|done)\]\[#([^\]\s]+)\] (.*)$/;
function renderEntry(e) {
  return `- [${e.date} ${e.time}][${e.status}][#${e.id}] ${e.text}`;
}
var RETRY_WINDOW_MS = 10 * 6e4;
var RETRY_WALL_GRACE_MS = 60 * 6e4;
var FUTURE_GRACE_MS = 24 * 60 * 6e4;
function completionStamp(e) {
  const [y, mo, d] = e.date.split("-").map(Number);
  const [h, mi] = e.time.split(":").map(Number);
  return Date.UTC(y, mo - 1, d, h, mi);
}
function localWallStamp(now) {
  const d = new Date(now);
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes());
}
function parseLedgerLine(line) {
  const m = LINE_RE.exec(line);
  if (!m) return null;
  return { date: m[1], time: m[2], status: m[3], id: m[4], text: m[5] };
}
function readLedger(guard, file, header = LEDGER_HEADER) {
  const raw = readText(guard, file, header);
  const lines = raw.split("\n");
  const entries = [];
  const rawLines = [];
  for (const line of lines) {
    const e = parseLedgerLine(line);
    if (e) entries.push(e);
    rawLines.push(line);
  }
  return { header: lines[0] ?? header, entries, rawLines };
}
function seedBookFile(guard, file, header) {
  try {
    atomicCreateFileSync(guard.assert(file), header);
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
}
function appendEntry(guard, file, text, now = Date.now(), header = LEDGER_HEADER) {
  const textTrimmed = text.trim();
  if (!textTrimmed) throw new Error("ledger entry must not be empty");
  return withFileLock(file, () => {
    const d = new Date(now);
    const pad = (n) => String(n).padStart(2, "0");
    const entry = {
      id: randomUUID().slice(0, 6),
      date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
      time: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
      status: "open",
      text: textTrimmed.replace(/\r?\n/g, " ")
    };
    const { rawLines } = readLedger(guard, file, header);
    rawLines.push(renderEntry(entry));
    writeText(guard, file, rawLines.join("\n").replace(/\n*$/, "\n"));
    return entry;
  });
}
function appendArchiveLines(guard, file, header, lines, now = Date.now(), onDedupe) {
  if (lines.length === 0) return 0;
  const { rawLines, entries } = readLedger(guard, file, header);
  const rawSeen = new Set(rawLines);
  const archived = entries.filter((e) => e.status === "done");
  const nowWall = localWallStamp(now);
  const fresh = lines.filter((line) => {
    const e = parseLedgerLine(line);
    if (!e) {
      if (rawSeen.has(line)) return false;
      rawSeen.add(line);
      return true;
    }
    const stamp = completionStamp(e);
    let hit = null;
    for (const x of archived) {
      if (x.id !== e.id || x.text !== e.text || x.status !== e.status) continue;
      const stampX = completionStamp(x);
      if (stampX === stamp) {
        hit = { id: e.id, reason: "same-stamp", date: x.date, time: x.time };
        break;
      }
      const delta = nowWall - stampX;
      if (delta < 0) {
        if (delta >= -FUTURE_GRACE_MS) {
          hit = { id: e.id, reason: "future-stamp", date: x.date, time: x.time };
          break;
        }
        continue;
      }
      if (delta <= RETRY_WINDOW_MS) {
        hit = { id: e.id, reason: "retry-window", date: x.date, time: x.time };
        break;
      }
      if (delta <= RETRY_WINDOW_MS + RETRY_WALL_GRACE_MS) {
        hit = { id: e.id, reason: "retry-window-extended", date: x.date, time: x.time };
        break;
      }
    }
    if (hit) {
      onDedupe?.(hit);
      return false;
    }
    archived.push(e);
    return true;
  });
  if (fresh.length === 0) return 0;
  const out = rawLines.concat(fresh);
  writeText(guard, file, out.join("\n").replace(/\n*$/, "\n"));
  return fresh.length;
}
var HEX_ID_RE = /^[0-9a-f]{6}$/;
function markDone(guard, file, key, now = Date.now(), doneFile = doneFilePathFor(file), doneHeader = doneHeaderFor(file), audit) {
  return withFileLock(file, () => {
    const { rawLines, entries } = readLedger(guard, file);
    const target = entries.find((e) => e.status === "open" && (e.id === key || e.text.includes(key)));
    if (!target) return null;
    const d = new Date(now);
    const pad = (n) => String(n).padStart(2, "0");
    const doneDate = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const doneTime = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const isTargetRow = (line) => {
      const e = parseLedgerLine(line);
      return e !== null && e.status === "open" && e.id === target.id && e.text === target.text;
    };
    const targetIndex = rawLines.findIndex(isTargetRow);
    const doneLine = renderEntry({
      ...parseLedgerLine(rawLines[targetIndex]),
      status: "done",
      date: doneDate,
      time: doneTime
    });
    let dedupeHits = [];
    const appended = appendArchiveLines(guard, doneFile, doneHeader, [doneLine], now, (info) => {
      dedupeHits.push(info);
    });
    const out = rawLines.filter((_, i) => i !== targetIndex);
    writeText(guard, file, out.join("\n").replace(/\n*$/, "\n"));
    if (appended === 0 && dedupeHits.length > 0) {
      const hit = dedupeHits[0];
      audit?.({
        event: "book_done_deduped",
        // Hand-written ids may carry personal text; only generated 6-hex ids
        // are audited (the archive file name locates the row regardless).
        ...HEX_ID_RE.test(target.id) ? { id: target.id } : {},
        archive: path3.basename(doneFile),
        // The matched archive row's OWN stamp locates the swallowed line; the
        // done stamp below is this retry's fresh minute, useless for finding
        // the row it deduped against (N16② review 低4).
        rowDate: hit.date,
        rowTime: hit.time,
        doneDate,
        doneTime,
        reason: hit.reason
      });
    }
    return target;
  });
}
function recentDone(guard, doneFile, sinceMs, limit = 2, now = Date.now()) {
  let entries = [];
  try {
    entries = readLedger(guard, doneFile, LEDGER_DONE_HEADER).entries;
  } catch {
    return [];
  }
  const stamped = [];
  for (const e of entries) {
    if (e.status !== "done") continue;
    const t = ledgerDoneStampMs(e);
    if (t === null || t <= sinceMs || t > now) continue;
    stamped.push({ entry: e, t });
  }
  stamped.sort((a, b) => b.t - a.t);
  return stamped.slice(0, Math.max(0, Math.floor(limit))).map((x) => x.entry);
}
function ledgerDoneStampMs(e) {
  const [y, mo, d] = e.date.split("-").map(Number);
  const [h, mi] = e.time.split(":").map(Number);
  if (![y, mo, d, h, mi].every((n) => typeof n === "number" && Number.isFinite(n))) return null;
  const dt = new Date(y, mo - 1, d, h, mi, 0, 0);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d || dt.getHours() !== h || dt.getMinutes() !== mi) return null;
  return dt.getTime();
}
function scanPending(guard, file, now = Date.now()) {
  const { entries } = readLedger(guard, file);
  return entries.filter((e) => e.status === "open").sort((a, b) => a.date < b.date ? -1 : 1);
}
function pendingOlderThan(guard, file, days, now = Date.now()) {
  const cutoff = localDayKey(new Date(now - days * DAY_MS2));
  return scanPending(guard, file, now).filter((e) => e.date <= cutoff);
}

// src/browse/browse.ts
import fs from "fs";
import path5 from "path";

// src/browse/preference.ts
import path4 from "path";
var DAY_MS3 = 864e5;
var W_MIN = 0.5;
var W_MAX = 2;
var SMOOTH_ADOPTED = 1;
var SMOOTH_DELIVERED = 4;
var DECAY_HALF_LIFE_DAYS = 30;
function preferenceFilePath(dataDir) {
  return path4.join(dataDir, "preference.json");
}
function num(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}
function sanitizeTopicPref(raw) {
  if (!raw || typeof raw !== "object") return null;
  const t = raw;
  if (!Number.isFinite(Number(t.delivered)) || !Number.isFinite(Number(t.adopted))) return null;
  const delivered = Math.floor(num(t.delivered));
  return {
    delivered,
    adopted: Math.min(delivered, Math.floor(num(t.adopted))),
    lastDeliveredAt: num(t.lastDeliveredAt),
    lastAdoptedAt: num(t.lastAdoptedAt)
  };
}
function loadPreference(guard, file) {
  const doc = loadJson(guard, file);
  if (!doc || typeof doc !== "object" || !doc.topics || typeof doc.topics !== "object") {
    return { version: 1, topics: {}, updatedAt: 0 };
  }
  const topics = {};
  for (const [key, raw] of Object.entries(doc.topics)) {
    const t = sanitizeTopicPref(raw);
    if (key && t) topics[key] = t;
  }
  const updatedAt = Number(doc.updatedAt);
  return { version: 1, topics, updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0 };
}
function savePreference(guard, file, state) {
  saveJson(guard, file, state);
}
function recordDelivery(guard, file, opts) {
  const state = loadPreference(guard, file);
  const adopted = new Set(opts.adoptedTopics);
  for (const topic of opts.offeredTopics) {
    if (!topic) continue;
    const t = state.topics[topic] ?? { delivered: 0, adopted: 0, lastDeliveredAt: 0, lastAdoptedAt: 0 };
    t.delivered += 1;
    t.lastDeliveredAt = opts.now;
    if (adopted.has(topic)) {
      t.adopted += 1;
      t.lastAdoptedAt = opts.now;
    }
    state.topics[topic] = t;
  }
  state.updatedAt = opts.now;
  savePreference(guard, file, state);
  return state;
}
function decayed(t, now) {
  const dAgeDays = Math.max(0, now - t.lastDeliveredAt) / DAY_MS3;
  const aAgeDays = Math.max(0, now - t.lastAdoptedAt) / DAY_MS3;
  const dHalf = Math.pow(0.5, dAgeDays / DECAY_HALF_LIFE_DAYS);
  const aHalf = Math.pow(0.5, aAgeDays / DECAY_HALF_LIFE_DAYS);
  return { delivered: t.delivered * dHalf, adopted: t.adopted * aHalf };
}
function preferenceWeight(state, topic, now) {
  const t = state.topics[topic];
  const rate = t ? (() => {
    const d = decayed(t, now);
    return (d.adopted + SMOOTH_ADOPTED) / (d.delivered + SMOOTH_DELIVERED);
  })() : SMOOTH_ADOPTED / SMOOTH_DELIVERED;
  return Math.min(W_MAX, Math.max(W_MIN, rate / (SMOOTH_ADOPTED / SMOOTH_DELIVERED)));
}

// src/browse/project-focus.ts
var HOUR_MS = 36e5;
var DAY_MS4 = 864e5;
var PROJECT_COOLDOWN_HOURS = 72;
var PROJECT_MAX_PER_PROJECT = 3;
var PROJECT_WINDOW_DAYS = 14;
var PROJECT_MAX_PER_DAY = 2;
var PROJECT_RENEW_BOOST_DAYS = 7;
var PROJECT_BOOST = 1.5;
var PROJECT_PICK_P = 0.25;
var KEYWORD_MAX_CHARS = 20;
var KEYWORD_MAX_PER_PROJECT = 2;
var CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/g;
var ZERO_WIDTH = /[\u200B-\u200F\uFEFF]/g;
var QUOTES = /["'`\u2018\u2019\u201C\u201D]/g;
var EDGE_PUNCT = /^[\s\p{P}]+|[\s\p{P}]+$/gu;
function cleanProjectKeyword(raw) {
  if (typeof raw !== "string") return "";
  let s = raw.replace(CONTROL_CHARS, " ").replace(ZERO_WIDTH, "").replace(QUOTES, "");
  s = s.replace(/\s+/g, " ").trim();
  s = s.replace(EDGE_PUNCT, "").trim();
  if (!s) return "";
  const points = Array.from(s);
  if (points.length > KEYWORD_MAX_CHARS) s = points.slice(0, KEYWORD_MAX_CHARS).join("");
  return s.replace(EDGE_PUNCT, "").trim();
}
function deriveProjectKeywords(entry) {
  if (!entry) return [];
  const out = [];
  for (const raw of [entry.topic, entry.subTopic, entry.content]) {
    const word = cleanProjectKeyword(raw);
    if (!word) continue;
    if (out.includes(word)) continue;
    out.push(word);
    if (out.length >= KEYWORD_MAX_PER_PROJECT) break;
  }
  return out;
}
function parseMs(value) {
  if (typeof value !== "string" || value.length === 0) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}
function lastWanderMs(project) {
  const direct = parseMs(project.lastWanderedAt);
  if (direct !== null) return direct;
  let last = null;
  for (const value of project.searches) {
    const ms = parseMs(value);
    if (ms !== null && (last === null || ms > last)) last = ms;
  }
  return last;
}
function renewedWithin(project, since) {
  for (const value of Object.values(project.lastBySource)) {
    const ms = parseMs(value);
    if (ms !== null && ms >= since) return true;
  }
  return false;
}
function projectCandidates(state, profile, now, guard, dataDir) {
  const byId = /* @__PURE__ */ new Map();
  for (const entry of profile.partitions?.projects?.entries ?? []) {
    if (!byId.has(entry.id)) byId.set(entry.id, entry);
  }
  const windowStart = now - PROJECT_WINDOW_DAYS * DAY_MS4;
  const dayStart = now - DAY_MS4;
  const boostStart = now - PROJECT_RENEW_BOOST_DAYS * DAY_MS4;
  let dailyUsed = 0;
  const candidates = [];
  for (const project of state.projects) {
    const searched = project.searches.map(parseMs).filter((ms) => ms !== null);
    for (const ms of searched) {
      if (ms > dayStart) dailyUsed += 1;
    }
    if (isClosed(project)) continue;
    if (!isActive(project, now, guard, dataDir)) continue;
    const entry = byId.get(project.id);
    if (!entry || entry.partition !== "projects" || entry.validTo !== null) continue;
    const lastMs = lastWanderMs(project);
    if (lastMs !== null && now - lastMs < PROJECT_COOLDOWN_HOURS * HOUR_MS) continue;
    let recent = 0;
    for (const ms of searched) {
      if (ms > windowStart) recent += 1;
    }
    if (recent >= PROJECT_MAX_PER_PROJECT) continue;
    const keywords = deriveProjectKeywords(entry);
    if (keywords.length === 0) continue;
    candidates.push({
      id: project.id,
      keywords,
      lastWanderedMs: lastMs ?? 0,
      renewedWithin7d: renewedWithin(project, boostStart)
    });
  }
  candidates.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return {
    candidates,
    daily: { used: dailyUsed, exhausted: dailyUsed >= PROJECT_MAX_PER_DAY }
  };
}
function chooseProject(candidates, now, _rng = Math.random) {
  void _rng;
  let best = null;
  let bestAge = Number.NEGATIVE_INFINITY;
  for (const candidate of candidates) {
    const effAge = (now - candidate.lastWanderedMs) * (candidate.renewedWithin7d ? PROJECT_BOOST : 1);
    if (effAge > bestAge || effAge === bestAge && best !== null && candidate.id < best.id) {
      best = candidate;
      bestAge = effAge;
    }
  }
  return best;
}

// src/browse/browse.ts
function emptyBrowseState() {
  return { wander: { focusHistory: {}, focusCount: {}, last_wander_at: 0, refillCount: {}, sessionCount: {} } };
}
function browseStatePath(paths) {
  return path5.join(paths.dataDir, "browse.json");
}
function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}
function loadInterests(paths) {
  const userPath = path5.join(paths.settingsDir, "interests.json");
  if (fs.existsSync(userPath)) return readJsonFile(userPath, { interests: [], _schedule: {} });
  return readJsonFile(path5.join(paths.configDir, "interests.json"), { interests: [], _schedule: {} });
}
function normalizeBrowseState(raw) {
  const out = emptyBrowseState();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const r = raw;
  const w = r.wander && typeof r.wander === "object" ? r.wander : {};
  out.wander.focusHistory = numberRecord(w.focusHistory);
  out.wander.focusCount = numberRecord(w.focusCount);
  out.wander.refillCount = numberRecord(w.refillCount);
  out.wander.sessionCount = numberRecord(w.sessionCount);
  if (typeof w.last_wander_at === "number" && Number.isFinite(w.last_wander_at)) out.wander.last_wander_at = w.last_wander_at;
  return out;
}
function numberRecord(v) {
  const out = {};
  if (!v || typeof v !== "object" || Array.isArray(v)) return out;
  for (const [k, n] of Object.entries(v)) {
    if (typeof n === "number" && Number.isFinite(n)) out[k] = n;
  }
  return out;
}
function loadState(guard, paths) {
  return normalizeBrowseState(loadJson(guard, browseStatePath(paths)));
}
function resolveSchedule(interests, policy) {
  const sc = interests._schedule ?? {};
  return {
    windows: sc.windows?.length ? sc.windows : policy.browse.windows,
    minIntervalHours: sc.min_interval_hours ?? policy.browse.minIntervalHours,
    maxSeedsPerFocus: sc.max_seeds_per_focus ?? policy.browse.maxSeedsPerVisit,
    dailySessions: sc.daily_sessions ?? 0,
    focusPerSession: Math.max(1, sc.focus_per_session ?? 1),
    focusCooldownDays: sc.focus_cooldown_days ?? 3
  };
}
function inWanderWindow(now, windows) {
  const mins = minutesOfDay(now);
  for (const w of windows) {
    if (inHhMmWindow(w.start, w.end, mins)) return `${w.start}-${w.end}`;
  }
  return null;
}
function onCooldown(state, focus, cooldownDays, now) {
  const last = state.wander.focusHistory[focus] ?? 0;
  return last > now - cooldownDays * 864e5;
}
var STARVATION_DAYS = 14;
function pickFocus(state, interests, now, pref) {
  const sc = interests._schedule ?? {};
  const cooldown = sc.focus_cooldown_days ?? 3;
  const pool = (interests.interests ?? []).filter((t) => !onCooldown(state, t, cooldown, now));
  if (pool.length === 0) return null;
  if (!pref) {
    pool.sort((a, b) => (state.wander.focusHistory[a] ?? 0) - (state.wander.focusHistory[b] ?? 0));
    return pool[0];
  }
  const age = (t) => now - (state.wander.focusHistory[t] ?? 0);
  const starved = pool.filter((t) => age(t) >= STARVATION_DAYS * 864e5);
  if (starved.length > 0) {
    starved.sort((a, b) => age(b) - age(a));
    return starved[0];
  }
  const effAge = (t) => age(t) * preferenceWeight(pref, t, now);
  pool.sort((a, b) => effAge(b) - effAge(a));
  return pool[0];
}
function loadProjectPlan(guard, paths, now) {
  try {
    const loaded = loadProjectsState(guard, paths.dataDir);
    if (!loaded.ok) return null;
    const profile = loadProfile(guard, profileFilePath(paths.dataDir));
    return projectCandidates(loaded.state, profile, now.getTime(), guard, paths.dataDir);
  } catch {
    return null;
  }
}
function projectWanderAdvice(plan, now, maxSeeds) {
  if (plan.daily.exhausted) return null;
  const pick = chooseProject(plan.candidates, now);
  if (!pick) return null;
  const focus = pick.keywords[0];
  if (!focus) return null;
  return {
    focus,
    query: `${pick.keywords.join(" ")} \u6700\u65B0\u8FDB\u5C55`,
    skipped: null,
    candidates: [focus],
    maxSeeds,
    branch: "project",
    projectId: pick.id
  };
}
function adviseWander(guard, paths, policy, now = /* @__PURE__ */ new Date(), rng = Math.random) {
  const state = loadState(guard, paths);
  const interests = loadInterests(paths);
  const sched = resolveSchedule(interests, policy);
  const budget = { maxSeeds: sched.maxSeedsPerFocus };
  const win = inWanderWindow(now, sched.windows);
  if (!win) {
    const hh = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    return { focus: null, query: null, skipped: `window(now=${hh})`, ...budget };
  }
  const today = localDayKey(now);
  const sessionsToday = state.wander.sessionCount?.[today] ?? 0;
  if (sched.dailySessions > 0 && sessionsToday >= sched.dailySessions) {
    return { focus: null, query: null, skipped: `daily-sessions(${sessionsToday})`, ...budget };
  }
  const minGap = sched.minIntervalHours * 36e5;
  if (now.getTime() - state.wander.last_wander_at < minGap) {
    return { focus: null, query: null, skipped: "min-interval", ...budget };
  }
  const plan = loadProjectPlan(guard, paths, now);
  const pref = loadPreference(guard, preferenceFilePath(paths.dataDir));
  const pool = interests.interests ?? [];
  const candidates = [];
  for (let i = 0; i < sched.focusPerSession; i++) {
    const rest = pool.filter((t) => !candidates.includes(t));
    if (rest.length === 0) break;
    const picked = pickFocus(state, { ...interests, interests: rest }, now.getTime(), pref);
    if (!picked) break;
    candidates.push(picked);
  }
  if (candidates.length === 0) {
    const backfill = plan ? projectWanderAdvice(plan, now.getTime(), sched.maxSeedsPerFocus) : null;
    if (backfill) return backfill;
    return { focus: null, query: null, skipped: "no-focus", ...budget };
  }
  if (plan && plan.candidates.length > 0 && !plan.daily.exhausted && rng() < PROJECT_PICK_P) {
    const project = projectWanderAdvice(plan, now.getTime(), sched.maxSeedsPerFocus);
    if (project) return project;
  }
  const year = now.getFullYear();
  return {
    focus: candidates[0],
    query: `${candidates[0]} ${year} \u6700\u65B0`,
    skipped: null,
    candidates,
    ...budget,
    branch: "interest"
  };
}
function completeWander(guard, paths, focus, now = Date.now(), opts = {}) {
  const state = loadState(guard, paths);
  state.wander.focusHistory[focus] = now;
  state.wander.focusCount[focus] = (state.wander.focusCount[focus] ?? 0) + 1;
  state.wander.last_wander_at = now;
  if (!opts.refill) {
    const day = localDayKey(new Date(now));
    state.wander.sessionCount = state.wander.sessionCount ?? {};
    state.wander.sessionCount[day] = (state.wander.sessionCount[day] ?? 0) + 1;
  }
  let refillsToday;
  if (opts.refill) {
    const today = localDayKey(new Date(now));
    state.wander.refillCount = state.wander.refillCount ?? {};
    state.wander.refillCount[today] = (state.wander.refillCount[today] ?? 0) + 1;
    refillsToday = state.wander.refillCount[today];
  }
  saveJson(guard, browseStatePath(paths), state);
  return { focus, count: state.wander.focusCount[focus], ...refillsToday === void 0 ? {} : { refillsToday } };
}
var REFILL_TOPIC_THRESHOLD = 4;
var REFILL_MAX_PER_DAY = 2;
function adviseRefillWander(guard, paths, policy, now = /* @__PURE__ */ new Date()) {
  const state = loadState(guard, paths);
  const today = localDayKey(now);
  const refillsToday = state.wander.refillCount?.[today] ?? 0;
  const topicCount = activeSeeds(loadPool(guard, seedsFilePath(paths.dataDir))).filter((s) => normalizeCategory(s.category) === "topic").length;
  if (refillsToday >= REFILL_MAX_PER_DAY) {
    return { focus: null, query: null, skipped: `refill-daily-cap(${refillsToday})`, topicCount, refillsToday };
  }
  if (topicCount > REFILL_TOPIC_THRESHOLD) {
    return { focus: null, query: null, skipped: `topic-stock-ok(${topicCount})`, topicCount, refillsToday };
  }
  const interests = loadInterests(paths);
  const focus = pickFocus(state, interests, now.getTime(), loadPreference(guard, preferenceFilePath(paths.dataDir)));
  if (!focus) {
    return { focus: null, query: null, skipped: "no-focus", topicCount, refillsToday };
  }
  return { focus, query: `${focus} 2026 \u6700\u65B0`, skipped: null, topicCount, refillsToday };
}
function browseStatus(guard, paths) {
  return loadState(guard, paths);
}

// src/weekly/report.ts
import fs2 from "fs";
import path6 from "path";
var WEEKLY_INTERVAL_MS = 7 * 864e5;
function weeklyDirPath(dataDir) {
  return path6.join(dataDir, "weekly");
}
function stateFilePath(dataDir) {
  return path6.join(weeklyDirPath(dataDir), "state.json");
}
function reportFileName(endIso) {
  return `report-${endIso.slice(0, 10)}.json`;
}
function lastWeeklyGeneratedAt(guard, dataDir) {
  const file = stateFilePath(dataDir);
  let raw;
  try {
    raw = fs2.readFileSync(guard.assert(file), "utf8");
  } catch {
    return 0;
  }
  try {
    const parsed = JSON.parse(raw);
    const n = Number(parsed.lastGeneratedAt);
    if (Number.isFinite(n) && n > 0) return n;
  } catch {
  }
  try {
    appendAuditLine(path6.join(workspace().logsDir, "heartbeat.jsonl"), {
      event: "weekly_anchor_corrupt",
      file: path6.basename(file),
      bytes: Buffer.byteLength(raw)
    });
  } catch {
  }
  try {
    return fs2.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}
function weeklyDue(guard, dataDir, now = Date.now()) {
  const last = lastWeeklyGeneratedAt(guard, dataDir);
  return now - last >= WEEKLY_INTERVAL_MS;
}
function ensureWeeklyAnchor(guard, dataDir, now = Date.now()) {
  if (lastWeeklyGeneratedAt(guard, dataDir) > 0) return false;
  fs2.mkdirSync(weeklyDirPath(dataDir), { recursive: true });
  atomicWriteJsonSync(stateFilePath(dataDir), { lastGeneratedAt: now });
  return true;
}
function saveWeeklyReport(guard, dataDir, report) {
  const dir = weeklyDirPath(dataDir);
  fs2.mkdirSync(dir, { recursive: true });
  const file = path6.join(dir, reportFileName(report.end));
  saveEncryptedText(guard, file, JSON.stringify(report, null, 1));
  atomicWriteJsonSync(stateFilePath(dataDir), { lastGeneratedAt: Date.parse(report.generatedAt) });
  return file;
}
function listWeeklyReports(guard, dataDir, limit) {
  const out = [];
  try {
    for (const file of fs2.readdirSync(weeklyDirPath(dataDir))) {
      if (!/^report-\d{4}-\d{2}-\d{2}\.json$/.test(file)) continue;
      const rep = readWeeklyReport(guard, dataDir, file);
      if (!rep) continue;
      out.push({ file, start: rep.start, end: rep.end, generatedAt: rep.generatedAt, source: rep.source });
    }
  } catch {
  }
  const sorted = out.sort((a, b) => a.end < b.end ? 1 : -1);
  return limit !== void 0 && limit > 0 ? sorted.slice(0, limit) : sorted;
}
function pruneWeeklyReports(guard, dataDir, keep) {
  if (!Number.isFinite(keep) || keep <= 0) return [];
  const removed = [];
  for (const meta of listWeeklyReports(guard, dataDir).slice(keep)) {
    try {
      fs2.rmSync(guard.assert(path6.join(weeklyDirPath(dataDir), meta.file)));
      removed.push(meta.file);
    } catch {
    }
  }
  return removed;
}
function readWeeklyReport(guard, dataDir, file) {
  if (!/^report-\d{4}-\d{2}-\d{2}\.json$/.test(file)) return null;
  try {
    const raw = loadEncryptedText(guard, path6.join(weeklyDirPath(dataDir), file));
    if (!raw) return null;
    const rep = JSON.parse(raw);
    if (typeof rep.text !== "string") return null;
    return rep;
  } catch {
    return null;
  }
}
function buildWeeklyPrompt(facts) {
  return [
    "\u4F60\u662F\u5FC3\u8DF3\u63D2\u4EF6\u7684\u540E\u53F0\u62A5\u544A\u5668\u3002\u6839\u636E\u4E0B\u9762\u7684\u672C\u5468\u4E8B\u5B9E\u6E05\u5355\uFF0C\u7528\u4E2D\u6587\u5199\u4E00\u4EFD\u5468\u62A5\u6B63\u6587\u3002",
    "\u89C4\u5219\uFF1A",
    "- \u53D9\u8FF0\u8005\u81EA\u79F0\u300C\u5FC3\u8DF3\u300D\u2014\u2014\u8FD9\u662F\u63D2\u4EF6\u540E\u53F0\uFF0C\u4E0D\u662F\u4EFB\u4F55\u4F1A\u8BDD\u91CC\u7684 agent\uFF1B\u7EDD\u4E0D\u80FD\u4EE5\u4F1A\u8BDD agent \u7684\u8EAB\u4EFD\u6216\u4EBA\u683C\u81EA\u79F0\u3002",
    "- \u53EA\u62A5\u544A\u4E8B\u5B9E\u6E05\u5355\u91CC\u6709\u7684\u5185\u5BB9\uFF1B\u67D0\u4E00\u8282\u6CA1\u6709\u6570\u636E\u5C31\u6574\u8282\u8DF3\u8FC7\uFF0C\u4E0D\u8981\u7F16\u9020\u3001\u4E0D\u8981\u51D1\u6570\u3002",
    "- \u8BED\u6C14\u5E73\u5B9E\u4E2D\u6027\uFF0C\u4E0D\u7528\u611F\u53F9\u53F7\uFF1B\u7BC7\u5E45\u4E0D\u8D85\u8FC7 250 \u5B57\u3002",
    "- \u5F85\u529E\u79EF\u538B\u90A3\u4E00\u8282\u7528\u5546\u91CF\u7684\u8BED\u6C14\u63D0\u4E00\u53E5\uFF0C\u4E0D\u50AC\u4FC3\u3002",
    "- \u76F4\u63A5\u8F93\u51FA\u5468\u62A5\u6B63\u6587\uFF0C\u4E0D\u8981\u8F93\u51FA\u89E3\u91CA\u3001\u6807\u9898\u6216 JSON\u3002",
    "",
    "\u672C\u5468\u4E8B\u5B9E\uFF08JSON\uFF09\uFF1A",
    JSON.stringify(facts, null, 1)
  ].join("\n");
}
function renderTemplateReport(facts) {
  const d = (iso) => iso.slice(0, 10);
  const lines = [`\u672C\u5468\uFF08${d(facts.windowStart)} ~ ${d(facts.windowEnd)}\uFF09`];
  lines.push(`\u8868\u8FBE ${facts.spoken} \u6B21\uFF0C\u9759\u9ED8 ${facts.silent} \u6B21\u3002`);
  if (facts.silentTopReasons.length > 0) {
    lines.push(`\u9759\u9ED8\u4E3B\u56E0\uFF1A${facts.silentTopReasons.map((r) => `${r.reason}\uFF08${r.count}\uFF09`).join("\u3001")}\u3002`);
  }
  if (facts.profileAdds.length > 0) {
    lines.push(`\u65B0\u8BA4\u8BC6 ${facts.profileAdds.length} \u6761\uFF1A${facts.profileAdds.map((a) => a.content).join("\uFF1B")}\u3002`);
  }
  if (facts.ledger.added.length > 0 || facts.ledger.done.length > 0) {
    const parts = [];
    if (facts.ledger.added.length > 0) parts.push(`\u65B0\u589E\u5F85\u529E\uFF1A${facts.ledger.added.join("\u3001")}`);
    if (facts.ledger.done.length > 0) parts.push(`\u5DF2\u89E3\u51B3\uFF1A${facts.ledger.done.join("\u3001")}`);
    lines.push(`${parts.join("\uFF1B")}\u3002`);
  }
  if (facts.ledger.stale.length > 0) {
    lines.push(`\u6302\u4E86\u5F88\u4E45\uFF1A${facts.ledger.stale.map((s) => `${s.text}\uFF08${s.days} \u5929\uFF09`).join("\u3001")}\u2014\u2014\u8981\u5220\u6389\u8FD8\u662F\u7EE7\u7EED\u6302\u7740\uFF1F`);
  }
  if (facts.seeds.added.length > 0) {
    lines.push(`\u7D20\u6750\u6C60\u65B0\u589E ${facts.seeds.added.length} \u6761\uFF0C\u5DF2\u6D88\u8D39 ${facts.seeds.consumed.length} \u6761\u3002`);
  }
  if (facts.seeds.waiting.length > 0) {
    lines.push(`\u8FD8\u6CA1\u804A\u8FC7\u7684\u7D20\u6750\uFF1A${facts.seeds.waiting.join("\u3001")}\u3002`);
  }
  if (facts.reports.total > 0) {
    const reasonPart = facts.reports.reasons.length > 0 ? `\uFF08${facts.reports.reasons.map((r) => `${r.reason} ${r.count} \u6B21`).join("\u3001")}\uFF09` : "";
    lines.push(`\u6295\u9012\u62A5\u8D26 ${facts.reports.total} \u6B21\uFF1A\u7528\u7D20\u6750 ${facts.reports.material}\u3001\u8BF4\u771F\u5FC3\u8BDD ${facts.reports.heartfelt}\u3001\u6CA1\u8BF4\u8BDD ${facts.reports.silent}${reasonPart}\u3002`);
  }
  if (facts.reports.missing > 0) {
    lines.push(`\u53E6\u6709 ${facts.reports.missing} \u6B21\u6295\u9012\u6CA1\u7B49\u5230\u62A5\u8D26\uFF08\u8FD9\u90E8\u5206\u6CA1\u7B97\u8FDB\u504F\u597D\u7EDF\u8BA1\uFF09\u3002`);
  }
  if (facts.peakHours.length > 0) {
    lines.push(`\u6D3B\u8DC3\u9AD8\u5CF0\uFF1A${facts.peakHours.join("\u3001")}\u3002`);
  }
  return lines.join("\n");
}

export {
  runPowerShell,
  runPowerShellFile,
  ensureRegistered,
  sendNewMessageHint,
  sendWeeklyReadyHint,
  seedsFilePath,
  loadPool,
  activeSeeds,
  archivedSeeds,
  addSeed,
  gcPool,
  surfaceSeed,
  archiveSeedById,
  restoreSeed,
  deleteSeed,
  preferenceFilePath,
  recordDelivery,
  LEDGER_HEADER,
  LEDGER_DONE_HEADER,
  CORRECTIONS_HEADER,
  CORRECTIONS_DONE_HEADER,
  ledgerFilePath,
  ledgerDoneFilePath,
  correctionsFilePath,
  correctionsDoneFilePath,
  parseLedgerLine,
  readLedger,
  seedBookFile,
  appendEntry,
  appendArchiveLines,
  markDone,
  recentDone,
  ledgerDoneStampMs,
  scanPending,
  pendingOlderThan,
  loadInterests,
  adviseWander,
  completeWander,
  adviseRefillWander,
  browseStatus,
  weeklyDirPath,
  weeklyDue,
  ensureWeeklyAnchor,
  saveWeeklyReport,
  listWeeklyReports,
  pruneWeeklyReports,
  readWeeklyReport,
  buildWeeklyPrompt,
  renderTemplateReport
};
//# sourceMappingURL=chunk-VVYJLLRJ.js.map