// 批次8b · s1：gate.json 的跨跳 exclude 记忆。
//
// 最容易回归的一坑不是「写不进」，而是「被顺手冲掉」：home/agent-runtime.ts 里
// 四处 `writeBeatState(guard, paths, { sessionId })`（轮转 / 首建 / 自愈 / 降级）
// 只传 sessionId，整文件覆写就会把 lastExclude 清空——然后下一跳的风格提示
// 永远为空。所以这里第一条用例就是「先写 lastExclude，再只写 sessionId」。
//
// 第二条纪律是「读永远不抛」：文件缺失 / 不是 JSON / 形状不对，一律回 []。
import { sandboxDir } from './_sandbox.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initWorkspace, resetWorkspaceForTest, workspace } from '../src/core/paths.js';
import { createPathGuard } from '../src/core/path-guard.js';
import { saveEncryptedText } from '../src/vault/vault.js';
import {
  gateFilePath,
  homeSessionId,
  readBeatState,
  readLastExclude,
  writeBeatState,
} from '../src/core/orchestrator/home/beat-state.js';

let sandbox = '';
let guard: ReturnType<typeof createPathGuard>;

beforeEach(() => {
  sandbox = sandboxDir('hb-lastexclude-');
  process.env.HEARTBEAT_DATA_DIR = path.join(sandbox, 'data');
  resetWorkspaceForTest();
  initWorkspace();
  guard = createPathGuard(workspace().dataDir);
});

after(() => {
  delete process.env.HEARTBEAT_DATA_DIR;
  resetWorkspaceForTest();
});

/** 覆盖 gate.json 的原始文本（用来造坏形状）。 */
function putRaw(text: string): void {
  saveEncryptedText(guard, gateFilePath(workspace()), text);
}

test('写后读回:lastExclude 原样往返', () => {
  writeBeatState(guard, workspace(), { lastExclude: [{ id: 's1', why: 'sharp' }, { id: 's2', why: 'flat' }] });
  assert.deepEqual(readLastExclude(guard, workspace()), [
    { id: 's1', why: 'sharp' },
    { id: 's2', why: 'flat' },
  ]);
  assert.deepEqual(readBeatState(guard, workspace()).lastExclude, [
    { id: 's1', why: 'sharp' },
    { id: 's2', why: 'flat' },
  ]);
});

test('合并语义:只传 sessionId 不许冲掉 lastExclude（本单最容易回归的坑）', () => {
  writeBeatState(guard, workspace(), { sessionId: 'session-home-a' });
  writeBeatState(guard, workspace(), { lastExclude: [{ id: 's1', why: 'repeat' }] });
  // 轮转 / 首建 / 自愈四处就是这一种写法。
  writeBeatState(guard, workspace(), { sessionId: 'session-home-b' });
  assert.equal(homeSessionId(guard, workspace()), 'session-home-b', 'sessionId 更新了');
  assert.deepEqual(readLastExclude(guard, workspace()), [{ id: 's1', why: 'repeat' }], 'lastExclude 还在');

  // 反向:只写 lastExclude 也不许把 sessionId 抹掉。
  writeBeatState(guard, workspace(), { lastExclude: [{ id: 's3', why: 'offTopic' }] });
  assert.equal(homeSessionId(guard, workspace()), 'session-home-b');
  assert.deepEqual(readLastExclude(guard, workspace()), [{ id: 's3', why: 'offTopic' }]);
});

test('显式写空数组 = 清空上一跳的旧提示', () => {
  writeBeatState(guard, workspace(), { sessionId: 'session-home', lastExclude: [{ id: 's1', why: 'flat' }] });
  writeBeatState(guard, workspace(), { lastExclude: [] });
  assert.deepEqual(readLastExclude(guard, workspace()), []);
  assert.equal(readBeatState(guard, workspace()).lastExclude, undefined);
  assert.equal(homeSessionId(guard, workspace()), 'session-home', '清空 lastExclude 不碰 sessionId');
});

test('清洗:非法 why 丢、空白 id 丢、id trim、重复 id 去重', () => {
  writeBeatState(guard, workspace(), {
    lastExclude: [
      { id: '  s1  ', why: 'offTopic' }, // trim 成 s1
      { id: 's1', why: 'sharp' }, // 重复 id → 留首个
      { id: 's2', why: 'nonsense' }, // 非法 why → 整条丢
      { id: '   ', why: 'repeat' }, // 空白 id → 丢
      { id: '', why: 'flat' },
      { id: 42 as unknown as string, why: 'flat' }, // 非字符串 id → 丢
      { id: 's3', why: 'flat' },
    ] as never,
  });
  assert.deepEqual(readLastExclude(guard, workspace()), [
    { id: 's1', why: 'offTopic' },
    { id: 's3', why: 'flat' },
  ]);
});

// R2（打回 a1）：期望值必须是**字面量 8**，不能跟着 LAST_EXCLUDE_MAX 走——
// 那样把常量从 8 改成 9 或 80，输入和断言一起漂移，全量测试仍然全绿（测试员
// M10 / 主审 M4 各自独立复现）。输入也写死 12 条，不从常量推。
test('上限:12 条合法 claim 只留前 8 条，顺序保留（字面量 8）', () => {
  const twelve = Array.from({ length: 12 }, (_, i) => ({ id: 's' + (i + 1), why: 'repeat' as const }));
  writeBeatState(guard, workspace(), { lastExclude: twelve });
  const back = readLastExclude(guard, workspace());
  assert.equal(back.length, 8, 'the stored cap is exactly 8 entries');
  assert.deepEqual(back.map((c) => c.id), ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8']);
  // 读盘路径也要独立截到 8：绕过 writeBeatState 直接写 12 条进容器。
  putRaw(JSON.stringify({ lastExclude: twelve }));
  const readBack = readLastExclude(guard, workspace());
  assert.equal(readBack.length, 8, 'the read path caps at 8 on its own');
  assert.deepEqual(readBack.map((c) => c.id), ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8']);
});

test('上限:只有 3 条时不截断（字面量 3）', () => {
  writeBeatState(guard, workspace(), {
    lastExclude: [
      { id: 's1', why: 'offTopic' },
      { id: 's2', why: 'sharp' },
      { id: 's3', why: 'flat' },
    ],
  });
  const back = readLastExclude(guard, workspace());
  assert.equal(back.length, 3);
  assert.deepEqual(back, [
    { id: 's1', why: 'offTopic' },
    { id: 's2', why: 'sharp' },
    { id: 's3', why: 'flat' },
  ]);
});

test('文件缺失 → [] 且不抛', () => {
  assert.equal(fs.existsSync(gateFilePath(workspace())), false);
  assert.deepEqual(readLastExclude(guard, workspace()), []);
  assert.deepEqual(readBeatState(guard, workspace()), {});
  assert.equal(homeSessionId(guard, workspace()), null);
});

test('文件损坏（不是 JSON）→ [] 且不抛', () => {
  putRaw('not json at all');
  assert.deepEqual(readLastExclude(guard, workspace()), []);
  assert.deepEqual(readBeatState(guard, workspace()), {});
  // 坏文件还能被下一次写入修好：合并不抛、结果可读。
  writeBeatState(guard, workspace(), { sessionId: 'session-home' });
  assert.equal(homeSessionId(guard, workspace()), 'session-home');
});

test('形状不对（数组 / 字符串 / lastExclude 非数组）→ [] 且不抛', () => {
  putRaw(JSON.stringify(['s1']));
  assert.deepEqual(readLastExclude(guard, workspace()), []);
  assert.deepEqual(readBeatState(guard, workspace()), {});

  putRaw('"just a string"');
  assert.deepEqual(readLastExclude(guard, workspace()), []);
  assert.equal(readBeatState(guard, workspace()).sessionId, undefined);

  putRaw(JSON.stringify({ sessionId: 'session-home', lastExclude: 's1' }));
  assert.deepEqual(readLastExclude(guard, workspace()), []);
  assert.equal(homeSessionId(guard, workspace()), 'session-home', '坏 lastExclude 不连累 sessionId');

  putRaw(JSON.stringify({ sessionId: 'session-home', lastExclude: [null, 7, 's1', { why: 'sharp' }, { id: 's2', why: 'sharp' }] }));
  assert.deepEqual(readLastExclude(guard, workspace()), [{ id: 's2', why: 'sharp' }], '能救回来的那条要救回来');
});

test('读盘清洗同样生效:手改 gate.json 写进非法码也读不出非法 why', () => {
  putRaw(JSON.stringify({ lastExclude: [{ id: 's1', why: 'whatever' }, { id: 's2', why: 'sharp' }] }));
  assert.deepEqual(readLastExclude(guard, workspace()), [{ id: 's2', why: 'sharp' }]);
});
