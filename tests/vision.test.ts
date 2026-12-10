// Vision bridge tests (2026-09-18 spec ①②): ModLens resolution, summary
// extraction, spawn orchestration with "use then burn" discipline, and the
// spec-② privacy rule (failure -> no summary -> caller withholds titles).

import { sandboxDir } from './_sandbox.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initWorkspace, resetWorkspaceForTest, workspace } from '../src/core/paths.js';
import { createPathGuard } from '../src/core/path-guard.js';
import { encryptFile, resetVaultKeyCacheForTest, saveJson } from '../src/vault/vault.js';
import { screenJpgPath, screenJsonPath, screenStampPath } from '../src/screen/screenpulse.js';
import { describeScreenShot, extractSummary, resolveModlensMain } from '../src/screen/vision.js';

let sandbox = '';
let guard: ReturnType<typeof createPathGuard>;

beforeEach(() => {
  sandbox = sandboxDir('hb-vision-');
  process.env.HEARTBEAT_DATA_DIR = path.join(sandbox, 'data');
  resetWorkspaceForTest();
  initWorkspace();
  resetVaultKeyCacheForTest();
  guard = createPathGuard(workspace().dataDir);
});

after(() => {
  resetWorkspaceForTest();
  fs.rmSync(sandbox, { recursive: true, force: true });
  delete process.env.HEARTBEAT_DATA_DIR;
  resetVaultKeyCacheForTest();
});

const STAMP_AT = '2026-10-17T05:41:00.000Z';

/**
 * HB-15: vision only accepts a shot that carries this beat's stamp, so a test
 * must lay down the same triple the collector commits - encrypted jpg +
 * screen.json + screen.capture naming one captured_at - not just a jpg.
 */
function writeCurrentShot(plain = 'fakejpeg'): void {
  const paths = workspace();
  const tmpShot = path.join(paths.tmpDir, 'plain.jpg');
  fs.writeFileSync(tmpShot, plain);
  encryptFile(guard, tmpShot, screenJpgPath(paths));
  fs.rmSync(tmpShot, { force: true });
  saveJson(guard, screenJsonPath(paths), {
    title: '',
    process: '',
    pid: 0,
    rect: null,
    screen: null,
    focus: { title: '', process: '', pid: 0 },
    windows: [],
    captured_at: STAMP_AT,
  });
  fs.writeFileSync(screenStampPath(paths), STAMP_AT, 'utf8');
}

test('extractSummary: handles the known envelopes and rejects empty output', () => {
  assert.equal(extractSummary(JSON.stringify({ result: { summary: '正在爬塔(杀戮尖塔2)' } })), '正在爬塔(杀戮尖塔2)');
  assert.equal(extractSummary(JSON.stringify({ summary: '在写文档' })), '在写文档');
  assert.equal(extractSummary(JSON.stringify({ result: { ocr: { full_text: '任务管理器' } } })), '任务管理器');
  assert.equal(extractSummary(JSON.stringify({})), null);
  assert.equal(extractSummary('{"broken'), null);
  assert.equal(extractSummary('一段纯文本输出也可以'), '一段纯文本输出也可以');
  assert.equal(extractSummary(''), null);
  // long summaries are capped
  assert.equal(extractSummary(JSON.stringify({ summary: 'x'.repeat(500) }))!.length, 300);
});

test('resolveModlensMain: null when the package is absent, real file when present', () => {
  const absent = resolveModlensMain(import.meta.url);
  // workspace checkout may or may not sit under a tree with modlens; both are
  // legal, but when it resolves the file MUST exist
  if (absent !== null) assert.ok(fs.existsSync(absent));
  const fake = resolveModlensMain('file://' + path.join(sandbox, 'nope', 'x.js'));
  assert.equal(fake, null);
});

test('describeScreenShot: happy path — CLI called on the decrypted shot, temp files burned', async () => {
  writeCurrentShot();
  const seen: { img?: string; out?: string } = {};
  const spawnCli = async (_cmd: string, args: string[]) => {
    seen.img = args[2];
    seen.out = args[4];
    assert.equal(args[1], '-i');
    assert.equal(args[3], '-o');
    assert.equal(args[5], '-p');
    assert.equal(args[6], 'openai', 'provider pinned away from the Antigravity default');
    fs.writeFileSync(seen.out!, JSON.stringify({ result: { summary: '在开船(wws)' } }));
    return { code: 0 };
  };
  const mainPath = path.join(workspace().tmpDir, 'fake-modlens-main.js');
  fs.writeFileSync(mainPath, '// stub');
  const v = await describeScreenShot(guard, workspace(), { moduleUrl: import.meta.url, mainPath, spawnCli });
  assert.equal(v.ok, true);
  assert.equal(v.summary, '在开船(wws)');
  assert.ok(fs.existsSync(seen.img!) === false, 'unlocked shot burned');
  assert.ok(fs.existsSync(seen.out!) === false, 'vision output burned');
  // the encrypted original survives for the next consumer
  assert.ok(fs.existsSync(screenJpgPath(workspace())));
});

test('describeScreenShot: CLI failure and no-shot both yield ok:false (no summary)', async () => {
  // the exit-3 branch needs a shot to exist, else no-shot fires first
  writeCurrentShot();
  const fail = await describeScreenShot(guard, workspace(), {
    moduleUrl: import.meta.url,
    mainPath: path.join(workspace().tmpDir, 'stub.js'),
    spawnCli: async () => ({ code: 3 }),
  });
  assert.equal(fail.ok, false);
  assert.equal(fail.summary, null);
  assert.match(fail.error!, /exit 3/);
  // remove the encrypted shot so this branch really is the no-shot path
  fs.rmSync(screenJpgPath(workspace()), { force: true });
  const none = await describeScreenShot(guard, workspace(), {
    moduleUrl: import.meta.url,
    mainPath: path.join(workspace().tmpDir, 'stub.js'),
    spawnCli: async () => ({ code: 0 }),
  });
  assert.equal(none.ok, false);
  assert.match(none.error!, /no screenshot/);
});

test('describeScreenShot: spawn rejection (timeout) is caught, not thrown', async () => {
  writeCurrentShot();
  const v = await describeScreenShot(guard, workspace(), {
    moduleUrl: import.meta.url,
    mainPath: path.join(workspace().tmpDir, 'stub.js'),
    spawnCli: async () => { throw new Error('modlens timeout (115000ms)'); },
  });
  assert.equal(v.ok, false);
  assert.match(v.error!, /timeout/);
});

test('v2.5 F1 sibling: a missing data/tmp is re-created before modlens writes -o', async () => {
  const paths = workspace();
  writeCurrentShot();
  const mainPath = path.join(paths.tmpDir, 'fake-modlens-main.js');
  fs.writeFileSync(mainPath, '// stub');
  // The burn removes data/tmp while the process keeps beating; the encrypted
  // shot survives, so this is the exact window the next vision attempt hits.
  fs.rmSync(paths.tmpDir, { recursive: true, force: true });
  assert.equal(fs.existsSync(paths.tmpDir), false, 'data/tmp is gone');
  let outPath = '';
  const v = await describeScreenShot(guard, paths, {
    moduleUrl: import.meta.url,
    mainPath,
    spawnCli: async (_cmd: string, args: string[]) => {
      outPath = args[args.indexOf('-o') + 1]!;
      fs.writeFileSync(outPath, JSON.stringify({ result: { summary: '在写代码(vscode)' } }));
      return { code: 0 };
    },
  });
  assert.equal(v.ok, true);
  assert.equal(v.summary, '在写代码(vscode)');
  assert.equal(fs.existsSync(outPath), false, 'the vision output is burned after use');
});

/** Strip line/block comments so a "is the call wired?" source probe only sees
 *  real code — `// ensureTmpDir();` must never satisfy it. */
function stripTsComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\w])\/\/[^\n]*/g, '$1');
}

/** Index of the first UNCOMMENTED `ensureTmpDir()` statement, or -1. */
function liveEnsureTmpDirIndex(body: string): number {
  return stripTsComments(body).search(/^\s*ensureTmpDir\(\);/m);
}

test('v2.5 F1 sibling: describeScreenShot wires ensureTmpDir before its first data/tmp use', () => {
  // The behavioural case above cannot prove this on its own: unlockShot() goes
  // through vault.decryptFile(), which mkdirs the target's parent, so the dir
  // would come back even without the entry's own call. The wiring (the call
  // that survives a vault-free write window, e.g. the CLI's -o) is asserted
  // at the source level instead.
  //
  // Review r1 (M5): a bare indexOf matched the *text*, so commenting the call
  // out (`// ensureTmpDir();`) kept this green — a judgement that survives a
  // disabled implementation is not a judgement. Comments are stripped before
  // matching now, and the self-check below proves a commented-out line is
  // rejected by this very matcher.
  const src = fs.readFileSync(new URL('../src/screen/vision.ts', import.meta.url), 'utf8');
  const start = src.indexOf('export async function describeScreenShot(');
  assert.ok(start >= 0, 'describeScreenShot exists in vision.ts');
  const body = src.slice(start);
  const call = liveEnsureTmpDirIndex(body);
  assert.ok(call >= 0, 'describeScreenShot calls ensureTmpDir for real (an uncommented statement, not just text in a comment)');
  // the first *write* target (the modlensFailure closure only reads tmpDir)
  const write = stripTsComments(body).indexOf('path.join(paths.tmpDir');
  assert.ok(write >= 0, 'describeScreenShot still joins a path under data/tmp');
  assert.ok(call < write, `ensureTmpDir must precede the first path.join(paths.tmpDir (call@${call}, write@${write})`);

  // Self-check (the M5 mutation, in-test): comment the real call out and the
  // same matcher must go red; a bare text search would have stayed green.
  const demoted = body.replace(/^(\s*)ensureTmpDir\(\);$/m, '$1// ensureTmpDir();');
  assert.notEqual(demoted, body, 'the call line was found, so the demotion is a real mutation');
  assert.ok(demoted.includes('ensureTmpDir()'), 'the demoted text still contains the literal call (this is what fooled the old check)');
  assert.equal(liveEnsureTmpDirIndex(demoted), -1, 'a commented-out ensureTmpDir() must NOT satisfy the wiring check');
});

test('provider pin: data/settings/vision.json overrides the default provider', async () => {
  writeCurrentShot();
  fs.writeFileSync(path.join(workspace().settingsDir, 'vision.json'), JSON.stringify({ provider: 'gemini-api' }));
  let pinned = '';
  const spawnCli = async (_cmd: string, args: string[]) => {
    pinned = args[args.indexOf('-p') + 1]!;
    const out = args[args.indexOf('-o') + 1]!;
    fs.writeFileSync(out, JSON.stringify({ result: { summary: 'ok' } }));
    return { code: 0 };
  };
  const v = await describeScreenShot(guard, workspace(), { moduleUrl: import.meta.url, mainPath: path.join(workspace().tmpDir, 'stub.js'), spawnCli });
  assert.equal(v.ok, true);
  assert.equal(pinned, 'gemini-api');
});

// ── v2.5 error boundary (gpt-6.2-sol): a failing mkdir must not escape ───
// describeScreenShot promises "never throws" (its catch converts failures to
// ok:false and scrubs paths). ensureTmpDir() used to sit BEFORE that try; this
// stub fails exactly the entry's own mkdir (the first call) and lets the later
// decrypt-time mkdir through, so the contract is checked end to end: no
// rejection, ok:false, and the tmp path still scrubbed out of the error.

test('v2.5 error boundary: describeScreenShot yields a scrubbed ok:false when data/tmp cannot be created', async (t) => {
  const paths = workspace();
  writeCurrentShot();
  const mainPath = path.join(paths.tmpDir, 'fake-modlens-main.js');
  fs.writeFileSync(mainPath, '// stub');
  const realMkdir = fs.mkdirSync;
  let mkdirCalls = 0;
  const mkdir = t.mock.method(fs, 'mkdirSync', (...args: any[]) => {
    mkdirCalls += 1;
    if (mkdirCalls === 1) {
      throw Object.assign(new Error(`EPERM: operation not permitted, mkdir '${paths.tmpDir}'`), { code: 'EPERM' });
    }
    return (realMkdir as (...a: any[]) => unknown)(...args);
  });
  try {
    const v = await describeScreenShot(guard, paths, {
      moduleUrl: import.meta.url,
      mainPath,
      spawnCli: async () => {
        const shot = path.join(paths.tmpDir, 'screen.view.unreachable.jpg');
        throw new Error(`modlens could not read ${shot}`);
      },
    });
    assert.equal(mkdirCalls >= 1, true, 'the entry really attempted the mkdir');
    assert.equal(v.ok, false, 'the failure is returned, not thrown');
    assert.ok(v.error && v.error.length > 0, 'the failure carries an error text');
    assert.equal(v.error!.includes(paths.tmpDir), false, 'the raw data/tmp path is scrubbed');
    assert.ok(v.error!.includes('<data-tmp>'), 'the scrub placeholder proves the path was replaced, not merely absent');
  } finally {
    mkdir.mock.restore();
  }
});
