// 批次8d · s2（G-Q3）：gate 快照兜底的 15s 新鲜度上限。
//
// 洞：src/gate/gate.ts 的 probeFrontWindowSnapshot() 用
//   rules.rules.focus_stable_seconds * 1000（默认 15s，兜底 STABLE_WINDOW_MS = 15_000）
// 判断 data/screen.json 是否还新鲜；8c 实测过：把 `|| ageMs > limitMs` 删掉、或把
// ageMs 写死 0，全量 1139 例一条都不红——这条守卫零覆盖。
//
// 本文件只走生产入口 runGate(guard, policy, paths)，断言 GateDecision 的真实观测值：
//   · 快照被采用 → verdict='SPEAK'，window.source = `snapshot(<age>s)`，cls/why 来自 classifyWindow；
//   · 快照被拒绝 → verdict='SPEAK'，window = { cls:'unknown', why:'no-probe', source:'none' }
//     （窗口 busy 时 runGate 直接 SILENT，用 reason 断言分类结果）。
//
// live 探测在沙箱里必然失败：paths.assetsDir 指向不存在的目录，frontwin.ps1 起不来，
// 于是 frontWindowClass 只能落到快照兜底——正是被测的那条分支。
//
// 时间冻结：probeFrontWindowSnapshot 用 Date.now() 量 age，而闸门自己的 now 是显式
// 入参。把 Date.now 钉在 FROZEN_NOW 上，age 与 `snapshot(Ns)` 才能逐字断言，不受
// 用例跑多久、机器多快影响。
import { cleanupSandboxes, sandboxDir } from './_sandbox.js';
import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initWorkspace, resetWorkspaceForTest, workspace, type WorkspacePaths } from '../src/core/paths.js';
import { createPathGuard, type PathGuard } from '../src/core/path-guard.js';
import { loadPolicy } from '../src/config/load.js';
import type { Policy } from '../src/config/schema.js';
import type { BusyRules } from '../src/gate/busy-rules.js';
import { runGate, type GateDecision } from '../src/gate/gate.js';
import { saveJson } from '../src/vault/vault.js';
import { screenJsonPath, type ScreenJson } from '../src/screen/screenpulse.js';

process.env.TZ = 'Asia/Shanghai';

/** 本地正午，避开静默时段；所有 captured_at 都相对它构造。 */
const FROZEN_NOW = Date.parse('2026-09-06T12:00:00.000+08:00');
let sandbox = '';
let paths: WorkspacePaths;
let guard: PathGuard;
let policy: Policy;

beforeEach(() => {
  sandbox = sandboxDir('hb-gate-fresh-');
  process.env.HEARTBEAT_DATA_DIR = path.join(sandbox, 'data');
  resetWorkspaceForTest();
  initWorkspace();
  guard = createPathGuard(workspace().dataDir);
  // 配置目录放进沙箱：runGate 从 paths.configDir 读 busy-rules.json，
  // 这样放宽/收紧都不用碰仓库的 config/（白名单只允许新建本文件）。
  paths = {
    ...workspace(),
    configDir: path.join(sandbox, 'config'),
    assetsDir: path.join(sandbox, 'missing-assets'), // live 探测必失败
  };
  const loaded = loadPolicy(guard, workspace().configDir, workspace().settingsDir);
  policy = {
    ...loaded,
    gate: { maxDailySend: 8, cooldownMinutes: 30, quietHours: { start: '00:00', end: '00:00' } },
  };
  writeRules(); // 仓库真实分类表 + rules（focus_stable_seconds = 15）
});

after(() => {
  cleanupSandboxes();
  delete process.env.HEARTBEAT_DATA_DIR;
  resetWorkspaceForTest();
});

/** 把仓库 config/busy-rules.json 复制进沙箱，允许用例改 rules 块。 */
function writeRules(mutate?: (raw: BusyRules) => void): void {
  const raw = JSON.parse(
    fs.readFileSync(path.join(workspace().configDir, 'busy-rules.json'), 'utf8'),
  ) as BusyRules;
  mutate?.(raw);
  fs.mkdirSync(paths.configDir, { recursive: true });
  fs.writeFileSync(path.join(paths.configDir, 'busy-rules.json'), JSON.stringify(raw, null, 2), 'utf8');
}

type ScreenFixture = Omit<ScreenJson, 'captured_at'> & { captured_at?: string };

/** 写一份加密 screen.json；capturedAt 传 null 表示字段缺失（坏时间戳的另一种形态）。 */
function writeScreen(capturedAt: string | null, processName = 'explorer'): void {
  const fixture: ScreenFixture = {
    title: '任务管理器',
    process: processName,
    pid: 4242,
    rect: { left: 120, top: 120, right: 1000, bottom: 760 },
    screen: [1920, 1080],
    focus: { title: '任务管理器', process: processName, pid: 4242 },
    windows: [],
    ...(capturedAt === null ? {} : { captured_at: capturedAt }),
  };
  saveJson(guard, screenJsonPath(paths), fixture);
}

/** 相对冻结时刻的 ISO 时间戳。 */
function isoAgo(ms: number): string {
  return new Date(FROZEN_NOW - ms).toISOString();
}

/** 冻结 Date.now 跑一次闸门：probeFrontWindowSnapshot 的 age 才是确定的。 */
async function gate(): Promise<GateDecision> {
  const realNow = Date.now;
  Date.now = () => FROZEN_NOW;
  try {
    return await runGate(guard, policy, paths, FROZEN_NOW);
  } finally {
    Date.now = realNow;
  }
}

function speakWindow(d: GateDecision): { cls: string; why: string; source: string } {
  assert.equal(d.verdict, 'SPEAK');
  if (d.verdict !== 'SPEAK') throw new Error('unreachable');
  return d.window;
}

function silentReason(d: GateDecision): string {
  assert.equal(d.verdict, 'SILENT');
  if (d.verdict !== 'SILENT') throw new Error('unreachable');
  return d.reason;
}

const NO_SNAPSHOT = { cls: 'unknown', why: 'no-probe', source: 'none' } as const;

test('(a) 新鲜快照被采用：source=snapshot(0s)，cls/why 来自分类表', async () => {
  writeScreen(isoAgo(0));
  const w = speakWindow(await gate());
  assert.deepEqual(w, { cls: 'idle', why: 'explorer', source: 'snapshot(0s)' });
});

test('(a2) 新鲜繁忙窗口：cls=busy → SILENT busy window（分类链真的跑了）', async () => {
  writeScreen(isoAgo(0), 'idea64');
  assert.equal(silentReason(await gate()), 'busy window (idea64)');
});

test('(b) 默认上限 15s：60s 旧快照被判过期 → unknown/no-probe/none', async () => {
  writeScreen(isoAgo(60_000));
  assert.deepEqual(speakWindow(await gate()), NO_SNAPSHOT);
});

test('(c) 配置放宽到 120s：同一份 60s 旧快照重新被采用', async () => {
  writeRules((raw) => {
    raw.rules.focus_stable_seconds = 120;
  });
  writeScreen(isoAgo(60_000));
  const w = speakWindow(await gate());
  assert.deepEqual(w, { cls: 'idle', why: 'explorer', source: 'snapshot(60s)' });
});

test('(d) 配置收紧到 5s：10s 旧快照被判过期（默认 15s 本来会接受）', async () => {
  writeRules((raw) => {
    raw.rules.focus_stable_seconds = 5;
  });
  // 同一份 10s 快照在默认 15s 下是新鲜的，先确认前提，再收紧。
  writeScreen(isoAgo(10_000));
  assert.deepEqual(speakWindow(await gate()), NO_SNAPSHOT);
  writeRules();
  assert.deepEqual(speakWindow(await gate()), {
    cls: 'idle',
    why: 'explorer',
    source: 'snapshot(10s)',
  });
});

test('(e) captured_at 不可解析 → 拒绝；字段缺失同样拒绝', async () => {
  writeScreen('not-a-date');
  assert.deepEqual(speakWindow(await gate()), NO_SNAPSHOT);
  writeScreen(null);
  assert.deepEqual(speakWindow(await gate()), NO_SNAPSHOT);
});

test('(f) 没有 screen.json → unknown/no-probe', async () => {
  // beforeEach 的沙箱里没有 screen.json
  assert.deepEqual(speakWindow(await gate()), NO_SNAPSHOT);
});

test('(g) focus_stable_seconds 写成 null → 回退 STABLE_WINDOW_MS(15s)：10s 收、60s 拒', async () => {
  writeRules((raw) => {
    (raw.rules as unknown as { focus_stable_seconds: number | null }).focus_stable_seconds = null;
  });
  writeScreen(isoAgo(10_000));
  assert.deepEqual(speakWindow(await gate()), {
    cls: 'idle',
    why: 'explorer',
    source: 'snapshot(10s)',
  });
  writeScreen(isoAgo(60_000));
  assert.deepEqual(speakWindow(await gate()), NO_SNAPSHOT);
});

test('(h) 边界：恰好 15s（=默认上限）仍算新鲜（钉 『>』而不是『>=』）', async () => {
  // 默认 focus_stable_seconds=15 → limitMs 恰为 15_000；age 也恰为 15_000。
  // `>` 接受、`>=` 拒绝——本用例就是这条比较符的两侧边界。
  writeScreen(isoAgo(15_000));
  assert.deepEqual(speakWindow(await gate()), {
    cls: 'idle',
    why: 'explorer',
    source: 'snapshot(15s)',
  });
});

test('(i) focus_stable_seconds=0 是「上限 0 秒」而非回退 15s：age 0 收、age 1ms 拒', async () => {
  writeRules((raw) => {
    raw.rules.focus_stable_seconds = 0;
  });
  writeScreen(isoAgo(0));
  assert.deepEqual(speakWindow(await gate()), {
    cls: 'idle',
    why: 'explorer',
    source: 'snapshot(0s)',
  });
  writeScreen(isoAgo(1));
  assert.deepEqual(speakWindow(await gate()), NO_SNAPSHOT);
});

