import {
  SNAPSHOT_ARCHIVE_NAME_RE
} from "./chunk-6MJ6YUYH.js";
import {
  isEncrypted,
  loadEncryptedText,
  saveEncryptedText
} from "./chunk-NIZMKK7U.js";

// src/vault/migrate.ts
import fs from "fs";
import path from "path";
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scryptSync
} from "crypto";
var MIGRATE_MAGIC = "HBMIG1";
var MIGRATE_VERSION = 1;
var KDF_N = 16384;
var KDF_N_MIN = 1 << 12;
var KDF_N_MAX = 1 << 16;
var SCRYPT_MAXMEM = 128 * 1024 * 1024;
var KEY_LEN = 32;
var MIGRATE_FILES = [
  "profile.json",
  "profile_snapshot.json",
  "profile_inbox.jsonl",
  "profile_journal.jsonl",
  "profile_rhythm.json",
  "sent.json",
  "browse.json",
  "seeds.jsonl",
  "ledger.md",
  // 2.3.0: books are live-only, so the archives (and the corrections book)
  // carry memory the main rows used to. Leaving them out moves a user and
  // silently drops the completions / the whole corrections book.
  "ledger-done.md",
  "corrections.md",
  "corrections-done.md",
  "cursors.json",
  // v1.9.0: persona report log + topic preference stats
  "seed_report.jsonl",
  "preference.json",
  // v2.5.0 (DESIGN-NEXT §7 / §9-F26): the in-flight project projection travels
  // with the memory (project ids + renewal times). Name only — the owning
  // module (profile/projects.ts) is committed separately and is not imported
  // here. H-19 keeps this list paired with BURN_LIST (burn-list.ts).
  "projects-state.json"
];
var MIGRATE_ARCHIVE_RE = /^profile_journal\.archive-\d+\.jsonl$/;
var MIGRATE_WEEKLY_RE = /^weekly\/[^/\\]+\.json$/;
function isMigratablePath(rel) {
  if (MIGRATE_FILES.includes(rel)) return true;
  if (MIGRATE_ARCHIVE_RE.test(rel)) return true;
  if (SNAPSHOT_ARCHIVE_NAME_RE.test(rel)) return true;
  if (MIGRATE_WEEKLY_RE.test(rel)) return true;
  return false;
}
var MIGRATE_MAX_FILES = 5e3;
var MIGRATE_MAX_BYTES = 64 * 1024 * 1024;
function collectWeeklyFiles(guard, paths) {
  const dir = path.join(paths.dataDir, "weekly");
  try {
    return fs.readdirSync(guard.assert(dir)).filter((f) => f.endsWith(".json")).map((f) => path.join("weekly", f).replace(/\\/g, "/"));
  } catch {
    return [];
  }
}
function collectJournalArchives(guard, paths) {
  try {
    return fs.readdirSync(guard.assert(paths.dataDir)).filter((f) => f.startsWith("profile_journal.archive-") && f.endsWith(".jsonl"));
  } catch {
    return [];
  }
}
function collectSnapshotArchives(guard, paths) {
  try {
    return fs.readdirSync(guard.assert(paths.dataDir)).filter((f) => SNAPSHOT_ARCHIVE_NAME_RE.test(f));
  } catch {
    return [];
  }
}
function collectMigrationEntries(guard, paths) {
  const entries = [];
  const packed = [];
  const missing = [];
  const rels = [...MIGRATE_FILES, ...collectJournalArchives(guard, paths), ...collectSnapshotArchives(guard, paths), ...collectWeeklyFiles(guard, paths)];
  for (const rel of rels) {
    const abs = path.join(paths.dataDir, rel);
    let absCanon;
    try {
      absCanon = guard.assert(abs);
    } catch {
      missing.push(rel);
      continue;
    }
    if (!fs.existsSync(absCanon)) {
      missing.push(rel);
      continue;
    }
    const encrypted = isEncrypted(absCanon);
    const content = encrypted ? loadEncryptedText(guard, absCanon) ?? (() => {
      throw new Error(`cannot decrypt ${rel} on this machine`);
    })() : fs.readFileSync(absCanon, "utf8");
    entries.push({ path: rel.replace(/\\/g, "/"), encrypted, content });
    packed.push(rel);
  }
  return { entries, progress: { packed, missing } };
}
function deriveKey(passphrase, salt, n) {
  return scryptSync(passphrase, salt, KEY_LEN, { N: n, r: 8, p: 1, maxmem: SCRYPT_MAXMEM });
}
function assertKdfN(v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0 || (n & n - 1) !== 0) {
    throw new Error("migrate: container has invalid kdf parameters (N must be a power of two)");
  }
  if (n < KDF_N_MIN || n > KDF_N_MAX) {
    throw new Error(`migrate: container kdf N ${n} is outside the supported range [${KDF_N_MIN}, ${KDF_N_MAX}]`);
  }
  return n;
}
function assertMigrateBudget(files) {
  if (files.length > MIGRATE_MAX_FILES) {
    throw new Error(`migrate: container lists ${files.length} files, over the ${MIGRATE_MAX_FILES} limit`);
  }
  let bytes = 0;
  for (const f of files) {
    const entry = f;
    if (!entry || typeof entry.path !== "string" || typeof entry.content !== "string") {
      throw new Error("migrate: container file entry is malformed");
    }
    bytes += Buffer.byteLength(entry.content, "utf8");
    if (bytes > MIGRATE_MAX_BYTES) {
      throw new Error(`migrate: container payload exceeds ${MIGRATE_MAX_BYTES} bytes`);
    }
  }
}
function encryptContainer(entries, passphrase, now = /* @__PURE__ */ new Date()) {
  if (!passphrase) throw new Error("migrate: passphrase must not be empty");
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = deriveKey(passphrase, salt, KDF_N);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const plain = Buffer.from(JSON.stringify({ version: MIGRATE_VERSION, createdAt: now.toISOString(), files: entries }), "utf8");
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    magic: MIGRATE_MAGIC,
    kdf: { name: "scrypt", salt: salt.toString("hex"), N: KDF_N },
    iv: iv.toString("hex"),
    tag: tag.toString("hex"),
    data: data.toString("base64")
  }, null, 1) + "\n";
}
function decryptContainer(text, passphrase) {
  let outer;
  try {
    outer = JSON.parse(text);
  } catch {
    throw new Error("migrate: not a migration container (bad JSON)");
  }
  if (outer.magic !== MIGRATE_MAGIC) throw new Error("migrate: not a migration container (bad magic)");
  const n = assertKdfN(outer.kdf?.N);
  const salt = Buffer.from(String(outer.kdf?.salt ?? ""), "hex");
  const iv = Buffer.from(String(outer.iv ?? ""), "hex");
  const tag = Buffer.from(String(outer.tag ?? ""), "hex");
  const dataB64 = String(outer.data ?? "");
  if (dataB64.length > MIGRATE_MAX_BYTES * 2) {
    throw new Error(`migrate: container payload is too large (${dataB64.length} base64 chars)`);
  }
  const data = Buffer.from(dataB64, "base64");
  const key = deriveKey(passphrase, salt, n);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  let plain;
  try {
    plain = Buffer.concat([decipher.update(data), decipher.final()]);
  } catch {
    throw new Error("migrate: wrong passphrase or corrupted container");
  }
  const inner = JSON.parse(plain.toString("utf8"));
  if (inner.version !== MIGRATE_VERSION) throw new Error(`migrate: unsupported container version ${inner.version}`);
  if (!Array.isArray(inner.files)) throw new Error("migrate: container has no file list");
  assertMigrateBudget(inner.files);
  return { createdAt: inner.createdAt, files: inner.files };
}
function applyMigrationEntries(guard, paths, files, now = Date.now()) {
  const restored = [];
  const backedUp = [];
  const skipped = [];
  const stamp = new Date(now).toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const staged = [];
  for (const f of files) {
    const rel = String(f.path ?? "");
    if (!rel || rel.includes("..") || path.isAbsolute(rel) || !isMigratablePath(rel)) {
      skipped.push(rel);
      continue;
    }
    const abs = path.join(paths.dataDir, rel);
    let absCanon;
    try {
      absCanon = guard.assert(abs);
    } catch {
      skipped.push(rel);
      continue;
    }
    const incoming = `${absCanon}.incoming-${stamp}`;
    try {
      fs.mkdirSync(path.dirname(absCanon), { recursive: true });
      if (f.encrypted) saveEncryptedText(guard, incoming, f.content);
      else fs.writeFileSync(incoming, f.content, "utf8");
      staged.push({ rel, abs: absCanon, incoming });
    } catch {
      skipped.push(rel);
      try {
        fs.rmSync(incoming, { force: true });
      } catch {
      }
    }
  }
  if (skipped.length > 0) {
    for (const s of staged) {
      try {
        fs.rmSync(s.incoming, { force: true });
      } catch {
      }
    }
    return {
      restored: [],
      backedUp: [],
      skipped,
      error: `staging failed for ${skipped.length} file(s): ${skipped.join(", ")}; nothing was imported`
    };
  }
  const committed = [];
  try {
    for (const s of staged) {
      let backup = null;
      if (fs.existsSync(s.abs)) {
        backup = `${s.abs}.bak-migrate-${stamp}`;
        fs.copyFileSync(s.abs, backup);
        backedUp.push(s.rel);
      }
      fs.renameSync(s.incoming, s.abs);
      committed.push({ rel: s.rel, abs: s.abs, backup });
      restored.push(s.rel);
    }
    return { restored, backedUp, skipped };
  } catch (e) {
    const rolledBack = [];
    for (const c of committed.reverse()) {
      try {
        if (c.backup) fs.renameSync(c.backup, c.abs);
        else fs.rmSync(c.abs, { force: true });
        rolledBack.push(c.rel);
      } catch {
      }
    }
    for (const s of staged) {
      if (committed.some((c) => c.abs === s.abs)) continue;
      try {
        fs.rmSync(s.incoming, { force: true });
      } catch {
      }
    }
    return { restored: [], backedUp, skipped, rolledBack, error: String(e) };
  }
}

export {
  MIGRATE_MAGIC,
  MIGRATE_VERSION,
  MIGRATE_FILES,
  isMigratablePath,
  MIGRATE_MAX_FILES,
  MIGRATE_MAX_BYTES,
  collectMigrationEntries,
  encryptContainer,
  decryptContainer,
  applyMigrationEntries
};
//# sourceMappingURL=chunk-UVLU5Z6C.js.map