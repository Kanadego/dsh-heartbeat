// issue #16 (2026-12-13): the delivery prompt hard-requires seed_report on
// every hop, but the engine-room allow list is built from a separate constant.
// A default install therefore had 「必须调用」 against a whitelist without the
// tool: seed_report.jsonl stopped growing and every hop was scored as
// un-reported. This test pins the invariant — every tool the prompt TELLS the
// model to call must actually be callable — so the next added requirement
// cannot drift out of the allow list again (delete seed_report from
// ENGINE_ROOM_EXTRA_TOOLS and this file goes red).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENGINE_ROOM_EXTRA_TOOLS } from '../src/core/orchestrator/home/person-tools.js';
import { buildEngineRoomAllowList, parseExtraTools } from '../src/core/orchestrator/home/agent-runtime.js';
import {
  REPORT_DECLARE,
  SILENCE_DECLARE,
  SILENCE_DECLARE_CONCLUDE,
} from '../src/core/material.js';

/** Every 「调用一次 <tool>」 requirement found in the delivery prompts. */
function requiredTools(): string[] {
  const texts = [REPORT_DECLARE, SILENCE_DECLARE, SILENCE_DECLARE_CONCLUDE];
  const names = new Set<string>();
  for (const text of texts) {
    for (const m of text.matchAll(/调用一次\s*([a-z][a-z0-9_]*)/g)) names.add(m[1]!);
  }
  return [...names];
}

/** The global layer a default install actually has (seed_report IS registered
 *  globally — the bug was the allow list, not the registration). */
const GLOBAL_NAMES = ['web_search', 'compress', 'decompress', 'acp_status', 'seed_report', 'ledger', 'excerpt'];

test('the delivery prompt still requires seed_report (guard is not vacuous)', () => {
  assert.ok(requiredTools().includes('seed_report'));
});

test('every tool the delivery prompt requires is in the engine-room allow list', () => {
  const allowed = new Set(buildEngineRoomAllowList(GLOBAL_NAMES, []));
  for (const name of requiredTools()) {
    assert.ok(allowed.has(name), `prompt requires ${name} but the engine room cannot call it`);
  }
});

test('index.ts 接线：extraTools 走 parseExtraTools，不自己复制一份切分逻辑', () => {
  // 沿用本仓库的取舍（见 tools-compat 的「index.ts 接线」用例）：deps 是 apply()
  // 的局部变量，够到它要把整个宿主搬进测试，所以这一行用源码级断言钉住——
  // 把实现改回内联 .split(',') 时这条会红。
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = fs.readFileSync(path.join(here, '..', 'src', 'index.ts'), 'utf8');
  assert.ok(src.includes('parseExtraTools(config.extraTools)'), 'index.ts 必须把 extraTools 交给 parseExtraTools');
  assert.equal(src.includes("config.extraTools ?? '').split"), false, 'index.ts 不许再私自切分 extraTools');
});

test('parseExtraTools: composition-entry string -> names, with no empty entry', () => {
  assert.deepEqual(parseExtraTools('seed_report'), ['seed_report']);
  assert.deepEqual(parseExtraTools(' seed_report , , notepad '), ['seed_report', 'notepad']);
  assert.deepEqual(parseExtraTools(''), []);
  assert.deepEqual(parseExtraTools(undefined), []);
  assert.deepEqual(parseExtraTools(null), []);
});

test('ENGINE_ROOM_EXTRA_TOOLS carries seed_report; extraTools still extends the list', () => {
  assert.ok(ENGINE_ROOM_EXTRA_TOOLS.includes('seed_report'));
  const list = buildEngineRoomAllowList([...GLOBAL_NAMES, 'my_custom_tool'], ['my_custom_tool']);
  assert.ok(list.includes('my_custom_tool'));
  assert.ok(list.includes('seed_report'));
});
