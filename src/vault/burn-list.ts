// Burn list - SINGLE SOURCE OF TRUTH (design doc §10.10; v1 shipped two
// hardcoded lists and one drifted). burn and uninstall --purge both consume
// this list. Settings (data/settings/) are NOT burned by default: losing
// memory != losing the charter/gates the user configured (--all overrides).

import fs from 'node:fs';
import path from 'node:path';
import type { PathGuard } from '../core/path-guard.js';
import type { WorkspacePaths } from '../core/paths.js';
import { shredFileSync } from '../core/atomic-fs.js';
import { appendAuditLine } from '../core/audit-log.js';
import { matchFilesRecursive } from '../core/fs-walk.js';
import { SNAPSHOT_ARCHIVE_NAME_RE } from '../profile/snapshot.js';

export interface BurnTarget {
  /** Relative to dataDir. Files are shredded (overwrite x3) then deleted. */
  file?: string;
  /** Every dataDir file whose name starts with this prefix — a family of
   *  timestamped files a bare `file` cannot name (journal archive shards).
   *  Shredded like files. */
  prefix?: string;
  /** Every file ANYWHERE below dataDir whose NAME matches this pattern. Used for
   *  families a prefix cannot reach: `${name}.bak-migrate-${stamp}` and the
   *  `.incoming-` staging leftovers sit next to whatever they copied, which may
   *  be a subdirectory. Shredded like files. */
  match?: RegExp;
  /** Directories are removed recursively (no shred - content is files). */
  dir?: string;
  note: string;
}

export const BURN_LIST: BurnTarget[] = [
  { file: 'profile.json', note: '画像物化视图' },
  { file: 'profile_inbox.jsonl', note: '观察收件箱' },
  { file: 'profile_journal.jsonl', note: '画像操作流水' },
  // H-19: the rotation shards hold the whole profile history and are written
  // in PLAINTEXT — a burn that leaves them behind leaves the memory readable.
  { prefix: 'profile_journal.archive-', note: '画像流水归档分片（明文；journal 轮转产物）' },
  // HB-07 (2026-10-17): applyMigrationEntries copies every file it overwrites
  // to `${abs}.bak-migrate-${stamp}`. Those copies hold the OLD memory — a burn
  // that left them behind left the thing the user asked to destroy. The
  // `.incoming-` staging files are the same data, only younger.
  { match: /\.bak-migrate-\d{14}$/, note: '迁移备份（迁移导入时的原文件副本）' },
  { match: /\.incoming-\d{14}$/, note: '迁移暂存残留（崩溃遗留的导入副本）' },
  // 2.3.0: the ledger/corrections migration writes `<book>.md.bak-YYYYMMDD-HHMMSS`
  // (with `-N` on a same-second collision) — a full plaintext copy of the book.
  { match: /\.bak-\d{8}-\d{6}(-\d+)?$/, note: '书籍迁移备份（账本/错题本明文副本）' },
  { file: 'profile_rhythm.json', note: '作息聚合（纯统计）' },
  { file: 'screen.json', note: '屏幕快照（加密）' },
  { file: 'screen.jpg', note: '截图（加密）' },
  { file: 'sent.json', note: '表达记录（加密）' },
  { file: 'browse.json', note: '浏览流状态（加密）' },
  { file: 'seeds.jsonl', note: '素材池（加密）' },
  { file: 'ledger.md', note: '账本（明文，人可读是设计目标）' },
  // 2.3.0: done rows live in the archive now, and the corrections book is the
  // same memory in another file — a burn that leaves them behind leaves the
  // completions / the user's 错题本 readable.
  { file: 'ledger-done.md', note: '账本归档（已完成条目）' },
  { file: 'corrections.md', note: '错题本（明文）' },
  { file: 'corrections-done.md', note: '错题本归档（已复盘条目）' },
  { file: 'envpulse.json', note: '环境温度计快照' },
  { file: 'gate.json', note: '闸门运行时计数' },
  // v1.9.0 completion (H-19): these carry memory just as much as the rows
  // above — the persona report log records WHAT SHE SAID (spoken / seed_ids /
  // profile_ids / reason), so a burn that skips it is a burn that lies.
  { file: 'profile_snapshot.json', note: '画像快照（journal 轮转基线）' },
  // v2.4.0: dated snapshot archives (profile restore 的还原点) each hold one
  // fold's full doc — same memory as the canonical file above, so a burn that
  // skipped them would leave the profile restorable. The regex (not a prefix)
  // so the canonical `profile_snapshot.json` is only matched by its own row.
  { match: SNAPSHOT_ARCHIVE_NAME_RE, note: '画像快照归档（每日还原点，profile_snapshot.<ts>.json）' },
  // v2.4.0: `profile restore` backs the current view up before overwriting
  // (profile.json.before-restore-<ts>) — a full copy of the pre-restore
  // memory, so it burns with the rest (same reasoning as .bak-migrate above).
  { match: /^profile\.json\.before-restore-\d{14}(-\d+)?$/, note: '画像恢复前备份（profile restore 产物）' },
  // v2.5.0 (DESIGN-NEXT §7 / §9-F26): profile restore backs the in-flight
  // project projection up the same way (store.ts restoreAt, next to the
  // profile.json copy above) — projects-state.json.before-restore-<ts>[-N].
  // It is the SAME project memory as the live projection: project ids,
  // renewal times and closed-record markers, only older and unencrypted
  // relative to the live row. A burn that left it behind left "which projects
  // the user was working on" readable on disk, so the privacy wipe had a hole.
  // The regex is anchored on the prefix (not a prefix target) because the
  // canonical projects-state.json must stay matched by its own row only.
  { match: /^projects-state\.json\.before-restore-\d{14}(-\d+)?$/, note: '项目状态恢复前备份（profile restore 产物；含项目 ID 与续期时间）' },
  { file: 'cursors.json', note: '观察游标（会话事件位点）' },
  { file: 'seed_report.jsonl', note: '投递报账日志（加密）' },
  { file: 'preference.json', note: '话题偏好统计' },
  // v2.5.0 (DESIGN-NEXT §7 / §9-F26): the in-flight project projection carries
  // project ids and renewal times — it is memory even though it holds no prose,
  // and a burn that left it behind would leave "what the user was working on"
  // readable. H-19 pairs it with MIGRATE_FILES (migrate.ts) — add both or red.
  { file: 'projects-state.json', note: '进行中项目状态投影（加密；含项目 ID 与续期时间）' },
  { dir: 'weekly', note: '周报（画像与素材散文）' },
  { dir: 'tmp', note: '解锁临时文件（崩溃残留的解密明文是最该烧的东西）' },
  { dir: 'logs', note: '审计与决策日志' },
  { dir: 'exports', note: '导出产物' },
];

const SETTINGS_DIR = 'settings'; // excluded unless --all

/** dataDir files matching a prefix target, name-sorted for stable output. */
function prefixMatches(guard: PathGuard, paths: WorkspacePaths, prefix: string): string[] {
  try {
    return fs.readdirSync(guard.assert(paths.dataDir))
      .filter((f) => f.startsWith(prefix))
      .sort();
  } catch {
    return [];
  }
}

/** Same as prefixMatches, but for the recursive `match` family. */
function matchTargets(guard: PathGuard, paths: WorkspacePaths, re: RegExp): string[] {
  try {
    return matchFilesRecursive(guard.assert(paths.dataDir), re);
  } catch {
    return [];
  }
}

export interface BurnPlanItem {
  target: BurnTarget;
  exists: boolean;
}

/** Preview: what exists, what would be removed. No writes. */
export function planBurn(guard: PathGuard, paths: WorkspacePaths, all = false): BurnPlanItem[] {
  const plan: BurnPlanItem[] = [];
  for (const t of BURN_LIST) {
    const rel = t.file ?? t.dir ?? t.prefix ?? String(t.match ?? '');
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
    plan.push({ target: { dir: SETTINGS_DIR, note: '用户设定（隐私宪章/闸门参数）——仅 --all 连带' }, exists: fs.existsSync(paths.settingsDir) });
  }
  return plan;
}

/**
 * Execute the burn: overwrite x3 + delete files, remove dirs. Irreversible.
 * Returns per-target results and writes a BURN_EVENT into the (recreated)
 * journal afterwards - the only trace, on purpose (transparency).
 */
export function executeBurn(
  guard: PathGuard,
  paths: WorkspacePaths,
  opts: { all?: boolean; shredPasses?: number } = {},
): { burned: string[]; missing: string[] } {
  const burned: string[] = [];
  const missing: string[] = [];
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
        } catch { /* vanished between listing and shredding: not fatal */ }
      }
      continue;
    }
    // H-19: a prefix target is a family of files (timestamped archive shards);
    // shred every match individually.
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
        } catch { /* vanished between listing and shredding: not fatal */ }
      }
      continue;
    }
    const rel = t.file ?? t.dir ?? String(t.match ?? '');
    const abs = path.join(paths.dataDir, rel);
    let absCanon: string;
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
  // BURN_EVENT: recreate the journal; data dir is now re-initializable.
  appendAuditLine(guard.assert(path.join(paths.dataDir, 'profile_journal.jsonl')), {
    event: 'BURN_EVENT',
    burned: burned.length,
    missing: missing.length,
    settingsPreserved: !opts.all,
  });
  return { burned, missing };
}
