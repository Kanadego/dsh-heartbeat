// v2.5 批次4 ⑥：journal / profile.json / projects-state.json 的锁与 fsync。
//
// 三份文件是一套状态：journal 是唯一权威，另外两份是它的投影。写它们的路径
// 以前是裸的 append / read-modify-write——崩溃会丢掉页缓存里的最后一行，两个
// 进程并发则互相覆盖。本文件钉住修好后的契约：
//
//   1. 一次 journal 追加 = open('a') → write → fsync → close，且失败必抛；
//   2. 整段提交（journal → 两个投影）在同一把锁内；
//   3. 锁被占时：journal 路径抛 FileLockTimeoutError（权威写失败），
//      纯投影路径降级跳过并审计 profile_write_locked_out；
//   4. 并发是真子进程证出来的，不是同一进程里的假并发。

import { sandboxDir } from './_sandbox.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { initWorkspace, resetWorkspaceForTest } from '../src/core/paths.js';
import { createPathGuard } from '../src/core/path-guard.js';
import { readAuditLines } from '../src/core/audit-log.js';
import { FileLockTimeoutError } from '../src/core/file-lock.js';
import {
  appendJournalLine,
  journalFilePath,
  profileFilePath,
  loadProfile,
  persistWithJournal,
  rebuildProfile,
  replayJournal,
  restoreAt,
  syncProjectsState,
  verifyProfile,
  wipeProfile,
} from '../src/profile/store.js';
import { emptyProjectsState, loadProjectsState, saveProjectsState } from '../src/profile/projects.js';
import { snapshotProfile } from '../src/profile/snapshot.js';
import { resetVaultKeyCacheForTest, saveJson, writeText } from '../src/vault/vault.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let sandbox = '';
let dataDir = '';
let guard: ReturnType<typeof createPathGuard>;

beforeEach(() => {
  sandbox = sandboxDir('hb-plock-');
  process.env.HEARTBEAT_DATA_DIR = path.join(sandbox, 'data');
  resetWorkspaceForTest();
  // 主密钥是进程级缓存：不在这里清，进程就会拿上个沙箱的钥匙去写本沙箱的
  // profile.json，而磁盘上的 vault.key 是另一个钥匙 → 子进程解密直接炸
  // （Unsupported state or unable to authenticate data）。
  resetVaultKeyCacheForTest();
  const paths = initWorkspace();
  dataDir = paths.dataDir;
  guard = createPathGuard(dataDir);
});

after(() => {
  if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true });
  delete process.env.HEARTBEAT_DATA_DIR;
  resetWorkspaceForTest();
});

/** 本进程内占住锁：holderAlive 对自家 pid 恒判存活，所以这正是「别的写入者
 *  正在持锁」的等价现场，且不会在 15s 后被当成僵尸锁回收。 */
function holdLock(target: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target + '.lock', String(process.pid) + ' ' + new Date().toISOString() + '\n');
}

/** 捕获 FileLockTimeoutError，供 lockWaitMs 透传断言使用（R6）。 */
function lockTimeoutOf(fn: () => unknown): FileLockTimeoutError {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof FileLockTimeoutError, '必须抛 FileLockTimeoutError，实际：' + String(e));
    return e;
  }
  assert.fail('必须抛 FileLockTimeoutError，实际没有抛');
}

function auditEvents(): string[] {
  const file = path.join(dataDir, 'logs', 'heartbeat.jsonl');
  return readAuditLines(file).map((e) => String((e as { event?: unknown }).event ?? ''));
}

const sleeper = new Int32Array(new SharedArrayBuffer(4));

/** 阻塞轮询（与生产代码的 sleepSync 同一做法，测试里不引入定时器复杂度）。 */
function waitUntil(check: () => boolean, timeoutMs = 20_000): void {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    Atomics.wait(sleeper, 0, 0, 10);
  }
  throw new Error('waitUntil timed out');
}

/** 子进程公共尾巴：先报 ready，再自旋等 go，保证所有子进程几乎同时进临界区。 */
function childBarrier(): string {
  return [
    "fs.writeFileSync(readyPath, '1');",
    'while (!fs.existsSync(goPath)) Atomics.wait(sleeper, 0, 0, 5);',
  ].join('\n');
}

/** 把子进程脚本落到沙箱（不写主仓），返回脚本路径。 */
function writeChild(name: string, body: string): string {
  const file = path.join(sandbox, name);
  fs.writeFileSync(file, body, 'utf8');
  return file;
}

interface ChildRun {
  code: number | null;
  out: string;
  err: string;
}

function runChildren(scripts: { file: string; args: string[] }[]): Promise<ChildRun[]> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // 父进程是 node --test 的 worker，这两个变量带进子进程会让它以为自己也是
  // 测试 worker（甚至直接 0 退出）。
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_TEST_WORKER_ID;
  return Promise.all(
    scripts.map(
      (s) =>
        new Promise<ChildRun>((resolve) => {
          const child = spawn(process.execPath, ['--import', 'tsx', s.file, ...s.args], {
            cwd: ROOT,
            env,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let out = '';
          let err = '';
          child.stdout.on('data', (d) => { out += String(d); });
          child.stderr.on('data', (d) => { err += String(d); });
          child.on('close', (code) => resolve({ code, out, err }));
        }),
    ),
  );
}

// ── 1. 调用序：open('a') → write → fsync → close ─────────────────────────
test('appendJournalLine: open(a) → write → fsync → close，顺序钉死', () => {
  const calls: string[] = [];
  const spy = {
    openSync: (_file: string, flags: string) => { calls.push('open(' + flags + ')'); return 42; },
    writeSync: (_fd: number, chunk: string) => { calls.push('write:' + chunk); return String(chunk).length; },
    fsyncSync: (_fd: number) => { calls.push('fsync'); },
    closeSync: (_fd: number) => { calls.push('close'); },
  } as unknown as typeof fs;

  appendJournalLine(guard, journalFilePath(dataDir), '{"a":1}', spy);

  // 删掉 fsyncSync 那一行 → 这里立刻变红：没有 fsync 的追加只是页缓存里的字。
  assert.deepEqual(calls, ['open(a)', 'write:{"a":1}\n', 'fsync', 'close']);
});

// ── 2. 写失败不吞：close 尽力，错误上抛 ──────────────────────────────────
test('appendJournalLine: write 抛错 → 跳过 fsync、尽力 close、错误原样上抛', () => {
  const calls: string[] = [];
  const spy = {
    openSync: () => 7,
    writeSync: () => { calls.push('write'); throw new Error('disk on fire'); },
    fsyncSync: () => { calls.push('fsync'); },
    closeSync: () => { calls.push('close'); },
  } as unknown as typeof fs;

  assert.throws(() => appendJournalLine(guard, journalFilePath(dataDir), '{"a":1}', spy), /disk on fire/);
  // fsync 不能在失败的写之后还跑；句柄必须被关掉，不能被异常路径漏出去。
  assert.deepEqual(calls, ['write', 'close']);
});

test('appendJournalLine: 目录不存在先 mkdir，写完的内容可读且带换行', () => {
  const file = path.join(dataDir, 'nested', 'deep', 'profile_journal.jsonl');
  appendJournalLine(guard, file, '{"hello":"world"}');
  assert.equal(fs.readFileSync(file, 'utf8'), '{"hello":"world"}\n');
});

// ── 3. 并发追加：两个真子进程各 30 行 → 60 行、无丢行无交错 ───────────────
test('并发追加：2 个子进程 × 30 行 → 60 行，逐行可解析、无交错', { timeout: 60_000 }, async () => {
  const journal = journalFilePath(dataDir);
  const ready = [path.join(sandbox, 'ready-a'), path.join(sandbox, 'ready-b')];
  const go = path.join(sandbox, 'go-append');
  const script = writeChild('child-append.ts', [
    "import fs from 'node:fs';",
    "import { createPathGuard } from '" + pathToFileURL(path.join(ROOT, 'src', 'core', 'path-guard.ts')).href + "';",
    "import { appendJournalLine, journalFilePath } from '" + pathToFileURL(path.join(ROOT, 'src', 'profile', 'store.ts')).href + "';",
    "import { initWorkspace } from '" + pathToFileURL(path.join(ROOT, 'src', 'core', 'paths.ts')).href + "';",
    'const [dataDir, tag, countRaw, readyPath, goPath] = process.argv.slice(2);',
    'initWorkspace();',
    'const guard = createPathGuard(dataDir);',
    'const sleeper = new Int32Array(new SharedArrayBuffer(4));',
    childBarrier(),
    'const n = Number(countRaw);',
    'const file = journalFilePath(dataDir);',
    'for (let i = 0; i < n; i += 1) {',
    '  appendJournalLine(guard, file, JSON.stringify({ ts: new Date().toISOString(), runId: tag + "-" + i, applied: [], rejected: [] }));',
    '}',
    '',
  ].join('\n'));

  const runs = runChildren([
    { file: script, args: [dataDir, 'a', '30', ready[0]!, go] },
    { file: script, args: [dataDir, 'b', '30', ready[1]!, go] },
  ]);
  waitUntil(() => ready.every((r) => fs.existsSync(r)));
  fs.writeFileSync(go, 'go');
  const results = await runs;
  for (const r of results) assert.equal(r.code, 0, 'child failed: ' + r.err);

  const lines = fs.readFileSync(journal, 'utf8').split('\n').filter((l) => l.trim());
  assert.equal(lines.length, 60, '每一行都必须落盘：丢行 = 无锁排队或写入被覆盖');
  const perTag = new Map<string, number>();
  for (const line of lines) {
    const rec = JSON.parse(line) as { runId: string };
    const tag = rec.runId.split('-')[0]!;
    perTag.set(tag, (perTag.get(tag) ?? 0) + 1);
  }
  assert.equal(perTag.get('a'), 30);
  assert.equal(perTag.get('b'), 30);
  assert.equal(fs.existsSync(journal + '.lock'), false, '锁文件必须在提交后释放');
});

// ── 4. 并发提交不丢更新：projects-state.json 的 seq 恰好 +N ───────────────
test('并发提交：4 个子进程各提交一条 projects 事件 → seq = 4，四条都在', { timeout: 90_000 }, async () => {
  // 预热：先把主密钥 / journal / 空投影建出来，子进程只做提交，不抢建密钥。
  const warm = loadProfile(guard, profileFilePath(dataDir));
  persistWithJournal(guard, dataDir, warm, { runId: 'warm', applied: [], rejected: [], entries: [] });

  const ids = ['p-a', 'p-b', 'p-c', 'p-d'];
  const ready = ids.map((id) => path.join(sandbox, 'ready-' + id));
  const go = path.join(sandbox, 'go-commit');
  const script = writeChild('child-commit.ts', [
    "import fs from 'node:fs';",
    "import { createPathGuard } from '" + pathToFileURL(path.join(ROOT, 'src', 'core', 'path-guard.ts')).href + "';",
    "import { initWorkspace } from '" + pathToFileURL(path.join(ROOT, 'src', 'core', 'paths.ts')).href + "';",
    "import { loadProfile, persistWithJournal, profileFilePath } from '" + pathToFileURL(path.join(ROOT, 'src', 'profile', 'store.ts')).href + "';",
    'const [dataDir, projectId, readyPath, goPath] = process.argv.slice(2);',
    'initWorkspace();',
    'const guard = createPathGuard(dataDir);',
    'const sleeper = new Int32Array(new SharedArrayBuffer(4));',
    childBarrier(),
    'const doc = loadProfile(guard, profileFilePath(dataDir));',
    'persistWithJournal(guard, dataDir, doc, {',
    '  runId: "child-" + projectId,',
    '  applied: [],',
    '  rejected: [],',
    '  entries: [],',
    '  projects: [{ type: "touch", id: projectId, touches: [{ source: "chat", at: new Date().toISOString(), ref: "t-" + projectId }] }],',
    '});',
    '',
  ].join('\n'));

  const runs = runChildren(ids.map((id, i) => ({ file: script, args: [dataDir, id, ready[i]!, go] })));
  waitUntil(() => ready.every((r) => fs.existsSync(r)));
  fs.writeFileSync(go, 'go');
  const results = await runs;
  for (const r of results) assert.equal(r.code, 0, 'child failed: ' + r.err);

  const disk = loadProjectsState(guard, dataDir);
  assert.equal(disk.ok, true, '投影必须可读');
  // 没有锁时：两个子进程各自读到同一份旧 seq，后写的覆盖前写的 → seq 停在
  // 小于 4 的值且少项目。锁在，四条读-改-写串行，一条不少。
  assert.equal(disk.state.seq, ids.length, 'seq 必须等于子进程数（每个 journal 记录 +1）');
  const present = new Set(disk.state.projects.map((p) => p.id));
  for (const id of ids) assert.ok(present.has(id), '项目 ' + id + ' 丢了 = 读-改-写被并发覆盖');
  // journal 也是四条提交各一行（+ 预热那一行）。
  const lines = fs.readFileSync(journalFilePath(dataDir), 'utf8').split('\n').filter((l) => l.trim());
  assert.equal(lines.length, ids.length + 1);
});

// ── 5. 锁超时：journal 路径抛，纯投影路径降级 + 审计 ─────────────────────
test('锁被占：persistWithJournal 抛 FileLockTimeoutError，journal 不写', () => {
  const journal = journalFilePath(dataDir);
  holdLock(journal);
  const doc = loadProfile(guard, profileFilePath(dataDir));
  // 超时后照常写 = 锁形同虚设（file-lock.ts HB-03）。这里必须抛。
  const err = lockTimeoutOf(
    () => persistWithJournal(guard, dataDir, doc, { runId: 'locked', applied: [], rejected: [], entries: [] }, { lockWaitMs: 40 }),
  );
  // 变异：persistWithJournal 不透传 lockWaitMs（走默认 3000ms）→ waitedMs=3000 → 红。
  assert.equal(err.waitedMs, 40, 'lockWaitMs 必须透传到 withFileLock');
  assert.equal(fs.existsSync(journal), false, '拿不到锁就一行都不许写');
  assert.equal(fs.existsSync(profileFilePath(dataDir)), false, '投影同样不许写');
});

test('锁被占：投影 heal 降级跳过，审计 profile_write_locked_out，文件不动', () => {
  // 造一个落后于 journal 的投影：journal 里没有任何 projects 事件，投影却是
  // seq 7 → 正常路径会重写它。
  const stale = { ...emptyProjectsState(), seq: 7 };
  saveProjectsState(guard, dataDir, stale);
  const journal = journalFilePath(dataDir);
  holdLock(journal);

  const report = syncProjectsState(guard, dataDir, { force: true, lockWaitMs: 40 });

  assert.equal(report.action, 'failed');
  assert.equal(report.reason, 'locked out');
  // 降级必须留痕，且审计只放稳定元数据（事件名 + 原因），不含画像正文。
  const line = readAuditLines(path.join(dataDir, 'logs', 'heartbeat.jsonl'))
    .map((e) => e as Record<string, unknown>)
    .find((e) => e.event === 'profile_write_locked_out');
  assert.ok(line, '必须审计一行 profile_write_locked_out');
  assert.equal(line.reason, 'projects projection heal');
  assert.equal(loadProjectsState(guard, dataDir).state.seq, 7, '降级 = 不写，旧的落后投影原地不动');
});

// ── 6. 加密/明文落盘的 fsync（R1）：只有代码、没有断言等于没修 ─────────────
// writeContainer / writeText 故意不导出，于是从 saveJson / writeText 这两个
// 公开入口注入 spy —— 逐个方法记账，顺序错一位就红。
test('saveJson（writeContainer）: open(w) → write → fsync → close → rename 的顺序', () => {
  const calls: string[] = [];
  let fd = 0;
  const spy = {
    mkdirSync: () => { calls.push('mkdir'); },
    openSync: (_p: string, flags: string) => { calls.push('open(' + flags + ')'); fd += 1; return fd; },
    writeFileSync: (_fd: number, _b: unknown) => { calls.push('write'); },
    fsyncSync: (_fd: number) => { calls.push('fsync'); },
    closeSync: (_fd: number) => { calls.push('close'); },
    renameSync: (_a: string, _b: string) => { calls.push('rename'); },
    rmSync: (_p: string) => { calls.push('rm'); },
  } as unknown as typeof fs;

  saveJson(guard, path.join(dataDir, 'spy-container.json'), { a: 1 }, spy);

  // rename 只排目录项、不刷数据：fsync 必须排在 close 之前、rename 之前。
  // 删掉 fsyncSync 那一行 → 这里立刻缺 'fsync'。
  assert.deepEqual(calls, ['mkdir', 'open(w)', 'write', 'fsync', 'close', 'rename', 'rm']);
});

test('writeText: 明文原子写同样 open(w) → write → fsync → close → rename', () => {
  const calls: string[] = [];
  let fd = 0;
  const spy = {
    mkdirSync: () => { calls.push('mkdir'); },
    openSync: (_p: string, flags: string) => { calls.push('open(' + flags + ')'); fd += 1; return fd; },
    writeFileSync: (_fd: number, _c: string, _e: string) => { calls.push('write'); },
    fsyncSync: (_fd: number) => { calls.push('fsync'); },
    closeSync: (_fd: number) => { calls.push('close'); },
    renameSync: (_a: string, _b: string) => { calls.push('rename'); },
  } as unknown as typeof fs;

  writeText(guard, path.join(dataDir, 'spy-text.txt'), 'hello', spy);

  assert.deepEqual(calls, ['mkdir', 'open(w)', 'write', 'fsync', 'close', 'rename']);
});

// R4（attempt 2 主审）：上面那条把整个 fs 换成内存 spy，盘上根本没有真 tmp，
// 所以 burnFileSync 删掉了也测不出来。这里换成「真实 fs + 只劫持 fsyncSync」
// 的 Proxy：fsync 时刻临时明文必须真的在盘上，失败后必须被烧掉。
test('writeText: fsync 抛错时盘上真实的临时明文必须被烧掉（R4）', () => {
  const target = path.join(dataDir, 'burn-check.txt');
  const tmpDir = path.join(dataDir, 'tmp');
  let plainAtFsync: string[] = [];
  let closes = 0;
  const proxy = new Proxy(fs, {
    get(t, p) {
      if (p === 'closeSync') {
        // R8：a2 的整-fs spy 断言过 close，a3 换真 fs Proxy 时把这层丢了。
        // 变异：删掉 writeText finally 的 closeSync → closes 停在 0 → 红。
        return (fd: number) => { closes += 1; return fs.closeSync(fd); };
      }
      if (p === 'fsyncSync') {
        return () => {
          // 能走到 fsync，说明 open('w') + write 已经发生了：这一刻盘上必须
          // 真的躺着一个 .plain 临时文件。
          plainAtFsync = fs.readdirSync(tmpDir).filter((n) => n.endsWith('.plain'));
          throw new Error('fsync boom');
        };
      }
      const v = (t as Record<string | symbol, unknown>)[p];
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  }) as typeof fs;

  assert.throws(() => writeText(guard, target, 'secret', proxy), /fsync boom/);
  assert.equal(plainAtFsync.length, 1, 'fsync 之前临时明文必须真的落在盘上');
  assert.match(plainAtFsync[0]!, /^\.burn-check\.txt\.[0-9a-f]{8}\.plain$/);
  const left = fs.readdirSync(tmpDir).filter((n) => n.endsWith('.plain'));
  // 变异：删掉 writeText finally 里的 burnFileSync(tmp) → 这里会剩一个明文。
  assert.deepEqual(left, [], '失败后临时明文必须被烧掉，不留半个明文');
  assert.equal(closes, 1, '失败返回前句柄必须已关闭（fd 不能泄漏）');
  assert.equal(fs.existsSync(target), false, 'fsync 失败绝不能 rename 发布半个文件');
});

// R5（attempt 2 主审）：writeContainer 的失败分支零断言。它承担 profile.json、
// 快照分片、素材池的全部加密写，失败时既要关句柄，也不能留下半写的容器。
test('writeContainer: fsync 抛错 → 关句柄、*.enc 临时容器不残留、目标不发布、错误上抛（R5）', () => {
  const target = path.join(dataDir, 'enc-fail.json');
  const tmpDir = path.join(dataDir, 'tmp');
  let closes = 0;
  let encAtFsync: string[] = [];
  const proxy = new Proxy(fs, {
    get(t, p) {
      if (p === 'fsyncSync') {
        return () => {
          encAtFsync = fs.readdirSync(tmpDir).filter((n) => n.endsWith('.enc'));
          throw new Error('container fsync boom');
        };
      }
      if (p === 'closeSync') {
        // 变异：删掉 writeContainer finally 里的 closeSync → 计数停在 0 → 红。
        return (fd: number) => { closes += 1; return fs.closeSync(fd); };
      }
      const v = (t as Record<string | symbol, unknown>)[p];
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  }) as typeof fs;

  // 变异：把 fsyncSync 的异常吞掉 → 不抛、rename 照做 → 下面两条同时红。
  assert.throws(() => saveJson(guard, target, { a: 1 }, proxy), /container fsync boom/);
  assert.equal(encAtFsync.length, 1, 'fsync 之前临时容器必须真的落在盘上');
  assert.equal(closes, 1, '失败分支必须关掉句柄（fd 不能泄漏）');
  const left = fs.readdirSync(tmpDir).filter((n) => n.endsWith('.enc'));
  assert.deepEqual(left, [], '失败后临时容器必须被删掉');
  assert.equal(fs.existsSync(target), false, 'fsync 失败绝不能 rename 发布半个容器');
});

// ── 7. 折叠（snapshot）的锁：唯一「读 journal → replay → 截断」临界区 ──────
test('锁被占：snapshotProfile 降级为 locked out，journal 与快照分片都不动', () => {
  persistWithJournal(guard, dataDir, loadProfile(guard, profileFilePath(dataDir)), {
    runId: 'fold-1', applied: [], rejected: [], entries: [],
  });
  const journal = journalFilePath(dataDir);
  const before = fs.readFileSync(journal, 'utf8');
  holdLock(journal);

  const report = snapshotProfile(guard, dataDir, Date.now(), { lockWaitMs: 40 });

  // 折叠是「读 live journal → 写 shard → 清空 live journal」：抢不到锁还继续
  // 就等于把并发追加的记录直接删掉。必须整段跳过。
  assert.equal(report.ok, false);
  assert.equal(report.reason, 'locked out');
  assert.equal(fs.readFileSync(journal, 'utf8'), before, 'journal 一行都不许动');
  assert.equal(fs.existsSync(path.join(dataDir, 'profile_snapshot.json')), false, '快照也不许写');
  const shards = fs.readdirSync(dataDir).filter((f) => f.startsWith('profile_journal.archive-'));
  assert.deepEqual(shards, [], '折叠没跑就不该有 shard');
  const line = readAuditLines(path.join(dataDir, 'logs', 'heartbeat.jsonl'))
    .map((e) => e as Record<string, unknown>)
    .find((e) => e.event === 'profile_write_locked_out');
  assert.ok(line, '必须审计一行 profile_write_locked_out');
  assert.equal(line.reason, 'snapshot fold');
});

test('折叠期间追加排队：锁没放，journal 就一行都不该出现（G4：钉互斥而非不丢行）', { timeout: 60_000 }, async () => {
  const journal = journalFilePath(dataDir);
  const ready = path.join(sandbox, 'ready-g4');
  const go = path.join(sandbox, 'go-g4');
  const done = path.join(sandbox, 'done-g4');
  const script = writeChild('child-append-queued.ts', [
    "import fs from 'node:fs';",
    "import { createPathGuard } from '" + pathToFileURL(path.join(ROOT, 'src', 'core', 'path-guard.ts')).href + "';",
    "import { appendJournalLine, journalFilePath } from '" + pathToFileURL(path.join(ROOT, 'src', 'profile', 'store.ts')).href + "';",
    'const [dataDir, readyPath, goPath, donePath] = process.argv.slice(2);',
    'const guard = createPathGuard(dataDir);',
    'const sleeper = new Int32Array(new SharedArrayBuffer(4));',
    childBarrier(),
    // 默认 waitMs=3000：父进程先占锁，子进程必须排队等，而不是插进去写。
    'appendJournalLine(guard, journalFilePath(dataDir), JSON.stringify({ runId: "queued", applied: [], rejected: [] }));',
    "fs.writeFileSync(donePath, '1');",
    '',
  ].join('\n'));

  holdLock(journal);
  const runs = runChildren([{ file: script, args: [dataDir, ready, go, done] }]);
  waitUntil(() => fs.existsSync(ready));
  fs.writeFileSync(go, 'go');
  // 锁还在手里：追加必须在门外等 —— 文件此时不该存在/不该长。
  // 变异：去掉 appendJournalLine 的 withFileLock → 这一行立刻被写进来 → 红。
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(fs.existsSync(done), false, '锁没放，追加不该完成');
  assert.equal(fs.existsSync(journal), false, '锁没放，journal 不该被创建（无锁追加会插进来）');

  fs.rmSync(journal + '.lock', { force: true }); // 放锁
  const results = await runs;
  for (const r of results) assert.equal(r.code, 0, 'child failed: ' + r.err);
  assert.equal(fs.existsSync(done), true);
  const lines = fs.readFileSync(journal, 'utf8').split('\n').filter((l) => l.trim());
  assert.equal(lines.length, 1);
});

// ── 8. 其它持锁写路径（R3/G5）：rebuild / restoreAt / wipeProfile ─────────
test('锁被占：rebuildProfile 抛 FileLockTimeoutError，两个投影都不动', () => {
  persistWithJournal(guard, dataDir, loadProfile(guard, profileFilePath(dataDir)), {
    runId: 'rb-1', applied: [], rejected: [], entries: [],
  });
  const journal = journalFilePath(dataDir);
  holdLock(journal);
  // rebuild = replay 后回写两个投影的整段 read-modify-write，无锁就会用旧视图
  // 覆盖并发提交。
  const err = lockTimeoutOf(() => rebuildProfile(guard, dataDir, { lockWaitMs: 40 }));
  // 变异：rebuildProfile 的 withFileLock 不传 lockOpts(opts.lockWaitMs) → waitedMs=3000 → 红。
  assert.equal(err.waitedMs, 40, 'rebuildProfile 的 lockWaitMs 必须透传');
  assert.equal(fs.existsSync(path.join(dataDir, 'logs', 'rebuild-report.txt')), false);
});

test('锁被占：restoreAt 抛 FileLockTimeoutError，profile.json 不被 as-of 视图覆盖', () => {
  persistWithJournal(guard, dataDir, loadProfile(guard, profileFilePath(dataDir)), {
    runId: 'rs-1', applied: [], rejected: [], entries: [],
  });
  const before = fs.readFileSync(profileFilePath(dataDir));
  holdLock(journalFilePath(dataDir));
  assert.throws(() => restoreAt(guard, dataDir, new Date(0).toISOString(), { lockWaitMs: 40 }), FileLockTimeoutError);
  assert.deepEqual(fs.readFileSync(profileFilePath(dataDir)), before, '拿不到锁就一个字节都不许改');
});

test('锁被占：wipeProfile 抛 FileLockTimeoutError，三件套一个不删（G5）', () => {
  persistWithJournal(guard, dataDir, loadProfile(guard, profileFilePath(dataDir)), {
    runId: 'wipe-1', applied: [], rejected: [], entries: [],
  });
  const before = fs.readdirSync(dataDir).filter((n) => !n.endsWith('.lock')).sort();
  assert.ok(before.includes('profile.json'), '预热必须留下 profile.json 才能验证 wipe');
  assert.ok(before.includes('profile_journal.jsonl'), '预热必须留下 journal 才能验证 wipe');
  holdLock(journalFilePath(dataDir));
  assert.throws(() => wipeProfile(guard, dataDir, { lockWaitMs: 40 }), FileLockTimeoutError);
  const after = fs.readdirSync(dataDir).filter((n) => !n.endsWith('.lock')).sort();
  assert.deepEqual(after, before, '拿不到锁就一个文件都不许删');
});

// ── 9. 一边重建、一边提交：journal 是权威，谁也不能吃掉对方的记录 ─────────
// R7：这条钉的是「journal 是权威、rebuild 不截断不吞记录」，不是 rebuild 的锁
// （删掉锁它仍然绿；锁的判别交给上面「锁被占 → FileLockTimeoutError」）。标题照实改。
test('并发：rebuild 与一次带 projects 的提交并行 → journal 保持权威、记录一条不少、replay 自洽', { timeout: 90_000 }, async () => {
  // 预热：5 条带 projects 的记录 → seq 5。
  for (let i = 0; i < 5; i += 1) {
    persistWithJournal(guard, dataDir, loadProfile(guard, profileFilePath(dataDir)), {
      runId: 'warm-' + i,
      applied: [],
      rejected: [],
      entries: [],
      projects: [{ type: 'touch', id: 'p-w' + i, touches: [{ source: 'chat', at: new Date().toISOString(), ref: 't' + i }] }],
    });
  }
  const readyA = path.join(sandbox, 'ready-rb');
  const readyB = path.join(sandbox, 'ready-app');
  const go = path.join(sandbox, 'go-rb');
  const rebuildScript = writeChild('child-rebuild.ts', [
    "import fs from 'node:fs';",
    "import { createPathGuard } from '" + pathToFileURL(path.join(ROOT, 'src', 'core', 'path-guard.ts')).href + "';",
    "import { initWorkspace } from '" + pathToFileURL(path.join(ROOT, 'src', 'core', 'paths.ts')).href + "';",
    "import { rebuildProfile } from '" + pathToFileURL(path.join(ROOT, 'src', 'profile', 'store.ts')).href + "';",
    'const [dataDir, readyPath, goPath] = process.argv.slice(2);',
    'initWorkspace();',
    'const guard = createPathGuard(dataDir);',
    'const sleeper = new Int32Array(new SharedArrayBuffer(4));',
    childBarrier(),
    'rebuildProfile(guard, dataDir);',
    '',
  ].join('\n'));
  const appendScript = writeChild('child-append-after.ts', [
    "import fs from 'node:fs';",
    "import { createPathGuard } from '" + pathToFileURL(path.join(ROOT, 'src', 'core', 'path-guard.ts')).href + "';",
    "import { initWorkspace } from '" + pathToFileURL(path.join(ROOT, 'src', 'core', 'paths.ts')).href + "';",
    "import { loadProfile, persistWithJournal, profileFilePath } from '" + pathToFileURL(path.join(ROOT, 'src', 'profile', 'store.ts')).href + "';",
    'const [dataDir, readyPath, goPath] = process.argv.slice(2);',
    'initWorkspace();',
    'const guard = createPathGuard(dataDir);',
    'const sleeper = new Int32Array(new SharedArrayBuffer(4));',
    childBarrier(),
    'const doc = loadProfile(guard, profileFilePath(dataDir));',
    'persistWithJournal(guard, dataDir, doc, { runId: "race", applied: [], rejected: [], entries: [],',
    '  projects: [{ type: "touch", id: "p-race", touches: [{ source: "chat", at: new Date().toISOString(), ref: "t9" }] }] });',
    '',
  ].join('\n'));

  const runs = runChildren([
    { file: rebuildScript, args: [dataDir, readyA, go] },
    { file: appendScript, args: [dataDir, readyB, go] },
  ]);
  waitUntil(() => fs.existsSync(readyA) && fs.existsSync(readyB));
  fs.writeFileSync(go, 'go');
  for (const r of await runs) {
    if (r.code !== 0) {
      const dump = {
        files: fs.readdirSync(dataDir),
        profileHead: fs.readFileSync(profileFilePath(dataDir)).subarray(0, 16).toString('hex'),
        journalLines: fs.readFileSync(journalFilePath(dataDir), 'utf8').split('\n').filter((l) => l.trim()).length,
        keySize: fs.statSync(path.join(dataDir, 'vault.key')).size,
      };
      assert.equal(r.code, 0, 'child failed: ' + JSON.stringify(dump) + ' | ' + r.err.slice(0, 600));
    }
  }

  // journal 是权威：rebuild 只重写投影，谁都不许截断或吃掉记录。
  const lines = fs.readFileSync(journalFilePath(dataDir), 'utf8').split('\n').filter((l) => l.trim());
  assert.equal(lines.length, 6, 'rebuild 与提交并行后 journal 必须 5+1 行');
  const replay = replayJournal(guard, dataDir);
  assert.equal(replay.projects.seq, 6, 'replay 出来的 seq 必须是 6（谁被覆盖了都到不了）');
  const ids = new Set(replay.projects.projects.map((p) => p.id));
  for (let i = 0; i < 5; i += 1) assert.ok(ids.has('p-w' + i));
  assert.ok(ids.has('p-race'), '并发提交的记录被 rebuild 的 as-of 视图吃掉了');
  assert.equal(verifyProfile(guard, dataDir).ok, true, 'journal 与投影必须自洽');
});

