import {
  loadJson,
  matchFilesRecursive,
  readText,
  saveJson,
  tryWithFileLock,
  withFileLock,
  writeText
} from "./chunk-NIZMKK7U.js";
import {
  atomicWriteFileSync
} from "./chunk-66IUDHCY.js";

// src/profile/store.ts
import path5 from "path";
import { randomUUID } from "crypto";
import fs5 from "fs";

// src/profile/types.ts
var JOURNAL_VERSION = 2;
var PARTITIONS = ["interest", "projects", "comm", "psy"];
var CONFIDENCE_CAP = {
  chat: 0.6,
  screen: 0.4,
  browse: 0.4,
  hand: 1,
  ledger: 0.6
};
function emptyProfile() {
  return {
    version: 1,
    partitions: { interest: { entries: [] }, projects: { entries: [] }, comm: { entries: [] }, psy: { entries: [] } }
  };
}

// src/profile/schema.ts
import fs from "fs";
import path from "path";
function loadProfileSchema(paths) {
  const userPath = path.join(paths.settingsDir, "profile-schema.json");
  const factoryPath = path.join(paths.configDir, "profile-schema.json");
  const read = (file) => {
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!raw.partitions) return { error: "partitions missing" };
      return { schema: raw, error: "" };
    } catch (e) {
      return { error: String(e) };
    }
  };
  const user = fs.existsSync(userPath) ? read(userPath) : null;
  if (user?.schema) return { schema: user.schema, source: "user" };
  const factory = read(factoryPath);
  if (factory.schema) {
    return user ? {
      schema: factory.schema,
      source: "factory",
      fallbackReason: `user profile-schema.json unusable (${user.error}) \u2014 fell back to the factory copy`
    } : { schema: factory.schema, source: "factory" };
  }
  return {
    source: "none",
    fallbackReason: `no usable profile-schema.json (user: ${user?.error ?? "absent"}; factory: ${factory.error})`
  };
}
function checkAddAgainstSchema(schema, partition, topic, subTopic, nominated) {
  const p = schema.partitions[partition];
  if (!p) return { ok: false, reason: `partition not in schema: ${partition}`, temporal: "stable" };
  const t = p.topics[topic];
  if (!t) return { ok: false, reason: `topic not in schema: ${partition}/${topic}`, temporal: "stable" };
  const st = t.subtopics[subTopic];
  if (!st) return { ok: false, reason: `sub_topic not in schema: ${partition}/${topic}/${subTopic}`, temporal: "stable" };
  const allowed = st.allowed && st.allowed.length > 0 ? st.allowed : ["stable"];
  const def = st.default && allowed.includes(st.default) ? st.default : allowed[0];
  if (!nominated) return { ok: true, temporal: def };
  if (!allowed.includes(nominated)) {
    return {
      ok: false,
      reason: `temporal "${nominated}" not allowed for ${partition}/${topic}/${subTopic} (allowed: ${allowed.join("|")})`,
      temporal: def
    };
  }
  return { ok: true, temporal: nominated };
}

// src/profile/shapes.ts
import z from "@deepseek-ai/schemastery";

// src/profile/projects.ts
import fs3 from "fs";
import path3 from "path";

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

// src/profile/projects.ts
var PROJECTS_STATE_FILE = "projects-state.json";
var PROJECTS_STATE_VERSION = 1;
var PROJECTS_TTL_DAYS = 14;
var HALF_TTL_DAYS = 7;
var PROJECTS_TTL_DEFAULT = PROJECTS_TTL_DAYS;
var PROJECTS_TTL_MAX_DAYS = 60;
var MAX_TOUCHES_PER_RUN = 3;
var DAY_MS = 864e5;
var PROJECT_SOURCES = ["chat", "hand", "ledger", "screen", "browse"];
function resolveProjectsTtlDays(guard, dataDir) {
  const file = path3.join(dataDir, "settings", USER_POLICY_FILE);
  let raw;
  try {
    raw = JSON.parse(fs3.readFileSync(guard.assert(file), "utf8"));
  } catch {
    return PROJECTS_TTL_DEFAULT;
  }
  const v = raw?.profile?.projectsTtlDays;
  if (typeof v !== "number" || !Number.isFinite(v) || !Number.isInteger(v) || v < 1 || v > PROJECTS_TTL_MAX_DAYS) {
    return PROJECTS_TTL_DEFAULT;
  }
  return v;
}
function ttlDaysFor(source, guard, dataDir) {
  switch (source) {
    case "chat":
    case "hand":
    case "ledger":
      return resolveProjectsTtlDays(guard, dataDir);
    case "screen":
    case "browse":
      return HALF_TTL_DAYS;
    default:
      return resolveProjectsTtlDays(guard, dataDir);
  }
}
var CLOSED_BY = ["panel", "rpc", "chat-tool"];
var ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
function asTimeMs(value) {
  if (typeof value !== "string" || !ISO_RE.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}
function isProjectSource(value) {
  return typeof value === "string" && PROJECT_SOURCES.includes(value);
}
function isClosedBy(value) {
  return typeof value === "string" && CLOSED_BY.includes(value);
}
function orderedLastBySource(input) {
  const out = {};
  for (const source of PROJECT_SOURCES) {
    const at = input[source];
    if (typeof at === "string") out[source] = at;
  }
  return out;
}
function byIdAsc(a, b) {
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}
function canonicalProject(project) {
  return {
    id: project.id,
    lastBySource: orderedLastBySource(project.lastBySource),
    lastWanderedAt: project.lastWanderedAt,
    closedAt: project.closedAt,
    closedBy: project.closedBy,
    searches: [...project.searches]
  };
}
function canonicalState(state) {
  return {
    version: PROJECTS_STATE_VERSION,
    seq: state.seq,
    projects: state.projects.map(canonicalProject).sort(byIdAsc)
  };
}
function emptyProjectsState() {
  return { version: PROJECTS_STATE_VERSION, seq: 0, projects: [] };
}
function parseProject(entry) {
  const notes = [];
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    return { project: null, notes: ["\u4E22\u4E86\u4E00\u6761\u975E\u5BF9\u8C61\u6761\u76EE"] };
  }
  const raw = entry;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id) return { project: null, notes: ["\u4E22\u4E86\u4E00\u6761\u7F3A id \u7684\u6761\u76EE"] };
  const lastBySource = {};
  const rawTimes = raw.lastBySource;
  if (rawTimes !== void 0 && rawTimes !== null) {
    if (typeof rawTimes !== "object" || Array.isArray(rawTimes)) {
      notes.push(`${id}: lastBySource \u4E0D\u662F\u5BF9\u8C61\uFF0C\u6309\u65E0\u6765\u6E90\u5904\u7406`);
    } else {
      const table = rawTimes;
      for (const [key, value] of Object.entries(table)) {
        if (!isProjectSource(key)) continue;
        if (asTimeMs(value) === null) {
          notes.push(`${id}: \u4E22\u5F03\u65E0\u6CD5\u89E3\u6790\u7684 ${key} \u65F6\u95F4`);
          continue;
        }
        lastBySource[key] = value;
      }
    }
  }
  let lastWanderedAt = null;
  if (raw.lastWanderedAt !== void 0 && raw.lastWanderedAt !== null) {
    if (asTimeMs(raw.lastWanderedAt) === null) notes.push(`${id}: lastWanderedAt \u4E0D\u53EF\u89E3\u6790\uFF0C\u7F6E null`);
    else lastWanderedAt = raw.lastWanderedAt;
  }
  let closedAt = null;
  if (raw.closedAt !== void 0 && raw.closedAt !== null) {
    if (asTimeMs(raw.closedAt) === null) notes.push(`${id}: closedAt \u4E0D\u53EF\u89E3\u6790\uFF0C\u6309\u672A\u7ED3\u6848\u5904\u7406`);
    else closedAt = raw.closedAt;
  }
  let closedBy = null;
  if (closedAt !== null && isClosedBy(raw.closedBy)) closedBy = raw.closedBy;
  else if (closedAt !== null && raw.closedBy !== void 0 && raw.closedBy !== null) {
    notes.push(`${id}: closedBy \u4E0D\u662F\u9762\u677F/RPC/\u966A\u4F34\u4F1A\u8BDD\u4E4B\u4E00\uFF0C\u7F6E null`);
  }
  const searches = [];
  if (raw.searches !== void 0 && raw.searches !== null) {
    if (!Array.isArray(raw.searches)) {
      notes.push(`${id}: searches \u4E0D\u662F\u6570\u7EC4\uFF0C\u6309\u7A7A\u6570\u7EC4\u5904\u7406`);
    } else {
      const kept = [];
      for (const item of raw.searches) {
        const ms = asTimeMs(item);
        if (ms === null) {
          notes.push(`${id}: \u4E22\u5F03\u65E0\u6CD5\u89E3\u6790\u7684\u641C\u7D22\u65F6\u95F4`);
          continue;
        }
        kept.push({ at: item, ms });
      }
      kept.sort((a, b) => a.ms - b.ms).forEach((k) => searches.push(k.at));
    }
  }
  return {
    project: { id, lastBySource: orderedLastBySource(lastBySource), lastWanderedAt, closedAt, closedBy, searches },
    notes
  };
}
function parseProjectsState(raw) {
  const issues = [];
  const notes = [];
  const reasonOf = () => {
    const all = [...issues, ...notes];
    return all.length ? all.join("\uFF1B") : void 0;
  };
  const fail2 = (reason) => ({ state: emptyProjectsState(), ok: false, reason });
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return fail2("\u72B6\u6001\u6587\u4EF6\u4E0D\u662F JSON \u5BF9\u8C61");
  const obj = raw;
  if (obj.version !== PROJECTS_STATE_VERSION) {
    return fail2(`\u672A\u77E5\u7248\u672C ${String(obj.version)}\uFF08\u5F53\u524D\u652F\u6301 ${PROJECTS_STATE_VERSION}\uFF09\uFF0C\u6309\u7A7A\u6001\u5904\u7406`);
  }
  let seq = 0;
  if (obj.seq !== void 0) {
    const value = obj.seq;
    if (typeof value === "number" && Number.isInteger(value) && value >= 0) seq = value;
    else {
      seq = 0;
      issues.push(`seq \u4E0D\u662F\u975E\u8D1F\u6574\u6570\uFF08${String(value)}\uFF09\uFF0C\u5DF2\u5F52 0`);
    }
  }
  const projects = [];
  const seen = /* @__PURE__ */ new Set();
  let duplicates = 0;
  if (obj.projects !== void 0) {
    if (!Array.isArray(obj.projects)) {
      issues.push("projects \u4E0D\u662F\u6570\u7EC4\uFF0C\u6309\u7A7A\u96C6\u5904\u7406");
    } else {
      for (const entry of obj.projects) {
        const parsed = parseProject(entry);
        notes.push(...parsed.notes);
        const project = parsed.project;
        if (!project) continue;
        if (seen.has(project.id)) {
          duplicates += 1;
          continue;
        }
        seen.add(project.id);
        projects.push(project);
      }
      if (duplicates > 0) notes.push(`\u51FA\u73B0 ${duplicates} \u4E2A\u91CD\u590D id\uFF0C\u5DF2\u4FDD\u7559\u7B2C\u4E00\u6761`);
    }
  }
  return {
    state: canonicalState({ version: PROJECTS_STATE_VERSION, seq, projects }),
    ok: issues.length === 0,
    reason: reasonOf()
  };
}
function loadProjectsState(guard, dataDir) {
  const file = path3.join(dataDir, PROJECTS_STATE_FILE);
  let exists = false;
  try {
    exists = fs3.existsSync(file);
  } catch {
    exists = false;
  }
  if (!exists) return { state: emptyProjectsState(), ok: true, exists: false };
  let raw = null;
  try {
    raw = loadJson(guard, file);
  } catch (err) {
    return {
      state: emptyProjectsState(),
      ok: false,
      exists: true,
      reason: `\u72B6\u6001\u6587\u4EF6\u8BFB\u53D6\u5931\u8D25\uFF1A${err.message}`
    };
  }
  if (raw === null || raw === void 0) {
    return { state: emptyProjectsState(), ok: false, exists: true, reason: "\u72B6\u6001\u6587\u4EF6\u4E0D\u662F\u53EF\u89E3\u6790\u7684 JSON" };
  }
  const parsed = parseProjectsState(raw);
  return { state: parsed.state, ok: parsed.ok, exists: true, ...parsed.reason ? { reason: parsed.reason } : {} };
}
function saveProjectsState(guard, dataDir, state) {
  saveJson(guard, path3.join(dataDir, PROJECTS_STATE_FILE), canonicalState(state));
}
function activeUntilOf(project, guard, dataDir) {
  let until = 0;
  for (const source of PROJECT_SOURCES) {
    const at = project.lastBySource[source];
    const ms = asTimeMs(at);
    if (ms === null) continue;
    const candidate = ms + ttlDaysFor(source, guard, dataDir) * DAY_MS;
    if (candidate > until) until = candidate;
  }
  return until;
}
function isActive(project, now, guard, dataDir) {
  if (isClosed(project)) return false;
  return now < activeUntilOf(project, guard, dataDir);
}
function isClosed(project) {
  return project.closedAt !== null;
}
function statusOf(project, now, guard, dataDir) {
  if (isClosed(project)) return "closed";
  return isActive(project, now, guard, dataDir) ? "active" : "dormant";
}
function applyTouch(project, touches) {
  if (!Array.isArray(touches) || touches.length === 0) return project;
  let changed = false;
  const next = { ...project.lastBySource };
  for (const touch of touches) {
    if (!touch || !isProjectSource(touch.source)) continue;
    const atMs = asTimeMs(touch.at);
    if (atMs === null) continue;
    const prevMs = asTimeMs(next[touch.source]);
    if (prevMs !== null && prevMs >= atMs) continue;
    next[touch.source] = touch.at;
    changed = true;
  }
  if (!changed) return project;
  return { ...project, lastBySource: orderedLastBySource(next) };
}
function applyClose(project, at, by) {
  if (isClosed(project)) return project;
  return { ...project, closedAt: at, closedBy: by };
}
function applyWake(project, at) {
  void at;
  if (!isClosed(project)) return project;
  return { ...project, closedAt: null, closedBy: null };
}
function applyWander(project, at) {
  if (isClosed(project)) return project;
  const atMs = asTimeMs(at);
  if (atMs === null) return project;
  let changed = false;
  const prevMs = asTimeMs(project.lastWanderedAt);
  const lastWanderedAt = prevMs !== null && prevMs >= atMs ? project.lastWanderedAt : at;
  if (lastWanderedAt !== project.lastWanderedAt) changed = true;
  const searches = [...project.searches];
  let insertAt = searches.length;
  let duplicate = false;
  for (let i = 0; i < searches.length; i++) {
    const ms = asTimeMs(searches[i]);
    if (ms === null) continue;
    if (ms === atMs) {
      duplicate = true;
      break;
    }
    if (ms > atMs) {
      insertAt = i;
      break;
    }
  }
  if (!duplicate) {
    searches.splice(insertAt, 0, at);
    changed = true;
  }
  if (!changed) return project;
  return { ...project, lastWanderedAt, searches };
}
function findProject(state, id) {
  return state.projects.find((project) => project.id === id);
}
function applyProjectEvents(state, events) {
  if (!Array.isArray(events) || events.length === 0) return state;
  let byId = new Map(state.projects.map((project) => [project.id, project]));
  let changed = false;
  for (const event of events) {
    if (!event || typeof event !== "object") continue;
    const id = typeof event.id === "string" ? event.id.trim() : "";
    if (!id) continue;
    const current = byId.get(id);
    switch (event.type) {
      case "touch": {
        if (current && isClosed(current)) break;
        const touches = Array.isArray(event.touches) ? event.touches : [];
        const base = current ?? {
          id,
          lastBySource: {},
          lastWanderedAt: null,
          closedAt: null,
          closedBy: null,
          searches: []
        };
        const next = applyTouch(
          base,
          touches.map((touch) => ({ source: touch.source, at: touch.at }))
        );
        if (next !== base || !current) {
          byId.set(id, next);
          changed = true;
        }
        break;
      }
      case "close": {
        if (!current) break;
        const next = applyClose(current, event.at, event.by);
        if (next !== current) {
          byId.set(id, next);
          changed = true;
        }
        break;
      }
      case "wake": {
        if (!current) break;
        const next = applyWake(current, event.at);
        if (next !== current) {
          byId.set(id, next);
          changed = true;
        }
        break;
      }
      case "wander": {
        if (!current) break;
        const next = applyWander(current, event.at);
        if (next !== current) {
          byId.set(id, next);
          changed = true;
        }
        break;
      }
      default:
        break;
    }
  }
  if (!changed) return state;
  return canonicalState({
    version: PROJECTS_STATE_VERSION,
    seq: state.seq,
    projects: [...byId.values()]
  });
}

// src/profile/shapes.ts
var ShapeError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "ShapeError";
  }
};
function isPlainObject2(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function describe(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "an array";
  return typeof v;
}
function closed(schema, keys, required = keys) {
  return { schema, keys, required };
}
function check(shape, value, label) {
  if (!isPlainObject2(value)) throw new ShapeError(`${label}: expected an object, got ${describe(value)}`);
  for (const req of shape.required) {
    const key = typeof req === "string" ? req : req.key;
    const nullable = typeof req !== "string" && req.nullable;
    if (value[key] === void 0 || value[key] === null && !nullable) {
      throw new ShapeError(`${label}.${key}: missing required value`);
    }
  }
  for (const k of Object.keys(value)) {
    if (!shape.keys.includes(k)) throw new ShapeError(`${label}.${k}: unknown field`);
  }
  try {
    return shape.schema(value);
  } catch (e) {
    throw new ShapeError(`${label}: ${e instanceof Error ? e.message : String(e)}`);
  }
}
var Str = z.string().required();
var Num = z.number().required();
var NullableStr = z.union([z.string(), z.const(null)]);
var PartitionEnum = z.union(PARTITIONS.map((p) => z.const(p))).required();
var TemporalEnum = z.union([z.const("stable"), z.const("volatile")]).required();
var OptionalTemporal = z.union([z.const("stable"), z.const("volatile")]);
var KindEnum = z.union([
  z.const("chat"),
  z.const("screen"),
  z.const("browse"),
  z.const("hand"),
  z.const("ledger")
]).required();
var ConfidenceNum = z.number().min(0).max(1).required();
var EvidenceShape = closed(
  z.object({ kind: KindEnum, at: Str, ref: Str, quote: z.string() }),
  ["kind", "at", "ref", "quote"],
  ["kind", "at", "ref"]
);
function parseEvidence(value, label = "evidence") {
  const o = check(EvidenceShape, value, label);
  return {
    kind: o.kind,
    at: String(o.at),
    ref: String(o.ref),
    ...o.quote === void 0 ? {} : { quote: String(o.quote) }
  };
}
function parseEvidenceList(value, label) {
  if (!Array.isArray(value)) throw new ShapeError(`${label}: expected an array`);
  return value.map((v, i) => parseEvidence(v, `${label}[${i}]`));
}
var EntryShape = closed(
  z.object({
    id: Str,
    partition: PartitionEnum,
    topic: Str,
    subTopic: Str,
    content: Str,
    confidence: ConfidenceNum,
    temporal: TemporalEnum,
    validFrom: Str,
    validTo: NullableStr,
    supersededBy: NullableStr,
    evidence: z.array(z.any()).required(),
    createdAt: Str,
    updatedAt: Str,
    updateCount: Num,
    lowActivity: z.boolean()
  }),
  [
    "id",
    "partition",
    "topic",
    "subTopic",
    "content",
    "confidence",
    "temporal",
    "validFrom",
    "validTo",
    "supersededBy",
    "evidence",
    "createdAt",
    "updatedAt",
    "updateCount",
    "lowActivity"
  ],
  [
    "id",
    "partition",
    "topic",
    "subTopic",
    "content",
    "confidence",
    "temporal",
    "validFrom",
    { key: "validTo", nullable: true },
    { key: "supersededBy", nullable: true },
    "evidence",
    "createdAt",
    "updatedAt",
    "updateCount"
  ]
);
function parseProfileEntry(value, label = "entry") {
  const o = check(EntryShape, value, label);
  return {
    id: String(o.id),
    partition: o.partition,
    topic: String(o.topic),
    subTopic: String(o.subTopic),
    content: String(o.content),
    confidence: Number(o.confidence),
    temporal: o.temporal,
    validFrom: String(o.validFrom),
    validTo: o.validTo === null ? null : String(o.validTo),
    supersededBy: o.supersededBy === null ? null : String(o.supersededBy),
    evidence: parseEvidenceList(o.evidence, `${label}.evidence`),
    createdAt: String(o.createdAt),
    updatedAt: String(o.updatedAt),
    updateCount: Number(o.updateCount),
    ...o.lowActivity === void 0 ? {} : { lowActivity: Boolean(o.lowActivity) }
  };
}
var InboxShape = closed(
  z.object({ id: z.string(), kind: KindEnum, at: Str, ref: Str, note: z.string() }),
  ["id", "kind", "at", "ref", "note"],
  ["kind", "at", "ref"]
);
var AddShape = closed(
  z.object({
    op: z.const("ADD").required(),
    partition: PartitionEnum,
    topic: Str,
    subTopic: Str,
    content: Str,
    temporal: OptionalTemporal,
    confidence: z.number().min(0).max(1),
    why: z.string(),
    evidence: z.array(z.any()).required()
  }),
  ["op", "partition", "topic", "subTopic", "content", "temporal", "confidence", "why", "evidence"],
  ["op", "partition", "topic", "subTopic", "content", "evidence"]
);
var UpdateShape = closed(
  z.object({
    op: z.const("UPDATE").required(),
    id: Str,
    changes: z.object({ content: z.string(), confidence: z.number().min(0).max(1) }),
    why: z.string()
  }),
  ["op", "id", "changes", "why"],
  ["op", "id", "changes"]
);
var InvalidateShape = closed(
  z.object({
    op: z.const("INVALIDATE").required(),
    id: Str,
    why: z.string(),
    evidence: z.array(z.any())
  }),
  ["op", "id", "why", "evidence"],
  ["op", "id"]
);
var NoopShape = closed(
  z.object({ op: z.const("NOOP").required(), why: z.string() }),
  ["op", "why"],
  ["op"]
);
function materializeEvidence(refs, observations, label) {
  const evidence = [];
  for (const ref of refs) {
    const item = observations.get(ref);
    if (!item) return { evidence: [], reason: `${label}: ${ref} does not match any observation in this batch` };
    evidence.push({ kind: item.kind, at: item.at, ref: item.ref });
  }
  return { evidence };
}
var CLOSED_BY2 = ["panel", "rpc", "chat-tool"];
function isProjectSourceValue(v) {
  return typeof v === "string" && PROJECT_SOURCES.includes(v);
}
var BAD_PROJECT_EVENTS = /* @__PURE__ */ Symbol("bad-project-events");
function parseProjectEvents(value) {
  if (value === void 0 || value === null) return null;
  if (!Array.isArray(value)) return BAD_PROJECT_EVENTS;
  if (value.length === 0) return null;
  const events = [];
  for (const item of value) {
    if (!isPlainObject2(item)) return BAD_PROJECT_EVENTS;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id) return BAD_PROJECT_EVENTS;
    if (item.type === "touch") {
      if (!Array.isArray(item.touches)) return BAD_PROJECT_EVENTS;
      const touches = [];
      for (const t of item.touches) {
        if (!isPlainObject2(t)) return BAD_PROJECT_EVENTS;
        if (!isProjectSourceValue(t.source)) return BAD_PROJECT_EVENTS;
        if (typeof t.at !== "string" || typeof t.ref !== "string") return BAD_PROJECT_EVENTS;
        touches.push({ source: t.source, at: t.at, ref: t.ref });
      }
      events.push({ type: "touch", id, touches });
      continue;
    }
    if (item.type === "close") {
      if (typeof item.at !== "string") return BAD_PROJECT_EVENTS;
      if (typeof item.by !== "string" || !CLOSED_BY2.includes(item.by)) return BAD_PROJECT_EVENTS;
      events.push({ type: "close", id, at: item.at, by: item.by });
      continue;
    }
    if (item.type === "wake") {
      if (typeof item.at !== "string") return BAD_PROJECT_EVENTS;
      events.push({ type: "wake", id, at: item.at });
      continue;
    }
    if (item.type === "wander") {
      if (typeof item.at !== "string") return BAD_PROJECT_EVENTS;
      events.push({ type: "wander", id, at: item.at });
      continue;
    }
    return BAD_PROJECT_EVENTS;
  }
  return events;
}
function tryParseJournalRecord(value) {
  try {
    if (!isPlainObject2(value)) return null;
    const rec = {
      ts: typeof value.ts === "string" ? value.ts : "",
      runId: typeof value.runId === "string" ? value.runId : "",
      applied: Array.isArray(value.applied) ? value.applied : [],
      rejected: Array.isArray(value.rejected) ? value.rejected : []
    };
    if (value.v === JOURNAL_VERSION) {
      if (!Array.isArray(value.entries)) return null;
      rec.v = JOURNAL_VERSION;
      rec.entries = value.entries.map((e, i) => parseProfileEntry(e, `entries[${i}]`));
    }
    const projects = parseProjectEvents(value.projects);
    if (projects === BAD_PROJECT_EVENTS) return null;
    if (projects !== null) rec.projects = projects;
    return rec;
  } catch {
    return null;
  }
}

// src/core/audit-log.ts
import fs4 from "fs";
import path4 from "path";
function appendAuditLine(file, event) {
  try {
    fs4.mkdirSync(path4.dirname(file), { recursive: true });
    const line = JSON.stringify({ ts: event.ts ?? (/* @__PURE__ */ new Date()).toISOString(), ...event });
    fs4.appendFileSync(file, line + "\n", "utf8");
    return true;
  } catch (e) {
    process.stderr.write(`[heartbeat] audit append failed: ${file}: ${String(e)}
`);
    return false;
  }
}
function readAuditLines(file) {
  if (!fs4.existsSync(file)) return [];
  const out = [];
  const raw = fs4.readFileSync(file, "utf8");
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
  if (!fs4.existsSync(file)) return 0;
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

// src/profile/store.ts
var DAY_MS2 = 864e5;
function profileFilePath(dataDir) {
  return path5.join(dataDir, "profile.json");
}
function journalFilePath(dataDir) {
  return path5.join(dataDir, "profile_journal.jsonl");
}
function lockOpts(waitMs) {
  return waitMs === void 0 ? {} : { waitMs };
}
function writeJournalLine(guard, file, line, fsImpl = fs5) {
  const abs = guard.assert(file);
  let fd = null;
  try {
    fd = fsImpl.openSync(abs, "a");
    fsImpl.writeSync(fd, line + "\n");
    fsImpl.fsyncSync(fd);
    fsImpl.closeSync(fd);
    fd = null;
  } catch (e) {
    if (fd !== null) {
      try {
        fsImpl.closeSync(fd);
      } catch {
      }
    }
    throw e;
  }
}
function appendJournalLine(guard, file, line, fsImpl = fs5) {
  fs5.mkdirSync(path5.dirname(guard.assert(file)), { recursive: true });
  withFileLock(file, () => writeJournalLine(guard, file, line, fsImpl));
}
function tryProfileWriteLock(guard, dataDir, fn, opts) {
  const result = tryWithFileLock(journalFilePath(dataDir), fn, lockOpts(opts.waitMs));
  if (result === null) {
    appendAuditLine(path5.join(dataDir, "logs", "heartbeat.jsonl"), {
      event: "profile_write_locked_out",
      reason: opts.reason,
      ...opts.waitMs !== void 0 ? { waitMs: opts.waitMs } : {}
    });
  }
  return result;
}
var SNAPSHOT_FILE = "profile_snapshot.json";
var ARCHIVE_PREFIX = "profile_journal.archive-";
var SNAPSHOT_ARCHIVE_PREFIX = "profile_snapshot.";
var SNAPSHOT_ARCHIVE_NAME_RE = /^profile_snapshot\.\d+\.json$/;
function snapshotFilePath(dataDir) {
  return path5.join(dataDir, SNAPSHOT_FILE);
}
function readSnapshotFile(guard, file) {
  const snap = loadJson(guard, file);
  if (!snap || snap.version !== 1 || typeof snap.baselineTs !== "string" || !snap.doc?.partitions) return null;
  return snap;
}
function loadSnapshot(guard, dataDir) {
  return readSnapshotFile(guard, snapshotFilePath(dataDir));
}
function listSnapshots(guard, dataDir) {
  const refs = [];
  const canonical = loadSnapshot(guard, dataDir);
  if (canonical) {
    refs.push({ baselineTs: Date.parse(canonical.baselineTs) || 0, path: snapshotFilePath(dataDir) });
  }
  try {
    for (const f of fs5.readdirSync(guard.assert(dataDir))) {
      if (!SNAPSHOT_ARCHIVE_NAME_RE.test(f)) continue;
      const ms = Number(f.slice(SNAPSHOT_ARCHIVE_PREFIX.length, -".json".length));
      if (!Number.isFinite(ms)) continue;
      refs.push({ baselineTs: ms, path: path5.join(dataDir, f) });
    }
  } catch {
  }
  refs.sort((a, b) => a.baselineTs - b.baselineTs);
  return refs;
}
function listArchiveFiles(guard, dataDir) {
  try {
    return fs5.readdirSync(guard.assert(dataDir)).filter((f) => f.startsWith(ARCHIVE_PREFIX) && f.endsWith(".jsonl")).sort();
  } catch {
    return [];
  }
}
function applyCarriedProjects(projects, events, stats) {
  if (!events || events.length === 0) return projects;
  try {
    const reduced = applyProjectEvents(projects, events);
    return { ...reduced, seq: reduced.seq + 1 };
  } catch {
    stats.badRecords += 1;
    return projects;
  }
}
function projectsBasepoint(snap) {
  if (!snap || snap.projects === void 0 || snap.projects === null) return emptyProjectsState();
  const parsed = parseProjectsState(snap.projects);
  return parsed.ok ? parsed.state : emptyProjectsState();
}
function replayText(doc, text, baselineTs, stats, untilTs, projects, projectsAfterTs) {
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const tornTail = () => {
      const isLast = lines.slice(i + 1).every((l) => !l.trim());
      if (stats.isLive && isLast) {
        stats.truncatedTail = lines.length - i;
        return true;
      }
      return false;
    };
    let rec = null;
    try {
      rec = tryParseJournalRecord(JSON.parse(trimmed));
    } catch {
      rec = null;
    }
    if (!rec) {
      if (tornTail()) break;
      stats.badRecords += 1;
      continue;
    }
    if (baselineTs && rec.ts && String(rec.ts) <= baselineTs) continue;
    if (untilTs !== void 0 && rec.ts) {
      const t = Date.parse(String(rec.ts));
      if (Number.isFinite(t) && t > untilTs) continue;
    }
    try {
      if (rec.v === JOURNAL_VERSION && rec.entries) {
        for (const entry of rec.entries) upsertEntry(doc, entry);
      } else {
        for (const op of rec.applied ?? []) applyOpPermissive(doc, op, rec.ts);
      }
      stats.records += 1;
    } catch {
      stats.badRecords += 1;
    }
    const carriedByBase = projectsAfterTs !== void 0 && rec.ts ? Date.parse(String(rec.ts)) <= projectsAfterTs : false;
    if (!carriedByBase) projects = applyCarriedProjects(projects, rec.projects, stats);
  }
  return projects;
}
function bucketFor(doc, partition) {
  let bucket = doc.partitions[partition];
  if (!bucket) {
    bucket = { entries: [] };
    doc.partitions[partition] = bucket;
  }
  return bucket;
}
function upsertEntry(doc, entry) {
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
function basepointFor(guard, dataDir, untilTs) {
  const refs = listSnapshots(guard, dataDir);
  for (let i = refs.length - 1; i >= 0; i--) {
    const snap = readSnapshotFile(guard, refs[i].path);
    if (snap && Date.parse(snap.baselineTs) <= untilTs) return snap;
  }
  return null;
}
function replayJournal(guard, dataDir, opts = {}) {
  const untilTs = opts.untilTs;
  const snap = untilTs === void 0 ? loadSnapshot(guard, dataDir) : basepointFor(guard, dataDir, untilTs);
  const doc = snap ? snap.doc : emptyProfile();
  const baselineTs = snap?.baselineTs ?? "";
  const stats = { records: snap?.recordsFolded ?? 0, truncatedTail: 0, badRecords: 0, isLive: false };
  let projects = opts.projects ? opts.projects.state : projectsBasepoint(snap);
  const projectsAfterTs = opts.projects?.after;
  const shardStats = { records: 0, truncatedTail: 0, badRecords: 0, isLive: false };
  let unreadableShards = 0;
  for (const file of listArchiveFiles(guard, dataDir)) {
    try {
      projects = replayText(doc, fs5.readFileSync(path5.join(dataDir, file), "utf8"), baselineTs, shardStats, untilTs, projects, projectsAfterTs);
    } catch {
      unreadableShards += 1;
    }
  }
  stats.badRecords += shardStats.badRecords;
  stats.isLive = true;
  projects = replayText(doc, readText(guard, journalFilePath(dataDir), ""), baselineTs, stats, untilTs, projects, projectsAfterTs);
  return { doc, truncatedTail: stats.truncatedTail, records: stats.records, badRecords: stats.badRecords, unreadableShards, projects };
}
function readJournalTexts(guard, dataDir) {
  const texts = [];
  for (const file of listArchiveFiles(guard, dataDir)) {
    try {
      texts.push(fs5.readFileSync(path5.join(dataDir, file), "utf8"));
    } catch {
    }
  }
  texts.push(readText(guard, journalFilePath(dataDir), ""));
  return texts;
}
function loadProfile(guard, file) {
  const doc = loadJson(guard, file);
  if (!doc || !doc.partitions) return emptyProfile();
  for (const p of PARTITIONS) {
    if (!doc.partitions[p]) doc.partitions[p] = { entries: [] };
  }
  return doc;
}
function parseIso(v) {
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : 0;
}
function refExists(guard, dataDir, ref) {
  const base = ref.split("#")[0] ?? "";
  if (!base) return false;
  const target = path5.join(dataDir, base);
  try {
    return fs5.existsSync(guard.assert(target));
  } catch {
    return false;
  }
}
function capForKinds(kinds) {
  if (kinds.length === 0) return 0.4;
  return Math.min(...kinds.map((k) => CONFIDENCE_CAP[k] ?? 0.4));
}
function findActive(doc, id) {
  for (const p of PARTITIONS) {
    const hit = doc.partitions[p].entries.find((e) => e.id === id && e.validTo === null);
    if (hit) return hit;
  }
  return void 0;
}
function applyOpsToDoc(guard, dataDir, doc, ops, schema, policy, now) {
  const applied = [];
  const rejected = [];
  const entries = [];
  const nowIso = new Date(now).toISOString();
  for (const op of ops) {
    if (op.op === "NOOP") {
      applied.push(op);
      continue;
    }
    if (op.op === "ADD") {
      if (op.partition === "psy" && !policy.profile.psyEnabled) {
        rejected.push({ op, reason: "psy partition is disabled" });
        continue;
      }
      let temporal = "stable";
      if (schema) {
        const check2 = checkAddAgainstSchema(schema, op.partition, op.topic, op.subTopic, op.temporal);
        if (!check2.ok) {
          rejected.push({ op, reason: check2.reason });
          continue;
        }
        temporal = check2.temporal;
      } else if (!(op.partition in doc.partitions)) {
        rejected.push({ op, reason: `unknown partition: ${op.partition}` });
        continue;
      } else {
        temporal = op.temporal === "volatile" ? "volatile" : "stable";
      }
      if (!op.evidence || op.evidence.length === 0) {
        rejected.push({ op, reason: "ADD without evidence (no provenance, axiom 1)" });
        continue;
      }
      const badRef = op.evidence.find((e) => !refExists(guard, dataDir, e.ref));
      if (badRef) {
        rejected.push({ op, reason: `evidence ref does not resolve: ${badRef.ref}` });
        continue;
      }
      const cap = capForKinds(op.evidence.map((e) => e.kind));
      const active = doc.partitions[op.partition].entries.filter((e) => e.validTo === null);
      if (active.length >= policy.profile.partitionCap) {
        rejected.push({ op, reason: `partition ${op.partition} at cap (${policy.profile.partitionCap}); converge first` });
        continue;
      }
      let assigned = op.assignedId;
      if (!assigned) {
        dbSeq += 1;
        assigned = `p${dbSeq.toString(36)}${randomUUID().slice(0, 4)}`;
      }
      const entry = {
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
        updateCount: 0
      };
      op.assignedId = entry.id;
      doc.partitions[op.partition].entries.push(entry);
      entries.push(structuredClone(entry));
      applied.push(op);
      continue;
    }
    if (op.op === "UPDATE") {
      const entry = findActive(doc, op.id);
      if (!entry) {
        rejected.push({ op, reason: `unknown or inactive entry: ${op.id}` });
        continue;
      }
      let nextConfidence = null;
      if (op.changes.confidence !== void 0) {
        const cap = capForKinds(entry.evidence.map((e) => e.kind));
        if (op.changes.confidence > entry.confidence && entry.evidence.length < 2) {
          rejected.push({ op, reason: "confidence upgrade requires a second confirming observation" });
          continue;
        }
        nextConfidence = Math.min(op.changes.confidence, cap);
      }
      if (op.changes.content !== void 0) entry.content = op.changes.content.trim();
      if (nextConfidence !== null) entry.confidence = nextConfidence;
      entry.updatedAt = nowIso;
      entry.updateCount += 1;
      entries.push(structuredClone(entry));
      applied.push(op);
      continue;
    }
    if (op.op === "INVALIDATE") {
      const entry = findActive(doc, op.id);
      if (!entry) {
        rejected.push({ op, reason: `unknown or inactive entry: ${op.id}` });
        continue;
      }
      if (entry.temporal === "volatile") {
        rejected.push({ op, reason: "volatile expiry is code-owned (time-driven), not LLM-nominated" });
        continue;
      }
      const hasNewObservation = (op.evidence ?? []).length > 0 && (op.evidence ?? []).some((e) => parseIso(e.at) > parseIso(entry.evidence[entry.evidence.length - 1]?.at ?? ""));
      if (!hasNewObservation) {
        rejected.push({ op, reason: "stable INVALIDATE requires a newer contradicting observation" });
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
var dbSeq = 0;
function runDeterministicAging(doc, policy, now) {
  const nowIso = new Date(now).toISOString();
  const entries = [];
  let volatileExpired = 0;
  let lowActivityMarked = 0;
  for (const p of PARTITIONS) {
    for (const e of doc.partitions[p].entries) {
      if (e.validTo !== null) continue;
      const lastEvidence = Math.max(...e.evidence.map((x) => parseIso(x.at)), parseIso(e.updatedAt));
      if (e.temporal === "volatile") {
        if (now - lastEvidence > policy.profile.volatileDays * DAY_MS2) {
          e.validTo = nowIso;
          e.updatedAt = nowIso;
          e.updateCount += 1;
          volatileExpired += 1;
          entries.push(structuredClone(e));
        }
      } else if (!e.lowActivity && now - lastEvidence > policy.profile.stableLowActivityDays * DAY_MS2) {
        e.lowActivity = true;
        lowActivityMarked += 1;
        entries.push(structuredClone(e));
      }
    }
  }
  return { volatileExpired, lowActivityMarked, entries };
}
function persistWithJournal(guard, dataDir, doc, record, opts) {
  const v = record.entries === void 0 ? void 0 : JOURNAL_VERSION;
  const line = JSON.stringify({ ts: (/* @__PURE__ */ new Date()).toISOString(), ...record, v });
  const journal = journalFilePath(dataDir);
  fs5.mkdirSync(dataDir, { recursive: true });
  return withFileLock(
    journal,
    () => {
      writeJournalLine(guard, journal, line);
      try {
        saveJson(guard, profileFilePath(dataDir), doc);
      } catch (e) {
        const entry = {
          event: "profile_projection_write_failed",
          runId: record.runId,
          error: String(e).slice(0, 160),
          journalAppended: true
        };
        if (opts?.onProjectionError) {
          try {
            opts.onProjectionError(entry);
          } catch {
          }
        } else {
          appendAuditLine(path5.join(dataDir, "logs", "heartbeat.jsonl"), entry);
        }
        return { journalAppended: true, projectionWritten: false, projectsProjectionWritten: false };
      }
      return {
        journalAppended: true,
        projectionWritten: true,
        projectsProjectionWritten: writeProjectsProjectionUnlocked(guard, dataDir, record, opts?.onProjectionError)
      };
    },
    lockOpts(opts?.lockWaitMs)
  );
}
function writeProjectsProjectionUnlocked(guard, dataDir, record, onProjectionError) {
  const events = record.projects;
  if (!Array.isArray(events) || events.length === 0) return false;
  const audit = (entry) => {
    if (onProjectionError) {
      try {
        onProjectionError(entry);
        return;
      } catch {
      }
      return;
    }
    appendAuditLine(path5.join(dataDir, "logs", "heartbeat.jsonl"), entry);
  };
  try {
    const loaded = loadProjectsState(guard, dataDir);
    if (!loaded.ok) {
      appendAuditLine(path5.join(dataDir, "logs", "heartbeat.jsonl"), {
        event: "projects_state_rebuild_pending",
        runId: record.runId,
        reason: String(loaded.reason ?? (loaded.exists ? "unreadable" : "missing")).slice(0, 160)
      });
      const restored = restoreInEffect(guard, dataDir);
      if (restored) {
        if (!restored.ok) {
          audit({
            event: "projects_state_rebuild_incomplete",
            runId: record.runId,
            view: "restore",
            truncatedTail: restored.truncatedTail,
            badRecords: restored.badRecords,
            unreadableShards: restored.unreadableShards
          });
          return false;
        }
        saveProjectsState(guard, dataDir, restored.projects);
        return true;
      }
      const replayed = replayJournal(guard, dataDir);
      const bad = replayed.badRecords ?? 0;
      const unreadable = replayed.unreadableShards ?? 0;
      if (replayed.truncatedTail > 0 || bad > 0 || unreadable > 0) {
        audit({
          event: "projects_state_rebuild_incomplete",
          runId: record.runId,
          truncatedTail: replayed.truncatedTail,
          badRecords: bad,
          unreadableShards: unreadable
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
    audit({
      event: "projects_projection_write_failed",
      runId: record.runId,
      error: String(e).slice(0, 160),
      journalAppended: true
    });
    return false;
  }
}
function applyOpPermissive(doc, op, ts) {
  if (op.op === "ADD") {
    dbSeq += 1;
    doc.partitions[op.partition].entries.push({
      id: op.assignedId ?? `r${dbSeq.toString(36)}${randomUUID().slice(0, 4)}`,
      partition: op.partition,
      topic: op.topic,
      subTopic: op.subTopic,
      content: op.content,
      confidence: op.confidence ?? 0.5,
      temporal: op.temporal ?? "stable",
      validFrom: ts,
      validTo: null,
      supersededBy: null,
      evidence: op.evidence,
      createdAt: ts,
      updatedAt: ts,
      updateCount: 0
    });
    return;
  }
  if (op.op === "UPDATE") {
    const e = [...PARTITIONS].flatMap((p) => doc.partitions[p].entries).find((x) => x.id === op.id);
    if (e) {
      if (op.changes.content !== void 0) e.content = op.changes.content;
      if (op.changes.confidence !== void 0) e.confidence = op.changes.confidence;
      e.updatedAt = ts;
      e.updateCount += 1;
    }
    return;
  }
  if (op.op === "INVALIDATE") {
    const e = [...PARTITIONS].flatMap((p) => doc.partitions[p].entries).find((x) => x.id === op.id);
    if (e) {
      e.validTo = ts;
      e.updatedAt = ts;
      e.updateCount += 1;
    }
  }
}
function canonicalProjectsJson(state) {
  return JSON.stringify({ version: state.version, seq: state.seq, projects: state.projects });
}
function projectsDivergence(replayed, disk) {
  if (!disk.exists) {
    const empty = canonicalProjectsJson(replayed) === canonicalProjectsJson(emptyProjectsState());
    return empty ? null : {
      id: "(projects)",
      expected: "present in journal replay",
      actual: "projects-state.json missing on disk"
    };
  }
  if (!disk.ok) {
    return { id: "(projects)", expected: "a readable project state", actual: "projects-state.json unreadable" };
  }
  if (canonicalProjectsJson(disk.state) === canonicalProjectsJson(replayed)) return null;
  if (disk.state.seq !== replayed.seq) {
    return { id: "(projects)", expected: `seq ${replayed.seq}`, actual: `seq ${disk.state.seq}` };
  }
  const diskById = new Map(disk.state.projects.map((p) => [p.id, JSON.stringify(p)]));
  const replayById = new Map(replayed.projects.map((p) => [p.id, JSON.stringify(p)]));
  for (const [id, json] of replayById) {
    const at = diskById.get(id);
    if (at === void 0) return { id: `(projects:${id})`, expected: "present in journal replay", actual: "absent on disk" };
    if (at !== json) return { id: `(projects:${id})`, expected: "differs from journal replay", actual: "differs on disk" };
  }
  for (const id of diskById.keys()) {
    if (!replayById.has(id)) return { id: `(projects:${id})`, expected: "absent in journal replay", actual: "present on disk" };
  }
  return { id: "(projects)", expected: "state equal to journal replay", actual: "state differs on disk" };
}
function verifyProfile(guard, dataDir) {
  const replayed = replayJournal(guard, dataDir);
  const onDisk = loadProfile(guard, profileFilePath(dataDir));
  const strip = (doc) => JSON.stringify(doc.partitions, (k, v) => ["id", "supersededBy", "validFrom", "createdAt", "updatedAt", "retiredAt"].includes(k) ? "<norm>" : v);
  const ok = strip(replayed.doc) === strip(onDisk);
  const projectsIssue = ok ? projectsDivergence(replayed.projects, loadProjectsState(guard, dataDir)) : null;
  if (ok && !projectsIssue) return { ok: true, truncatedTail: replayed.truncatedTail, records: replayed.records };
  if (!ok) {
    const diskIds = new Set([...PARTITIONS].flatMap((p) => onDisk.partitions[p].entries.map((e) => e.content)));
    const replayIds = new Set([...PARTITIONS].flatMap((p) => replayed.doc.partitions[p].entries.map((e) => e.content)));
    const onlyDisk = [...diskIds].find((c) => !replayIds.has(c));
    const onlyReplay = [...replayIds].find((c) => !diskIds.has(c));
    return {
      ok: false,
      firstDivergence: {
        id: onlyDisk ?? onlyReplay ?? "(content)",
        expected: onlyReplay ? "absent in journal replay" : "present in journal replay",
        actual: onlyDisk ? "present on disk" : "absent on disk"
      },
      truncatedTail: replayed.truncatedTail,
      records: replayed.records
    };
  }
  return {
    ok: false,
    firstDivergence: projectsIssue,
    truncatedTail: replayed.truncatedTail,
    records: replayed.records
  };
}
function projectsAbs(dataDir) {
  return path5.join(dataDir, PROJECTS_STATE_FILE);
}
function freeBackupPath(guard, dataDir, base, stamp) {
  let candidate = path5.join(dataDir, `${base}.before-restore-${stamp}`);
  let n = 1;
  while (fs5.existsSync(guard.assert(candidate))) {
    candidate = path5.join(dataDir, `${base}.before-restore-${stamp}-${n}`);
    n += 1;
  }
  return candidate;
}
function hasProjectState(state) {
  return state.projects.length > 0 || state.seq > 0;
}
function rewriteProjectProjectionUnlocked(guard, dataDir, replayed, disk) {
  if (!hasProjectState(replayed) && !disk.exists) return { wrote: false };
  try {
    saveProjectsState(guard, dataDir, replayed);
    return { wrote: true };
  } catch (e) {
    try {
      appendAuditLine(path5.join(dataDir, "logs", "heartbeat.jsonl"), {
        event: "projects_projection_write_failed",
        error: String(e).slice(0, 160),
        journalAppended: true
      });
    } catch {
    }
    return { wrote: false };
  }
}
function rebuildProfile(guard, dataDir, opts = {}) {
  const run = () => {
    const replayed = replayJournal(guard, dataDir);
    const target = profileFilePath(dataDir);
    const diskProjects = loadProjectsState(guard, dataDir);
    if (opts.check) {
      const onDisk = loadProfile(guard, target);
      const profileSame = JSON.stringify(onDisk) === JSON.stringify(replayed.doc);
      const projectsIssue = projectsDivergence(replayed.projects, diskProjects);
      const same = profileSame && projectsIssue === null;
      return {
        ok: same,
        truncatedTail: replayed.truncatedTail,
        records: replayed.records,
        wrote: false,
        diffSummary: !profileSame ? "materialized view differs from journal replay" : projectsIssue ? `project projection differs from journal replay (${projectsIssue.id})` : "no diff"
      };
    }
    saveJson(guard, target, replayed.doc);
    if (replayed.truncatedTail > 0) {
      writeText(
        guard,
        path5.join(dataDir, "logs", "rebuild-report.txt"),
        `rebuild truncated ${replayed.truncatedTail} torn line(s) at journal tail; ${replayed.records} records applied
`
      );
    }
    const projects = rewriteProjectProjectionUnlocked(guard, dataDir, replayed.projects, diskProjects);
    return {
      ok: true,
      truncatedTail: replayed.truncatedTail,
      records: replayed.records,
      wrote: true,
      projectsWrote: projects.wrote,
      projectsSeq: replayed.projects.seq
    };
  };
  if (opts.check) return run();
  return withFileLock(journalFilePath(dataDir), run, lockOpts(opts.lockWaitMs));
}
var isNoDiff = (d) => d.added === 0 && d.removed === 0 && d.changed === 0;
function diffAgainstDisk(nowDoc, atDoc) {
  const nowIds = /* @__PURE__ */ new Map();
  const atIds = /* @__PURE__ */ new Map();
  for (const p of PARTITIONS) {
    for (const e of nowDoc.partitions[p].entries) nowIds.set(e.id, e.content);
    for (const e of atDoc.partitions[p].entries) atIds.set(e.id, e.content);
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
function maxRecordTsAtMost(guard, dataDir, bound) {
  let max = 0;
  for (const text of readJournalTexts(guard, dataDir)) {
    for (const line of text.split("\n")) {
      const s = line.trim();
      if (!s) continue;
      let ts = "";
      try {
        ts = String(JSON.parse(s).ts ?? "");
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
function restoreAt(guard, dataDir, iso, opts = {}) {
  const tMs = Date.parse(iso);
  if (!Number.isFinite(tMs)) throw new Error(`restore: invalid ISO timestamp: ${iso}`);
  if (opts.dryRun) return restoreAtLocked(guard, dataDir, tMs, true);
  return withFileLock(journalFilePath(dataDir), () => restoreAtLocked(guard, dataDir, tMs, false), lockOpts(opts.lockWaitMs));
}
function restoreAtLocked(guard, dataDir, tMs, dryRun) {
  const newest = maxRecordTsAtMost(guard, dataDir, Number.MAX_SAFE_INTEGER);
  const toNow = newest > 0 && tMs >= newest;
  const disk = loadProfile(guard, profileFilePath(dataDir));
  let target;
  let diff;
  let targetProjects;
  const diskProjects = loadProjectsState(guard, dataDir);
  if (toNow) {
    const asOf = replayJournal(guard, dataDir, { untilTs: newest });
    target = asOf.doc;
    targetProjects = asOf.projects;
    diff = diffAgainstDisk(disk, target);
    if (isNoDiff(diff) && projectsDivergence(targetProjects, diskProjects) === null) {
      try {
        fs5.rmSync(guard.assert(path5.join(dataDir, RESTORE_MARKER_FILE)), { force: true });
      } catch {
      }
      return { restoredTo: newest, backupPath: "", wrote: false, toNow, diff };
    }
  } else {
    const asOf = replayJournal(guard, dataDir, { untilTs: tMs });
    target = asOf.doc;
    targetProjects = asOf.projects;
    diff = diffAgainstDisk(disk, target);
  }
  const report = {
    restoredTo: maxRecordTsAtMost(guard, dataDir, tMs),
    backupPath: "",
    wrote: false,
    toNow,
    diff
  };
  if (dryRun) return report;
  const profileAbs = profileFilePath(dataDir);
  let backupPath = "";
  if (fs5.existsSync(guard.assert(profileAbs))) {
    const stamp = (/* @__PURE__ */ new Date()).toISOString().replace(/[-:T]/g, "").slice(0, 14);
    const candidate = freeBackupPath(guard, dataDir, "profile.json", stamp);
    writeText(guard, candidate, fs5.readFileSync(guard.assert(profileAbs), "utf8"));
    backupPath = candidate;
  }
  saveJson(guard, profileAbs, target);
  let projectsBackupPath = "";
  let projectsWrote = false;
  if (hasProjectState(targetProjects) || diskProjects.exists) {
    const stamp = (/* @__PURE__ */ new Date()).toISOString().replace(/[-:T]/g, "").slice(0, 14);
    if (fs5.existsSync(guard.assert(projectsAbs(dataDir)))) {
      try {
        const candidate = freeBackupPath(guard, dataDir, PROJECTS_STATE_FILE, stamp);
        writeText(guard, candidate, fs5.readFileSync(guard.assert(projectsAbs(dataDir)), "utf8"));
        projectsBackupPath = candidate;
      } catch {
      }
    }
    projectsWrote = rewriteProjectProjectionUnlocked(guard, dataDir, targetProjects, diskProjects).wrote;
  }
  try {
    if (toNow) {
      fs5.rmSync(guard.assert(path5.join(dataDir, RESTORE_MARKER_FILE)), { force: true });
    } else {
      saveJson(guard, path5.join(dataDir, RESTORE_MARKER_FILE), {
        untilTs: tMs,
        at: (/* @__PURE__ */ new Date()).toISOString()
      });
    }
  } catch {
  }
  report.backupPath = backupPath;
  report.wrote = true;
  report.projectsWrote = projectsWrote;
  report.projectsBackupPath = projectsBackupPath;
  return report;
}
var RESTORE_MARKER_FILE = "profile.restore-marker.json";
function readRestoreMarker(guard, dataDir) {
  try {
    const raw = loadJson(guard, path5.join(dataDir, RESTORE_MARKER_FILE));
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
    const untilTs = Number(raw.untilTs);
    if (!Number.isFinite(untilTs)) return null;
    const stated = typeof raw.at === "string" ? Date.parse(raw.at) : Number.NaN;
    if (Number.isFinite(stated)) return { untilTs, at: stated };
    try {
      const mtime = fs5.statSync(guard.assert(path5.join(dataDir, RESTORE_MARKER_FILE))).mtimeMs;
      if (Number.isFinite(mtime)) return { untilTs, at: mtime };
    } catch {
    }
    return { untilTs };
  } catch {
    return null;
  }
}
function restoreInEffect(guard, dataDir) {
  const marker = readRestoreMarker(guard, dataDir);
  if (marker === null) return null;
  const after = marker.at ?? marker.untilTs;
  try {
    const asOfReplay = replayJournal(guard, dataDir, { untilTs: marker.untilTs });
    const expectedReplay = replayJournal(guard, dataDir, {
      projects: { state: asOfReplay.projects, after }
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
      unreadableShards
    };
  } catch {
    return null;
  }
}
function authoritativeProjectsState(guard, dataDir) {
  const disk = loadProjectsState(guard, dataDir);
  if (disk.ok) return { state: disk.state, ok: true, rebuilt: false, ...disk.reason ? { reason: disk.reason } : {} };
  const why = "\u6295\u5F71\u4E0D\u53EF\u8BFB\uFF1A" + (disk.reason ?? "unknown");
  try {
    const restored = restoreInEffect(guard, dataDir);
    if (restored) {
      if (!restored.ok) {
        return {
          state: emptyProjectsState(),
          ok: false,
          rebuilt: false,
          reason: `${why}\uFF1Bjournal \u4E0D\u5B8C\u6574\uFF08restore \u89C6\u56FE\uFF09\uFF1AtruncatedTail=${restored.truncatedTail} / badRecords=${restored.badRecords} / unreadableShards=${restored.unreadableShards}`
        };
      }
      return { state: restored.projects, ok: true, rebuilt: true, reason: why };
    }
    const replayed = replayJournal(guard, dataDir);
    const bad = replayed.badRecords ?? 0;
    const unreadable = replayed.unreadableShards ?? 0;
    if (replayed.truncatedTail > 0 || bad > 0 || unreadable > 0) {
      return {
        state: emptyProjectsState(),
        ok: false,
        rebuilt: false,
        reason: `${why}\uFF1Bjournal \u4E0D\u5B8C\u6574\uFF1AtruncatedTail=${replayed.truncatedTail} / badRecords=${bad} / unreadableShards=${unreadable}`
      };
    }
    return { state: replayed.projects, ok: true, rebuilt: true, reason: why };
  } catch (e) {
    return { state: emptyProjectsState(), ok: false, rebuilt: false, reason: why + "\uFF1Bjournal \u91CD\u653E\u5931\u8D25\uFF1A" + String(e).slice(0, 120) };
  }
}
var PROJECTS_KEY_RE = /"projects"\s*:\s*\[/;
function reconcileAgainst(guard, dataDir, disk, expected, restoreReason, audit, lockWaitMs) {
  const seqReplay = expected.seq;
  const seqDisk = disk.exists && disk.ok ? disk.state.seq : void 0;
  const watermarks = seqDisk === void 0 ? { seqReplay } : { seqDisk, seqReplay };
  if (projectsDivergence(expected, disk) === null) {
    const action2 = restoreReason ? "none" : "unchanged";
    audit({
      event: "projects_state_reconciled",
      ...watermarks,
      action: action2,
      ...restoreReason ? { reason: restoreReason } : {}
    });
    return restoreReason ? { action: action2, seqReplay, reason: restoreReason } : { action: action2, ...watermarks };
  }
  const action = !disk.exists || !disk.ok ? "rebuilt" : "rewritten";
  const written = tryProfileWriteLock(guard, dataDir, () => rewriteProjectProjectionUnlocked(guard, dataDir, expected, { ...disk, exists: true }), {
    reason: "projects projection heal",
    waitMs: lockWaitMs
  });
  if (written === null) {
    audit({ event: "projects_state_reconciled", action: "failed", ...watermarks, reason: "locked out" });
    return { action: "failed", ...watermarks, reason: "locked out" };
  }
  if (!written.wrote) {
    audit({ event: "projects_state_reconciled", action: "failed", ...watermarks, reason: "write failed" });
    return { action: "failed", ...watermarks, reason: "write failed" };
  }
  audit({ event: "projects_state_reconciled", action, ...watermarks });
  return { action, ...watermarks };
}
function syncProjectsState(guard, dataDir, opts = {}) {
  const audit = (entry) => {
    try {
      appendAuditLine(path5.join(dataDir, "logs", "heartbeat.jsonl"), entry);
    } catch {
    }
  };
  try {
    const disk = loadProjectsState(guard, dataDir);
    if (!opts.force) {
      let live = "";
      try {
        live = readText(guard, journalFilePath(dataDir), "");
      } catch {
        live = "";
      }
      if (!disk.exists && !PROJECTS_KEY_RE.test(live)) {
        audit({ event: "projects_state_reconciled", action: "none" });
        return { action: "none" };
      }
      const restored = restoreInEffect(guard, dataDir);
      if (restored) {
        if (!restored.ok) return { action: "failed", reason: "restore in effect but journal incomplete" };
        return reconcileAgainst(guard, dataDir, disk, restored.projects, "restore in effect", audit, opts.lockWaitMs);
      }
    }
    const replayed = replayJournal(guard, dataDir);
    return reconcileAgainst(guard, dataDir, disk, replayed.projects, void 0, audit, opts.lockWaitMs);
  } catch (e) {
    const reason = String(e).slice(0, 160);
    audit({ event: "projects_state_reconciled", action: "failed", reason });
    return { action: "failed", reason };
  }
}
var WIPE_FILES = ["profile.json", "profile_inbox.jsonl", "profile_journal.jsonl", SNAPSHOT_FILE, "projects-state.json", RESTORE_MARKER_FILE];
var WIPE_PATTERNS = [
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
  /\.incoming-\d{14}$/
];
function wipeProfile(guard, dataDir, opts = {}) {
  if (!fs5.existsSync(guard.assert(dataDir))) return [];
  return withFileLock(journalFilePath(dataDir), () => wipeProfileLocked(guard, dataDir), lockOpts(opts.lockWaitMs));
}
function wipeProfileLocked(guard, dataDir) {
  const removed = [];
  for (const f of WIPE_FILES) {
    const abs = guard.assert(path5.join(dataDir, f));
    if (fs5.existsSync(abs)) {
      fs5.rmSync(abs, { force: true });
      removed.push(f);
    }
  }
  for (const re of WIPE_PATTERNS) {
    let rels = [];
    try {
      rels = matchFilesRecursive(guard.assert(dataDir), re);
    } catch {
      rels = [];
    }
    for (const rel of rels) {
      try {
        fs5.rmSync(guard.assert(path5.join(dataDir, rel)), { force: true });
        removed.push(rel);
      } catch {
      }
    }
  }
  return removed;
}

export {
  appendAuditLine,
  readAuditLines,
  pruneAuditFile,
  deepMerge,
  USER_POLICY_FILE,
  loadPolicy,
  updateUserPolicy,
  PARTITIONS,
  loadProfileSchema,
  MAX_TOUCHES_PER_RUN,
  PROJECT_SOURCES,
  resolveProjectsTtlDays,
  loadProjectsState,
  saveProjectsState,
  activeUntilOf,
  isActive,
  isClosed,
  statusOf,
  applyTouch,
  applyWander,
  findProject,
  applyProjectEvents,
  materializeEvidence,
  profileFilePath,
  journalFilePath,
  appendJournalLine,
  tryProfileWriteLock,
  SNAPSHOT_FILE,
  ARCHIVE_PREFIX,
  SNAPSHOT_ARCHIVE_PREFIX,
  SNAPSHOT_ARCHIVE_NAME_RE,
  snapshotFilePath,
  readSnapshotFile,
  listSnapshots,
  replayJournal,
  readJournalTexts,
  loadProfile,
  applyOpsToDoc,
  runDeterministicAging,
  persistWithJournal,
  verifyProfile,
  rebuildProfile,
  restoreAt,
  RESTORE_MARKER_FILE,
  readRestoreMarker,
  restoreInEffect,
  authoritativeProjectsState,
  syncProjectsState,
  wipeProfile
};
//# sourceMappingURL=chunk-6MJ6YUYH.js.map