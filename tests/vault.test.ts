// Vault containers (v2.0): AES-256-GCM payloads keyed by a DPAPI-wrapped
// master key, with the legacy KHBV1 container still readable and upgradable.
import { sandboxDir } from './_sandbox.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { initWorkspace, resetWorkspaceForTest, workspace } from '../src/core/paths.js';
import { createPathGuard } from '../src/core/path-guard.js';
import {
  containerKind,
  isEncrypted,
  loadEncryptedText,
  loadJson,
  resetVaultKeyCacheForTest,
  setVaultPlatformForTest,
  masterKey,
  saveEncryptedText,
  saveJson,
  upgradeOneLegacyVaultFile,
  upgradeVaultFile,
  upgradeVaultTree,
  vaultKeyPath,
  encryptFile,
  decryptFile,
  writeText,
  readText,
} from '../src/vault/vault.js';
import { executeBurn } from '../src/vault/burn-list.js';

let sandbox = '';

beforeEach(() => {
  sandbox = sandboxDir('hb-vault-');
  process.env.HEARTBEAT_DATA_DIR = path.join(sandbox, 'data');
  resetWorkspaceForTest();
  initWorkspace();
  resetVaultKeyCacheForTest();
  setVaultPlatformForTest(null);
});

after(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
  delete process.env.HEARTBEAT_DATA_DIR;
  resetWorkspaceForTest();
  resetVaultKeyCacheForTest();
});

/** A genuine legacy container, made by the bundled DPAPI script. */
function writeLegacyContainer(target: string, payload: string): void {
  const plain = path.join(workspace().tmpDir, `legacy-${Math.random().toString(36).slice(2)}.plain`);
  const enc = `${plain}.enc`;
  fs.writeFileSync(plain, payload);
  const r = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(workspace().assetsDir, 'vault.ps1'),
      'protect', '-InFile', plain, '-OutFile', enc],
    { encoding: 'utf8' },
  );
  assert.equal(r.status, 0, r.stderr);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(enc, target);
  fs.rmSync(plain, { force: true });
  fs.rmSync(enc, { force: true });
}

test('saveJson writes an AES-GCM container (KHBV2) with no plaintext payload', () => {
  const guard = createPathGuard(workspace().dataDir);
  const file = path.join(workspace().dataDir, 'state.json');
  saveJson(guard, file, { hello: 'world', n: 42 });
  assert.equal(isEncrypted(file), true);
  assert.equal(containerKind(file), 'v2');
  const raw = fs.readFileSync(file);
  assert.equal(raw.subarray(0, 5).toString('ascii'), 'KHBV2');
  // Ciphertext must not contain the plaintext JSON.
  assert.equal(raw.includes(Buffer.from('"hello"')), false);
  // The master key is the one file that still needs DPAPI (executed once).
  assert.equal(containerKind(vaultKeyPath()), 'v1');
});

test('loadJson round-trips through encryption', () => {
  const guard = createPathGuard(workspace().dataDir);
  const file = path.join(workspace().dataDir, 'state.json');
  saveJson(guard, file, { list: [1, 2, 3], nested: { ok: true } });
  assert.deepEqual(loadJson(guard, file), { list: [1, 2, 3], nested: { ok: true } });
});

test('loadJson returns null for missing files and reads plaintext for compatibility', () => {
  const guard = createPathGuard(workspace().dataDir);
  assert.equal(loadJson(guard, path.join(workspace().dataDir, 'missing.json')), null);
  const plain = path.join(workspace().dataDir, 'plain.json');
  fs.writeFileSync(plain, '{"legacy":true}', 'utf8');
  assert.deepEqual(loadJson(guard, plain), { legacy: true });
});

test('a flipped ciphertext byte fails authentication instead of returning garbage', () => {
  const guard = createPathGuard(workspace().dataDir);
  const file = path.join(workspace().dataDir, 'browse.json');
  saveJson(guard, file, { n: 1 });
  const raw = fs.readFileSync(file);
  const last = raw.length - 1;
  raw[last] = (raw[last] ?? 0) ^ 0xff;
  fs.writeFileSync(file, raw);
  assert.throws(() => loadEncryptedText(guard, file), /authenticate|Unsupported state/i);
  assert.throws(() => loadJson(guard, file), /authenticate|Unsupported state/i);
});

test('legacy KHBV1 files stay readable and upgrade in place', () => {
  const guard = createPathGuard(workspace().dataDir);
  const file = path.join(workspace().dataDir, 'preference.json');
  writeLegacyContainer(file, '{"theme":"abyss"}');
  assert.equal(containerKind(file), 'v1');
  assert.deepEqual(loadJson(guard, file), { theme: 'abyss' });

  assert.equal(upgradeVaultFile(guard, file), true);
  assert.equal(containerKind(file), 'v2');
  assert.deepEqual(loadJson(guard, file), { theme: 'abyss' });
  assert.equal(upgradeVaultFile(guard, file), false); // already current
});

test('upgradeVaultTree rewrites legacy files, skips scratch and the key', () => {
  const guard = createPathGuard(workspace().dataDir);
  saveJson(guard, path.join(workspace().dataDir, 'gate.json'), { a: 1 }); // creates + caches the key
  writeLegacyContainer(path.join(workspace().dataDir, 'weekly', 'report-1.json'), '{"w":1}');
  writeLegacyContainer(path.join(workspace().dataDir, 'seeds.jsonl'), 'line\n');
  writeLegacyContainer(path.join(workspace().tmpDir, 'scratch.json'), '{"tmp":1}');

  const r = upgradeVaultTree(guard, workspace().dataDir);
  assert.deepEqual(r.failed, []);
  assert.equal(r.upgraded, 2);
  assert.equal(containerKind(path.join(workspace().dataDir, 'weekly', 'report-1.json')), 'v2');
  assert.equal(containerKind(path.join(workspace().dataDir, 'seeds.jsonl')), 'v2');
  assert.equal(loadEncryptedText(guard, path.join(workspace().dataDir, 'seeds.jsonl')), 'line\n');
  assert.equal(containerKind(path.join(workspace().tmpDir, 'scratch.json')), 'v1');
  assert.equal(containerKind(vaultKeyPath()), 'v1');
});

test('the maintenance sweep converts one legacy container per call', () => {
  const guard = createPathGuard(workspace().dataDir);
  saveJson(guard, path.join(workspace().dataDir, 'gate.json'), { a: 1 }); // creates the key
  writeLegacyContainer(path.join(workspace().dataDir, 'a-first.json'), '{"n":1}');
  writeLegacyContainer(path.join(workspace().dataDir, 'b-second.json'), '{"n":2}');

  const first = upgradeOneLegacyVaultFile(guard, workspace().dataDir);
  assert.ok(first && first.endsWith('.json'));
  const second = upgradeOneLegacyVaultFile(guard, workspace().dataDir);
  assert.ok(second && second !== first);
  assert.equal(upgradeOneLegacyVaultFile(guard, workspace().dataDir), null); // drained
  assert.equal(containerKind(path.join(workspace().dataDir, 'a-first.json')), 'v2');
  assert.equal(containerKind(path.join(workspace().dataDir, 'b-second.json')), 'v2');
  assert.deepEqual(loadJson(guard, path.join(workspace().dataDir, 'a-first.json')), { n: 1 });
});

test('the sweep skips a container it cannot migrate instead of blocking on it', () => {
  const guard = createPathGuard(workspace().dataDir);
  saveJson(guard, path.join(workspace().dataDir, 'gate.json'), { a: 1 });
  const broken = path.join(workspace().dataDir, 'a-broken.json');
  fs.writeFileSync(broken, Buffer.concat([Buffer.from('KHBV1', 'ascii'), Buffer.from('garbage')]));
  writeLegacyContainer(path.join(workspace().dataDir, 'b-good.json'), '{"ok":true}');

  assert.equal(upgradeOneLegacyVaultFile(guard, workspace().dataDir), 'b-good.json');
  assert.equal(containerKind(broken), 'v1'); // left exactly as it was
});

test('an unreadable master key is a hard error, never a freshly generated one', () => {
  const guard = createPathGuard(workspace().dataDir);
  const file = path.join(workspace().dataDir, 'gate.json');
  saveJson(guard, file, { a: 1 });
  fs.writeFileSync(vaultKeyPath(), 'not a container');
  resetVaultKeyCacheForTest();
  assert.throws(() => loadEncryptedText(guard, file), /not a DPAPI container/);
  // The damaged key is left exactly as it was: replacing it would orphan the data.
  assert.equal(fs.readFileSync(vaultKeyPath(), 'utf8'), 'not a container');
});

test('plaintext temp windows live in data/tmp, never beside the target', () => {
  const guard = createPathGuard(workspace().dataDir);
  const file = path.join(workspace().dataDir, 'seeds.json');
  saveJson(guard, file, { v: 1 });
  assert.deepEqual(loadJson(guard, file), { v: 1 });
  const dataDirFiles = fs.readdirSync(workspace().dataDir).filter((f) => f.endsWith('.tmp') || f.startsWith('.'));
  assert.deepEqual(dataDirFiles, []);
  // The AES path does not even need a plaintext window.
  const windows = fs.readdirSync(workspace().tmpDir).filter((f) => f.endsWith('.plain'));
  assert.deepEqual(windows, []);
});

test('encryptFile / decryptFile round-trips binary content', () => {
  const guard = createPathGuard(workspace().dataDir);
  const src = path.join(workspace().dataDir, 'shot.bin');
  const enc = path.join(workspace().dataDir, 'shot.bin.enc');
  const dec = path.join(workspace().tmpDir, 'shot.bin');
  const bytes = Buffer.from([0, 1, 2, 250, 251, 255, 65, 66]);
  fs.writeFileSync(src, bytes);
  encryptFile(guard, src, enc);
  assert.equal(isEncrypted(enc), true);
  assert.equal(containerKind(enc), 'v2');
  decryptFile(guard, enc, dec);
  assert.deepEqual(fs.readFileSync(dec), bytes);
  fs.rmSync(dec, { force: true });
});

test('text helpers stay plaintext (ledger charter)', () => {
  const guard = createPathGuard(workspace().dataDir);
  const file = path.join(workspace().dataDir, 'ledger.md');
  writeText(guard, file, '# 账本\n');
  assert.equal(isEncrypted(file), false);
  assert.equal(readText(guard, file), '# 账本\n');
  assert.equal(readText(guard, path.join(workspace().dataDir, 'nope.md'), 'fallback'), 'fallback');
});

test('vault rejects targets outside the workspace', () => {
  const guard = createPathGuard(workspace().dataDir);
  assert.throws(() => saveJson(guard, path.join(sandbox, 'outside.json'), {}), /outside workspace/);
  assert.throws(() => loadJson(guard, path.join(sandbox, 'outside.json')), /outside workspace/);
});

test('crash debris in data/tmp is burned on first use, live scratch is left alone (低优先级 review)', () => {
  const guard = createPathGuard(workspace().dataDir);
  const tmp = workspace().tmpDir;
  fs.mkdirSync(tmp, { recursive: true });
  const stale = path.join(tmp, '.crashed.plain');
  const live = path.join(tmp, '.running.enc');
  fs.writeFileSync(stale, 'plaintext window left behind by a kill');
  fs.writeFileSync(live, 'a window another process is using right now');
  const past = new Date(Date.now() - 11 * 60_000);
  fs.utimesSync(stale, past, past);

  // The sweep rides on the first master-key use of the process.
  saveJson(guard, path.join(workspace().dataDir, 'seeds.json'), { v: 1 });
  assert.equal(fs.existsSync(stale), false, 'crash debris must be burned, not just unlinked');
  assert.equal(fs.existsSync(live), true, 'a fresh scratch file belongs to someone else');
});
test('off Windows the master key is a raw 0600 file and AES round-trips with it', () => {
  setVaultPlatformForTest('linux');
  try {
    const guard = createPathGuard(workspace().dataDir);
    const key = masterKey(guard);
    assert.equal(key.length, 32);
    // No DPAPI container: the file is the key itself.
    assert.equal(containerKind(vaultKeyPath()), 'plain');
    assert.deepEqual(fs.readFileSync(vaultKeyPath()), key);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(vaultKeyPath()).mode & 0o777, 0o600);
    }
    const file = path.join(workspace().dataDir, 'state.json');
    saveJson(guard, file, { hello: 'linux', n: 7 });
    assert.equal(containerKind(file), 'v2');
    assert.deepEqual(loadJson(guard, file), { hello: 'linux', n: 7 });
    // A "fresh process" (cache dropped) re-reads the same key from disk.
    resetVaultKeyCacheForTest();
    assert.deepEqual(loadJson(guard, file), { hello: 'linux', n: 7 });
  } finally {
    setVaultPlatformForTest(null);
    resetVaultKeyCacheForTest();
  }
});

test('off Windows a DPAPI master key is refused instead of silently replaced', () => {
  setVaultPlatformForTest('linux');
  try {
    const guard = createPathGuard(workspace().dataDir);
    fs.mkdirSync(workspace().dataDir, { recursive: true });
    // A key file that came from a Windows install.
    fs.writeFileSync(vaultKeyPath(), Buffer.concat([Buffer.from('KHBV1', 'ascii'), Buffer.from('dpapi-blob')]));
    assert.throws(
      () => saveJson(guard, path.join(workspace().dataDir, 'gate.json'), { a: 1 }),
      /cannot be unwrapped on linux/,
    );
    // The foreign key is left exactly as it was: generating a new one would
    // orphan every container the old one wrote.
    assert.equal(containerKind(vaultKeyPath()), 'v1');
  } finally {
    setVaultPlatformForTest(null);
    resetVaultKeyCacheForTest();
  }
});

test('off Windows a legacy payload reports "Windows-only" instead of spawning PowerShell', () => {
  setVaultPlatformForTest('linux');
  try {
    const guard = createPathGuard(workspace().dataDir);
    saveJson(guard, path.join(workspace().dataDir, 'gate.json'), { a: 1 }); // creates the linux key
    const legacy = path.join(workspace().dataDir, 'old.json');
    fs.writeFileSync(legacy, Buffer.concat([Buffer.from('KHBV1', 'ascii'), Buffer.from('dpapi-blob')]));
    assert.throws(() => loadJson(guard, legacy), /KHBV1 containers are Windows-only/);
    // The maintenance sweep reports it as failed but keeps going.
    const r = upgradeVaultTree(guard, workspace().dataDir);
    assert.equal(r.upgraded, 0);
    assert.equal(r.failed.some((f) => f.file === 'old.json'), true);
    assert.equal(containerKind(legacy), 'v1');
  } finally {
    setVaultPlatformForTest(null);
    resetVaultKeyCacheForTest();
  }
});

// F1 (v2.5.0): executeBurn() removes the whole data/tmp tree, and the process
// that does the burning keeps running. Only initWorkspace() (a fresh process)
// rebuilds it, so every site that stages a tmpPlainName/tmpEncName must
// recreate the directory itself — otherwise the next vault write dies with
// ENOENT: no such file or directory, open '...\data\tmp\.<name>.<uuid>.plain'.
// Five staging sites cover it: master-key creation, readContainer's v1 branch,
// writeContainer, writeText and decryptFile — see ensureTmpDir in vault.ts.

test('a burn before any vault write still lets the same process create the master key', () => {
  const guard = createPathGuard(workspace().dataDir);
  executeBurn(guard, workspace(), { all: true });
  assert.equal(fs.existsSync(workspace().tmpDir), false, 'burn must remove data/tmp');
  // No key is cached yet: this writes a DPAPI scratch window under data/tmp.
  const key = masterKey(guard);
  assert.equal(key.length, 32);
  assert.equal(fs.existsSync(workspace().tmpDir), true, 'master-key creation must recreate data/tmp');
});

test('writeContainer recreates data/tmp after a burn in the same process', () => {
  const guard = createPathGuard(workspace().dataDir);
  const warm = path.join(workspace().dataDir, 'warm.json');
  saveJson(guard, warm, { warm: 1 }); // cache the key, exactly like a real process
  executeBurn(guard, workspace(), { all: true });
  assert.equal(fs.existsSync(workspace().tmpDir), false, 'burn must remove data/tmp');

  const file = path.join(workspace().dataDir, 'state.json');
  saveJson(guard, file, { after: 'burn' });
  assert.deepEqual(loadJson(guard, file), { after: 'burn' });
  assert.equal(containerKind(file), 'v2');
});

test('writeText recreates data/tmp after a burn in the same process', () => {
  const guard = createPathGuard(workspace().dataDir);
  saveJson(guard, path.join(workspace().dataDir, 'warm.json'), { warm: 1 });
  executeBurn(guard, workspace(), { all: true });
  assert.equal(fs.existsSync(workspace().tmpDir), false, 'burn must remove data/tmp');

  const file = path.join(workspace().dataDir, 'ledger.md');
  writeText(guard, file, '# 账本（焚毁后）\n');
  assert.equal(readText(guard, file), '# 账本（焚毁后）\n');
  assert.equal(isEncrypted(file), false);
});

test('the tmp-dir helper creates data/tmp through the injected fs implementation', () => {
  const guard = createPathGuard(workspace().dataDir);
  saveJson(guard, path.join(workspace().dataDir, 'warm.json'), { warm: 1 });
  const tmp = workspace().tmpDir;
  const calls: string[] = [];
  const spy = new Proxy(fs, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        calls.push(`${String(prop)}:${String(args[0])}`);
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  }) as typeof fs;

  fs.rmSync(tmp, { recursive: true, force: true });
  const json = path.join(workspace().dataDir, 'spy.json');
  saveJson(guard, json, { spy: true }, spy);
  const dirAt = calls.findIndex((c) => c === `mkdirSync:${tmp}`);
  const openAt = calls.findIndex((c) => c.startsWith('openSync:') && c.includes(tmp + path.sep + '.'));
  assert.ok(dirAt >= 0, 'writeContainer must mkdir data/tmp through the injected fs');
  assert.ok(openAt > dirAt, 'the tmp dir must be created before the scratch container is opened');

  fs.rmSync(tmp, { recursive: true, force: true });
  const text = path.join(workspace().dataDir, 'spy.md');
  const before = calls.length;
  writeText(guard, text, 'spy\n', spy);
  const textCalls = calls.slice(before);
  const textDirAt = textCalls.findIndex((c) => c === `mkdirSync:${tmp}`);
  const textOpenAt = textCalls.findIndex((c) => c.startsWith('openSync:') && c.includes(tmp + path.sep + '.'));
  assert.ok(textDirAt >= 0, 'writeText must mkdir data/tmp through the injected fs');
  assert.ok(textOpenAt > textDirAt, 'the tmp dir must be created before the scratch window is opened');
});

test('decryptFile recreates data/tmp after a burn in the same process', () => {
  const guard = createPathGuard(workspace().dataDir);
  const src = path.join(workspace().dataDir, 'shot.bin');
  const enc = path.join(workspace().dataDir, 'shot.bin.enc');
  const bytes = Buffer.from([7, 8, 9, 250]);
  fs.writeFileSync(src, bytes);
  encryptFile(guard, src, enc); // warm the key, like a running process
  executeBurn(guard, workspace(), { all: true });
  assert.equal(fs.existsSync(workspace().tmpDir), false, 'burn must remove data/tmp');

  const out = path.join(workspace().dataDir, 'shot.out');
  decryptFile(guard, enc, out); // plaintext window under data/tmp, then rename
  assert.deepEqual(fs.readFileSync(out), bytes);
});

test('a legacy (KHBV1) container still decrypts after a burn in the same process', () => {
  const guard = createPathGuard(workspace().dataDir);
  saveJson(guard, path.join(workspace().dataDir, 'warm.json'), { warm: 1 }); // cache the key
  const legacy = path.join(workspace().dataDir, 'old.json');
  writeLegacyContainer(legacy, '{"legacy":true}');
  executeBurn(guard, workspace(), { all: true });
  assert.equal(fs.existsSync(workspace().tmpDir), false, 'burn must remove data/tmp');

  // readContainer's v1 branch decodes through a data/tmp plaintext window.
  assert.deepEqual(loadJson(guard, legacy), { legacy: true });
});
