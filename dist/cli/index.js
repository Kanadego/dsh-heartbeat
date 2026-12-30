import {
  applyMigrationEntries,
  collectMigrationEntries,
  decryptContainer,
  encryptContainer
} from "../chunk-QRPBSQGX.js";
import {
  BUNDLED_PRESET_ID,
  conventionalUserPresetRoot,
  describeInstall,
  installBundledPreset,
  presetStatus
} from "../chunk-XQ6Y3M6G.js";
import {
  openPath
} from "../chunk-OCBE2AKW.js";
import {
  EXCERPT_HEADER,
  appendExcerpt,
  createPathGuard,
  excerptFilePath,
  readExcerpts,
  removeExcerpt
} from "../chunk-5E46OCRP.js";
import {
  activeSeeds,
  addSeed,
  adviseWander,
  archiveSeedById,
  archivedSeeds,
  browseStatus,
  completeWander,
  ensureRegistered,
  gcPool,
  listWeeklyReports,
  loadInterests,
  loadPool,
  readWeeklyReport,
  seedsFilePath,
  sendNewMessageHint,
  surfaceSeed,
  weeklyDirPath
} from "../chunk-EBFAX63B.js";
import "../chunk-73UOX4G7.js";
import {
  CORRECTIONS_DONE_HEADER,
  CORRECTIONS_HEADER,
  LEDGER_DONE_HEADER,
  appendEntry,
  correctionsDoneFilePath,
  correctionsFilePath,
  ledgerDoneFilePath,
  ledgerFilePath,
  markDone,
  readLedger,
  scanPending,
  seedBookFile
} from "../chunk-NFRUFSJ3.js";
import {
  localDayKey
} from "../chunk-BKUJVA3L.js";
import {
  SNAPSHOT_ARCHIVE_NAME_RE,
  loadPolicy,
  loadProfile,
  profileFilePath,
  rebuildProfile,
  verifyProfile,
  wipeProfile
} from "../chunk-XHEK2PSM.js";
import {
  appendAuditLine,
  pruneAuditFile
} from "../chunk-6YSL6CRZ.js";
import {
  containerKind,
  dshHomeDir,
  initWorkspace,
  matchFilesRecursive,
  upgradeVaultTree,
  vaultKeyPath,
  writeText
} from "../chunk-CAD57SUD.js";
import {
  atomicWriteFileSync,
  shredFileSync
} from "../chunk-66IUDHCY.js";

// src/cli/index.ts
import fs2 from "fs";
import path2 from "path";
import { pathToFileURL } from "url";

// src/vault/burn-list.ts
import fs from "fs";
import path from "path";
var BURN_LIST = [
  { file: "profile.json", note: "\u753B\u50CF\u7269\u5316\u89C6\u56FE" },
  { file: "profile_inbox.jsonl", note: "\u89C2\u5BDF\u6536\u4EF6\u7BB1" },
  { file: "profile_journal.jsonl", note: "\u753B\u50CF\u64CD\u4F5C\u6D41\u6C34" },
  // H-19: the rotation shards hold the whole profile history and are written
  // in PLAINTEXT — a burn that leaves them behind leaves the memory readable.
  { prefix: "profile_journal.archive-", note: "\u753B\u50CF\u6D41\u6C34\u5F52\u6863\u5206\u7247\uFF08\u660E\u6587\uFF1Bjournal \u8F6E\u8F6C\u4EA7\u7269\uFF09" },
  // HB-07 (2026-10-17): applyMigrationEntries copies every file it overwrites
  // to `${abs}.bak-migrate-${stamp}`. Those copies hold the OLD memory — a burn
  // that left them behind left the thing the user asked to destroy. The
  // `.incoming-` staging files are the same data, only younger.
  { match: /\.bak-migrate-\d{14}$/, note: "\u8FC1\u79FB\u5907\u4EFD\uFF08\u8FC1\u79FB\u5BFC\u5165\u65F6\u7684\u539F\u6587\u4EF6\u526F\u672C\uFF09" },
  { match: /\.incoming-\d{14}$/, note: "\u8FC1\u79FB\u6682\u5B58\u6B8B\u7559\uFF08\u5D29\u6E83\u9057\u7559\u7684\u5BFC\u5165\u526F\u672C\uFF09" },
  // 2.3.0: the ledger/corrections migration writes `<book>.md.bak-YYYYMMDD-HHMMSS`
  // (with `-N` on a same-second collision) — a full plaintext copy of the book.
  { match: /\.bak-\d{8}-\d{6}(-\d+)?$/, note: "\u4E66\u7C4D\u8FC1\u79FB\u5907\u4EFD\uFF08\u8D26\u672C/\u9519\u9898\u672C\u660E\u6587\u526F\u672C\uFF09" },
  { file: "profile_rhythm.json", note: "\u4F5C\u606F\u805A\u5408\uFF08\u7EAF\u7EDF\u8BA1\uFF09" },
  { file: "screen.json", note: "\u5C4F\u5E55\u5FEB\u7167\uFF08\u52A0\u5BC6\uFF09" },
  { file: "screen.jpg", note: "\u622A\u56FE\uFF08\u52A0\u5BC6\uFF09" },
  { file: "sent.json", note: "\u8868\u8FBE\u8BB0\u5F55\uFF08\u52A0\u5BC6\uFF09" },
  { file: "browse.json", note: "\u6D4F\u89C8\u6D41\u72B6\u6001\uFF08\u52A0\u5BC6\uFF09" },
  { file: "seeds.jsonl", note: "\u7D20\u6750\u6C60\uFF08\u52A0\u5BC6\uFF09" },
  { file: "ledger.md", note: "\u8D26\u672C\uFF08\u660E\u6587\uFF0C\u4EBA\u53EF\u8BFB\u662F\u8BBE\u8BA1\u76EE\u6807\uFF09" },
  // 2.3.0: done rows live in the archive now, and the corrections book is the
  // same memory in another file — a burn that leaves them behind leaves the
  // completions / the user's 错题本 readable.
  { file: "ledger-done.md", note: "\u8D26\u672C\u5F52\u6863\uFF08\u5DF2\u5B8C\u6210\u6761\u76EE\uFF09" },
  { file: "corrections.md", note: "\u9519\u9898\u672C\uFF08\u660E\u6587\uFF09" },
  { file: "corrections-done.md", note: "\u9519\u9898\u672C\u5F52\u6863\uFF08\u5DF2\u590D\u76D8\u6761\u76EE\uFF09" },
  { file: "envpulse.json", note: "\u73AF\u5883\u6E29\u5EA6\u8BA1\u5FEB\u7167" },
  { file: "gate.json", note: "\u95F8\u95E8\u8FD0\u884C\u65F6\u8BA1\u6570" },
  // v1.9.0 completion (H-19): these carry memory just as much as the rows
  // above — the persona report log records WHAT SHE SAID (spoken / seed_ids /
  // profile_ids / reason), so a burn that skips it is a burn that lies.
  { file: "profile_snapshot.json", note: "\u753B\u50CF\u5FEB\u7167\uFF08journal \u8F6E\u8F6C\u57FA\u7EBF\uFF09" },
  // v2.4.0: dated snapshot archives (profile restore 的还原点) each hold one
  // fold's full doc — same memory as the canonical file above, so a burn that
  // skipped them would leave the profile restorable. The regex (not a prefix)
  // so the canonical `profile_snapshot.json` is only matched by its own row.
  { match: SNAPSHOT_ARCHIVE_NAME_RE, note: "\u753B\u50CF\u5FEB\u7167\u5F52\u6863\uFF08\u6BCF\u65E5\u8FD8\u539F\u70B9\uFF0Cprofile_snapshot.<ts>.json\uFF09" },
  // v2.4.0: `profile restore` backs the current view up before overwriting
  // (profile.json.before-restore-<ts>) — a full copy of the pre-restore
  // memory, so it burns with the rest (same reasoning as .bak-migrate above).
  { match: /^profile\.json\.before-restore-\d{14}(-\d+)?$/, note: "\u753B\u50CF\u6062\u590D\u524D\u5907\u4EFD\uFF08profile restore \u4EA7\u7269\uFF09" },
  // v2.5.0 (DESIGN-NEXT §7 / §9-F26): profile restore backs the in-flight
  // project projection up the same way (store.ts restoreAt, next to the
  // profile.json copy above) — projects-state.json.before-restore-<ts>[-N].
  // It is the SAME project memory as the live projection: project ids,
  // renewal times and closed-record markers, only older and unencrypted
  // relative to the live row. A burn that left it behind left "which projects
  // the user was working on" readable on disk, so the privacy wipe had a hole.
  // The regex is anchored on the prefix (not a prefix target) because the
  // canonical projects-state.json must stay matched by its own row only.
  { match: /^projects-state\.json\.before-restore-\d{14}(-\d+)?$/, note: "\u9879\u76EE\u72B6\u6001\u6062\u590D\u524D\u5907\u4EFD\uFF08profile restore \u4EA7\u7269\uFF1B\u542B\u9879\u76EE ID \u4E0E\u7EED\u671F\u65F6\u95F4\uFF09" },
  { file: "cursors.json", note: "\u89C2\u5BDF\u6E38\u6807\uFF08\u4F1A\u8BDD\u4E8B\u4EF6\u4F4D\u70B9\uFF09" },
  { file: "seed_report.jsonl", note: "\u6295\u9012\u62A5\u8D26\u65E5\u5FD7\uFF08\u52A0\u5BC6\uFF09" },
  { file: "preference.json", note: "\u8BDD\u9898\u504F\u597D\u7EDF\u8BA1" },
  // v2.5.0 (DESIGN-NEXT §7 / §9-F26): the in-flight project projection carries
  // project ids and renewal times — it is memory even though it holds no prose,
  // and a burn that left it behind would leave "what the user was working on"
  // readable. H-19 pairs it with MIGRATE_FILES (migrate.ts) — add both or red.
  { file: "projects-state.json", note: "\u8FDB\u884C\u4E2D\u9879\u76EE\u72B6\u6001\u6295\u5F71\uFF08\u52A0\u5BC6\uFF1B\u542B\u9879\u76EE ID \u4E0E\u7EED\u671F\u65F6\u95F4\uFF09" },
  { dir: "weekly", note: "\u5468\u62A5\uFF08\u753B\u50CF\u4E0E\u7D20\u6750\u6563\u6587\uFF09" },
  { dir: "tmp", note: "\u89E3\u9501\u4E34\u65F6\u6587\u4EF6\uFF08\u5D29\u6E83\u6B8B\u7559\u7684\u89E3\u5BC6\u660E\u6587\u662F\u6700\u8BE5\u70E7\u7684\u4E1C\u897F\uFF09" },
  { dir: "logs", note: "\u5BA1\u8BA1\u4E0E\u51B3\u7B56\u65E5\u5FD7" },
  { dir: "exports", note: "\u5BFC\u51FA\u4EA7\u7269" }
];
var SETTINGS_DIR = "settings";
function prefixMatches(guard, paths, prefix) {
  try {
    return fs.readdirSync(guard.assert(paths.dataDir)).filter((f) => f.startsWith(prefix)).sort();
  } catch {
    return [];
  }
}
function matchTargets(guard, paths, re) {
  try {
    return matchFilesRecursive(guard.assert(paths.dataDir), re);
  } catch {
    return [];
  }
}
function planBurn(guard, paths, all = false) {
  const plan = [];
  for (const t of BURN_LIST) {
    const rel = t.file ?? t.dir ?? t.prefix ?? String(t.match ?? "");
    if (!all && rel === SETTINGS_DIR) continue;
    let exists = false;
    if (t.match) {
      exists = matchTargets(guard, paths, t.match).length > 0;
    } else if (t.prefix) {
      exists = prefixMatches(guard, paths, t.prefix).length > 0;
    } else {
      try {
        exists = fs.existsSync(guard.assert(path.join(paths.dataDir, rel)));
      } catch {
        exists = false;
      }
    }
    plan.push({ target: t, exists });
  }
  if (all) {
    plan.push({ target: { dir: SETTINGS_DIR, note: "\u7528\u6237\u8BBE\u5B9A\uFF08\u9690\u79C1\u5BAA\u7AE0/\u95F8\u95E8\u53C2\u6570\uFF09\u2014\u2014\u4EC5 --all \u8FDE\u5E26" }, exists: fs.existsSync(paths.settingsDir) });
  }
  return plan;
}
function executeBurn(guard, paths, opts = {}) {
  const burned = [];
  const missing = [];
  const passes = opts.shredPasses ?? 3;
  for (const t of BURN_LIST) {
    if (t.match) {
      const matches = matchTargets(guard, paths, t.match);
      if (matches.length === 0) {
        missing.push(String(t.match));
        continue;
      }
      for (const f of matches) {
        try {
          shredFileSync(guard.assert(path.join(paths.dataDir, f)), passes);
          burned.push(f);
        } catch {
        }
      }
      continue;
    }
    if (t.prefix) {
      const matches = prefixMatches(guard, paths, t.prefix);
      if (matches.length === 0) {
        missing.push(`${t.prefix}*`);
        continue;
      }
      for (const f of matches) {
        try {
          shredFileSync(guard.assert(path.join(paths.dataDir, f)), passes);
          burned.push(f);
        } catch {
        }
      }
      continue;
    }
    const rel = t.file ?? t.dir ?? String(t.match ?? "");
    const abs = path.join(paths.dataDir, rel);
    let absCanon;
    try {
      absCanon = guard.assert(abs);
    } catch {
      missing.push(rel);
      continue;
    }
    if (t.file) {
      if (fs.existsSync(absCanon)) {
        shredFileSync(absCanon, passes);
        burned.push(rel);
      } else {
        missing.push(rel);
      }
    } else if (fs.existsSync(absCanon)) {
      fs.rmSync(absCanon, { recursive: true, force: true });
      burned.push(rel);
    } else {
      missing.push(rel);
    }
  }
  if (opts.all) {
    fs.rmSync(paths.settingsDir, { recursive: true, force: true });
    burned.push(SETTINGS_DIR);
  }
  appendAuditLine(guard.assert(path.join(paths.dataDir, "profile_journal.jsonl")), {
    event: "BURN_EVENT",
    burned: burned.length,
    missing: missing.length,
    settingsPreserved: !opts.all
  });
  return { burned, missing };
}

// src/cli/index.ts
function usage() {
  return [
    "usage: heartbeat <command> [args]",
    "",
    "commands:",
    "  status                            workspace paths + policy summary",
    "  seeds add <text> [--tag t] [--source s] [--topic x] [--confidence n]",
    "  seeds list [--archived]           list active (or archived) seeds",
    "  seeds surface <id>                count a surfacing (rule 1 accounting)",
    "  seeds archive <id>                deliberate retirement (completed)",
    "  seeds gc                          run deterministic eviction rules 1-3",
    "  seeds stats                       pool status JSON",
    "  ledger add <text>                 register an open item",
    "  ledger list [--pending]           list entries",
    "  ledger done <id|substring>        mark an entry done (moves it to the archive)",
    "  ledger open [--done]              open ledger.md (or its archive) in the default editor",
    "  corrections add <text>            record a correction (\u9519\u9898\u672C)",
    "  corrections list [--pending]      list unreviewed corrections",
    "  corrections done <id|substring>   mark a correction reviewed (moves it to the archive)",
    "  corrections open [--done]         open corrections.md (or its archive) in the default editor",
    "  excerpt add <text>                keep a line in the notebook",
    "  excerpt list [n]                  list entries (newest n if given)",
    "  excerpt remove <id|substring>     tear a page out",
    "  excerpt open                      open excerpts.md in the default editor",
    "  logs cleanup [--dry-run]          apply log retention now",
    "  browse status                     browse state summary (wander)",
    "  browse dry                        wander adjudication with forced noon window",
    "  browse done <focus>               CODE-side registration after a wander visit",
    "  focus                             focus-mode status (paused until HH:MM or not)",
    "  focus <minutes>                   pause the heartbeat for N minutes (1-1440)",
    "  focus off                         lift the pause now",
    "  bind list                         list session bindings (D13)",
    "  bind add <sessionId> [--observe]  bind a session (deliver by default)",
    "  bind remove <sessionId>           unbind a session",
    "  sessions list                     enumerate persisted sessions (ids)",
    "  notify check|register|send        toast channel (D12: hint only, no body)",
    "  profile list [--all]              current valid (or all incl. expired) entries",
    "  profile export                    decrypted Markdown export to data/exports/",
    "  profile verify                    journal replay vs disk (report only)",
    "  profile rebuild [--check]         rebuild materialized view from journal",
    "  profile snapshot [--force]        fold the journal into a snapshot + archive shard",
    "  profile snapshots [--days n]      list restore points (snapshot archives)",
    "  profile restore --at <ISO>        restore the profile view to a past instant [--dry-run]",
    "  profile log --id <entryId>        print the journal history of one entry",
    "  profile wipe                      wipe profile data (asks --yes)",
    "  weekly list                       list generated weekly reports",
    "  weekly show [file]                print a report (default: newest)",
    "  vault status                      encryption containers on disk + master key file",
    "  vault upgrade                     rewrite legacy KHBV1 files as KHBV2 (in place)",
    "  migrate export [file]             pack memory files into a passphrase container (passphrase: 2 stdin lines)",
    "  migrate import <file>             restore a container into this workspace (passphrase: 1 stdin line)",
    "  burn [--yes] [--all]              shred runtime data (settings kept unless --all)",
    "  preset status                     bundled agent preset: target dir + installed?",
    "  preset install [--force]          install the bundled preset (never overwrites unless --force)",
    "  bili login                        bilibili \u626B\u7801\u767B\u5F55\uFF0CSESSDATA \u5199\u5165 vault (bilibili-session.json)"
  ].join("\n");
}
function readStdinText() {
  try {
    return fs2.readFileSync(0, "utf8").trim();
  } catch {
    return "";
  }
}
function flag(argv, name) {
  const i = argv.indexOf(name);
  return i > -1 ? argv[i + 1] : void 0;
}
var SEED_TAGS = ["news", "fandom", "scene", "promise"];
var SEED_SOURCES = ["chat", "screen", "browse", "bilibili", "hand", "profile"];
function flagOneOf(argv, name, allowed) {
  const v = flag(argv, name);
  if (v === void 0) return void 0;
  return allowed.includes(v) ? v : void 0;
}
async function readLines(prompts) {
  const readline = await import("readline/promises");
  const it = readline.createInterface({ input: process.stdin });
  const out = [];
  for (const p of prompts) out.push((await it.question(p)).trim());
  it.close();
  return out;
}
async function verbStatus(c) {
  const { paths, policy } = c;
  console.log(JSON.stringify({
    dataDir: paths.dataDir,
    heartbeatIntervalMin: policy.heartbeat.intervalMin,
    maxDailySend: policy.gate.maxDailySend,
    seedsMaxActive: policy.seeds.maxActive,
    psyEnabled: policy.profile.psyEnabled
  }, null, 2));
  return 0;
}
async function verbSeeds(c) {
  const { guard, policy, sub, rest, seedsFile, seedAudit } = c;
  switch (sub) {
    case "add": {
      let text = rest[0]?.trim() ?? "";
      if (text === "-") text = readStdinText();
      if (!text) {
        console.error("usage: seeds add <text|-> [--tag t] [--source s] [--topic x] [--confidence n]");
        return 1;
      }
      const result = addSeed(guard, seedsFile, policy, {
        text,
        tag: flagOneOf(rest, "--tag", SEED_TAGS),
        source: flagOneOf(rest, "--source", SEED_SOURCES),
        topic: flag(rest, "--topic"),
        confidence: flag(rest, "--confidence") ? Number(flag(rest, "--confidence")) : void 0
      }, Date.now(), seedAudit);
      if (result.kind === "duplicate") {
        console.log(`DUPLICATE: active seed ${result.seed.id} has the same text`);
        return 0;
      }
      console.log(`${result.kind.toUpperCase()} ${result.seed.id} (${activeSeeds(loadPool(guard, seedsFile)).length}/${policy.seeds.maxActive})` + (result.evicted ? ` [evicted ${result.evicted.id}: ${result.evicted.retireReason}]` : ""));
      return 0;
    }
    case "list": {
      const db = loadPool(guard, seedsFile);
      const items = rest.includes("--archived") ? archivedSeeds(db) : activeSeeds(db);
      for (const s of items) {
        const ageDays = Math.floor((Date.now() - Date.parse(s.bornAt)) / 864e5);
        console.log(`${s.id} [${s.tag}/${s.source}] d${ageDays} used:${s.used}${s.protected ? " *" : ""} ${s.text.slice(0, 60)}`);
      }
      if (items.length === 0) console.log("(empty)");
      return 0;
    }
    case "surface": {
      const s = surfaceSeed(guard, seedsFile, policy, rest[0] ?? "", Date.now(), seedAudit);
      if (!s) {
        console.log("NOT_FOUND");
        return 1;
      }
      console.log(`SURFACED ${s.id} used:${s.used}${s.status === "archived" ? " -> archived (consumed)" : ""}`);
      return 0;
    }
    case "archive": {
      const s = archiveSeedById(guard, seedsFile, rest[0] ?? "", "completed", Date.now(), seedAudit);
      if (!s) {
        console.log("NOT_FOUND");
        return 1;
      }
      console.log(`ARCHIVED ${s.id}`);
      return 0;
    }
    case "gc": {
      const report = gcPool(guard, seedsFile, policy, Date.now(), seedAudit);
      console.log(`GC consumed:${report.consumed} expired:${report.expired} cold_bench:${report.coldBench} archive_trimmed:${report.archiveTrimmed} -> active ${report.activeAfter}/${policy.seeds.maxActive} archive ${archivedSeeds(loadPool(guard, seedsFile)).length}/${policy.seeds.archiveCap}`);
      return 0;
    }
    case "stats": {
      const db = loadPool(guard, seedsFile);
      console.log(JSON.stringify({
        active: activeSeeds(db).length,
        archived: archivedSeeds(db).length,
        cap: policy.seeds.maxActive,
        seq: db.seq
      }, null, 2));
      return 0;
    }
    default:
      console.error(`unknown seeds subcommand: ${sub}`);
      return 1;
  }
}
async function verbLedger(c) {
  const { guard, sub, rest, ledgerFile, seedAudit } = c;
  switch (sub) {
    case "add": {
      let text = rest.join(" ").trim();
      if (text === "-") text = readStdinText();
      if (!text) {
        console.error("usage: ledger add <text|->");
        return 1;
      }
      const e = appendEntry(guard, ledgerFile, text);
      console.log(`OPEN #${e.id} ${e.text.slice(0, 60)}`);
      return 0;
    }
    case "list": {
      const { entries } = readLedger(guard, ledgerFile);
      const items = rest.includes("--pending") ? scanPending(guard, ledgerFile) : entries;
      for (const e of items) console.log(`${e.status === "open" ? " " : "x"} #${e.id} ${e.date} ${e.text.slice(0, 60)}`);
      if (items.length === 0) console.log("(empty)");
      return 0;
    }
    case "done": {
      const key = rest.join(" ").trim();
      if (!key) {
        console.error("usage: ledger done <id|substring>");
        return 1;
      }
      const e = markDone(guard, ledgerFile, key, Date.now(), void 0, void 0, seedAudit);
      if (!e) {
        console.log("NOT_FOUND");
        return 1;
      }
      console.log(`DONE #${e.id}`);
      return 0;
    }
    case "open": {
      const done = rest.includes("--done");
      const f = done ? ledgerDoneFilePath(c.paths.dataDir) : ledgerFile;
      if (done) seedBookFile(guard, f, LEDGER_DONE_HEADER);
      else if (!fs2.existsSync(f)) console.log(`(ledger will be created at ${f})`);
      openPath(f);
      console.log(`opened ${f}`);
      return 0;
    }
    default:
      console.error(`unknown ledger subcommand: ${sub}`);
      return 1;
  }
}
async function verbCorrections(c) {
  const { guard, sub, rest, correctionsFile, seedAudit } = c;
  switch (sub) {
    case "add": {
      let text = rest.join(" ").trim();
      if (text === "-") text = readStdinText();
      if (!text) {
        console.error("usage: corrections add <text|->");
        return 1;
      }
      const e = appendEntry(guard, correctionsFile, text, Date.now(), CORRECTIONS_HEADER);
      console.log(`OPEN #${e.id} ${e.text.slice(0, 60)}`);
      return 0;
    }
    case "list": {
      const { entries } = readLedger(guard, correctionsFile, CORRECTIONS_HEADER);
      const items = rest.includes("--pending") ? scanPending(guard, correctionsFile) : entries;
      for (const e of items) console.log(`${e.status === "open" ? " " : "x"} #${e.id} ${e.date} ${e.text.slice(0, 60)}`);
      if (items.length === 0) console.log("(empty)");
      return 0;
    }
    case "done": {
      const key = rest.join(" ").trim();
      if (!key) {
        console.error("usage: corrections done <id|substring>");
        return 1;
      }
      const e = markDone(guard, correctionsFile, key, Date.now(), void 0, void 0, seedAudit);
      if (!e) {
        console.log("NOT_FOUND");
        return 1;
      }
      console.log(`DONE #${e.id}`);
      return 0;
    }
    case "open": {
      const done = rest.includes("--done");
      const f = done ? correctionsDoneFilePath(c.paths.dataDir) : correctionsFile;
      if (done) seedBookFile(guard, f, CORRECTIONS_DONE_HEADER);
      else if (!fs2.existsSync(f)) console.log(`(corrections will be created at ${f})`);
      openPath(f);
      console.log(`opened ${f}`);
      return 0;
    }
    default:
      console.error(`unknown corrections subcommand: ${sub}`);
      return 1;
  }
}
async function verbExcerpt(c) {
  const { guard, sub, rest, excerptFile } = c;
  switch (sub) {
    case "add": {
      let text = rest.join(" ").trim();
      if (text === "-") text = readStdinText();
      if (!text) {
        console.error("usage: excerpt add <text|->");
        return 1;
      }
      const e = appendExcerpt(guard, excerptFile, text);
      console.log(`KEPT #${e.id} ${e.text.slice(0, 60)}`);
      return 0;
    }
    case "list": {
      const all = readExcerpts(guard, excerptFile).entries;
      const n = Number.parseInt(rest[0] ?? "", 10);
      const items = Number.isFinite(n) && n > 0 ? all.slice(-n) : all;
      for (const e of items) console.log(`#${e.id} ${e.date} ${e.time} ${e.text.slice(0, 60)}`);
      if (items.length === 0) console.log("(empty)");
      return 0;
    }
    case "remove": {
      const key = rest.join(" ").trim();
      if (!key) {
        console.error("usage: excerpt remove <id|substring>");
        return 1;
      }
      const e = removeExcerpt(guard, excerptFile, key);
      if (!e) {
        console.log("NOT_FOUND");
        return 1;
      }
      console.log(`REMOVED #${e.id}`);
      return 0;
    }
    case "open": {
      const f = excerptFile;
      if (!fs2.existsSync(f)) {
        fs2.mkdirSync(path2.dirname(f), { recursive: true });
        fs2.writeFileSync(f, EXCERPT_HEADER, "utf8");
      }
      openPath(f);
      console.log(`opened ${f}`);
      return 0;
    }
    default:
      console.error(`unknown excerpt subcommand: ${sub}`);
      return 1;
  }
}
async function verbWeekly(c) {
  const { guard, paths, sub, rest } = c;
  const reports = listWeeklyReports(guard, paths.dataDir);
  if (sub === "list" || sub === void 0) {
    if (reports.length === 0) console.log("(no reports yet \u2014 heartbeat generates one every 7 days)");
    for (const r of reports) console.log(`${r.file}  ${r.start.slice(0, 10)} ~ ${r.end.slice(0, 10)}  [${r.source}]`);
    return 0;
  }
  if (sub === "show") {
    const file = rest[0] ?? reports[0]?.file;
    if (!file) {
      console.log("(no reports yet)");
      return 1;
    }
    const rep = readWeeklyReport(guard, paths.dataDir, file);
    if (!rep) {
      console.error(`no such report: ${file} (see: weekly list; files live in ${weeklyDirPath(paths.dataDir)})`);
      return 1;
    }
    console.log(`# ${rep.start.slice(0, 10)} ~ ${rep.end.slice(0, 10)}  [${rep.source}]`);
    console.log(rep.text);
    return 0;
  }
  console.error(`unknown weekly subcommand: ${sub}`);
  return 1;
}
async function verbLogs(c) {
  const { paths, policy, sub, rest, decisionLog } = c;
  if (sub !== "cleanup") {
    console.error("usage: logs cleanup [--dry-run]");
    return 1;
  }
  const dry = rest.includes("--dry-run");
  const envPulse = path2.join(paths.logsDir, "envpulse.jsonl");
  const cut1 = policy.retention.envPulseHours * 36e5;
  const cut2 = policy.retention.decisionLogDays * 864e5;
  if (dry) {
    console.log(`(dry-run) would prune ${envPulse} to ${policy.retention.envPulseHours}h and ${decisionLog} to ${policy.retention.decisionLogDays}d`);
    return 0;
  }
  const a = pruneAuditFile(envPulse, cut1);
  const b = pruneAuditFile(decisionLog, cut2);
  appendAuditLine(decisionLog, { event: "retention", pruned_envpulse: a, pruned_decision: b });
  console.log(`PRUNED envpulse:${a} decision:${b}`);
  return 0;
}
async function verbBrowse(c) {
  const { guard, paths, policy, sub, rest } = c;
  switch (sub) {
    case "status": {
      const st = browseStatus(guard, paths);
      const interests = loadInterests(paths);
      console.log(JSON.stringify({
        lastWanderAt: st.wander.last_wander_at ? new Date(st.wander.last_wander_at).toISOString() : null,
        focusCount: st.wander.focusCount,
        interestCount: interests.interests?.length ?? 0
      }, null, 2));
      return 0;
    }
    case "dry": {
      const forced = /* @__PURE__ */ new Date();
      forced.setHours(12, 0, 0, 0);
      const advice = adviseWander(guard, paths, policy, forced);
      console.log(JSON.stringify(advice, null, 2));
      return 0;
    }
    case "done": {
      const focus = rest.join(" ").trim();
      if (!focus) {
        console.error("usage: browse done <focus>");
        return 1;
      }
      const r = completeWander(guard, paths, focus);
      console.log(JSON.stringify(r));
      return 0;
    }
    default:
      console.error(`unknown browse subcommand: ${sub}`);
      return 1;
  }
}
async function verbNotify(c) {
  const { paths, sub } = c;
  switch (sub) {
    case "check":
      console.log(await ensureRegistered(paths) ? "REGISTERED: yes" : "REGISTERED: no");
      return 0;
    case "register":
      await ensureRegistered(paths);
      console.log("register attempted");
      return 0;
    case "send":
      console.log(await sendNewMessageHint(paths) ? "SENT" : "FAILED");
      return 0;
    default:
      console.error("usage: notify check|register|send");
      return 1;
  }
}
async function verbProfile(c) {
  const { guard, paths, policy, sub, rest } = c;
  const doc = loadProfile(guard, profileFilePath(paths.dataDir));
  const all = rest.includes("--all");
  switch (sub) {
    case "list": {
      let n = 0;
      for (const p of ["interest", "projects", "comm", "psy"]) {
        for (const e of doc.partitions[p].entries) {
          if (!all && e.validTo !== null) continue;
          n += 1;
          console.log(`${e.id} [${e.partition}/${e.topic}/${e.subTopic}] ${e.temporal} conf=${e.confidence.toFixed(2)}${e.lowActivity ? " \u4E45\u672A\u9A8C\u8BC1" : ""}${e.validTo ? " [\u5931\u6548]" : ""}: ${e.content.slice(0, 60)}`);
        }
      }
      if (n === 0) console.log("(empty)");
      return 0;
    }
    case "export": {
      const lines = [`# \u753B\u50CF\u5BFC\u51FA ${(/* @__PURE__ */ new Date()).toISOString()}`, ""];
      for (const p of ["interest", "projects", "comm", "psy"]) {
        lines.push(`## ${p}`);
        for (const e of doc.partitions[p].entries) {
          if (e.validTo !== null) continue;
          lines.push(`- [${e.topic}/${e.subTopic}] ${e.content} (conf ${e.confidence.toFixed(2)}, ${e.temporal})`);
        }
      }
      const out = path2.join(paths.exportsDir, `profile-export-${Date.now()}.md`);
      writeText(guard, out, lines.join("\n") + "\n");
      console.log(`EXPORTED: ${out}`);
      return 0;
    }
    case "verify": {
      const r = verifyProfile(guard, paths.dataDir);
      console.log(JSON.stringify(r, null, 2));
      return r.ok ? 0 : 1;
    }
    case "rebuild": {
      const r = rebuildProfile(guard, paths.dataDir, { check: rest.includes("--check") });
      console.log(JSON.stringify(r, null, 2));
      return r.ok ? 0 : 1;
    }
    case "wipe": {
      if (!rest.includes("--yes")) {
        console.log("REFUSED: add --yes to wipe profile data (live files, snapshot, journal archives, migration copies)");
        return 1;
      }
      const removed = wipeProfile(guard, paths.dataDir);
      console.log(`WIPED ${removed.length} file(s) (settings preserved; use burn for full shredding)`);
      for (const f of removed) console.log(`  - ${f}`);
      return 0;
    }
    case "snapshot": {
      const { snapshotDue, snapshotProfile, SNAPSHOT_THRESHOLD } = await import("../snapshot-3DCPYEP3.js");
      const { needed, lines } = snapshotDue(guard, paths.dataDir);
      console.log(`journal ${lines} \u6761\uFF08\u9608\u503C ${SNAPSHOT_THRESHOLD}\uFF09`);
      if (!needed && !rest.includes("--force")) {
        console.log("\u672A\u5230\u9608\u503C\uFF0C\u672A\u6267\u884C\uFF08\u52A0 --force \u5F3A\u5236\u6298\u53E0\uFF09\u3002");
        return 0;
      }
      const report = snapshotProfile(guard, paths.dataDir);
      if (!report.ok) {
        console.log(`\u672A\u6267\u884C\uFF1A${report.reason}`);
        return 0;
      }
      console.log(`\u5DF2\u6298\u53E0 ${report.folded} \u6761 \u2192 \u5FEB\u7167\uFF08baseline ${report.baselineTs}\uFF09\uFF0C\u5F52\u6863 ${report.archiveFile}\uFF0Clive journal \u5DF2\u6E05\u7A7A\u3002`);
      console.log("verify/rebuild \u81EA\u52A8\u4ECE\u5FEB\u7167\u57FA\u70B9\u91CD\u653E\uFF0C\u65E0\u9700\u989D\u5916\u64CD\u4F5C\u3002");
      return 0;
    }
    case "snapshots": {
      const { listSnapshots, readSnapshotFile } = await import("../store-5VE2V4VL.js");
      const { resolveRetentionDays } = await import("../snapshot-3DCPYEP3.js");
      const days = Number(flag(rest, "--days")) || resolveRetentionDays(guard, paths.dataDir);
      if (!(days > 0)) {
        console.error("--days must be a positive number");
        return 1;
      }
      const cutoff = Date.now() - days * 864e5;
      const refs = listSnapshots(guard, paths.dataDir).filter((r) => r.baselineTs >= cutoff);
      if (refs.length === 0) {
        console.log(`(${days} \u5929\u5185\u6CA1\u6709\u8FD8\u539F\u70B9\uFF1B\u6298\u53E0\u4E00\u6B21\u753B\u50CF\u5FEB\u7167\u5373\u53EF\u751F\u6210\uFF0C\u89C1 profile snapshot\uFF09`);
        return 0;
      }
      for (const ref of refs) {
        const snap = readSnapshotFile(guard, ref.path);
        const entries = snap ? Object.values(snap.doc.partitions).reduce((n, b) => n + b.entries.length, 0) : null;
        const at = new Date(ref.baselineTs);
        console.log(`${at.toISOString()}  \u6761\u76EE ${entries ?? "?"}  ${ref.path}`);
      }
      return 0;
    }
    case "restore": {
      const { restoreAt } = await import("../store-5VE2V4VL.js");
      const at = flag(rest, "--at");
      if (!at) {
        console.error("usage: profile restore --at <ISO> [--dry-run]");
        return 1;
      }
      if (!Number.isFinite(Date.parse(at))) {
        console.error(`invalid --at timestamp: ${at}`);
        return 1;
      }
      const dry = rest.includes("--dry-run");
      let r;
      try {
        r = restoreAt(guard, paths.dataDir, at, { dryRun: dry });
      } catch (e) {
        console.error(String(e instanceof Error ? e.message : e));
        return 1;
      }
      const atIso = r.restoredTo > 0 ? new Date(r.restoredTo).toISOString() : String(r.restoredTo);
      console.log(JSON.stringify({
        mode: dry ? "dry-run" : "restore",
        restoredTo: atIso,
        backupPath: r.backupPath || "(none)",
        wrote: r.wrote,
        diff: r.diff
      }, null, 2));
      if (!r.wrote && dry) {
        console.log("\uFF08dry-run\uFF1A\u672A\u5199\u76D8\u3002\u786E\u8BA4\u5DEE\u5F02\u540E\u53BB\u6389 --dry-run \u771F\u8DD1\u3002\uFF09");
      } else if (!r.wrote) {
        console.log("\u76EE\u6807\u4E3A\u6700\u65B0\u8BB0\u5F55\u4E14\u753B\u50CF\u5DF2\u4E0E\u4E4B\u4E00\u81F4\u2014\u2014\u5DF2\u662F\u5F53\u524D\u72B6\u6001\uFF0C\u672A\u5199\u76D8\u3002");
      } else if (r.toNow) {
        console.log(`\u5DF2\u6062\u590D\u5230\u6700\u65B0\u8BB0\u5F55\uFF08${atIso}\uFF09\uFF1B\u78C1\u76D8\u89C6\u56FE\u6B64\u524D\u843D\u540E\u4E8E journal\uFF0C\u5DF2\u6309\u6700\u65B0\u72B6\u6001\u5199\u56DE${r.backupPath ? `\uFF0C\u6062\u590D\u524D\u89C6\u56FE\u5907\u4EFD\u5728 ${r.backupPath}` : ""}\u3002`);
        console.log("\u6CE8\u610F\uFF1Ajournal \u4ECD\u662F\u5B8C\u6574\u5386\u53F2\uFF0C\u73B0\u5728 verify \u5E94\u5F53\u4E00\u81F4\uFF1B\u5982\u4ECD\u5F02\u5E38\u53EF\u8DD1 rebuild\u3002");
      } else if (r.backupPath) {
        console.log(`\u5DF2\u6062\u590D\u81F3 ${atIso}\uFF1B\u6062\u590D\u524D\u7684\u753B\u50CF\u5907\u4EFD\u5728 ${r.backupPath}`);
        console.log("\u6CE8\u610F\uFF1Ajournal \u4ECD\u4FDD\u5B58\u5B8C\u6574\u5386\u53F2\uFF0Cverify \u4F1A\u62A5\u544A\u4E0E\u5F53\u524D\u89C6\u56FE\u7684\u5DEE\u5F02\uFF08\u8FD9\u662F\u56DE\u6EDA\u7684\u9884\u671F\u884C\u4E3A\uFF09\uFF1Brebuild \u53EF\u56DE\u5230\u6700\u65B0\u3002");
      } else {
        console.log(`\u5DF2\u6062\u590D\u81F3 ${atIso}\uFF08\u6B64\u524D\u6CA1\u6709 profile.json\uFF0C\u672A\u751F\u6210\u6062\u590D\u524D\u5907\u4EFD\uFF09\u3002`);
        console.log("\u6CE8\u610F\uFF1Ajournal \u4ECD\u4FDD\u5B58\u5B8C\u6574\u5386\u53F2\uFF0Cverify \u4F1A\u62A5\u544A\u4E0E\u5F53\u524D\u89C6\u56FE\u7684\u5DEE\u5F02\uFF08\u8FD9\u662F\u56DE\u6EDA\u7684\u9884\u671F\u884C\u4E3A\uFF09\uFF1Brebuild \u53EF\u56DE\u5230\u6700\u65B0\u3002");
      }
      return 0;
    }
    case "log": {
      const id = flag(rest, "--id");
      if (!id) {
        console.error("usage: profile log --id <entryId>");
        return 1;
      }
      const { readJournalTexts } = await import("../store-5VE2V4VL.js");
      const touches = [];
      let prevContent = null;
      let prevValidTo = void 0;
      for (const text of readJournalTexts(guard, paths.dataDir)) {
        for (const line of text.split("\n")) {
          const s = line.trim();
          if (!s) continue;
          let rec;
          try {
            rec = JSON.parse(s);
          } catch {
            continue;
          }
          const ts = String(rec.ts ?? "");
          if (rec.v === 2 && Array.isArray(rec.entries)) {
            for (const e of rec.entries) {
              if (e?.id !== id) continue;
              const entry = e;
              const content = typeof entry.content === "string" ? entry.content : null;
              const op = prevValidTo === void 0 ? "ADD" : prevValidTo === null && entry.validTo != null ? "INVALIDATE" : "UPDATE";
              touches.push({ ts, op, contentChanged: prevContent !== null && content !== prevContent, content });
              prevContent = content;
              prevValidTo = entry.validTo ?? null;
            }
          } else if (Array.isArray(rec.applied)) {
            for (const op of rec.applied) {
              const matches = op?.op === "ADD" ? op.assignedId === id : op?.id === id;
              if (!matches) continue;
              const content = op?.op === "ADD" && typeof op.content === "string" ? op.content : op?.op === "UPDATE" && typeof op.changes?.content === "string" ? op.changes.content : prevContent;
              touches.push({
                ts,
                op: String(op?.op ?? "?"),
                contentChanged: op?.op === "UPDATE" && op.changes?.content !== void 0 && content !== prevContent,
                content
              });
              if (content != null) prevContent = content;
              if (op?.op === "INVALIDATE") prevValidTo = ts;
            }
          }
        }
      }
      if (touches.length === 0) {
        console.log(`(no history for ${id})`);
        return 0;
      }
      for (const t of touches) {
        const body = t.content != null ? `  ${t.content.slice(0, 60)}` : "";
        console.log(`${t.ts}  ${t.op.padEnd(10)}  content ${t.contentChanged ? "changed" : "same"}${body}`);
      }
      console.log(`\u5171 ${touches.length} \u6B21\u53D8\u66F4\uFF08\u65F6\u95F4\u5347\u5E8F\uFF1B\u6B63\u6587\u6309 profile list \u7684 60 \u5B57\u622A\u65AD\u53E3\u5F84\u5C55\u793A\uFF09\u3002`);
      return 0;
    }
    default:
      console.error(`unknown profile subcommand: ${sub}`);
      return 1;
  }
}
async function verbBurn(c) {
  const { guard, paths, rest } = c;
  const yes = rest.includes("--yes");
  const all = rest.includes("--all");
  const plan = planBurn(guard, paths, all);
  console.log("\u9884\u6F14\uFF08\u4E0D\u4F1A\u6267\u884C\uFF09:");
  for (const p of plan) console.log(`  [${p.exists ? "\u5B58\u5728" : "\u65E0  "}] ${p.target.file ?? p.target.dir}  ${p.target.note}`);
  if (!yes) {
    console.log("\n\u6B64\u64CD\u4F5C\u4F1A\u8BA9\u5FC3\u8DF3 agent \u5931\u5FC6\u3002\u786E\u8BA4\u6267\u884C\u8BF7\u52A0 --yes\uFF08" + (all ? "\u542B --all \u8FDE\u7528\u6237\u8BBE\u5B9A" : "\u7528\u6237\u8BBE\u5B9A\u4FDD\u7559") + "\uFF09");
    return 0;
  }
  const result = executeBurn(guard, paths, { all });
  console.log(`BURNED: ${result.burned.length} \u9879\uFF1BMISSING: ${result.missing.length} \u9879`);
  return 0;
}
async function verbMigrate(c) {
  const { guard, paths, sub, rest } = c;
  if (sub === "export") {
    const defaultOut = path2.join(paths.exportsDir, `heartbeat-memory-${localDayKey()}.hbmig`);
    const outfile = rest[0] ?? defaultOut;
    let outCanon;
    try {
      outCanon = guard.assert(outfile);
    } catch {
      console.error(`\u5BFC\u51FA\u6587\u4EF6\u5FC5\u987B\u843D\u5728\u63D2\u4EF6 data/ \u76EE\u5F55\u5185\uFF08\u8DEF\u5F84\u5B88\u536B\u62D2\u7EDD\uFF09\uFF1A${outfile}
\u9ED8\u8BA4\u4F4D\u7F6E\uFF1A${defaultOut}`);
      return 1;
    }
    const [pw1, pw2] = await readLines(["\u8BBE\u7F6E\u53E3\u4EE4\uFF08\u7528\u4E8E\u52A0\u5BC6\u8FC1\u79FB\u5305\uFF09: ", "\u518D\u8F93\u5165\u4E00\u6B21\u786E\u8BA4: "]);
    if (!pw1 || pw1 !== pw2) {
      console.error("\u4E24\u6B21\u8F93\u5165\u4E0D\u4E00\u81F4\u6216\u4E3A\u7A7A\uFF0C\u5DF2\u53D6\u6D88\u3002");
      return 1;
    }
    const { entries, progress } = collectMigrationEntries(guard, paths);
    if (entries.length === 0) {
      console.log("\u6CA1\u6709\u53EF\u6253\u5305\u7684\u8BB0\u5FC6\u6587\u4EF6\uFF08data/ \u662F\u7A7A\u7684\uFF09\u3002");
      return 1;
    }
    fs2.mkdirSync(path2.dirname(outCanon), { recursive: true });
    atomicWriteFileSync(outCanon, encryptContainer(entries, pw1));
    console.log(`\u5DF2\u6253\u5305 ${entries.length} \u4E2A\u6587\u4EF6 \u2192 ${outCanon}`);
    console.log(`  \u6253\u5305\uFF1A${progress.packed.join(", ")}`);
    if (progress.missing.length > 0) console.log(`  \u8DF3\u8FC7\uFF08\u4E0D\u5B58\u5728\uFF09\uFF1A${progress.missing.join(", ")}`);
    console.log("\u5BB9\u5668\u662F\u53E3\u4EE4\u52A0\u5BC6\u7684\uFF0C\u53EF\u5B89\u5168\u62F7\u8D1D\u5230\u65B0\u673A\u5668\uFF1BDPAPI \u4F1A\u5728\u5BFC\u5165\u65F6\u7528\u65B0\u673A\u5668\u91CD\u65B0\u52A0\u5BC6\u3002");
    return 0;
  }
  if (sub === "import") {
    const infile = rest[0];
    if (!infile) {
      console.error("usage: migrate import <container-file>");
      return 1;
    }
    const [pw] = await readLines(["\u8F93\u5165\u8FC1\u79FB\u5305\u53E3\u4EE4: "]);
    let text;
    try {
      text = fs2.readFileSync(infile, "utf8");
    } catch {
      console.error(`\u8BFB\u4E0D\u5230\u8FC1\u79FB\u5305\uFF1A${infile}`);
      return 1;
    }
    let files;
    try {
      files = decryptContainer(text, pw ?? "");
    } catch (e) {
      console.error(String(e instanceof Error ? e.message : e));
      return 1;
    }
    const result = applyMigrationEntries(guard, paths, files.files);
    console.log(`\u6062\u590D ${result.restored.length} \u4E2A\u6587\u4EF6\uFF1B\u5907\u4EFD ${result.backedUp.length} \u4E2A\u88AB\u8986\u76D6\u6587\u4EF6\uFF1B\u8DF3\u8FC7 ${result.skipped.length} \u4E2A\u3002`);
    for (const r of result.restored) console.log(`  \u6062\u590D: ${r}`);
    for (const b of result.backedUp) console.log(`  \u5907\u4EFD: ${b}.bak-migrate-*`);
    if (result.skipped.length > 0) console.log(`  \u8DF3\u8FC7: ${result.skipped.join(", ")}`);
    if (result.error) console.log(`  \u5931\u8D25\u5E76\u5DF2\u56DE\u6EDA\uFF1A${result.error}`);
    console.log("\u91CD\u542F DSH \u540E\u751F\u6548\u3002");
    return result.error ? 1 : 0;
  }
  console.error(`unknown migrate subcommand: ${sub}`);
  return 1;
}
async function verbSessions(c) {
  const { guard, paths } = c;
  const root = path2.join(dshHomeDir(), "sessions");
  let found = 0;
  if (fs2.existsSync(root)) {
    const { homeSessionId } = await import("../orchestrator-CAWPUELI.js");
    const own = homeSessionId(guard, paths);
    for (const slug of fs2.readdirSync(root)) {
      for (const id of fs2.readdirSync(path2.join(root, slug))) {
        found += 1;
        const mark = id === own ? "  \u2190 \u5FC3\u8DF3\u6B63\u8EAB" : "";
        console.log(`${id}  [${slug}]${mark}`);
      }
    }
  }
  if (found === 0) console.log("(no persisted sessions found)");
  return 0;
}
async function verbBind(c) {
  const { guard, paths, sub, rest } = c;
  const { loadBindings, addBinding, removeBinding } = await import("../bindings-ICVRZK3Q.js");
  switch (sub) {
    case "list": {
      const data = loadBindings(guard, paths.settingsDir);
      const { homeSessionId } = await import("../orchestrator-CAWPUELI.js");
      const own = homeSessionId(guard, paths);
      if (own) console.log(`\u5FC3\u8DF3\u6B63\u8EAB: ${own}\uFF08\u51B3\u7B56\u8F6E\u6B21\u53D1\u751F\u5730\uFF1Bbind remove \u5B83 = \u91CD\u7F6E\u6B63\u8EAB\uFF09`);
      for (const b of data.bindings) {
        console.log(`${b.sessionId}  deliver:${b.deliver ? "\u221A" : "\xD7"} observe:${b.observe ? "\u221A" : "\xD7"}`);
      }
      if (data.bindings.length === 0 && !own) console.log("(no bindings \u2014 expressions stay in the dedicated heartbeat session)");
      return 0;
    }
    case "add": {
      const id = rest[0];
      if (!id || !id.startsWith("session-")) {
        console.error("usage: bind add <sessionId> [--observe] [--no-deliver]  (see: sessions list)");
        return 1;
      }
      const observe = rest.includes("--observe") || rest.includes("--observe-only");
      const deliver = !rest.includes("--no-deliver") && !rest.includes("--observe-only");
      const b = addBinding(guard, paths.settingsDir, id, { deliver, observe });
      console.log(`BOUND ${b.sessionId} deliver:${b.deliver} observe:${b.observe}`);
      return 0;
    }
    case "remove": {
      const id = rest[0];
      if (!id) {
        console.error("usage: bind remove <sessionId>");
        return 1;
      }
      console.log(removeBinding(guard, paths.settingsDir, id, { remember: true }) ? `UNBOUND ${id}` : "NOT_FOUND");
      const { resetHomeSession } = await import("../orchestrator-CAWPUELI.js");
      if (resetHomeSession(guard, paths, id)) {
        console.log("\u6CE8\u610F\uFF1A\u8FD9\u662F\u5FC3\u8DF3\u6B63\u8EAB\u4F1A\u8BDD\u3002\u5DF2\u91CD\u7F6E\u2014\u2014\u4E0B\u6B21\u5FC3\u8DF3\u5C06\u521B\u5EFA\u65B0\u7684\u6B63\u8EAB\u4F1A\u8BDD\uFF08\u65E7\u4F1A\u8BDD\u4E0D\u518D\u6709\u5FC3\u8DF3\uFF09");
      }
      return 0;
    }
    default:
      console.error("usage: bind list | add <sessionId> | remove <sessionId>");
      return 1;
  }
}
async function verbPreset(c) {
  const { sub, rest, argv } = c;
  const id = flag(argv, "--id") ?? BUNDLED_PRESET_ID;
  const root = conventionalUserPresetRoot();
  const status = presetStatus(import.meta.url, id, root);
  if (sub === void 0 || sub === "status") {
    console.log(`preset id   : ${status.id}`);
    console.log(`installed   : ${status.installed ? "yes" : "no"}`);
    console.log(`target dir  : ${status.dir}`);
    console.log(`bundled at  : ${status.bundledDir ?? "(not found next to the plugin)"}`);
    if (status.installed) {
      console.log(
        `composition : ${status.compositionMatches ? "matches the bundled template" : "differs from the bundled template (hand-edited, or an older version)"}`
      );
    }
    if (!status.installed) {
      console.log("hint: the plugin installs this itself on the next DSH start (installPreset=true, default);");
      console.log("      or run `preset install` now.");
    }
    return status.installed ? 0 : 1;
  }
  if (sub === "install") {
    const result = installBundledPreset({
      moduleUrl: import.meta.url,
      id,
      root,
      force: rest.includes("--force")
    });
    console.log(describeInstall(result));
    return result.action === "error" ? 1 : 0;
  }
  console.error("usage: preset status | install [--force] [--id <presetId>]");
  return 1;
}
async function verbVault(c) {
  const { guard, paths, sub } = c;
  const keyFile = vaultKeyPath();
  const files = matchFilesRecursive(paths.dataDir, /./).filter(
    (rel) => rel !== "vault.key" && !rel.startsWith("tmp/")
  );
  const counts = { v1: 0, v2: 0, plain: 0 };
  for (const rel of files) {
    counts[containerKind(path2.join(paths.dataDir, rel.split("/").join(path2.sep)))] += 1;
  }
  if (sub === void 0 || sub === "status") {
    console.log(`data dir     : ${paths.dataDir}`);
    console.log(`master key   : ${keyFile}${fs2.existsSync(keyFile) ? "" : " (not created yet; the next write makes it)"}`);
    console.log(`containers   : ${counts.v2} KHBV2 (current), ${counts.v1} KHBV1 (legacy), ${counts.plain} plaintext`);
    if (counts.v1 > 0) console.log("hint: run `vault upgrade` to rewrite the legacy files in place.");
    return 0;
  }
  if (sub === "upgrade") {
    const r = upgradeVaultTree(guard, paths.dataDir);
    console.log(`UPGRADED ${r.upgraded} of ${r.scanned} file(s) to KHBV2`);
    for (const f of r.failed) console.log(`  ! ${f.file}: ${f.reason}`);
    return r.failed.length === 0 ? 0 : 1;
  }
  console.error("usage: vault status | upgrade");
  return 1;
}
async function verbFocus(c) {
  const { sub, rest, decisionLog } = c;
  const { readFocusState, writeFocusState, clearFocusState } = await import("../focus-store-XGTPIVF6.js");
  const { formatFocusClock } = await import("../orchestrator-CAWPUELI.js");
  const audit = (entry) => {
    try {
      appendAuditLine(decisionLog, entry);
    } catch {
    }
  };
  const minutes = Number(sub);
  if (sub === "off") {
    clearFocusState(c.guard, c.paths);
    audit({ event: "focus_resumed", via: "cli" });
    console.log("FOCUS_OFF");
    return 0;
  }
  if ((sub ?? "").trim() !== "" && Number.isFinite(minutes) && minutes > 0) {
    const state = writeFocusState(c.guard, c.paths, minutes, Date.now(), "cli");
    audit({ event: "focus_paused", via: "cli", minutes: state.minutes, until: new Date(state.until).toISOString() });
    console.log(`FOCUSED until ${new Date(state.until).toISOString()} (${formatFocusClock(state.until)})`);
    return 0;
  }
  if (sub === void 0 && rest.length === 0) {
    const state = readFocusState(c.guard, c.paths);
    if (state) {
      console.log(`FOCUSED until ${new Date(state.until).toISOString()} (${formatFocusClock(state.until)}), set via ${state.via}`);
    } else {
      console.log("FOCUS_OFF (beats run on the normal rhythm; use `focus <minutes>` to pause)");
    }
    return 0;
  }
  console.error("usage: heartbeat focus <minutes> | focus off | focus");
  return 1;
}
async function verbBili(c) {
  const { guard, paths, sub, decisionLog } = c;
  if (sub !== "login") {
    console.error("usage: bili login");
    return 1;
  }
  const {
    runBiliLogin,
    openImageProduction,
    renderQrPngProduction,
    saveBiliSession
  } = await import("../bili-login-PFBMWCCF.js");
  const outcome = await runBiliLogin({
    fetchImpl: fetch,
    renderQrPng: renderQrPngProduction,
    openImage: openImageProduction(process.platform),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log: (line) => console.log(line),
    now: () => Date.now(),
    platform: process.platform,
    saveCredential: (value) => saveBiliSession(guard, paths, value)
  });
  try {
    appendAuditLine(decisionLog, { event: "bili_login", outcome });
  } catch {
  }
  return outcome;
}
var VERBS = {
  status: verbStatus,
  seeds: verbSeeds,
  ledger: verbLedger,
  corrections: verbCorrections,
  excerpt: verbExcerpt,
  weekly: verbWeekly,
  logs: verbLogs,
  browse: verbBrowse,
  focus: verbFocus,
  notify: verbNotify,
  profile: verbProfile,
  vault: verbVault,
  burn: verbBurn,
  migrate: verbMigrate,
  sessions: verbSessions,
  bind: verbBind,
  preset: verbPreset,
  bili: verbBili
};
async function main(argv) {
  const [cmd, sub, ...rest] = argv;
  if (!cmd || cmd === "help" || cmd === "--help") {
    console.log(usage());
    return 0;
  }
  const verb = VERBS[cmd];
  if (!verb) {
    console.error(`unknown command: ${cmd}`);
    console.log(usage());
    return 1;
  }
  const paths = initWorkspace();
  const guard = createPathGuard(paths.dataDir);
  const policy = loadPolicy(guard, paths.configDir, paths.settingsDir);
  const decisionLog = path2.join(paths.logsDir, "heartbeat.jsonl");
  const seedAudit = (entry) => {
    try {
      appendAuditLine(decisionLog, entry);
    } catch {
    }
  };
  return verb({
    paths,
    guard,
    policy,
    sub,
    rest,
    argv,
    seedsFile: seedsFilePath(paths.dataDir),
    ledgerFile: ledgerFilePath(paths.dataDir),
    correctionsFile: correctionsFilePath(paths.dataDir),
    excerptFile: excerptFilePath(paths.dataDir),
    decisionLog,
    seedAudit
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(path2.resolve(process.argv[1])).href) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }).catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
}
export {
  main
};
//# sourceMappingURL=index.js.map