// Transparent encryption read/write layer.
//
// Two container generations live side by side on disk:
//   KHBV1  legacy — DPAPI (CurrentUser) over the whole payload, produced by
//          assets/vault.ps1. Every read/write costs one PowerShell process,
//          which is why a beat that touches many files paid seconds of spawn
//          time (HB-11).
//   KHBV2  current — AES-256-GCM applied in-process, keyed by a 32-byte random
//          master key. The key itself is stored DPAPI-protected in
//          <dataDir>/vault.key, so the only thing that still needs DPAPI is
//          unwrapping that one file, and that happens once per process (cached).
//
// Platform support (v2.1.0): DPAPI only exists on Windows. Everywhere else the
// master key file holds the raw 32 key bytes, published 0600 and owned by the
// account the plugin runs as — the OS keyring is not available to lean on, so
// filesystem permissions are the whole guard. KHBV1 containers are Windows-only
// and are NOT portable: opening one off-Windows throws a plain error instead of
// spawning a PowerShell that does not exist.
//
// Migration contract (v2.0): an upgraded plugin keeps opening everything an
// older version wrote — reads accept BOTH containers, while writes always
// produce KHBV2. Legacy files are rewritten in place by upgradeVaultTree(),
// which the CLI runs on demand. Going the other way is one-way: a 1.x build
// cannot read KHBV2, so once `vault upgrade` has run, do not downgrade.
// Encryption stays fail-closed: a missing or unreadable master key throws, and
// no path ever falls back to plaintext.
//
// Plaintext never touches the disk on the KHBV2 path: the payload goes straight
// from a Buffer through AES-GCM into the temp container that is renamed into
// place. (KHBV1 needed a plaintext window under data/tmp for PowerShell.)

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import type { PathGuard } from '../core/path-guard.js';
import { workspace } from '../core/paths.js';
import { burnFileSync } from '../core/atomic-fs.js';
import { FileLockTimeoutError, withFileLock } from '../core/file-lock.js';
import { matchFilesRecursive } from '../core/fs-walk.js';

/** Legacy container: 5-byte magic + DPAPI blob. */
const MAGIC_V1 = Buffer.from('KHBV1', 'ascii');
/** Current container: magic + version + nonce + tag + ciphertext. */
const MAGIC_V2 = Buffer.from('KHBV2', 'ascii');
const V2_VERSION = 1;
const V2_NONCE_BYTES = 12;
const V2_TAG_BYTES = 16;
const V2_HEADER_BYTES = MAGIC_V2.length + 1 + V2_NONCE_BYTES + V2_TAG_BYTES;
/** Additional authenticated data: pins the header, so a container cannot be relabelled. */
const V2_AAD = Buffer.concat([MAGIC_V2, Buffer.from([V2_VERSION])]);
const KEY_BYTES = 32;
const KEY_FILE_NAME = 'vault.key';
const VAULT_TIMEOUT_MS = 30_000;

/** Test seam: what the vault should pretend to run on (null = the real one). */
let platformOverride: NodeJS.Platform | null = null;

/** Force a platform for tests (and drop the cached key, which is keyed by it). */
export function setVaultPlatformForTest(platform: NodeJS.Platform | null): void {
  platformOverride = platform;
  cachedMasterKey = null;
}

function vaultPlatform(): NodeJS.Platform {
  return platformOverride ?? process.platform;
}

/** DPAPI — and therefore every KHBV1 container — exists only on Windows. */
function dpapiAvailable(): boolean {
  return vaultPlatform() === 'win32';
}

let cachedScriptPath: string | null = null;

function vaultScriptPath(): string {
  if (cachedScriptPath) return cachedScriptPath;
  const script = path.join(workspace().assetsDir, 'vault.ps1');
  if (!fs.existsSync(script)) throw new Error(`vault script missing: ${script}`);
  cachedScriptPath = script;
  return script;
}

function tmpPlainName(target: string): string {
  return path.join(workspace().tmpDir, `.${path.basename(target)}.${randomUUID().slice(0, 8)}.plain`);
}

function tmpEncName(target: string): string {
  return path.join(workspace().tmpDir, `.${path.basename(target)}.${randomUUID().slice(0, 8)}.enc`);
}

/**
 * Make sure a scratch name has a directory to land in before it is used.
 *
 * executeBurn() removes the whole data/tmp tree, and a fresh process rebuilds
 * it in initWorkspace(); the process that DID the burn keeps running with the
 * directory gone, so its next container write would otherwise die on
 * ENOENT: open '...\data\tmp\.<name>.<uuid>.plain|.enc'. Every site that
 * stages a tmpPlainName/tmpEncName on disk calls this first: key creation and
 * decoding (masterKey), container write (writeContainer), plaintext write
 * (writeText), legacy container read (readContainer's v1 branch) and the
 * decryptFile output window.
 *
 * fsImpl must be the SAME implementation the caller writes with (tests inject
 * one to observe the write order); defaulting to node:fs covers the key paths.
 * The existence probe deliberately uses the REAL fs, not fsImpl: the injected
 * implementations in tests/profile-store-lock.test.ts are call-recording
 * stand-ins with no existsSync, and they assert the exact write sequence. When
 * data/tmp already exists (the normal case) no extra mkdir reaches them.
 */
function ensureTmpDir(fsImpl: typeof fs = fs): void {
  const dir = workspace().tmpDir;
  if (fs.existsSync(dir)) return;
  fsImpl.mkdirSync(dir, { recursive: true });
}

function runVault(guard: PathGuard, args: string[]): void {
  if (!dpapiAvailable()) {
    throw new Error(
      `vault: ${args[0]} needs Windows DPAPI, which ${vaultPlatform()} does not have — KHBV1 containers are Windows-only and heartbeat data does not migrate across platforms`,
    );
  }
  const r = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', vaultScriptPath(), ...args],
    { timeout: VAULT_TIMEOUT_MS, encoding: 'utf8' },
  );
  if (r.error) throw new Error(`vault spawn failed: ${String(r.error)}`);
  if (r.status !== 0) {
    const detail = (r.stderr || r.stdout || '').trim().split('\n').slice(-3).join('; ');
    throw new Error(`vault ${args[0]} failed (exit ${r.status}): ${detail}`);
  }
}

/** How long a scratch file may sit before it is treated as crash debris. */
const SCRATCH_STALE_MS = 10 * 60_000;
let scratchSwept = false;

/**
 * Burn plaintext scratch files a crash left behind in data/tmp (低优先级 review,
 * 2026-10-17). The writers there are wrapped in `finally`, but a kill leaves the
 * bytes on disk. Only files older than SCRATCH_STALE_MS are touched, so a
 * concurrent process's live window is never yanked out from under it.
 */
export function sweepVaultScratch(): number {
  if (scratchSwept) return 0;
  scratchSwept = true;
  let burned = 0;
  try {
    const dir = workspace().tmpDir;
    for (const name of fs.readdirSync(dir)) {
      if (!/\.(plain|enc)$/.test(name)) continue;
      const p = path.join(dir, name);
      try {
        if (Date.now() - fs.statSync(p).mtimeMs < SCRATCH_STALE_MS) continue;
      } catch {
        continue; // vanished between readdir and stat
      }
      burnFileSync(p);
      burned += 1;
    }
  } catch {
    /* no tmp dir yet — nothing to sweep */
  }
  return burned;
}

export type ContainerKind = 'v2' | 'v1' | 'plain';

/** Which container a file carries, decided from its first bytes. */
export function containerKind(file: string): ContainerKind {
  if (!fs.existsSync(file)) return 'plain';
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(MAGIC_V2.length);
    const read = fs.readSync(fd, head, 0, head.length, 0);
    if (read === MAGIC_V1.length && head.subarray(0, MAGIC_V1.length).equals(MAGIC_V1)) return 'v1';
    if (read === MAGIC_V2.length && head.equals(MAGIC_V2)) return 'v2';
    return 'plain';
  } finally {
    fs.closeSync(fd);
  }
}

/** True for either container generation (plaintext files stay plaintext). */
export function isEncrypted(file: string): boolean {
  return containerKind(file) !== 'plain';
}

function encryptBlob(key: Buffer, plain: Buffer): Buffer {
  const nonce = randomBytes(V2_NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(V2_AAD);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([MAGIC_V2, Buffer.from([V2_VERSION]), nonce, cipher.getAuthTag(), body]);
}

function decryptBlob(key: Buffer, raw: Buffer): Buffer {
  if (raw.length < V2_HEADER_BYTES) throw new Error('vault: truncated KHBV2 container');
  if (!raw.subarray(0, MAGIC_V2.length).equals(MAGIC_V2)) throw new Error('vault: missing KHBV2 header');
  const version = raw[MAGIC_V2.length]!;
  if (version !== V2_VERSION) throw new Error(`vault: unsupported KHBV2 version ${version}`);
  const nonceAt = MAGIC_V2.length + 1;
  const tagAt = nonceAt + V2_NONCE_BYTES;
  const bodyAt = tagAt + V2_TAG_BYTES;
  const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(nonceAt, tagAt));
  decipher.setAAD(Buffer.concat([MAGIC_V2, Buffer.from([version])]));
  decipher.setAuthTag(raw.subarray(tagAt, bodyAt));
  // final() throws when the tag does not verify (tampered or wrong key).
  return Buffer.concat([decipher.update(raw.subarray(bodyAt)), decipher.final()]);
}

function legacyUnprotect(guard: PathGuard, file: string, out: string): void {
  runVault(guard, ['unprotect', '-InFile', file, '-OutFile', out]);
}

function legacyProtect(guard: PathGuard, inFile: string, out: string): void {
  runVault(guard, ['protect', '-InFile', inFile, '-OutFile', out]);
}

/** Path of the DPAPI-wrapped master key that every KHBV2 container is keyed by. */
export function vaultKeyPath(): string {
  return path.join(workspace().dataDir, KEY_FILE_NAME);
}

let cachedMasterKey: Buffer | null = null;

/** Drop the cached key and the once-per-process sweep flag. Tests use it after
 *  pointing the workspace elsewhere. */
export function resetVaultKeyCacheForTest(): void {
  cachedMasterKey = null;
  scratchSwept = false;
}

function decodeKeyFile(guard: PathGuard, file: string): Buffer {
  const kind = containerKind(file);
  if (kind === 'v2') {
    throw new Error(
      `vault: ${file} is an AES container, but the master key cannot be stored AES-encrypted — restore it from a backup or re-import the data`,
    );
  }
  if (!dpapiAvailable()) {
    if (kind === 'v1') {
      throw new Error(
        `vault: ${file} is a DPAPI (KHBV1) container — the master key was created on Windows and cannot be unwrapped on ${vaultPlatform()}; heartbeat data does not migrate across platforms, so start a fresh data dir here`,
      );
    }
    const key = fs.readFileSync(file);
    if (key.length !== KEY_BYTES) {
      throw new Error(`vault: master key has ${key.length} bytes, expected ${KEY_BYTES}`);
    }
    return key;
  }
  if (kind !== 'v1') throw new Error(`vault: ${file} is not a DPAPI container (not a usable master key)`);
  const tmp = tmpPlainName(file);
  try {
    legacyUnprotect(guard, file, tmp);
    const key = fs.readFileSync(tmp);
    if (key.length !== KEY_BYTES) {
      throw new Error(`vault: master key has ${key.length} bytes, expected ${KEY_BYTES}`);
    }
    return key;
  } finally {
    burnFileSync(tmp);
  }
}

/**
 * Publish a fresh master key on a host without DPAPI: the 32 raw bytes ARE the
 * file. Written to scratch first and renamed, so a concurrent reader sees either
 * no key or a complete one, and 0600 is applied before the bytes land in place.
 */
function publishPlainKeyFile(file: string, key: Buffer): void {
  const tmp = tmpPlainName(file);
  try {
    fs.writeFileSync(tmp, key, { mode: 0o600 });
    // Re-open what we are about to publish: a key nobody can read is dead data.
    if (!fs.readFileSync(tmp).equals(key)) throw new Error('vault: master key round-trip mismatch');
    fs.renameSync(tmp, file);
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* best effort: the mode was already set at creation time */
    }
  } finally {
    burnFileSync(tmp);
  }
}

/**
 * The process-wide master key. Created on first use under a file lock, then
 * cached for the rest of the process's life.
 *
 * A key file that EXISTS but cannot be read is a hard error, never a reason to
 * generate a fresh key: every container already on disk is encrypted with the
 * old one, so replacing it would silently turn the user's memory into garbage.
 */
export function masterKey(guard: PathGuard): Buffer {
  if (cachedMasterKey) return cachedMasterKey;
  sweepVaultScratch();
  const file = guard.assert(vaultKeyPath());
  // Key creation/decoding writes a DPAPI scratch window under data/tmp; after
  // a burn that directory is gone while this process keeps running.
  ensureTmpDir();
  if (fs.existsSync(file)) {
    cachedMasterKey = decodeKeyFile(guard, file);
    return cachedMasterKey;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // HB-03: acquisition is fail-closed, so a lock held by another process that is
  // creating the key right now surfaces as FileLockTimeoutError instead of a
  // second key. Re-check before bubbling it up: `rename` publishes atomically,
  // so the file is either absent or complete, and a second key would scramble
  // every container the first one already wrote.
  let created: Buffer | null;
  try {
    created = withFileLock(file, (): Buffer | null => {
      if (fs.existsSync(file)) return null; // another process created it first
      if (!dpapiAvailable()) {
        const key = randomBytes(KEY_BYTES);
        publishPlainKeyFile(file, key);
        return key;
      }
      const plain = tmpPlainName(file);
      const enc = tmpEncName(file);
      try {
        const key = randomBytes(KEY_BYTES);
        fs.writeFileSync(plain, key);
        legacyProtect(guard, plain, enc);
        // Open the container we are about to publish: a master key nobody can
        // unwrap is dead data, so verify the round trip before it goes live.
        const check = tmpPlainName(file);
        try {
          legacyUnprotect(guard, enc, check);
          if (!fs.readFileSync(check).equals(key)) throw new Error('vault: master key round-trip mismatch');
        } finally {
          burnFileSync(check);
        }
        fs.renameSync(enc, file);
        return key;
      } finally {
        burnFileSync(plain);
        fs.rmSync(enc, { force: true });
      }
    });
  } catch (e) {
    if (e instanceof FileLockTimeoutError && fs.existsSync(file)) {
      cachedMasterKey = decodeKeyFile(guard, file);
      return cachedMasterKey;
    }
    throw e;
  }
  cachedMasterKey = created ?? decodeKeyFile(guard, file);
  return cachedMasterKey;
}

/** Ciphertext of any container generation -> plaintext bytes. */
function readContainer(guard: PathGuard, file: string): Buffer {
  const kind = containerKind(file);
  if (kind === 'v2') return decryptBlob(masterKey(guard), fs.readFileSync(file));
  if (kind === 'v1') {
    ensureTmpDir();
    const tmp = tmpPlainName(file);
    try {
      legacyUnprotect(guard, file, tmp);
      return fs.readFileSync(tmp);
    } finally {
      burnFileSync(tmp);
    }
  }
  return fs.readFileSync(file);
}

/** Plaintext bytes -> KHBV2 container, renamed into place (atomic + durable).
 *
 *  DURABILITY (v2.5, 批次4 ⑥): the tmp container is fsync'd BEFORE the rename.
 *  rename only orders the directory entry — it does not flush the file's data —
 *  so without the fsync a crash right after the rename could leave the name
 *  pointing at a file whose pages never reached the disk. A failed fsync still
 *  lands in the finally block, which removes (and, for plaintext, burns) the
 *  tmp: nothing half-written is ever published. */
function writeContainer(guard: PathGuard, file: string, data: Buffer, fsImpl: typeof fs = fs): void {
  const f = guard.assert(file);
  fsImpl.mkdirSync(path.dirname(f), { recursive: true });
  ensureTmpDir(fsImpl);
  const enc = tmpEncName(f);
  let fd: number | null = null;
  try {
    const bytes = encryptBlob(masterKey(guard), data);
    fd = fsImpl.openSync(enc, 'w');
    fsImpl.writeFileSync(fd, bytes);
    fsImpl.fsyncSync(fd);
    fsImpl.closeSync(fd);
    fd = null;
    fsImpl.renameSync(enc, f);
  } finally {
    if (fd !== null) {
      try {
        fsImpl.closeSync(fd);
      } catch { /* best effort: the pending error is the one that matters */ }
    }
    fsImpl.rmSync(enc, { force: true });
  }
}

/**
 * Read JSON: encrypted files are decrypted in memory (or through a shredded
 * data/tmp window for legacy containers); plaintext stays compatible.
 */
export function loadJson<T>(guard: PathGuard, file: string): T | null {
  const f = guard.assert(file);
  if (!fs.existsSync(f)) return null;
  if (containerKind(f) === 'plain') {
    try {
      return JSON.parse(fs.readFileSync(f, 'utf8')) as T;
    } catch {
      return null;
    }
  }
  // Encrypted file: a failure here is a damaged container or a foreign master
  // key. Report it instead of "no file" — callers treat null as an empty store
  // and would overwrite the user's data with a fresh one.
  return JSON.parse(readContainer(guard, f).toString('utf8')) as T;
}

/** Write JSON as a KHBV2 container. `fsImpl` exists only so tests can spy on
 *  the open → write → fsync → close → rename order; production always passes
 *  the real `node:fs`. */
export function saveJson(guard: PathGuard, file: string, value: unknown, fsImpl: typeof fs = fs): void {
  writeContainer(guard, file, Buffer.from(JSON.stringify(value, null, 2), 'utf8'), fsImpl);
}

/** Read a plaintext UTF-8 text file (ledger etc.), with fallback. */
export function readText(guard: PathGuard, file: string, fallback = ''): string {
  const f = guard.assert(file);
  try {
    return fs.readFileSync(f, 'utf8');
  } catch {
    return fallback;
  }
}

/** Write a plaintext UTF-8 text file atomically AND durably (ledger, rebuild
 *  reports, pre-restore backups).
 *
 *  Same fsync-before-rename rule as writeContainer (v2.5, 批次4 ⑥): the rename
 *  publishes the name, the fsync makes the bytes behind it survive a crash. A
 *  failed write/fsync still burns the tmp in the finally block, so no partial
 *  plaintext is left behind. */
export function writeText(guard: PathGuard, file: string, content: string, fsImpl: typeof fs = fs): void {
  const f = guard.assert(file);
  fsImpl.mkdirSync(path.dirname(f), { recursive: true });
  ensureTmpDir(fsImpl);
  const tmp = tmpPlainName(f);
  let fd: number | null = null;
  try {
    fd = fsImpl.openSync(tmp, 'w');
    fsImpl.writeFileSync(fd, content, 'utf8');
    fsImpl.fsyncSync(fd);
    fsImpl.closeSync(fd);
    fd = null;
    fsImpl.renameSync(tmp, f);
  } finally {
    if (fd !== null) {
      try {
        fsImpl.closeSync(fd);
      } catch { /* best effort: the pending error is the one that matters */ }
    }
    burnFileSync(tmp);
  }
}

/** Read an encrypted UTF-8 text file (e.g. seeds.jsonl). Missing -> null. */
export function loadEncryptedText(guard: PathGuard, file: string): string | null {
  const f = guard.assert(file);
  if (!fs.existsSync(f)) return null;
  return readContainer(guard, f).toString('utf8');
}

/** Write an encrypted UTF-8 text file as a KHBV2 container. */
export function saveEncryptedText(guard: PathGuard, file: string, content: string): void {
  writeContainer(guard, file, Buffer.from(content, 'utf8'));
}

/** Encrypt any binary file (e.g. screenshot): inFile -> encrypted outFile. */
export function encryptFile(guard: PathGuard, inFile: string, outFile: string): void {
  const inPath = guard.assert(inFile);
  writeContainer(guard, outFile, fs.readFileSync(inPath));
}

/**
 * Decrypt an encrypted file to a plaintext output (caller must place the
 * output under data/tmp and delete it after use; "use then burn" discipline).
 */
export function decryptFile(guard: PathGuard, inFile: string, outFile: string): void {
  const inPath = guard.assert(inFile);
  const outPath = guard.assert(outFile);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  ensureTmpDir();
  const data = readContainer(guard, inPath);
  const tmp = tmpPlainName(outPath);
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, outPath);
  } finally {
    burnFileSync(tmp);
  }
}

export interface VaultUpgradeResult {
  /** Files whose header was inspected. */
  scanned: number;
  /** Legacy KHBV1 containers rewritten as KHBV2. */
  upgraded: number;
  /** Files that could not be migrated (the original file is left untouched). */
  failed: { file: string; reason: string }[];
}

/** Rewrite one legacy container as KHBV2. Returns false when there is nothing to do. */
export function upgradeVaultFile(guard: PathGuard, file: string): boolean {
  const f = guard.assert(file);
  if (containerKind(f) !== 'v1') return false;
  const data = readContainer(guard, f); // DPAPI unwrap (throws if it is not ours)
  writeContainer(guard, f, data); // AES-GCM wrap; the rename replaces the original
  return true;
}

/**
 * Walk every file under the data dir and rewrite legacy containers in place, so
 * an upgraded plugin stops paying a PowerShell process per legacy file. The
 * tmp scratch dir and the master key itself are left alone.
 */
export function upgradeVaultTree(guard: PathGuard, dataDir: string): VaultUpgradeResult {
  const result: VaultUpgradeResult = { scanned: 0, upgraded: 0, failed: [] };
  for (const rel of matchFilesRecursive(dataDir, /./)) {
    if (rel === KEY_FILE_NAME || rel.startsWith('tmp/') || rel.startsWith('tmp\\')) continue;
    const abs = path.join(dataDir, rel.split('/').join(path.sep));
    try {
      result.scanned += 1;
      if (upgradeVaultFile(guard, abs)) result.upgraded += 1;
    } catch (e) {
      result.failed.push({ file: rel, reason: (e as Error).message });
    }
  }
  return result;
}

/**
 * Rewrite ONE legacy container, for callers that have to stay inside a bounded
 * window: the beat's maintenance phase calls this once per beat, so a back
 * catalogue drains gradually instead of spending a whole maintenance window (or
 * a startup) on DPAPI round trips. A file that cannot be migrated is left
 * exactly as it is and retried next beat; `vault upgrade` remains the "do them
 * all now" path.
 */
export function upgradeOneLegacyVaultFile(guard: PathGuard, dataDir: string): string | null {
  for (const rel of matchFilesRecursive(dataDir, /./)) {
    if (rel === KEY_FILE_NAME || rel.startsWith('tmp/') || rel.startsWith('tmp\\')) continue;
    const abs = path.join(dataDir, rel.split('/').join(path.sep));
    try {
      if (upgradeVaultFile(guard, abs)) return rel;
    } catch {
      /* unreadable container: keep the original and try again next beat */
    }
  }
  return null;
}
