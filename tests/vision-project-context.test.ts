// Batch 7 (v2.5): the ACTIVE-PROJECT weak-context line reaches BOTH vision
// engines — appended AFTER each engine's existing prompt — and only when the
// formatter produced one. No active project (or unreadable state) must leave
// the old prompt byte-for-byte unchanged; the line never reaches the audit.
//
// Real wiring: the router derives the line once from the profile's projects
// partition via buildProjectContext (batch-7 s1). Tests that pin the exact
// prompt seed a real profile + projects-state; the CLI stub runs the real
// extractSummary, so the only fakes are the spawn and the host turn.

import { cleanupSandboxes, sandboxDir } from './_sandbox.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initWorkspace, resetWorkspaceForTest, workspace } from '../src/core/paths.js';
import { createPathGuard } from '../src/core/path-guard.js';
import { encryptFile, resetVaultKeyCacheForTest, saveJson } from '../src/vault/vault.js';
import { screenJpgPath, screenJsonPath, screenStampPath } from '../src/screen/screenpulse.js';
import { NATIVE_VISION_PROMPT, describeScreenVision, type NativeVisionTurn } from '../src/screen/vision.js';
import { PROJECT_CONTEXT_INSTRUCTION, buildProjectContext } from '../src/screen/project-context.js';
import { profileFilePath } from '../src/profile/store.js';
import { saveProjectsState, type ProjectsState } from '../src/profile/projects.js';
import type { ProfileDoc, ProfileEntry } from '../src/profile/types.js';
import { readAuditLines } from '../src/core/audit-log.js';

let sandbox = '';
let guard: ReturnType<typeof createPathGuard>;
const createdSandboxes: string[] = [];

beforeEach(() => {
  sandbox = sandboxDir('hb-vision-project-ctx-');
  createdSandboxes.push(sandbox);
  process.env.HEARTBEAT_DATA_DIR = path.join(sandbox, 'data');
  resetWorkspaceForTest();
  initWorkspace();
  resetVaultKeyCacheForTest();
  guard = createPathGuard(workspace().dataDir);
});

after(() => {
  resetWorkspaceForTest();
  cleanupSandboxes();
  const leaked = createdSandboxes.filter((dir) => fs.existsSync(dir));
  assert.equal(leaked.length, 0, 'after must remove every sandbox it created, still there: ' + leaked.join(', '));
  delete process.env.HEARTBEAT_DATA_DIR;
  resetVaultKeyCacheForTest();
});

const STAMP_AT = '2026-12-07T10:00:00.000Z';
const PROJECT_NAME = '弱上下文接线专用项目';
const PROJECT_CONTENT = PROJECT_NAME + '。';
const OPTS_PROMPT = 'CUSTOM-B7-PROMPT';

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

interface TurnCall { prompt: string; readable: boolean }

function fakeTurn(impl: () => Promise<string>): { turn: NativeVisionTurn; calls: TurnCall[] } {
  const calls: TurnCall[] = [];
  const turn: NativeVisionTurn = async (shotPath, prompt) => {
    calls.push({ prompt, readable: fs.existsSync(shotPath) });
    return impl();
  };
  return { turn, calls };
}

function fakeCli(summary = '(modlens) 在看画面'): {
  mainPath: string;
  spawnCli: (cmd: string, args: string[]) => Promise<{ code: number | null; stderr?: string }>;
  calls: string[][];
} {
  const mainPath = path.join(workspace().tmpDir, 'fake-modlens-main.js');
  fs.writeFileSync(mainPath, '// stub');
  const calls: string[][] = [];
  const spawnCli = async (_cmd: string, args: string[]) => {
    calls.push(args);
    const out = args[args.indexOf('-o') + 1]!;
    fs.writeFileSync(out, JSON.stringify({ result: { summary } }));
    return { code: 0 };
  };
  return { mainPath, spawnCli, calls };
}

function cliPrompt(calls: string[][]): string | null {
  assert.equal(calls.length, 1, 'the CLI must run exactly once');
  const args = calls[0]!;
  const i = args.indexOf('--prompt');
  return i === -1 ? null : args[i + 1]!;
}

function entry(over: Partial<ProfileEntry> = {}): ProfileEntry {
  const at = new Date(Date.now() - 60 * 60_000).toISOString();
  return {
    id: 'p1',
    partition: 'projects',
    topic: '心跳插件',
    subTopic: 'v2.5',
    content: PROJECT_CONTENT,
    confidence: 0.7,
    temporal: 'stable',
    validFrom: at,
    validTo: null,
    supersededBy: null,
    evidence: [{ kind: 'chat', at, ref: 'chat#1' }],
    createdAt: at,
    updatedAt: at,
    updateCount: 1,
    ...over,
  };
}

/** Seed a real profile + projects-state with ONE active project. */
function seedProject(over: { entry?: Partial<ProfileEntry>; closed?: boolean } = {}): void {
  const paths = workspace();
  const doc: ProfileDoc = {
    version: 1,
    partitions: {
      interest: { entries: [] },
      projects: { entries: [entry(over.entry)] },
      comm: { entries: [] },
      psy: { entries: [] },
    },
  };
  saveJson(guard, profileFilePath(paths.dataDir), doc);
  const at = new Date(Date.now() - 60 * 60_000).toISOString();
  const state: ProjectsState = {
    version: 1,
    seq: 1,
    projects: [{
      id: 'p1',
      lastBySource: { chat: at },
      lastWanderedAt: null,
      closedAt: over.closed ? at : null,
      closedBy: over.closed ? 'panel' : null,
      searches: [],
    }],
  };
  saveProjectsState(guard, paths.dataDir, state);
}

/** The exact line the router must derive from what was seeded. */
function expectedContext(): string {
  const ctx = buildProjectContext(guard, workspace(), Date.now());
  assert.ok(ctx, 'a seeded active project must produce a context line');
  assert.ok(ctx.includes(PROJECT_NAME), 'the line must carry the project label');
  return ctx;
}

/** Every PLAINTEXT byte this run left under data/ (the encrypted stores are
 *  containers, so a plain readText cannot see their payload — exactly what a
 *  log/audit reader sees). Used to prove the context line is never persisted. */
function plaintextOfDataDir(): string {
  const root = workspace().dataDir;
  const out: string[] = [];
  const walk = (dir: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      if (fs.statSync(p).isDirectory()) walk(p);
      else out.push(fs.readFileSync(p, 'latin1'));
    }
  };
  walk(root);
  return out.join('\n');
}

// ── native engine ────────────────────────────────────────────────────────

test('native: no active project — the built-in prompt is byte-for-byte unchanged', async () => {
  writeCurrentShot();
  const native = fakeTurn(async () => '在写测试');
  const vision = await describeScreenVision(guard, workspace(), {
    moduleUrl: import.meta.url,
    engine: 'native',
    turn: native.turn,
  });
  assert.equal(vision.ok, true);
  assert.equal(native.calls.length, 1, 'still exactly one native turn');
  assert.equal(native.calls[0]!.prompt, NATIVE_VISION_PROMPT);
});

test('native: an active project appends ONE line after the base prompt (turn runs once)', async () => {
  writeCurrentShot();
  seedProject();
  const expected = expectedContext();
  const native = fakeTurn(async () => '在接识图上下文');
  const vision = await describeScreenVision(guard, workspace(), {
    moduleUrl: import.meta.url,
    engine: 'native',
    turn: native.turn,
  });
  assert.equal(vision.ok, true);
  assert.equal(vision.engine, 'native');
  assert.equal(native.calls.length, 1, 'the context line must not add a model turn');
  assert.equal(native.calls[0]!.prompt, NATIVE_VISION_PROMPT + '\n' + expected);
});

test('native: a custom prompt still wins, and the context line follows it', async () => {
  writeCurrentShot();
  seedProject();
  const expected = expectedContext();
  const native = fakeTurn(async () => '在看图');
  await describeScreenVision(guard, workspace(), {
    moduleUrl: import.meta.url,
    engine: 'native',
    turn: native.turn,
    prompt: OPTS_PROMPT,
  });
  assert.equal(native.calls[0]!.prompt, OPTS_PROMPT + '\n' + expected);
});

test('native: a custom prompt with no project stays exactly the old prompt', async () => {
  writeCurrentShot();
  const native = fakeTurn(async () => '在看图');
  await describeScreenVision(guard, workspace(), {
    moduleUrl: import.meta.url,
    engine: 'native',
    turn: native.turn,
    prompt: OPTS_PROMPT,
  });
  assert.equal(native.calls[0]!.prompt, OPTS_PROMPT);
});

// ── ModLens engine ───────────────────────────────────────────────────────

test('modlens: no active project and no custom prompt — args carry no --prompt at all', async () => {
  writeCurrentShot();
  const cli = fakeCli();
  const vision = await describeScreenVision(guard, workspace(), {
    moduleUrl: import.meta.url,
    engine: 'modlens',
    mainPath: cli.mainPath,
    spawnCli: cli.spawnCli,
  });
  assert.equal(vision.ok, true);
  assert.equal(vision.engine, 'modlens');
  assert.equal(cliPrompt(cli.calls), null, 'old behaviour: no --prompt without a prompt');
});

test('modlens: a settings prompt alone reaches --prompt verbatim (no context appended)', async () => {
  writeCurrentShot();
  fs.writeFileSync(path.join(workspace().settingsDir, 'vision.json'), JSON.stringify({ prompt: 'SETTINGS-ONLY' }));
  const cli = fakeCli();
  await describeScreenVision(guard, workspace(), {
    moduleUrl: import.meta.url,
    engine: 'modlens',
    mainPath: cli.mainPath,
    spawnCli: cli.spawnCli,
  });
  assert.equal(cliPrompt(cli.calls), 'SETTINGS-ONLY');
});

test('modlens: an active project passes the line as the extra focus (no custom prompt)', async () => {
  writeCurrentShot();
  seedProject();
  const expected = expectedContext();
  const cli = fakeCli();
  const vision = await describeScreenVision(guard, workspace(), {
    moduleUrl: import.meta.url,
    engine: 'modlens',
    mainPath: cli.mainPath,
    spawnCli: cli.spawnCli,
  });
  assert.equal(vision.ok, true);
  assert.equal(cliPrompt(cli.calls), expected);
});

test('modlens: a custom prompt comes first, then the context line', async () => {
  writeCurrentShot();
  seedProject();
  const expected = expectedContext();
  const cli = fakeCli();
  await describeScreenVision(guard, workspace(), {
    moduleUrl: import.meta.url,
    engine: 'modlens',
    mainPath: cli.mainPath,
    spawnCli: cli.spawnCli,
    prompt: OPTS_PROMPT,
  });
  assert.equal(cliPrompt(cli.calls), OPTS_PROMPT + '\n' + expected);
});

// ── auto fallback ────────────────────────────────────────────────────────

test('auto: the same context line reaches the ModLens fallback after a native miss', async () => {
  writeCurrentShot();
  seedProject();
  const expected = expectedContext();
  const native = fakeTurn(async () => ''); // empty answer = native miss → fallback
  const cli = fakeCli();
  const vision = await describeScreenVision(guard, workspace(), {
    moduleUrl: import.meta.url,
    engine: 'auto',
    turn: native.turn,
    mainPath: cli.mainPath,
    spawnCli: cli.spawnCli,
  });
  assert.equal(vision.ok, true);
  assert.equal(vision.engine, 'modlens');
  assert.equal(native.calls.length, 1);
  assert.equal(native.calls[0]!.prompt, NATIVE_VISION_PROMPT + '\n' + expected);
  assert.equal(cliPrompt(cli.calls), expected);
});

// ── derived exactly once ─────────────────────────────────────────────────

test('the line is derived ONCE per call, even when auto runs both engines', async () => {
  writeCurrentShot();
  seedProject();
  // Count how many times the state file is read: the formatter reads it once,
  // and a second engine must reuse that derivation instead of reading again
  // (and, more importantly, must not re-derive a DIFFERENT line mid-beat).
  const realRead = fs.readFileSync;
  let stateReads = 0;
  (fs as unknown as { readFileSync: typeof fs.readFileSync }).readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
    const target = typeof args[0] === 'string' ? args[0] : String(args[0]);
    if (target.endsWith('projects-state.json')) stateReads += 1;
    return (realRead as (...a: Parameters<typeof fs.readFileSync>) => unknown)(...args);
  }) as typeof fs.readFileSync;
  try {
    const native = fakeTurn(async () => ''); // native miss → ModLens fallback
    const cli = fakeCli();
    const vision = await describeScreenVision(guard, workspace(), {
      moduleUrl: import.meta.url,
      engine: 'auto',
      turn: native.turn,
      mainPath: cli.mainPath,
      spawnCli: cli.spawnCli,
    });
    assert.equal(vision.ok, true);
    assert.equal(vision.engine, 'modlens');
  } finally {
    (fs as unknown as { readFileSync: typeof fs.readFileSync }).readFileSync = realRead;
  }
  assert.equal(stateReads, 1, 'one call = one derivation, both engines share it');
});

// ── fail-open ────────────────────────────────────────────────────────────

test('fail-open: unreadable project state leaves both engines exactly as before', async () => {
  writeCurrentShot();
  seedProject();
  // A plaintext-corrupt state file is the documented "file exists, unreadable"
  // case: loadProjectsState reports ok:false and the formatter returns null.
  fs.writeFileSync(path.join(workspace().dataDir, 'projects-state.json'), 'not-json{');
  const native = fakeTurn(async () => '照实说画面');
  const vision = await describeScreenVision(guard, workspace(), {
    moduleUrl: import.meta.url,
    engine: 'native',
    turn: native.turn,
  });
  assert.equal(vision.ok, true);
  assert.equal(native.calls[0]!.prompt, NATIVE_VISION_PROMPT);
  const cli = fakeCli();
  await describeScreenVision(guard, workspace(), {
    moduleUrl: import.meta.url,
    engine: 'modlens',
    mainPath: cli.mainPath,
    spawnCli: cli.spawnCli,
  });
  assert.equal(cliPrompt(cli.calls), null);
});

test('fail-open: an unreadable profile (garbage bytes) also yields no line', async () => {
  writeCurrentShot();
  seedProject();
  // Overwrite the encrypted profile with junk: loadProfile cannot read it, so
  // there are no entries and the formatter must return null, not throw.
  fs.writeFileSync(profileFilePath(workspace().dataDir), 'garbage-not-a-container');
  const native = fakeTurn(async () => '照实说画面');
  const vision = await describeScreenVision(guard, workspace(), {
    moduleUrl: import.meta.url,
    engine: 'native',
    turn: native.turn,
  });
  assert.equal(vision.ok, true);
  assert.equal(native.calls[0]!.prompt, NATIVE_VISION_PROMPT);
});

// ── injection seam ───────────────────────────────────────────────────────

test('opts.projectContext: injected line is used as-is; explicit null means no line', async () => {
  writeCurrentShot();
  seedProject(); // a real project exists, so "null" must still suppress it
  const native = fakeTurn(async () => '在看图');
  const injected = 'INJECTED-CTX';
  await describeScreenVision(guard, workspace(), {
    moduleUrl: import.meta.url,
    engine: 'native',
    turn: native.turn,
    projectContext: injected,
  });
  assert.equal(native.calls[0]!.prompt, NATIVE_VISION_PROMPT + '\n' + injected);
  const cli = fakeCli();
  await describeScreenVision(guard, workspace(), {
    moduleUrl: import.meta.url,
    engine: 'modlens',
    mainPath: cli.mainPath,
    spawnCli: cli.spawnCli,
    projectContext: null,
  });
  assert.equal(cliPrompt(cli.calls), null);
});

// ── audit ────────────────────────────────────────────────────────────────

test('audit: neither the project name nor the context line is persisted anywhere', async () => {
  writeCurrentShot();
  seedProject();
  const expected = expectedContext();
  const native = fakeTurn(async () => '在接识图上下文');
  const vision = await describeScreenVision(guard, workspace(), {
    moduleUrl: import.meta.url,
    engine: 'native',
    turn: native.turn,
  });
  assert.equal(vision.ok, true);
  assert.ok(native.calls[0]!.prompt.includes(PROJECT_NAME), 'the test is meaningful only if the line really reached the prompt');
  // The engine answer is what the caller audits; the context must not leak
  // into it either.
  assert.ok(!vision.summary!.includes(PROJECT_NAME), 'the model answer is audited verbatim — no project name may ride in it');
  const cli = fakeCli();
  await describeScreenVision(guard, workspace(), {
    moduleUrl: import.meta.url,
    engine: 'modlens',
    mainPath: cli.mainPath,
    spawnCli: cli.spawnCli,
  });
  // The line only ever rides the prompt: no plaintext copy may land on disk
  // (heartbeat.jsonl, screen.json, the tmp dir — the encrypted stores stay
  // unreadable to a log reader, which is the point).
  const plain = plaintextOfDataDir();
  assert.ok(!plain.includes(PROJECT_NAME), 'the project name must never be written in plaintext');
  assert.ok(!plain.includes(PROJECT_CONTEXT_INSTRUCTION), 'the context line must never be written in plaintext');
  assert.ok(!plain.includes(expected), 'the derived line must never be written in plaintext');
  // sanity: the audit helper still reads a well-formed (empty) log.
  assert.deepEqual(readAuditLines(path.join(workspace().logsDir, 'heartbeat.jsonl')), []);
});
