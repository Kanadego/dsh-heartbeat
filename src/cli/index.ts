// Operational CLI (design doc §14). Commands grow per module.
// Run: node dist/cli/index.js <command> [args]  (or via tsx in dev)
//
// H-42: `main` used to be a 530-line function with a switch holding every
// verb's body. The verbs are module-level functions now (see CliCtx below) and
// `main` only builds the shared context and dispatches — one place to add a
// command, and each verb is readable on its own.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { dshHomeDir, initWorkspace } from '../core/paths.js';
import { openPath } from '../core/open-path.js';
import type { WorkspacePaths } from '../core/paths.js';
import { createPathGuard } from '../core/path-guard.js';
import type { PathGuard } from '../core/path-guard.js';
import { appendAuditLine, pruneAuditFile } from '../core/audit-log.js';
import { atomicWriteFileSync } from '../core/atomic-fs.js';
import { localDayKey } from '../core/time-window.js';
import { loadPolicy } from '../config/load.js';
import type { Policy } from '../config/schema.js';
import {
  addSeed,
  archiveSeedById,
  gcPool,
  loadPool,
  activeSeeds,
  archivedSeeds,
  seedsFilePath,
  surfaceSeed,
} from '../seeds/pool.js';
import type { SeedSource, SeedTag } from '../seeds/types.js';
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
  seedBookFile,
} from '../ledger/ledger.js';
import {
  EXCERPT_HEADER,
  appendExcerpt,
  excerptFilePath,
  readExcerpts,
  removeExcerpt,
} from '../excerpt/excerpt.js';
import {
  adviseWander,
  browseStatus,
  completeWander,
  loadInterests,
} from '../browse/browse.js';
import { ensureRegistered, sendNewMessageHint } from '../notify/notify.js';
import {
  loadProfile,
  profileFilePath,
  verifyProfile,
  rebuildProfile,
  wipeProfile,
} from '../profile/store.js';
import { planBurn, executeBurn } from '../vault/burn-list.js';
import {
  collectMigrationEntries,
  encryptContainer,
  decryptContainer,
  applyMigrationEntries,
} from '../vault/migrate.js';
import { listWeeklyReports, readWeeklyReport, weeklyDirPath } from '../weekly/report.js';
import {
  containerKind,
  upgradeVaultTree,
  vaultKeyPath,
  writeText,
} from '../vault/vault.js';
import { matchFilesRecursive } from '../core/fs-walk.js';
import {
  BUNDLED_PRESET_ID,
  conventionalUserPresetRoot,
  describeInstall,
  installBundledPreset,
  presetStatus,
} from '../core/preset-install.js';

function usage(): string {
  return [
    'usage: heartbeat <command> [args]',
    '',
    'commands:',
    '  status                            workspace paths + policy summary',
    '  seeds add <text> [--tag t] [--source s] [--topic x] [--confidence n]',
    '  seeds list [--archived]           list active (or archived) seeds',
    '  seeds surface <id>                count a surfacing (rule 1 accounting)',
    '  seeds archive <id>                deliberate retirement (completed)',
    '  seeds gc                          run deterministic eviction rules 1-3',
    '  seeds stats                       pool status JSON',
    '  ledger add <text>                 register an open item',
    '  ledger list [--pending]           list entries',
    '  ledger done <id|substring>        mark an entry done (moves it to the archive)',
    '  ledger open [--done]              open ledger.md (or its archive) in the default editor',
    '  corrections add <text>            record a correction (错题本)',
    '  corrections list [--pending]      list unreviewed corrections',
    '  corrections done <id|substring>   mark a correction reviewed (moves it to the archive)',
    '  corrections open [--done]         open corrections.md (or its archive) in the default editor',
    '  excerpt add <text>                keep a line in the notebook',
    '  excerpt list [n]                  list entries (newest n if given)',
    '  excerpt remove <id|substring>     tear a page out',
    '  excerpt open                      open excerpts.md in the default editor',
    '  logs cleanup [--dry-run]          apply log retention now',
    '  browse status                     browse state summary (wander)',
    '  browse dry                        wander adjudication with forced noon window',
    '  browse done <focus>               CODE-side registration after a wander visit',
    '  focus                             focus-mode status (paused until HH:MM or not)',
    '  focus <minutes>                   pause the heartbeat for N minutes (1-1440)',
    '  focus off                         lift the pause now',
    '  bind list                         list session bindings (D13)',
    '  bind add <sessionId> [--observe]  bind a session (deliver by default)',
    '  bind remove <sessionId>           unbind a session',
    '  sessions list                     enumerate persisted sessions (ids)',
    '  notify check|register|send        toast channel (D12: hint only, no body)',
    '  profile list [--all]              current valid (or all incl. expired) entries',
    '  profile export                    decrypted Markdown export to data/exports/',
    '  profile verify                    journal replay vs disk (report only)',
    '  profile rebuild [--check]         rebuild materialized view from journal',
    '  profile snapshot [--force]        fold the journal into a snapshot + archive shard',
    '  profile snapshots [--days n]      list restore points (snapshot archives)',
    '  profile restore --at <ISO>        restore the profile view to a past instant [--dry-run]',
    '  profile log --id <entryId>        print the journal history of one entry',
    '  profile wipe                      wipe profile data (asks --yes)',
    '  weekly list                       list generated weekly reports',
    '  weekly show [file]                print a report (default: newest)',
    '  vault status                      encryption containers on disk + master key file',
    '  vault upgrade                     rewrite legacy KHBV1 files as KHBV2 (in place)',
    '  migrate export [file]             pack memory files into a passphrase container (passphrase: 2 stdin lines)',
    '  migrate import <file>             restore a container into this workspace (passphrase: 1 stdin line)',
    '  burn [--yes] [--all]              shred runtime data (settings kept unless --all)',
    '  preset status                     bundled agent preset: target dir + installed?',
    '  preset install [--force]          install the bundled preset (never overwrites unless --force)',
    '  bili login                        bilibili 扫码登录，SESSDATA 写入 vault (bilibili-session.json)',
  ].join('\n');
}

function readStdinText(): string {
  try {
    return fs.readFileSync(0, 'utf8').trim();
  } catch {
    return '';
  }
}

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i > -1 ? argv[i + 1] : undefined;
}

/** H-42: the seed flags used to be written `flag(rest, '--tag') as never` — the
 *  escape hatch threw the type away, so a typo landed in the seed record
 *  unchecked. Validate against the known sets instead (the `satisfies` clauses
 *  keep these lists in step with the types). */
const SEED_TAGS = ['news', 'fandom', 'scene', 'promise'] as const satisfies readonly SeedTag[];
const SEED_SOURCES = ['chat', 'screen', 'browse', 'bilibili', 'hand', 'profile'] as const satisfies readonly SeedSource[];

function flagOneOf<T extends string>(argv: string[], name: string, allowed: readonly T[]): T | undefined {
  const v = flag(argv, name);
  if (v === undefined) return undefined;
  return (allowed as readonly string[]).includes(v) ? (v as T) : undefined;
}

/** Read N lines from stdin (passphrase prompts for migrate). */
async function readLines(prompts: string[]): Promise<string[]> {
  const readline = await import('node:readline/promises');
  const it = readline.createInterface({ input: process.stdin });
  const out: string[] = [];
  for (const p of prompts) out.push((await it.question(p)).trim());
  it.close();
  return out;
}

/** Everything a verb needs. Built once in {@link main}; `sub`/`rest` are the
 *  positional split of argv, `argv` stays available for top-level flags. */
interface CliCtx {
  paths: WorkspacePaths;
  guard: PathGuard;
  policy: Policy;
  sub: string | undefined;
  rest: string[];
  argv: string[];
  seedsFile: string;
  ledgerFile: string;
  correctionsFile: string;
  excerptFile: string;
  decisionLog: string;
  seedAudit: (entry: Record<string, unknown>) => void;
}

type Verb = (c: CliCtx) => Promise<number>;

async function verbStatus(c: CliCtx): Promise<number> {
  const { paths, policy } = c;
  console.log(JSON.stringify({
    dataDir: paths.dataDir,
    heartbeatIntervalMin: policy.heartbeat.intervalMin,
    maxDailySend: policy.gate.maxDailySend,
    seedsMaxActive: policy.seeds.maxActive,
    psyEnabled: policy.profile.psyEnabled,
  }, null, 2));
  return 0;
}

async function verbSeeds(c: CliCtx): Promise<number> {
  const { guard, policy, sub, rest, seedsFile, seedAudit } = c;
  switch (sub) {
    case 'add': {
      let text = rest[0]?.trim() ?? '';
      if (text === '-') text = readStdinText();
      if (!text) {
        console.error('usage: seeds add <text|-> [--tag t] [--source s] [--topic x] [--confidence n]');
        return 1;
      }
      const result = addSeed(guard, seedsFile, policy, {
        text,
        tag: flagOneOf(rest, '--tag', SEED_TAGS),
        source: flagOneOf(rest, '--source', SEED_SOURCES),
        topic: flag(rest, '--topic'),
        confidence: flag(rest, '--confidence') ? Number(flag(rest, '--confidence')) : undefined,
      }, Date.now(), seedAudit);
      if (result.kind === 'duplicate') {
        console.log(`DUPLICATE: active seed ${result.seed.id} has the same text`);
        return 0;
      }
      console.log(`${result.kind.toUpperCase()} ${result.seed.id}` +
        ` (${activeSeeds(loadPool(guard, seedsFile)).length}/${policy.seeds.maxActive})` +
        (result.evicted ? ` [evicted ${result.evicted.id}: ${result.evicted.retireReason}]` : ''));
      return 0;
    }
    case 'list': {
      const db = loadPool(guard, seedsFile);
      const items = rest.includes('--archived') ? archivedSeeds(db) : activeSeeds(db);
      for (const s of items) {
        const ageDays = Math.floor((Date.now() - Date.parse(s.bornAt)) / 86_400_000);
        console.log(`${s.id} [${s.tag}/${s.source}] d${ageDays} used:${s.used}` +
          `${s.protected ? ' *' : ''} ${s.text.slice(0, 60)}`);
      }
      if (items.length === 0) console.log('(empty)');
      return 0;
    }
    case 'surface': {
      const s = surfaceSeed(guard, seedsFile, policy, rest[0] ?? '', Date.now(), seedAudit);
      if (!s) {
        console.log('NOT_FOUND');
        return 1;
      }
      console.log(`SURFACED ${s.id} used:${s.used}${s.status === 'archived' ? ' -> archived (consumed)' : ''}`);
      return 0;
    }
    case 'archive': {
      const s = archiveSeedById(guard, seedsFile, rest[0] ?? '', 'completed', Date.now(), seedAudit);
      if (!s) {
        console.log('NOT_FOUND');
        return 1;
      }
      console.log(`ARCHIVED ${s.id}`);
      return 0;
    }
    case 'gc': {
      const report = gcPool(guard, seedsFile, policy, Date.now(), seedAudit);
      console.log(`GC consumed:${report.consumed} expired:${report.expired} cold_bench:${report.coldBench}` +
        ` archive_trimmed:${report.archiveTrimmed} -> active ${report.activeAfter}/${policy.seeds.maxActive}` +
        ` archive ${archivedSeeds(loadPool(guard, seedsFile)).length}/${policy.seeds.archiveCap}`);
      return 0;
    }
    case 'stats': {
      const db = loadPool(guard, seedsFile);
      console.log(JSON.stringify({
        active: activeSeeds(db).length,
        archived: archivedSeeds(db).length,
        cap: policy.seeds.maxActive,
        seq: db.seq,
      }, null, 2));
      return 0;
    }
    default:
      console.error(`unknown seeds subcommand: ${sub}`);
      return 1;
  }
}

async function verbLedger(c: CliCtx): Promise<number> {
  const { guard, sub, rest, ledgerFile, seedAudit } = c;
  switch (sub) {
    case 'add': {
      let text = rest.join(' ').trim();
      if (text === '-') text = readStdinText();
      if (!text) {
        console.error('usage: ledger add <text|->');
        return 1;
      }
      const e = appendEntry(guard, ledgerFile, text);
      console.log(`OPEN #${e.id} ${e.text.slice(0, 60)}`);
      return 0;
    }
    case 'list': {
      const { entries } = readLedger(guard, ledgerFile);
      const items = rest.includes('--pending') ? scanPending(guard, ledgerFile) : entries;
      for (const e of items) console.log(`${e.status === 'open' ? ' ' : 'x'} #${e.id} ${e.date} ${e.text.slice(0, 60)}`);
      if (items.length === 0) console.log('(empty)');
      return 0;
    }
    case 'done': {
      const key = rest.join(' ').trim();
      if (!key) {
        console.error('usage: ledger done <id|substring>');
        return 1;
      }
      // N16①: seedAudit lands the swallow record in logs/heartbeat.jsonl.
      const e = markDone(guard, ledgerFile, key, Date.now(), undefined, undefined, seedAudit);
      if (!e) {
        console.log('NOT_FOUND');
        return 1;
      }
      console.log(`DONE #${e.id}`);
      return 0;
    }
    case 'open': {
      const done = rest.includes('--done');
      const f = done ? ledgerDoneFilePath(c.paths.dataDir) : ledgerFile;
      if (done) seedBookFile(guard, f, LEDGER_DONE_HEADER);
      else if (!fs.existsSync(f)) console.log(`(ledger will be created at ${f})`);
      openPath(f);
      console.log(`opened ${f}`);
      return 0;
    }
    default:
      console.error(`unknown ledger subcommand: ${sub}`);
      return 1;
  }
}

async function verbCorrections(c: CliCtx): Promise<number> {
  const { guard, sub, rest, correctionsFile, seedAudit } = c;
  switch (sub) {
    case 'add': {
      let text = rest.join(' ').trim();
      if (text === '-') text = readStdinText();
      if (!text) {
        console.error('usage: corrections add <text|->');
        return 1;
      }
      const e = appendEntry(guard, correctionsFile, text, Date.now(), CORRECTIONS_HEADER);
      console.log(`OPEN #${e.id} ${e.text.slice(0, 60)}`);
      return 0;
    }
    case 'list': {
      const { entries } = readLedger(guard, correctionsFile, CORRECTIONS_HEADER);
      const items = rest.includes('--pending') ? scanPending(guard, correctionsFile) : entries;
      for (const e of items) console.log(`${e.status === 'open' ? ' ' : 'x'} #${e.id} ${e.date} ${e.text.slice(0, 60)}`);
      if (items.length === 0) console.log('(empty)');
      return 0;
    }
    case 'done': {
      const key = rest.join(' ').trim();
      if (!key) {
        console.error('usage: corrections done <id|substring>');
        return 1;
      }
      const e = markDone(guard, correctionsFile, key, Date.now(), undefined, undefined, seedAudit);
      if (!e) {
        console.log('NOT_FOUND');
        return 1;
      }
      console.log(`DONE #${e.id}`);
      return 0;
    }
    case 'open': {
      const done = rest.includes('--done');
      const f = done ? correctionsDoneFilePath(c.paths.dataDir) : correctionsFile;
      if (done) seedBookFile(guard, f, CORRECTIONS_DONE_HEADER);
      else if (!fs.existsSync(f)) console.log(`(corrections will be created at ${f})`);
      openPath(f);
      console.log(`opened ${f}`);
      return 0;
    }
    default:
      console.error(`unknown corrections subcommand: ${sub}`);
      return 1;
  }
}

async function verbExcerpt(c: CliCtx): Promise<number> {
  const { guard, sub, rest, excerptFile } = c;
  switch (sub) {
    case 'add': {
      let text = rest.join(' ').trim();
      if (text === '-') text = readStdinText();
      if (!text) {
        console.error('usage: excerpt add <text|->');
        return 1;
      }
      const e = appendExcerpt(guard, excerptFile, text);
      console.log(`KEPT #${e.id} ${e.text.slice(0, 60)}`);
      return 0;
    }
    case 'list': {
      const all = readExcerpts(guard, excerptFile).entries;
      const n = Number.parseInt(rest[0] ?? '', 10);
      const items = Number.isFinite(n) && n > 0 ? all.slice(-n) : all;
      for (const e of items) console.log(`#${e.id} ${e.date} ${e.time} ${e.text.slice(0, 60)}`);
      if (items.length === 0) console.log('(empty)');
      return 0;
    }
    case 'remove': {
      const key = rest.join(' ').trim();
      if (!key) {
        console.error('usage: excerpt remove <id|substring>');
        return 1;
      }
      const e = removeExcerpt(guard, excerptFile, key);
      if (!e) {
        console.log('NOT_FOUND');
        return 1;
      }
      console.log(`REMOVED #${e.id}`);
      return 0;
    }
    case 'open': {
      const f = excerptFile;
      if (!fs.existsSync(f)) {
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, EXCERPT_HEADER, 'utf8');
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

async function verbWeekly(c: CliCtx): Promise<number> {
  const { guard, paths, sub, rest } = c;
  const reports = listWeeklyReports(guard, paths.dataDir);
  if (sub === 'list' || sub === undefined) {
    if (reports.length === 0) console.log('(no reports yet — heartbeat generates one every 7 days)');
    for (const r of reports) console.log(`${r.file}  ${r.start.slice(0, 10)} ~ ${r.end.slice(0, 10)}  [${r.source}]`);
    return 0;
  }
  if (sub === 'show') {
    const file = rest[0] ?? reports[0]?.file;
    if (!file) {
      console.log('(no reports yet)');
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

async function verbLogs(c: CliCtx): Promise<number> {
  const { paths, policy, sub, rest, decisionLog } = c;
  if (sub !== 'cleanup') {
    console.error('usage: logs cleanup [--dry-run]');
    return 1;
  }
  const dry = rest.includes('--dry-run');
  const envPulse = path.join(paths.logsDir, 'envpulse.jsonl');
  const cut1 = policy.retention.envPulseHours * 3600_000;
  const cut2 = policy.retention.decisionLogDays * 86_400_000;
  if (dry) {
    console.log(`(dry-run) would prune ${envPulse} to ${policy.retention.envPulseHours}h` +
      ` and ${decisionLog} to ${policy.retention.decisionLogDays}d`);
    return 0;
  }
  const a = pruneAuditFile(envPulse, cut1);
  const b = pruneAuditFile(decisionLog, cut2);
  appendAuditLine(decisionLog, { event: 'retention', pruned_envpulse: a, pruned_decision: b });
  console.log(`PRUNED envpulse:${a} decision:${b}`);
  return 0;
}

async function verbBrowse(c: CliCtx): Promise<number> {
  const { guard, paths, policy, sub, rest } = c;
  switch (sub) {
    case 'status': {
      const st = browseStatus(guard, paths);
      const interests = loadInterests(paths);
      console.log(JSON.stringify({
        lastWanderAt: st.wander.last_wander_at ? new Date(st.wander.last_wander_at).toISOString() : null,
        focusCount: st.wander.focusCount,
        interestCount: interests.interests?.length ?? 0,
      }, null, 2));
      return 0;
    }
    case 'dry': {
      const forced = new Date();
      forced.setHours(12, 0, 0, 0);
      const advice = adviseWander(guard, paths, policy, forced);
      console.log(JSON.stringify(advice, null, 2));
      return 0;
    }
    case 'done': {
      const focus = rest.join(' ').trim();
      if (!focus) {
        console.error('usage: browse done <focus>');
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

async function verbNotify(c: CliCtx): Promise<number> {
  const { paths, sub } = c;
  switch (sub) {
    case 'check':
      console.log(await ensureRegistered(paths) ? 'REGISTERED: yes' : 'REGISTERED: no');
      return 0;
    case 'register':
      await ensureRegistered(paths);
      console.log('register attempted');
      return 0;
    case 'send':
      console.log(await sendNewMessageHint(paths) ? 'SENT' : 'FAILED');
      return 0;
    default:
      console.error('usage: notify check|register|send');
      return 1;
  }
}

async function verbProfile(c: CliCtx): Promise<number> {
  const { guard, paths, policy, sub, rest } = c;
  const doc = loadProfile(guard, profileFilePath(paths.dataDir));
  const all = rest.includes('--all');
  switch (sub) {
    case 'list': {
      let n = 0;
      for (const p of ['interest', 'projects', 'comm', 'psy'] as const) {
        for (const e of doc.partitions[p]!.entries) {
          if (!all && e.validTo !== null) continue;
          n += 1;
          console.log(`${e.id} [${e.partition}/${e.topic}/${e.subTopic}] ${e.temporal}` +
            ` conf=${e.confidence.toFixed(2)}${e.lowActivity ? ' 久未验证' : ''}${e.validTo ? ' [失效]' : ''}: ${e.content.slice(0, 60)}`);
        }
      }
      if (n === 0) console.log('(empty)');
      return 0;
    }
    case 'export': {
      const lines = [`# 画像导出 ${new Date().toISOString()}`, ''];
      for (const p of ['interest', 'projects', 'comm', 'psy'] as const) {
        lines.push(`## ${p}`);
        for (const e of doc.partitions[p]!.entries) {
          if (e.validTo !== null) continue;
          lines.push(`- [${e.topic}/${e.subTopic}] ${e.content} (conf ${e.confidence.toFixed(2)}, ${e.temporal})`);
        }
      }
      const out = path.join(paths.exportsDir, `profile-export-${Date.now()}.md`);
      writeText(guard, out, lines.join('\n') + '\n');
      console.log(`EXPORTED: ${out}`);
      return 0;
    }
    case 'verify': {
      const r = verifyProfile(guard, paths.dataDir);
      console.log(JSON.stringify(r, null, 2));
      return r.ok ? 0 : 1;
    }
    case 'rebuild': {
      const r = rebuildProfile(guard, paths.dataDir, { check: rest.includes('--check') });
      console.log(JSON.stringify(r, null, 2));
      return r.ok ? 0 : 1;
    }
    case 'wipe': {
      if (!rest.includes('--yes')) {
        console.log('REFUSED: add --yes to wipe profile data (live files, snapshot, journal archives, migration copies)');
        return 1;
      }
      // HB-21: the snapshot and the archive shards replay into the profile, so
      // the old three-file wipe was undone by the next rebuild (and migration
      // backups held yet another copy). wipeProfile covers everything the
      // profile can be rebuilt from — see its comment in profile/store.ts.
      const removed = wipeProfile(guard, paths.dataDir);
      console.log(`WIPED ${removed.length} file(s) (settings preserved; use burn for full shredding)`);
      for (const f of removed) console.log(`  - ${f}`);
      return 0;
    }
    case 'snapshot': {
      const { snapshotDue, snapshotProfile, SNAPSHOT_THRESHOLD } = await import('../profile/snapshot.js');
      const { needed, lines } = snapshotDue(guard, paths.dataDir);
      console.log(`journal ${lines} 条（阈值 ${SNAPSHOT_THRESHOLD}）`);
      if (!needed && !rest.includes('--force')) {
        console.log('未到阈值，未执行（加 --force 强制折叠）。');
        return 0;
      }
      const report = snapshotProfile(guard, paths.dataDir);
      if (!report.ok) {
        console.log(`未执行：${report.reason}`);
        return 0;
      }
      console.log(`已折叠 ${report.folded} 条 → 快照（baseline ${report.baselineTs}），归档 ${report.archiveFile}，live journal 已清空。`);
      console.log('verify/rebuild 自动从快照基点重放，无需额外操作。');
      return 0;
    }
    case 'snapshots': {
      // Restore points (v2.4.0): canonical + dated snapshot archives, newest
      // retention window only. Entry counts need one decrypt per file — fine
      // for a listing humans read.
      const { listSnapshots, readSnapshotFile } = await import('../profile/store.js');
      const { resolveRetentionDays } = await import('../profile/snapshot.js');
      // retention lives in the user policy layer (data/settings/policy.json);
      // resolveRetentionDays validates + falls back to the module default.
      const days = Number(flag(rest, '--days')) || resolveRetentionDays(guard, paths.dataDir);
      if (!(days > 0)) {
        console.error('--days must be a positive number');
        return 1;
      }
      const cutoff = Date.now() - days * 86_400_000;
      const refs = listSnapshots(guard, paths.dataDir).filter((r) => r.baselineTs >= cutoff);
      if (refs.length === 0) {
        console.log(`(${days} 天内没有还原点；折叠一次画像快照即可生成，见 profile snapshot）`);
        return 0;
      }
      for (const ref of refs) {
        const snap = readSnapshotFile(guard, ref.path);
        const entries = snap
          ? Object.values(snap.doc.partitions).reduce((n, b) => n + b.entries.length, 0)
          : null;
        const at = new Date(ref.baselineTs);
        console.log(`${at.toISOString()}  条目 ${entries ?? '?'}  ${ref.path}`);
      }
      return 0;
    }
    case 'restore': {
      const { restoreAt } = await import('../profile/store.js');
      const at = flag(rest, '--at');
      if (!at) {
        console.error('usage: profile restore --at <ISO> [--dry-run]');
        return 1;
      }
      if (!Number.isFinite(Date.parse(at))) {
        console.error(`invalid --at timestamp: ${at}`);
        return 1;
      }
      const dry = rest.includes('--dry-run');
      let r;
      try {
        r = restoreAt(guard, paths.dataDir, at, { dryRun: dry });
      } catch (e) {
        console.error(String(e instanceof Error ? e.message : e));
        return 1;
      }
      const atIso = r.restoredTo > 0 ? new Date(r.restoredTo).toISOString() : String(r.restoredTo);
      console.log(JSON.stringify({
        mode: dry ? 'dry-run' : 'restore',
        restoredTo: atIso,
        backupPath: r.backupPath || '(none)',
        wrote: r.wrote,
        diff: r.diff,
      }, null, 2));
      if (!r.wrote && dry) {
        console.log('（dry-run：未写盘。确认差异后去掉 --dry-run 真跑。）');
      } else if (!r.wrote) {
        console.log('目标为最新记录且画像已与之一致——已是当前状态，未写盘。');
      } else if (r.toNow) {
        console.log(`已恢复到最新记录（${atIso}）；磁盘视图此前落后于 journal，已按最新状态写回${r.backupPath ? `，恢复前视图备份在 ${r.backupPath}` : ''}。`);
        console.log('注意：journal 仍是完整历史，现在 verify 应当一致；如仍异常可跑 rebuild。');
      } else if (r.backupPath) {
        console.log(`已恢复至 ${atIso}；恢复前的画像备份在 ${r.backupPath}`);
        console.log('注意：journal 仍保存完整历史，verify 会报告与当前视图的差异（这是回滚的预期行为）；rebuild 可回到最新。');
      } else {
        console.log(`已恢复至 ${atIso}（此前没有 profile.json，未生成恢复前备份）。`);
        console.log('注意：journal 仍保存完整历史，verify 会报告与当前视图的差异（这是回滚的预期行为）；rebuild 可回到最新。');
      }
      return 0;
    }
    case 'log': {
      // One entry's journal history (v2.4.0): archives first, then live —
      // readJournalTexts is already chronological. Content follows the same
      // privacy口径 as `profile list` (60-char excerpt, never full text).
      const id = flag(rest, '--id');
      if (!id) {
        console.error('usage: profile log --id <entryId>');
        return 1;
      }
      const { readJournalTexts } = await import('../profile/store.js');
      type Touched = { ts: string; op: string; contentChanged: boolean; content: string | null };
      const touches: Touched[] = [];
      let prevContent: string | null = null;
      let prevValidTo: string | null | undefined = undefined;
      for (const text of readJournalTexts(guard, paths.dataDir)) {
        for (const line of text.split('\n')) {
          const s = line.trim();
          if (!s) continue;
          let rec;
          try {
            rec = JSON.parse(s) as { ts?: string; v?: number; entries?: { id?: string }[]; applied?: { op?: string; id?: string; assignedId?: string; changes?: { content?: string } }[] };
          } catch {
            continue;
          }
          const ts = String(rec.ts ?? '');
          if (rec.v === 2 && Array.isArray(rec.entries)) {
            for (const e of rec.entries) {
              if (e?.id !== id) continue;
              const entry = e as { id: string; content?: string; validTo?: string | null };
              const content = typeof entry.content === 'string' ? entry.content : null;
              const op = prevValidTo === undefined
                ? 'ADD'
                : prevValidTo === null && entry.validTo != null
                  ? 'INVALIDATE'
                  : 'UPDATE';
              touches.push({ ts, op, contentChanged: prevContent !== null && content !== prevContent, content });
              prevContent = content;
              prevValidTo = entry.validTo ?? null;
            }
          } else if (Array.isArray(rec.applied)) {
            for (const op of rec.applied) {
              const matches = op?.op === 'ADD' ? op.assignedId === id : op?.id === id;
              if (!matches) continue;
              const content: string | null =
                op?.op === 'ADD' && typeof (op as { content?: unknown }).content === 'string'
                ? (op as { content: string }).content
                : op?.op === 'UPDATE' && typeof op.changes?.content === 'string'
                  ? op.changes.content
                  : prevContent;
              touches.push({
                ts,
                op: String(op?.op ?? '?'),
                contentChanged: op?.op === 'UPDATE' && op.changes?.content !== undefined && content !== prevContent,
                content,
              });
              if (content != null) prevContent = content;
              if (op?.op === 'INVALIDATE') prevValidTo = ts;
            }
          }
        }
      }
      if (touches.length === 0) {
        console.log(`(no history for ${id})`);
        return 0;
      }
      for (const t of touches) {
        const body = t.content != null ? `  ${t.content.slice(0, 60)}` : '';
        console.log(`${t.ts}  ${t.op.padEnd(10)}  content ${t.contentChanged ? 'changed' : 'same'}${body}`);
      }
      console.log(`共 ${touches.length} 次变更（时间升序；正文按 profile list 的 60 字截断口径展示）。`);
      return 0;
    }
    default:
      console.error(`unknown profile subcommand: ${sub}`);
      return 1;
  }
}

async function verbBurn(c: CliCtx): Promise<number> {
  const { guard, paths, rest } = c;
  const yes = rest.includes('--yes');
  const all = rest.includes('--all');
  const plan = planBurn(guard, paths, all);
  console.log('预演（不会执行）:');
  for (const p of plan) console.log(`  [${p.exists ? '存在' : '无  '}] ${p.target.file ?? p.target.dir}  ${p.target.note}`);
  if (!yes) {
    console.log('\n此操作会让心跳 agent 失忆。确认执行请加 --yes（' + (all ? '含 --all 连用户设定' : '用户设定保留') + '）');
    return 0;
  }
  const result = executeBurn(guard, paths, { all });
  console.log(`BURNED: ${result.burned.length} 项；MISSING: ${result.missing.length} 项`);
  return 0;
}

async function verbMigrate(c: CliCtx): Promise<number> {
  const { guard, paths, sub, rest } = c;
  if (sub === 'export') {
    const defaultOut = path.join(paths.exportsDir, `heartbeat-memory-${localDayKey()}.hbmig`);
    const outfile = rest[0] ?? defaultOut;
    let outCanon: string;
    try {
      outCanon = guard.assert(outfile);
    } catch {
      console.error(`导出文件必须落在插件 data/ 目录内（路径守卫拒绝）：${outfile}\n默认位置：${defaultOut}`);
      return 1;
    }
    const [pw1, pw2] = await readLines(['设置口令（用于加密迁移包）: ', '再输入一次确认: ']);
    if (!pw1 || pw1 !== pw2) {
      console.error('两次输入不一致或为空，已取消。');
      return 1;
    }
    const { entries, progress } = collectMigrationEntries(guard, paths);
    if (entries.length === 0) {
      console.log('没有可打包的记忆文件（data/ 是空的）。');
      return 1;
    }
    fs.mkdirSync(path.dirname(outCanon), { recursive: true });
    atomicWriteFileSync(outCanon, encryptContainer(entries, pw1));
    console.log(`已打包 ${entries.length} 个文件 → ${outCanon}`);
    console.log(`  打包：${progress.packed.join(', ')}`);
    if (progress.missing.length > 0) console.log(`  跳过（不存在）：${progress.missing.join(', ')}`);
    console.log('容器是口令加密的，可安全拷贝到新机器；DPAPI 会在导入时用新机器重新加密。');
    return 0;
  }
  if (sub === 'import') {
    const infile = rest[0];
    if (!infile) {
      console.error('usage: migrate import <container-file>');
      return 1;
    }
    const [pw] = await readLines(['输入迁移包口令: ']);
    let text: string;
    try {
      text = fs.readFileSync(infile, 'utf8');
    } catch {
      console.error(`读不到迁移包：${infile}`);
      return 1;
    }
    let files;
    try {
      files = decryptContainer(text, pw ?? '');
    } catch (e) {
      console.error(String(e instanceof Error ? e.message : e));
      return 1;
    }
    const result = applyMigrationEntries(guard, paths, files.files);
    console.log(`恢复 ${result.restored.length} 个文件；备份 ${result.backedUp.length} 个被覆盖文件；跳过 ${result.skipped.length} 个。`);
    for (const r of result.restored) console.log(`  恢复: ${r}`);
    for (const b of result.backedUp) console.log(`  备份: ${b}.bak-migrate-*`);
    if (result.skipped.length > 0) console.log(`  跳过: ${result.skipped.join(', ')}`);
    if (result.error) console.log(`  失败并已回滚：${result.error}`);
    console.log('重启 DSH 后生效。');
    return result.error ? 1 : 0;
  }
  console.error(`unknown migrate subcommand: ${sub}`);
  return 1;
}

async function verbSessions(c: CliCtx): Promise<number> {
  const { guard, paths } = c;
  // Read-only enumeration of the host's persisted sessions (ids from the
  // on-disk store; titles live server-side and are not listed here).
  const root = path.join(dshHomeDir(), 'sessions');
  let found = 0;
  if (fs.existsSync(root)) {
    const { homeSessionId } = await import('../core/orchestrator.js');
    const own = homeSessionId(guard, paths);
    for (const slug of fs.readdirSync(root)) {
      for (const id of fs.readdirSync(path.join(root, slug))) {
        found += 1;
        const mark = id === own ? '  ← 心跳正身' : '';
        console.log(`${id}  [${slug}]${mark}`);
      }
    }
  }
  if (found === 0) console.log('(no persisted sessions found)');
  return 0;
}

async function verbBind(c: CliCtx): Promise<number> {
  const { guard, paths, sub, rest } = c;
  const { loadBindings, addBinding, removeBinding } = await import('../core/bindings.js');
  switch (sub) {
    case 'list': {
      const data = loadBindings(guard, paths.settingsDir);
      const { homeSessionId } = await import('../core/orchestrator.js');
      const own = homeSessionId(guard, paths);
      if (own) console.log(`心跳正身: ${own}（决策轮次发生地；bind remove 它 = 重置正身）`);
      for (const b of data.bindings) {
        console.log(`${b.sessionId}  deliver:${b.deliver ? '√' : '×'} observe:${b.observe ? '√' : '×'}`);
      }
      if (data.bindings.length === 0 && !own) console.log('(no bindings — expressions stay in the dedicated heartbeat session)');
      return 0;
    }
    case 'add': {
      const id = rest[0];
      if (!id || !id.startsWith('session-')) {
        console.error('usage: bind add <sessionId> [--observe] [--no-deliver]  (see: sessions list)');
        return 1;
      }
      const observe = rest.includes('--observe') || rest.includes('--observe-only');
      const deliver = !rest.includes('--no-deliver') && !rest.includes('--observe-only');
      const b = addBinding(guard, paths.settingsDir, id, { deliver, observe });
      console.log(`BOUND ${b.sessionId} deliver:${b.deliver} observe:${b.observe}`);
      return 0;
    }
    case 'remove': {
      const id = rest[0];
      if (!id) {
        console.error('usage: bind remove <sessionId>');
        return 1;
      }
      console.log(removeBinding(guard, paths.settingsDir, id, { remember: true }) ? `UNBOUND ${id}` : 'NOT_FOUND');
      // Unbinding the HOME session resets it: the next beat creates a fresh
      // dedicated session (the old one goes quiet after restart). H-09/H-45:
      // the shared path also drops the orchestrator's cached agent — the
      // inline delete here used to leave it pointing at the released session.
      const { resetHomeSession } = await import('../core/orchestrator.js');
      if (resetHomeSession(guard, paths, id)) {
        console.log('注意：这是心跳正身会话。已重置——下次心跳将创建新的正身会话（旧会话不再有心跳）');
      }
      return 0;
    }
    default:
      console.error('usage: bind list | add <sessionId> | remove <sessionId>');
      return 1;
  }
}

async function verbPreset(c: CliCtx): Promise<number> {
  const { sub, rest, argv } = c;
  const id = flag(argv, '--id') ?? BUNDLED_PRESET_ID;
  // The plugin installs into the roster's own user root; the CLI has no
  // roster, so it reports/uses the conventional one ($DSH_HOME or ~/.dsh).
  const root = conventionalUserPresetRoot();
  const status = presetStatus(import.meta.url, id, root);
  if (sub === undefined || sub === 'status') {
    console.log(`preset id   : ${status.id}`);
    console.log(`installed   : ${status.installed ? 'yes' : 'no'}`);
    console.log(`target dir  : ${status.dir}`);
    console.log(`bundled at  : ${status.bundledDir ?? '(not found next to the plugin)'}`);
    if (status.installed) {
      console.log(
        `composition : ${status.compositionMatches ? 'matches the bundled template' : 'differs from the bundled template (hand-edited, or an older version)'}`,
      );
    }
    if (!status.installed) {
      console.log('hint: the plugin installs this itself on the next DSH start (installPreset=true, default);');
      console.log('      or run `preset install` now.');
    }
    return status.installed ? 0 : 1;
  }
  if (sub === 'install') {
    const result = installBundledPreset({
      moduleUrl: import.meta.url,
      id,
      root,
      force: rest.includes('--force'),
    });
    console.log(describeInstall(result));
    return result.action === 'error' ? 1 : 0;
  }
  console.error('usage: preset status | install [--force] [--id <presetId>]');
  return 1;
}

/**
 * Encryption containers on disk. `upgrade` is the migration step v2.0 owes the
 * users of 1.x: reads already accept the legacy container, this rewrites the
 * files so the plugin stops shelling out to PowerShell for each of them.
 */
async function verbVault(c: CliCtx): Promise<number> {
  const { guard, paths, sub } = c;
  const keyFile = vaultKeyPath();
  const files = matchFilesRecursive(paths.dataDir, /./).filter(
    (rel) => rel !== 'vault.key' && !rel.startsWith('tmp/'),
  );
  const counts = { v1: 0, v2: 0, plain: 0 };
  for (const rel of files) {
    counts[containerKind(path.join(paths.dataDir, rel.split('/').join(path.sep)))] += 1;
  }
  if (sub === undefined || sub === 'status') {
    console.log(`data dir     : ${paths.dataDir}`);
    console.log(`master key   : ${keyFile}${fs.existsSync(keyFile) ? '' : ' (not created yet; the next write makes it)'}`);
    console.log(`containers   : ${counts.v2} KHBV2 (current), ${counts.v1} KHBV1 (legacy), ${counts.plain} plaintext`);
    if (counts.v1 > 0) console.log('hint: run `vault upgrade` to rewrite the legacy files in place.');
    return 0;
  }
  if (sub === 'upgrade') {
    const r = upgradeVaultTree(guard, paths.dataDir);
    console.log(`UPGRADED ${r.upgraded} of ${r.scanned} file(s) to KHBV2`);
    for (const f of r.failed) console.log(`  ! ${f.file}: ${f.reason}`);
    return r.failed.length === 0 ? 0 : 1;
  }
  console.error('usage: vault status | upgrade');
  return 1;
}

/**
 * Focus mode (v2.1.0): runtime pause of the beat, no policy file involved.
 *
 * CROSS-PROCESS BOUNDARY: this CLI is its own process (`node dist/cli/index.js`),
 * so `pauseFocus()` here only ever touched the CLI's own module variable — the
 * host kept beating. The pause therefore lives in data/focus.json: this command
 * writes it, the host's beat() reads it at the top of every tick. The RPC path
 * (settings card) keeps module state AND the file in sync.
 */
async function verbFocus(c: CliCtx): Promise<number> {
  const { sub, rest, decisionLog } = c;
  const { readFocusState, writeFocusState, clearFocusState } = await import('../core/focus-store.js');
  const { formatFocusClock } = await import('../core/orchestrator.js');
  const audit = (entry: Record<string, unknown>): void => {
    try {
      appendAuditLine(decisionLog, entry);
    } catch { /* audit must never break the command */ }
  };
  const minutes = Number(sub);
  if (sub === 'off') {
    clearFocusState(c.guard, c.paths);
    audit({ event: 'focus_resumed', via: 'cli' });
    console.log('FOCUS_OFF');
    return 0;
  }
  if ((sub ?? '').trim() !== '' && Number.isFinite(minutes) && minutes > 0) {
    const state = writeFocusState(c.guard, c.paths, minutes, Date.now(), 'cli');
    audit({ event: 'focus_paused', via: 'cli', minutes: state.minutes, until: new Date(state.until).toISOString() });
    console.log(`FOCUSED until ${new Date(state.until).toISOString()} (${formatFocusClock(state.until)})`);
    return 0;
  }
  if (sub === undefined && rest.length === 0) {
    const state = readFocusState(c.guard, c.paths);
    if (state) {
      console.log(`FOCUSED until ${new Date(state.until).toISOString()} (${formatFocusClock(state.until)}), set via ${state.via}`);
    } else {
      console.log('FOCUS_OFF (beats run on the normal rhythm; use `focus <minutes>` to pause)');
    }
    return 0;
  }
  console.error('usage: heartbeat focus <minutes> | focus off | focus');
  return 1;
}

/**
 * Bilibili QR login (v2.2.0). All the flow logic lives in bili-login.ts behind
 * injected deps; this just wires the real-world implementations (network
 * fetch, qrcode renderer, platform image opener, vault-backed storage) and
 * lands the outcome in the decision log (code only — never the cookie).
 */
async function verbBili(c: CliCtx): Promise<number> {
  const { guard, paths, sub, decisionLog } = c;
  if (sub !== 'login') {
    console.error('usage: bili login');
    return 1;
  }
  const {
    runBiliLogin,
    openImageProduction,
    renderQrPngProduction,
    saveBiliSession,
  } = await import('./bili-login.js');
  const outcome = await runBiliLogin({
    fetchImpl: fetch,
    renderQrPng: renderQrPngProduction,
    openImage: openImageProduction(process.platform),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log: (line) => console.log(line),
    now: () => Date.now(),
    platform: process.platform,
    saveCredential: (value) => saveBiliSession(guard, paths, value),
  });
  try {
    appendAuditLine(decisionLog, { event: 'bili_login', outcome });
  } catch { /* audit must never break the command */ }
  return outcome;
}

/** Command table. Adding a verb = one function above plus one line here. */
const VERBS: Record<string, Verb> = {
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
  bili: verbBili,
};

export async function main(argv: string[]): Promise<number> {
  const [cmd, sub, ...rest] = argv;
  if (!cmd || cmd === 'help' || cmd === '--help') {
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
  const decisionLog = path.join(paths.logsDir, 'heartbeat.jsonl');
  /** Seed lifecycle audit (v1.9.0): CLI edits land in the same log as the beat's. */
  const seedAudit = (entry: Record<string, unknown>): void => {
    try {
      appendAuditLine(decisionLog, entry);
    } catch { /* audit must never break the command */ }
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
    seedAudit,
  });
}

// Direct execution guard; the CLI is also importable for tests.
// Built by hand as `file:///${argv[1]}` before: on Windows that happens to
// yield `file:///C:/...`, but a POSIX argv[1] starts with `/`, so the template
// produced `file:////root/...` and never matched — every `heartbeat <verb>`
// exited 0 with no output at all. `pathToFileURL` gets the host/path split and
// percent-encoding right on every platform (`path.resolve` is defensive: Node
// always hands out an absolute argv[1], but a relative one would otherwise be
// read as a relative file: URL and silently fail to match again).
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  void main(process.argv.slice(2))
    .then((code) => { process.exitCode = code; })
    .catch((e: unknown) => {
      // H-44: no unhandled rejection — print and exit non-zero.
      console.error(e);
      process.exitCode = 1;
    });
}
