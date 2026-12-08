// 批次9/s2：账本刚完成提示（DESIGN-NEXT §8 批次4 第3条那句「ledger-done 只提示」）。
//
// 缺口：账本条目被勾掉后引擎室完全无感——grep 账本 只能找到 src/profile/digest.ts:141
// 的 [账本待跟进]（未完成项，语义不同）。本单补的是一条只读提示通路：
//   勾掉 → 下一跳备料里出现一次 → 水位（gate.json 的 lastLedgerDoneHintAt）推进
//   → 再下一跳整节消失。**只提示不结案**：projects-state.json 字节不变、journal
//   不变、审计里没有 close/wake 事件——三条不变量都在这份文件里钉住。
//
// 变异敏感点（下一轮复核照此改坏即可验证覆盖率）：
//   · recentDone 的 t <= sinceMs 删掉 → (a)(b) 与「出现一次」用例红；
//   · expression.ts 删掉水位推进那行 → 「再下一跳整节消失」用例红；
//   · material.ts 固定说明句改一个字 → 逐字断言红；
//   · buildLedgerDoneHint 的 30 码点上限改用 UTF-16 length → emoji 用例红；
//   · 水位只写 sessionId 时整文件覆写（不 merge）→ 水位往返用例红。
import { cleanupSandboxes, sandboxDir } from './_sandbox.js';
import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initWorkspace, resetWorkspaceForTest, workspace } from '../src/core/paths.js';
import { createPathGuard } from '../src/core/path-guard.js';
import { resetRuntimeForTest, setRuntime } from '../src/core/runtime.js';
import { readAuditLines } from '../src/core/audit-log.js';
import { addBinding } from '../src/core/bindings.js';
import { resetSessionGateCache } from '../src/core/session-gate.js';
import { resetConcludeRequested } from '../src/seeds/report.js';
import { savePool, seedsFilePath } from '../src/seeds/pool.js';
import { beat, resetHomeAgent, type OrchestratorDeps } from '../src/core/orchestrator.js';
import { buildLedgerDoneHint, planLedgerDoneHint, resetDroppedStreak } from '../src/core/orchestrator/expression.js';
import { gateFilePath, homeSessionId, readBeatState, writeBeatState } from '../src/core/orchestrator/home/beat-state.js';
import { LEDGER_DONE_HEADER, appendEntry, ledgerDoneFilePath, ledgerFilePath, markDone, readLedger, recentDone, type LedgerEntry } from '../src/ledger/ledger.js';
import { buildRuminationPrompt } from '../src/core/material.js';
import { saveEncryptedText } from '../src/vault/vault.js';
import { loadProjectsState, saveProjectsState } from '../src/profile/projects.js';
import { journalFilePath, loadProfile, persistWithJournal, profileFilePath } from '../src/profile/store.js';
import type { Policy } from '../src/config/schema.js';

let sandbox = '';
let guard: ReturnType<typeof createPathGuard>;
let ledgerFile = '';
let doneFile = '';

beforeEach(() => {
  sandbox = sandboxDir('hb-ledger-done-hint-');
  process.env.HEARTBEAT_DATA_DIR = path.join(sandbox, 'data');
  resetWorkspaceForTest();
  resetRuntimeForTest();
  resetHomeAgent();
  resetConcludeRequested();
  resetSessionGateCache();
  // 丢弃连击是模块级状态；用例之间不重置会互相污染。
  resetDroppedStreak();
  initWorkspace();
  guard = createPathGuard(workspace().dataDir);
  ledgerFile = ledgerFilePath(workspace().dataDir);
  doneFile = ledgerDoneFilePath(workspace().dataDir);
});

after(() => {
  cleanupSandboxes();
  delete process.env.HEARTBEAT_DATA_DIR;
  resetRuntimeForTest();
  resetHomeAgent();
  resetConcludeRequested();
  resetWorkspaceForTest();
});

// ---------------------------------------------------------------------------
// 工具：本地时间造数与归档文件
// ---------------------------------------------------------------------------

/** "YYYY-MM-DD HH:MM" 的本地时间毫秒 —— markDone 写入时就是这套本地分量。 */
function localMs(y: number, mo: number, d: number, h: number, mi: number): number {
  return new Date(y, mo - 1, d, h, mi, 0, 0).getTime();
}

function row(date: string, time: string, id: string, text: string): string {
  return '- [' + date + ' ' + time + '][done][#' + id + '] ' + text;
}

/** 直接覆写归档文件（模拟手编 / 历史行），只走 readLedger 一个解析器。 */
function putArchive(lines: string[]): void {
  fs.mkdirSync(path.dirname(doneFile), { recursive: true });
  fs.writeFileSync(doneFile, LEDGER_DONE_HEADER + lines.join('\n') + '\n', 'utf8');
}

function entry(text: string, date = '2026-12-08'): LedgerEntry {
  return { id: 'abc123', date, time: '10:00', status: 'done', text };
}

function texts(entries: LedgerEntry[]): string[] {
  return entries.map((e) => e.text);
}

// ---------------------------------------------------------------------------
// 1. recentDone 边界
// ---------------------------------------------------------------------------

test('recentDone: 等于水位不算、晚一分钟才算', () => {
  putArchive([
    row('2026-12-08', '10:00', 'aaaaaa', '十点整勾掉的'),
    row('2026-12-08', '10:01', 'bbbbbb', '十点零一分勾掉的'),
  ]);
  const got = recentDone(guard, doneFile, localMs(2026, 12, 8, 10, 0), 2, localMs(2026, 12, 8, 11, 0));
  assert.deepEqual(texts(got), ['十点零一分勾掉的']);
});

test('recentDone: limit 只取最新的 N 条，且按时间倒序', () => {
  putArchive([
    row('2026-12-08', '10:00', 'aaaaaa', '第一条'),
    row('2026-12-08', '10:01', 'bbbbbb', '第二条'),
    row('2026-12-08', '10:02', 'cccccc', '第三条'),
    row('2026-12-08', '10:03', 'dddddd', '第四条'),
  ]);
  const got = recentDone(guard, doneFile, localMs(2026, 12, 8, 9, 0), 2, localMs(2026, 12, 8, 11, 0));
  assert.deepEqual(texts(got), ['第四条', '第三条']);
});

test('recentDone: 乱行与假日期跳过，不抛；open 行不算完成', () => {
  fs.mkdirSync(path.dirname(doneFile), { recursive: true });
  fs.writeFileSync(doneFile, [
    LEDGER_DONE_HEADER.trimEnd(),
    '这是手写的一行备注，格式随意',
    row('2026-02-30', '10:00', 'cccccc', '二月三十不存在'),
    row('2026-12-08', '24:61', 'dddddd', '二十五点六十一分'),
    '- [2026-12-08 10:04][open][#eeeeee] 还没勾掉的',
    row('2026-12-08', '10:05', 'ffffff', '真事'),
    '',
  ].join('\n'), 'utf8');
  const got = recentDone(guard, doneFile, localMs(2026, 12, 8, 9, 0), 2, localMs(2026, 12, 8, 11, 0));
  assert.deepEqual(texts(got), ['真事']);
});

// 这条是「构造后回比分量」那一行唯一的钉子：09:75 被 Date 归一化成 10:15，
// 正好落在 watermark 09:00 与 now 11:00 之间——只靠窗口过滤（t > since / t <= now）
// 是抓不住的，只有回比分量才能把它判成假时间戳。
test('recentDone: 归一化后落进窗口内的假时间戳也必须跳过', () => {
  putArchive([
    row('2026-12-08', '09:75', 'aaaaaa', '七十五分归一化成十点一刻'),
    row('2026-12-08', '10:05', 'bbbbbb', '真事'),
  ]);
  const got = recentDone(guard, doneFile, localMs(2026, 12, 8, 9, 0), 2, localMs(2026, 12, 8, 11, 0));
  assert.deepEqual(texts(got), ['真事']);
});

test('recentDone: 缺失归档文件 → 空数组', () => {
  assert.equal(fs.existsSync(doneFile), false);
  assert.deepEqual(recentDone(guard, doneFile, 0, 2, Date.now()), []);
});

test('recentDone: 跨日按本地时间算（23:57 不算、23:59 算、次日 00:01 更晚）', () => {
  putArchive([
    row('2026-12-07', '23:57', 'aaaaaa', '水位前一分钟'),
    row('2026-12-07', '23:59', 'bbbbbb', '水位后一分钟'),
    row('2026-12-08', '00:01', 'cccccc', '跨到次日的两分钟后'),
  ]);
  // 水位 23:58。UTC 分量算法会把 23:57/23:59 抬到次日 07:57/07:59，23:57 就会
  // 被误判成「水位之后」——这条断言专门钉本地口径。
  const got = recentDone(guard, doneFile, localMs(2026, 12, 7, 23, 58), 2, localMs(2026, 12, 8, 11, 0));
  assert.deepEqual(texts(got), ['跨到次日的两分钟后', '水位后一分钟']);
});

test('recentDone: 手滑写成未来时间的行不算「刚完成」', () => {
  putArchive([
    row('2099-01-01', '00:00', 'aaaaaa', '填错年份的行'),
    row('2026-12-08', '10:05', 'bbbbbb', '真事'),
  ]);
  const got = recentDone(guard, doneFile, localMs(2026, 12, 8, 9, 0), 2, localMs(2026, 12, 8, 11, 0));
  assert.deepEqual(texts(got), ['真事']);
});

test('recentDone: 归档读失败（路径被换成目录）→ 空数组、不抛', () => {
  fs.rmSync(doneFile, { recursive: true, force: true });
  fs.mkdirSync(doneFile, { recursive: true });
  let got: LedgerEntry[] = [];
  assert.doesNotThrow(() => { got = recentDone(guard, doneFile, 0, 2, Date.now()); });
  assert.deepEqual(got, []);
});

// ---------------------------------------------------------------------------
// 2. buildLedgerDoneHint 拼块
// ---------------------------------------------------------------------------

test('buildLedgerDoneHint: 单条逐字', () => {
  assert.equal(buildLedgerDoneHint([entry('买猫粮')]), '- 买猫粮（2026-12-08 勾掉）');
});

test('buildLedgerDoneHint: 两条按顺序、换行连接；空数组 → null', () => {
  const block = buildLedgerDoneHint([entry('买猫粮'), entry('把旧路由器退掉', '2026-12-07')]);
  assert.equal(block, ['- 买猫粮（2026-12-08 勾掉）', '- 把旧路由器退掉（2026-12-07 勾掉）'].join('\n'));
  assert.equal(buildLedgerDoneHint([]), null);
});

test('buildLedgerDoneHint: 单条整行 30 码点上限——正好 30 留、31 整条丢', () => {
  // 前后缀固定 17 码点（"- " 2 + "（YYYY-MM-DD 勾掉）" 15），所以文本 13 正好 30。
  const fits = buildLedgerDoneHint([entry('一'.repeat(13))]);
  assert.ok(fits !== null);
  assert.equal([...fits].length, 30, '13 码点文本必须正好拼出 30 码点的一行');
  assert.equal(buildLedgerDoneHint([entry('一'.repeat(14))]), null, '14 码点文本整条丢，不截半句');
});

test('buildLedgerDoneHint: 整块 120 码点上限——放不下的整条跳过，后面的短条还能进', () => {
  const long = '一'.repeat(13); // 每条 30 码点
  const block = buildLedgerDoneHint([entry(long), entry(long), entry(long), entry(long), entry('好')]);
  assert.ok(block !== null);
  const lines = block.split('\n');
  assert.equal(lines.length, 4, '前三条 92 码点，第四条 123 会超预算被跳过，第五条的短句仍要进来');
  assert.equal(lines[3], '- 好（2026-12-08 勾掉）');
  assert.ok([...block].length <= 120);
  assert.equal([...block].length, 92 + 19, '预算按码点累加，不含任何隐形字符');
});

test('buildLedgerDoneHint: 上限按码点算，不按 UTF-16 单元（emoji 用例）', () => {
  // 13 个猫 emoji = 13 码点 / 26 个 UTF-16 单元。用 .length 的实现在这里必红。
  const block = buildLedgerDoneHint([entry('🐱'.repeat(13))]);
  assert.ok(block !== null);
  assert.equal([...block].length, 30);
});

// ---------------------------------------------------------------------------
// 3. buildRuminationPrompt 的节形状与老路径字节流
// ---------------------------------------------------------------------------

const BASE_INPUT = {
  digestTact: '此刻在收尾',
  digestTopic: '心跳插件',
  staleLedger: '- 待跟进的一件事（2026-12-01）',
  candidates: 's1: 素材一',
};
const HINT = '- 买猫粮（2026-12-08 勾掉）';

test('节形状逐字：标题 + 固定说明句 + 条目行，紧跟「账本待跟进」之后', () => {
  const prompt = buildRuminationPrompt({ ...BASE_INPUT, recentLedgerDone: HINT });
  const expected = [
    '## 账本待跟进',
    '- 待跟进的一件事（2026-12-01）',
    '## 账本刚完成',
    '（只是提示：不要因此判定项目结案；想结案先问他本人。）',
    HINT,
    '## 素材池候选(id: 内容)',
  ].join('\n');
  assert.ok(prompt.includes(expected), '四行必须紧挨着按这个顺序出现');
  assert.ok(prompt.indexOf('## 账本待跟进') < prompt.indexOf('## 账本刚完成'));
});

test('位置：有沟通边界节时，账本刚完成排它在前面', () => {
  const prompt = buildRuminationPrompt({ ...BASE_INPUT, boundary: ['不喜欢聊股票话题'], recentLedgerDone: HINT });
  assert.ok(prompt.indexOf('## 账本待跟进') < prompt.indexOf('## 账本刚完成'));
  assert.ok(prompt.indexOf('## 账本刚完成') < prompt.indexOf('## 他的沟通边界'));
});

test('null / 空白 / 未传 → 整节不出现，且三种写法的提示词逐字节相同', () => {
  const none = buildRuminationPrompt({ ...BASE_INPUT });
  const nullish = buildRuminationPrompt({ ...BASE_INPUT, recentLedgerDone: null });
  const blank = buildRuminationPrompt({ ...BASE_INPUT, recentLedgerDone: '   ' });
  const empty = buildRuminationPrompt({ ...BASE_INPUT, recentLedgerDone: '' });
  assert.equal(nullish, none);
  assert.equal(blank, none);
  assert.equal(empty, none);
  assert.equal(none.includes('## 账本刚完成'), false);
  assert.equal(none.includes('不要因此判定项目结案'), false);
  // 候选段还在，证明拿到的是同一份完整提示词。
  assert.ok(none.includes('## 素材池候选(id: 内容)'));
});

// ---------------------------------------------------------------------------
// 4. gate.json 的水位字段
// ---------------------------------------------------------------------------

test('水位：ISO 往返；只写 sessionId / lastExclude 都不许把它冲掉', () => {
  const iso = new Date(Date.now() - 60_000).toISOString();
  writeBeatState(guard, workspace(), { lastLedgerDoneHintAt: iso });
  assert.equal(readBeatState(guard, workspace()).lastLedgerDoneHintAt, iso);
  // 轮转 / 首建 / 自愈那四处就是只写 sessionId；排除记忆也每跳都写。
  writeBeatState(guard, workspace(), { sessionId: 'session-home' });
  assert.equal(readBeatState(guard, workspace()).lastLedgerDoneHintAt, iso);
  writeBeatState(guard, workspace(), { lastExclude: [] });
  assert.equal(readBeatState(guard, workspace()).lastLedgerDoneHintAt, iso);
  assert.equal(homeSessionId(guard, workspace()), 'session-home');
});

test('老 gate.json（只有 sessionId / lastExclude）照常工作，新字段读出 undefined', () => {
  saveEncryptedText(guard, gateFilePath(workspace()), JSON.stringify({
    sessionId: 'session-old',
    lastExclude: [{ id: 's1', why: 'sharp' }],
  }));
  const state = readBeatState(guard, workspace());
  assert.equal(state.sessionId, 'session-old');
  assert.deepEqual(state.lastExclude, [{ id: 's1', why: 'sharp' }]);
  assert.equal(state.lastLedgerDoneHintAt, undefined);
  assert.equal(state.lastLedgerDoneHintTexts, undefined, '老 gate.json 没有 texts 字段');
});

test('读侧坏水位：非 ISO / 未来 10 分钟 / 不是字符串，一律当缺失', () => {
  saveEncryptedText(guard, gateFilePath(workspace()), JSON.stringify({ lastLedgerDoneHintAt: '昨天' }));
  assert.equal(readBeatState(guard, workspace()).lastLedgerDoneHintAt, undefined);
  saveEncryptedText(guard, gateFilePath(workspace()), JSON.stringify({
    lastLedgerDoneHintAt: new Date(Date.now() + 600_000).toISOString(),
  }));
  assert.equal(readBeatState(guard, workspace()).lastLedgerDoneHintAt, undefined);
  saveEncryptedText(guard, gateFilePath(workspace()), JSON.stringify({ lastLedgerDoneHintAt: 1712345678 }));
  assert.equal(readBeatState(guard, workspace()).lastLedgerDoneHintAt, undefined);
});

test('lastLedgerDoneHintTexts：往返、去重、≤16 条（≥SCAN_MAX 12）、逐条截到 200 码点', () => {
  const long = '很'.repeat(260);
  const many = [
    ...Array.from({ length: 20 }, (_, i) => '第' + i + '条'),
  ];
  writeBeatState(guard, workspace(), {
    lastLedgerDoneHintTexts: ['甲', '甲', '乙', long, '丙', '丁', ...many] as string[],
  } as never);
  const got = readBeatState(guard, workspace()).lastLedgerDoneHintTexts!;
  assert.equal(got.length, 16, '上限 16 条——必须装得下一整个 SCAN_MAX（12）窗口');
  assert.deepEqual(got.slice(0, 2), ['甲', '乙'], '重复文本只留一份，顺序保持');
  assert.equal([...got[2]!].length, 200, '超长文本按码点截到 200');
  // 另一处只写 sessionId 的调用点不许把它冲掉。
  writeBeatState(guard, workspace(), { sessionId: 'session-home' });
  assert.deepEqual(readBeatState(guard, workspace()).lastLedgerDoneHintTexts, got);
});

test('lastLedgerDoneHintTexts 坏值：非数组 / 全是非字符串 → 读作没有；写侧不抹旧表', () => {
  saveEncryptedText(guard, gateFilePath(workspace()), JSON.stringify({ lastLedgerDoneHintTexts: '甲' }));
  assert.equal(readBeatState(guard, workspace()).lastLedgerDoneHintTexts, undefined);
  saveEncryptedText(guard, gateFilePath(workspace()), JSON.stringify({ lastLedgerDoneHintTexts: [1, null, ''] }));
  assert.equal(readBeatState(guard, workspace()).lastLedgerDoneHintTexts, undefined);
  writeBeatState(guard, workspace(), { lastLedgerDoneHintTexts: ['甲'] });
  writeBeatState(guard, workspace(), { lastLedgerDoneHintTexts: '坏值' as never });
  assert.deepEqual(readBeatState(guard, workspace()).lastLedgerDoneHintTexts, ['甲']);
});

test('写侧非法值不写入：已存水位保留，不被抹成「从没提示过」', () => {
  const iso = new Date(Date.now() - 60_000).toISOString();
  writeBeatState(guard, workspace(), { lastLedgerDoneHintAt: iso });
  writeBeatState(guard, workspace(), { lastLedgerDoneHintAt: '昨天' });
  assert.equal(readBeatState(guard, workspace()).lastLedgerDoneHintAt, iso);
});

// ---------------------------------------------------------------------------
// 5. 端到端：真 beat 走完整条链路
// ---------------------------------------------------------------------------

const POLICY: Policy = {
  heartbeat: { intervalMin: 20, idleMode: false, archiveRotatedHome: false },
  // 冷却归零 / 日上限放宽：本文件要连跑两跳，任一跳被闸门挡成 SILENT 就测不到水位。
  gate: { maxDailySend: 100, cooldownMinutes: 0, quietHours: { start: '00:00', end: '00:00' } },
  browse: { windows: [], minIntervalHours: 4, maxSeedsPerVisit: 5 },
  seeds: {
    maxActive: 50,
    ttlDays: { news: 7, fandom: 7, scene: 3, promise: 30 },
    coldBenchDays: 7,
    archiveCap: 100,
    retireAfterUsed: 3,
    scoreWeights: { freshness: 0.5, unused: 0.3, confidence: 0.2 },
  },
  profile: {
    consolidation: { minIntervalHours: 24, inboxBacklog: 20 },
    partitionCap: 80,
    maxOpsPerRun: 6,
    confidenceCap: { chat: 1, screen: 1, browse: 1 },
    volatileDays: 7,
    stableLowActivityDays: 14,
    psyEnabled: false,
  },
  observe: { maxChars: 200, perBeat: 10 },
  weekly: { enabled: false, keepReports: 4 },
  retention: { envPulseHours: 24, decisionLogDays: 30 },
};

type EventRow = { type: string; data?: unknown };
type AuditEntry = { event?: string; [key: string]: unknown };

function auditEvents(): AuditEntry[] {
  return readAuditLines<AuditEntry>(path.join(workspace().logsDir, 'heartbeat.jsonl'));
}

function seedPool(): void {
  const now = Date.now();
  savePool(guard, seedsFilePath(workspace().dataDir), {
    seq: 1,
    seeds: ['s1', 's2'].map((id) => ({
      id,
      text: id === 's1' ? '素材一的正文甲' : '素材二的正文乙',
      topic: '话题' + id,
      tag: 'news' as const,
      source: 'browse' as const,
      category: 'topic' as const,
      confidence: 0.5,
      protected: false,
      used: 0,
      bornAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 6 * 86_400_000).toISOString(),
      lastUsedAt: null,
      lastEvidenceAt: new Date(now).toISOString(),
      status: 'active' as const,
    })),
  });
}

/** 取出一次 followup 消息里的纯文本（决策轮只发 text 段）。 */
function messageText(message: unknown): string {
  const content = (message as { content?: unknown })?.content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
      ? (part as { text: string }).text
      : ''))
    .join('');
}

/** 真 beat 的最小宿主：home 回答决策 JSON，bound 会话照常出声。 */
function makeHarness(decisionRaw: string, spoken: string): { deps: OrchestratorDeps; decisionPrompts: string[] } {
  const paths = { ...workspace(), assetsDir: path.join(sandbox, 'missing-assets') };
  fs.mkdirSync(paths.settingsDir, { recursive: true });
  fs.writeFileSync(path.join(paths.settingsDir, 'interests.json'), '{"interests":[],"_schedule":{}}', 'utf8');
  const decisionPrompts: string[] = [];

  const homeEvents: EventRow[] = [];
  const home = {
    id: 'hb-home',
    session: { id: 'session-home', events: homeEvents, snapshotEvents: () => homeEvents },
    options: { model: 'test-model' },
    followup: (message: unknown) => { decisionPrompts.push(messageText(message)); },
    whenIdle: async () => {
      homeEvents.push({ type: 'assistant/message', data: { content: [{ type: 'text', text: decisionRaw }] } });
      homeEvents.push({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
    },
    cancel: () => {},
  };

  const boundEvents: EventRow[] = [];
  const bound = {
    id: 'agent-bound',
    session: { id: 'session-bound', events: boundEvents, snapshotEvents: () => boundEvents },
    options: { model: 'test-model' },
    followup: () => {},
    whenIdle: async () => {
      boundEvents.push({ type: 'assistant/message', data: { content: [{ type: 'text', text: spoken }] } });
      boundEvents.push({ type: 'turn/end', data: { reason: { kind: 'completed' } } });
    },
    cancel: () => {},
  };

  const ctx = {
    agents: {
      create: async () => ({ agent: home }),
      resume: async () => ({ agent: bound }),
      roots: () => [],
      get: (id: string) => {
        if (id === 'session-home') return home;
        if (id === 'session-bound') return bound;
        return undefined;
      },
    },
    get: () => undefined,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    effect: (fn: () => unknown) => { fn(); return () => {}; },
  };
  const deps = { ctx, paths, guard, policy: POLICY } as unknown as OrchestratorDeps;
  setRuntime({
    paths,
    guard,
    policy: POLICY,
    flags: {
      statusbarEnabled: () => false,
      timeInjectMin: () => 0,
      idleMode: () => false,
      tokenSaver: () => false,
      visionEngine: () => '',
    },
  });
  return { deps, decisionPrompts };
}

/** 一次真 beat：素材池 s1/s2 + 一个 deliver 绑定目标。 */
async function runBeat(decisionRaw = '{"seed_ids":["s1"]}', spoken = '今天这条素材挺有意思。'): Promise<string[]> {
  seedPool();
  addBinding(guard, workspace().settingsDir, 'session-bound', { deliver: true });
  const harness = makeHarness(decisionRaw, spoken);
  try {
    await beat(harness.deps, 'wake');
  } finally {
    resetRuntimeForTest();
  }
  return harness.decisionPrompts;
}

/** 两分钟前的水位：markDone 的分钟截断最多丢 59 秒，这条一定早于它。 */
function watermarkTwoMinutesAgo(): void {
  writeBeatState(guard, workspace(), { lastLedgerDoneHintAt: new Date(Date.now() - 120_000).toISOString() });
}

test('勾掉一条 → 下一跳提示一次；再下一跳整节消失（同一份 gate.json 连跑两跳）', async () => {
  watermarkTwoMinutesAgo();
  const e = appendEntry(guard, ledgerFile, '把旧路由器退掉', Date.now());
  assert.ok(markDone(guard, ledgerFile, e.id, Date.now()), '账本条目必须真的被勾掉');
  const archived = readLedger(guard, doneFile).entries.find((x) => x.text === '把旧路由器退掉');
  assert.ok(archived, '勾掉的行必须落在归档里');

  const first = await runBeat();
  assert.equal(first.length, 1, '第 1 跳必须真跑到决策轮');
  const prompt = first[0]!;
  assert.ok(prompt.includes('## 账本刚完成'), '勾掉后的下一跳必须带提示');
  assert.ok(prompt.includes('- 把旧路由器退掉（' + archived.date + ' 勾掉）'), '条目文字与勾掉日期逐字进提示');
  assert.ok(prompt.includes('（只是提示：不要因此判定项目结案；想结案先问他本人。）'));

  // 水位推进到本跳：读到的是刚刚（一分钟内）的 ISO。
  const watermark = readBeatState(guard, workspace()).lastLedgerDoneHintAt;
  assert.ok(typeof watermark === 'string', '本跳必须写回水位');
  assert.ok(Math.abs(Date.now() - Date.parse(watermark as string)) < 60_000, '水位必须推进到本跳');

  resetHomeAgent();
  resetConcludeRequested();
  const second = await runBeat();
  assert.equal(second.length, 1, '第 2 跳也要真跑到决策轮（否则「消失」是假绿）');
  assert.equal(second[0]!.includes('## 账本刚完成'), false, '同一条完成只提示一次');
});

test('坏水位（非 ISO / 未来 10 分钟）→ 整节不出现', async () => {
  const e = appendEntry(guard, ledgerFile, '两分钟前勾掉的事', Date.now() - 120_000);
  markDone(guard, ledgerFile, e.id, Date.now() - 120_000);

  saveEncryptedText(guard, gateFilePath(workspace()), JSON.stringify({ lastLedgerDoneHintAt: '昨天' }));
  const first = await runBeat();
  assert.equal(first[0]!.includes('## 账本刚完成'), false, '坏水位当缺失处理，不回显历史');

  // 未来 10 分钟同样是坏值（时钟飘了 / 手编）。水位缺失就 since=now，于是两分钟
  // 前那条自然不算「刚完成」。
  saveEncryptedText(guard, gateFilePath(workspace()), JSON.stringify({
    lastLedgerDoneHintAt: new Date(Date.now() + 600_000).toISOString(),
  }));
  resetHomeAgent();
  resetConcludeRequested();
  const second = await runBeat();
  assert.equal(second[0]!.includes('## 账本刚完成'), false);
});

test('没有勾掉任何东西 → 提示不出现（老路径的提示词不受影响）', async () => {
  const prompts = await runBeat();
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0]!.includes('## 账本刚完成'), false);
  // 待跟进节照旧在：证明读到的是同一份完整提示词。
  assert.ok(prompts[0]!.includes('## 账本待跟进'));
});

/** 落盘一份**非空、含已知字段**的真 projects-state.json（走真实写路径）。 */
function seedProjectsState(): string {
  const at = new Date(Date.now() - 3_600_000).toISOString();
  saveProjectsState(guard, workspace().dataDir, {
    version: 1,
    seq: 7,
    projects: [{
      id: 'proj-keep-me',
      lastBySource: { chat: at },
      lastWanderedAt: null,
      closedAt: null,
      closedBy: null,
      searches: [],
    }],
  });
  return path.join(workspace().dataDir, 'projects-state.json');
}

/** 落盘一行真 journal 记录（走 persistWithJournal 的真追加路径）。 */
function seedJournalLine(): string {
  persistWithJournal(guard, workspace().dataDir, loadProfile(guard, profileFilePath(workspace().dataDir)), {
    runId: 'seed-run-before-hint',
    applied: [],
    rejected: [],
  });
  return journalFilePath(workspace().dataDir);
}

test('只提示不结案（非空基线）：已存在的 projects-state.json / journal 一字节都不许动', async () => {
  // 文件先存在才谈得上「被改写」：不存在时 null === null 的空断言只能抓「新建文件」。
  const projectsFile = seedProjectsState();
  const journalFile = seedJournalLine();
  const projectsBefore = fs.readFileSync(projectsFile, 'utf8');
  const journalBefore = fs.readFileSync(journalFile, 'utf8');
  assert.ok(projectsBefore.length > 0 && journalBefore.length > 0, '基线文件必须非空');
  const loaded = loadProjectsState(guard, workspace().dataDir);
  assert.equal(loaded.ok, true, '基线必须是一份可解析的真状态');
  assert.equal(loaded.state.projects[0]!.id, 'proj-keep-me');

  watermarkTwoMinutesAgo();
  const e = appendEntry(guard, ledgerFile, '只能提示不能结案的事', Date.now());
  assert.equal((await runBeat()).length, 1, '基线跳必须真跑到决策轮');
  const projectsAtBaseline = fs.readFileSync(projectsFile, 'utf8');
  const journalAtBaseline = fs.readFileSync(journalFile, 'utf8');
  const auditBefore = auditEvents().length;

  watermarkTwoMinutesAgo();
  assert.ok(markDone(guard, ledgerFile, e.id, Date.now()));
  resetHomeAgent();
  resetConcludeRequested();
  const prompts = await runBeat();
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0]!.includes('## 账本刚完成'), '本跳必须真的带提示，否则下面的断言是空壳');

  assert.equal(fs.readFileSync(projectsFile, 'utf8'), projectsAtBaseline,
    'projects-state.json 必须逐字节不变（不许被重写 / 推进 seq / 结案）');
  assert.equal(fs.readFileSync(journalFile, 'utf8'), journalAtBaseline,
    'journal 必须逐字节不变（不许新增行）');
  // 注：基线那一跳自己会按正常写路径重写投影（加密随机 IV，字节必然变），所以基准
  // 取「基线跳之后」，只量「勾掉 + 提示」这一跳有没有动它。
  const fresh = auditEvents().slice(auditBefore);
  const forbidden = fresh.filter((r) => /close|wake/i.test(String(r.event)) || r.event === 'conclude_silent_requested');
  assert.deepEqual(forbidden, [], '提示通路不许产生 close / wake / conclude 事件');
});

test('同一分钟窗口：水位之后同分钟内勾掉的行也必须提示一次，且下一跳消失', async () => {
  // markDone 只到分钟精度、水位是毫秒：18:20:40 勾掉的行会戳成 18:20:00，早于
  // 「上一跳 18:20:00.300 写的水位」。只比时间戳就会永久漏掉这一条——文本去重补窗口。
  const nowMs = Date.now();
  const minuteStart = Math.floor(nowMs / 60_000) * 60_000;
  const e = appendEntry(guard, ledgerFile, '同一分钟内勾掉的那件事', nowMs);
  assert.ok(markDone(guard, ledgerFile, e.id, nowMs));
  // 水位设成「本分钟开头 + 300ms」：行戳（分钟截断）一定早于它。
  writeBeatState(guard, workspace(), { lastLedgerDoneHintAt: new Date(minuteStart + 300).toISOString() });
  // 行戳是分钟截断的，一定早于 minuteStart+300 —— 这正是旧实现会漏掉的那种行。
  const stamped = readLedger(guard, doneFile).entries.find((x) => x.text === '同一分钟内勾掉的那件事')!;
  assert.equal(new Date(minuteStart + 300) >= new Date(minuteStart), true);
  assert.ok(stamped, '被勾掉的行必须在归档里');

  const first = await runBeat();
  assert.equal(first.length, 1);
  assert.ok(first[0]!.includes('## 账本刚完成'), '同分钟内勾掉的条目也必须提示（不许因分钟截断静默丢掉）');
  assert.ok(first[0]!.includes('同一分钟内勾掉的那件事'));
  assert.deepEqual(readBeatState(guard, workspace()).lastLedgerDoneHintTexts, ['同一分钟内勾掉的那件事'],
    '本跳必须把窗口里的文本记进去');

  resetHomeAgent();
  resetConcludeRequested();
  const second = await runBeat();
  assert.equal(second.length, 1);
  assert.equal(second[0]!.includes('## 账本刚完成'), false, '文本去重后同一条只提示一次');
});

test('fail-open：归档文件被换成目录 → 心跳照跑、无提示、不抛', async () => {
  watermarkTwoMinutesAgo();
  const e = appendEntry(guard, ledgerFile, '归档会坏掉的一条', Date.now());
  markDone(guard, ledgerFile, e.id, Date.now());
  fs.rmSync(doneFile, { recursive: true, force: true });
  fs.mkdirSync(doneFile, { recursive: true });
  assert.doesNotThrow(() => recentDone(guard, doneFile, 0, 2, Date.now()));

  const prompts = await runBeat();
  assert.equal(prompts.length, 1, '归档读失败也不许阻断心跳');
  assert.equal(prompts[0]!.includes('## 账本刚完成'), false);
});

// ---------------------------------------------------------------------------
// 6. a3：一次勾掉多条（同分钟 / 稳态 / 超长条目）——一条都不许丢，也不许重播
// ---------------------------------------------------------------------------

/** 连跑 n 跳，返回每一跳的决策轮提示词（每跳都必须真跑到决策轮）。 */
async function runBeats(n: number): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < n; i += 1) {
    if (i > 0) {
      resetHomeAgent();
      resetConcludeRequested();
    }
    const prompts = await runBeat();
    assert.equal(prompts.length, 1, "第 " + (i + 1) + " 跳必须真跑到决策轮（否则「没提示」是假绿）");
    out.push(prompts[0]!);
  }
  return out;
}

/** 提示块里的条目行（到非条目行为止）。 */
function hintLines(prompt: string): string[] {
  const start = prompt.indexOf('## 账本刚完成');
  if (start < 0) return [];
  const lines = prompt.slice(start).split('\n');
  const out: string[] = [];
  // [0] 标题、[1] 固定说明句，从 [2] 起是条目行。
  for (const line of lines.slice(2)) {
    if (!line.startsWith('- ')) break;
    out.push(line);
  }
  return out;
}

/** 从条目行里取回正文（"- 正文（YYYY-MM-DD 勾掉）"）。 */
function lineText(line: string): string {
  const rest = line.slice(2);
  const at = rest.lastIndexOf('（');
  return at < 0 ? rest : rest.slice(0, at);
}

/** 账本条目 append + 勾掉（whenMs 同时决定归档行戳的分钟）。 */
function complete(text: string, whenMs: number): void {
  const e = appendEntry(guard, ledgerFile, text, whenMs);
  assert.ok(markDone(guard, ledgerFile, e.id, whenMs), "账本条目必须真的被勾掉：" + text);
}

test('planLedgerDoneHint：时间正序选条、最多 2 条、剩余进 pending、超长进 dropped', () => {
  // 入参约定 = recentDone 的返回序（最新在前），plan 内部翻成时间正序再选条。
  const many = ['第五条', '第四条', '第三条', '第二条', '第一条'].map((t, i) => entry(t, '2026-12-0' + (5 - i)));
  const plan = planLedgerDoneHint(many);
  assert.deepEqual(texts(plan.shown), ['第一条', '第二条'], '先补最早的，最多两条');
  assert.deepEqual(texts(plan.pending), ['第三条', '第四条', '第五条'], '没轮到的留在 pending');
  assert.deepEqual(plan.dropped, [], '没有超长条目时 dropped 为空');
  assert.equal(plan.block, '- 第一条（2026-12-01 勾掉）\n- 第二条（2026-12-02 勾掉）');
  // 一条都没有可展示时 block 必须是 null（水位不推进就靠这个信号）。
  const none = planLedgerDoneHint([entry('一'.repeat(24))]);
  assert.equal(none.block, null);
  assert.equal(none.shown.length, 0);
});

test('同分钟 5 条：分跳 2 + 2 + 1 全部提示一次，一条都不丢也不重播', async () => {
  watermarkTwoMinutesAgo();
  const now = Date.now();
  const all = ['同分钟一', '同分钟二', '同分钟三', '同分钟四', '同分钟五'];
  for (const t of all) complete(t, now);
  const prompts = await runBeats(4);
  const perBeat = prompts.map(hintLines);
  assert.deepEqual(perBeat.map((l) => l.length), [2, 2, 1, 0], '每跳最多 2 条，分三跳补齐');
  const shown = perBeat.flat().map(lineText);
  assert.equal(shown.length, 5, '5 条必须全部提示过（a2 只提示 2 条）');
  assert.equal(new Set(shown).size, 5, "同一条不许重播");
  assert.deepEqual([...shown].sort(), [...all].sort(), '提示的正是这五条');
  assert.equal(prompts[3]!.includes('## 账本刚完成'), false, '第四跳已经没得提示了');
});

test('同分钟 6 条：2 + 2 + 2 全部提示一次', async () => {
  watermarkTwoMinutesAgo();
  const now = Date.now();
  const all = ['六条一', '六条二', '六条三', '六条四', '六条五', '六条六'];
  for (const t of all) complete(t, now);
  const prompts = await runBeats(4);
  const perBeat = prompts.map(hintLines);
  assert.deepEqual(perBeat.map((l) => l.length), [2, 2, 2, 0], '三跳各 2 条');
  const shown = perBeat.flat().map(lineText);
  assert.equal(new Set(shown).size, 6);
  assert.deepEqual([...shown].sort(), [...all].sort());
});

test('稳态（水位 2 分钟以前）连勾 3 条：2 + 1，第三条不许被新水位甩掉', async () => {
  const now = Date.now();
  writeBeatState(guard, workspace(), { lastLedgerDoneHintAt: new Date(now - 240_000).toISOString() });
  complete('稳态一', now - 180_000);
  complete('稳态二', now - 120_000);
  complete('稳态三', now - 60_000);
  const prompts = await runBeats(3);
  const perBeat = prompts.map(hintLines);
  assert.deepEqual(perBeat.map((l) => l.length), [2, 1, 0], '分两跳补齐');
  assert.deepEqual(perBeat[0]!.map(lineText), ['稳态一', '稳态二'], '先补最早的');
  assert.equal(lineText(perBeat[1]![0]!), '稳态三', '水位只推进到最后一条真正展示的条目，剩下的下跳才补得到');
});

test('整行超长（41 码点）的条目只记一次不重试，其余短条照常提示', async () => {
  const now = Date.now();
  writeBeatState(guard, workspace(), { lastLedgerDoneHintAt: new Date(now - 240_000).toISOString() });
  const longText = '一'.repeat(24);
  complete(longText, now - 180_000);
  complete('短甲', now - 120_000);
  complete('短乙', now - 60_000);
  const prompts = await runBeats(2);
  assert.deepEqual(hintLines(prompts[0]!).map(lineText), ['短甲', '短乙'], '超长条目不占位置，后面的短条照常提示');
  assert.equal(prompts[0]!.includes(longText), false, '超长整条丢弃，不许截半句塞进去');
  const seenTexts = readBeatState(guard, workspace()).lastLedgerDoneHintTexts ?? [];
  assert.ok(seenTexts.includes(longText), '永久不可展示的条目必须一次性记账，否则每跳都重试一遍');
  assert.equal(prompts[1]!.includes('## 账本刚完成'), false, '第二跳不许再试一次');
});

test('一跳最多提示 2 条：窗口里 4 条也只进 2 条，剩下 2 条留给下一跳', async () => {
  watermarkTwoMinutesAgo();
  const now = Date.now();
  for (const t of ['甲条', '乙条', '丙条', '丁条']) complete(t, now);
  const prompts = await runBeats(3);
  const perBeat = prompts.map(hintLines);
  assert.deepEqual(perBeat.map((l) => l.length), [2, 2, 0], '每跳 2 条');
  assert.equal(perBeat.flat().length, 4);
});

test('去重表 >=2 条时真在去重：两条都在窗口且都已记账 -> 一条都不出现', async () => {
  watermarkTwoMinutesAgo();
  const now = Date.now();
  complete('去重甲', now);
  complete('去重乙', now);
  writeBeatState(guard, workspace(), { lastLedgerDoneHintTexts: ['去重甲', '去重乙'] });
  const first = await runBeat();
  assert.equal(first.length, 1);
  assert.equal(first[0]!.includes('## 账本刚完成'), false, '两条都提示过了，不许重播');
  assert.deepEqual(readBeatState(guard, workspace()).lastLedgerDoneHintTexts, ['去重甲', '去重乙'], '没有新条目时旧表原样保留');
});

test('本跳没有提示就一个字都不写：旧表保留 -> 下一跳不重播', async () => {
  const now = Date.now();
  const watermark = new Date(now - 240_000).toISOString();
  writeBeatState(guard, workspace(), { lastLedgerDoneHintAt: watermark });
  complete('已经提示过的事', now - 60_000);
  writeBeatState(guard, workspace(), { lastLedgerDoneHintTexts: ['已经提示过的事'] });
  const prompts = await runBeats(2);
  assert.equal(prompts[0]!.includes('## 账本刚完成'), false, '唯一的候选已在旧表里');
  const state = readBeatState(guard, workspace());
  assert.deepEqual(state.lastLedgerDoneHintTexts, ['已经提示过的事'], '本跳没有可记的，旧表不许被写成空');
  assert.equal(state.lastLedgerDoneHintAt, watermark, '水位也不许被 now 硬推');
  assert.equal(prompts[1]!.includes('## 账本刚完成'), false, '抹了旧表就会重播');
});

test('SCAN_MAX 必须覆盖整个窗口：最新那条已提示时，其余 3 条候选要补 2 条', async () => {
  const now = Date.now();
  writeBeatState(guard, workspace(), { lastLedgerDoneHintAt: new Date(now - 300_000).toISOString() });
  complete('扫描甲', now - 240_000);
  complete('扫描乙', now - 180_000);
  complete('扫描丙', now - 120_000);
  complete('扫描丁', now - 60_000);
  writeBeatState(guard, workspace(), { lastLedgerDoneHintTexts: ['扫描丁'] });
  const first = await runBeat();
  assert.equal(hintLines(first[0]!).map(lineText).join(','), '扫描甲,扫描乙', 'SCAN_MAX=1 时窗口只剩已提示的丁，整节消失（本用例会红）');
});

test('去重要在选条之前：最旧那条已提示时，仍要补满 2 条', async () => {
  const now = Date.now();
  writeBeatState(guard, workspace(), { lastLedgerDoneHintAt: new Date(now - 300_000).toISOString() });
  complete('补甲', now - 240_000);
  complete('补乙', now - 180_000);
  complete('补丙', now - 120_000);
  writeBeatState(guard, workspace(), { lastLedgerDoneHintTexts: ['补甲'] });
  const first = await runBeat();
  assert.equal(hintLines(first[0]!).map(lineText).join(','), '补乙,补丙', '若先选条再去重，就只剩补乙一条');
});

