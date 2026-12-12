// Policy shape + runtime validation. Factory defaults live in config/policy.json
// (read-only); the user layer in data/settings/policy.json overrides via deep
// merge (design doc §13, D3).

export interface QuietHours {
  start: string; // "HH:MM"
  end: string;   // "HH:MM"
}

export interface BrowseWindow {
  start: string;
  end: string;
}

export interface Policy {
  heartbeat: {
    intervalMin: number;
    idleMode: boolean;
    archiveRotatedHome: boolean;
    /** v2.1.0 interval jitter: each hop draws interval × (1 + u), u uniform in
     *  [-p, +p] with p = this/100. Range [0, 50]. OPTIONAL in the type so
     *  pre-existing policy layers still validate; when absent the runtime
     *  applies the factory default ±20 (clampJitterPct in src/core/orchestrator/interval.ts). */
    intervalJitterPct?: number;
  };
  gate: {
    maxDailySend: number;
    cooldownMinutes: number;
    quietHours: QuietHours;
  };
  browse: {
    windows: BrowseWindow[];
    minIntervalHours: number;
    maxSeedsPerVisit: number;
  };
  seeds: {
    maxActive: number;
    ttlDays: { news: number; fandom: number; scene: number; promise: number };
    coldBenchDays: number;
    /** Archive-area cap (v1.9.0): gc trims archived seeds beyond this, oldest first. */
    archiveCap: number;
    retireAfterUsed: number;
    scoreWeights: { freshness: number; unused: number; confidence: number };
  };
  profile: {
    consolidation: { minIntervalHours: number; inboxBacklog: number };
    partitionCap: number;
    maxOpsPerRun: number;
    confidenceCap: { chat: number; screen: number; browse: number };
    volatileDays: number;
    stableLowActivityDays: number;
    psyEnabled: boolean;
  };
  /** Observation depth (v1.8.0): how much of each user message enters the inbox. */
  observe: { maxChars: number; perBeat: number };
  /** v2.5 auto-focus binding. OPTIONAL so pre-2.5 policy layers still
   *  validate; absent reads as off. When on, the session the user is talking
   *  in is observed automatically (one auto binding; the previous one is
   *  released when the focus moves). Manual bindings are never touched. */
  bindings?: {
    autoObserve?: boolean;
  };
  weekly: {
    enabled: boolean;
    /** v2.0 (item 5): how many past reports the store keeps and the card lists. */
    keepReports: number;
  };
  retention: { envPulseHours: number; decisionLogDays: number };
  /** v2.2 optional per-source config. Absent = every source's own default
   *  behaviour (bilibili: on iff a credential exists). OPTIONAL so pre-2.2
   *  policy layers still validate. */
  sources?: {
    bilibili?: {
      /** false = hard-disable the source even with a credential. */
      enabled?: boolean;
      /** Fallback credential: text file whose content parses as SESSDATA. */
      cookieFile?: string;
    };
  };
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function fail(msg: string): never {
  throw new Error(`policy: ${msg}`);
}

export function assertPolicy(input: unknown): asserts input is Policy {
  if (!isPlainObject(input)) fail('root must be an object');
  const p = input;
  const hb = p.heartbeat;
  if (!isPlainObject(hb)) fail('heartbeat missing');
  if (typeof hb.intervalMin !== 'number' || hb.intervalMin < 1 || hb.intervalMin > 1440) {
    fail('heartbeat.intervalMin must be a number in [1, 1440]');
  }
  if (typeof hb.idleMode !== 'boolean') fail('heartbeat.idleMode must be boolean');
  if (typeof hb.archiveRotatedHome !== 'boolean') fail('heartbeat.archiveRotatedHome must be boolean');
  // v2.1.0: optional — pre-existing policy layers (and hand-built literals in
  // tests) predate it; the runtime default lives in the orchestrator.
  if (hb.intervalJitterPct !== undefined
    && (typeof hb.intervalJitterPct !== 'number' || hb.intervalJitterPct < 0 || hb.intervalJitterPct > 50)) {
    fail('heartbeat.intervalJitterPct must be a number in [0, 50]');
  }
  const g = p.gate;
  if (!isPlainObject(g)) fail('gate missing');
  if (typeof g.maxDailySend !== 'number' || g.maxDailySend < 0) fail('gate.maxDailySend must be >= 0');
  if (typeof g.cooldownMinutes !== 'number' || g.cooldownMinutes < 0) fail('gate.cooldownMinutes must be >= 0');
  const qh = g.quietHours;
  if (!isPlainObject(qh)) fail('gate.quietHours missing');
  if (typeof qh.start !== 'string' || !HHMM.test(qh.start) || typeof qh.end !== 'string' || !HHMM.test(qh.end)) {
    fail('gate.quietHours must be {start:"HH:MM", end:"HH:MM"}');
  }
  const b = p.browse;
  if (!isPlainObject(b)) fail('browse missing');
  if (!Array.isArray(b.windows) || b.windows.length === 0) fail('browse.windows must be a non-empty array');
  for (const w of b.windows) {
    if (!isPlainObject(w)) fail('browse.windows entries must be objects');
    if (typeof w.start !== 'string' || !HHMM.test(w.start) || typeof w.end !== 'string' || !HHMM.test(w.end)) {
      fail('browse.windows entries must be {start:"HH:MM", end:"HH:MM"}');
    }
  }
  if (typeof b.minIntervalHours !== 'number' || b.minIntervalHours <= 0) fail('browse.minIntervalHours must be > 0');
  if (typeof b.maxSeedsPerVisit !== 'number' || b.maxSeedsPerVisit < 1) fail('browse.maxSeedsPerVisit must be >= 1');
  const s = p.seeds;
  if (!isPlainObject(s)) fail('seeds missing');
  if (typeof s.maxActive !== 'number' || s.maxActive < 1) fail('seeds.maxActive must be >= 1');
  if (!isPlainObject(s.ttlDays)) fail('seeds.ttlDays missing');
  for (const k of ['news', 'fandom', 'scene', 'promise'] as const) {
    if (typeof s.ttlDays[k] !== 'number') fail(`seeds.ttlDays.${k} missing`);
  }
  if (typeof s.coldBenchDays !== 'number') fail('seeds.coldBenchDays missing');
  if (typeof s.archiveCap !== 'number' || s.archiveCap < 1) fail('seeds.archiveCap must be >= 1');
  if (typeof s.retireAfterUsed !== 'number' || s.retireAfterUsed < 1) fail('seeds.retireAfterUsed must be >= 1');
  if (!isPlainObject(s.scoreWeights)) fail('seeds.scoreWeights missing');
  const pr = p.profile;
  if (!isPlainObject(pr)) fail('profile missing');
  const c = pr.consolidation;
  if (!isPlainObject(c)) fail('profile.consolidation missing');
  if (typeof c.minIntervalHours !== 'number' || typeof c.inboxBacklog !== 'number') fail('profile.consolidation fields missing');
  if (typeof pr.partitionCap !== 'number' || pr.partitionCap < 1) fail('profile.partitionCap must be >= 1');
  if (typeof pr.maxOpsPerRun !== 'number' || pr.maxOpsPerRun < 1) fail('profile.maxOpsPerRun must be >= 1');
  const cc = pr.confidenceCap;
  if (!isPlainObject(cc)) fail('profile.confidenceCap missing');
  if (typeof cc.chat !== 'number' || typeof cc.screen !== 'number' || typeof cc.browse !== 'number') {
    fail('profile.confidenceCap fields missing');
  }
  if (typeof pr.volatileDays !== 'number' || pr.volatileDays < 1) fail('profile.volatileDays must be >= 1');
  if (typeof pr.stableLowActivityDays !== 'number' || pr.stableLowActivityDays < 1) fail('profile.stableLowActivityDays must be >= 1');
  if (typeof pr.psyEnabled !== 'boolean') fail('profile.psyEnabled must be boolean');
  const ob = p.observe;
  if (!isPlainObject(ob)) fail('observe missing');
  if (typeof ob.maxChars !== 'number' || ob.maxChars < 20 || ob.maxChars > 2000) fail('observe.maxChars must be in [20, 2000]');
  if (typeof ob.perBeat !== 'number' || ob.perBeat < 1 || ob.perBeat > 100) fail('observe.perBeat must be in [1, 100]');
  // v2.5: auto-focus binding switch. Optional layer; when present every
  // declared field must be well-typed, and an unknown shape is a hard fail
  // (a typo'd switch must not silently read as "off").
  if (p.bindings !== undefined) {
    if (!isPlainObject(p.bindings)) fail('bindings must be an object when present');
    if (p.bindings.autoObserve !== undefined && typeof p.bindings.autoObserve !== 'boolean') {
      fail('bindings.autoObserve must be boolean when present');
    }
  }
  if (!isPlainObject(p.weekly)) fail('weekly missing');
  if (typeof p.weekly.enabled !== 'boolean') fail('weekly.enabled must be boolean');
  if (typeof p.weekly.keepReports !== 'number' || p.weekly.keepReports < 1 || p.weekly.keepReports > 52) {
    fail('weekly.keepReports must be a number in [1, 52]');
  }
  const r = p.retention;
  if (!isPlainObject(r)) fail('retention missing');
  if (typeof r.envPulseHours !== 'number' || typeof r.decisionLogDays !== 'number') fail('retention fields missing');
  // v2.2: sources is entirely optional and only validated when present — old
  // policy layers (and hand-built test literals) must keep validating.
  if (p.sources !== undefined) {
    if (!isPlainObject(p.sources)) fail('sources must be an object when present');
    const bili = p.sources.bilibili;
    if (bili !== undefined) {
      if (!isPlainObject(bili)) fail('sources.bilibili must be an object when present');
      if (bili.enabled !== undefined && typeof bili.enabled !== 'boolean') {
        fail('sources.bilibili.enabled must be boolean when present');
      }
      if (bili.cookieFile !== undefined && typeof bili.cookieFile !== 'string') {
        fail('sources.bilibili.cookieFile must be a string when present');
      }
    }
  }
}

/** Recursive merge: user values win; objects merge, arrays and scalars replace. */
export function deepMerge<T>(base: T, override: unknown): T {
  if (!isPlainObject(base) || !isPlainObject(override)) {
    return (override === undefined ? base : (override as T));
  }
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(override)) {
    out[k] = v === undefined ? (base as Record<string, unknown>)[k] : deepMerge((base as Record<string, unknown>)[k], v);
  }
  return out as T;
}