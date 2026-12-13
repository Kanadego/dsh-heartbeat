// 宿主 tools 服务兼容层测试（v2.5.0：DSH 0.2.3-alpha.3）。
//
// 两代宿主的 tools 服务形状完全不同（已实测）：rc5 有 schemas(scope) 且
// register 吃 ToolRegistrationOptions；a3 删掉 schemas、读可见工具靠
// getAll(scope)，register 只收一个参数（多传的第二个参数被静默忽略、不抛错）。
// 这里用假对象把两种形状钉住，不依赖真宿主。
//
// 变异判据（删掉哪一行会让哪条红）：
// ① M1：listVisibleToolNames 去掉 getAll 分支（只认 schemas）→
//    「a3 形状：...走 getAll」与「接线 1：a3 名字喂 allow 名单」两条红：
//    a3 上 schemas 不存在，名字列表退化成 []，ENGINE_ROOM_EXTRA_TOOLS 全丢；
// ② M2：supportsRegistrationOptions 恒 true → planToolRegistration 的 a3 用例红
//    （passOptions 应为 false、whenUnsupportedEvent 应带出来），即 index.ts 上
//    「传了 when 但宿主忽略、且无审计」的静默路径复活；
// ③ M3：supportsRegistrationOptions 恒 false → rc5 用例红（passOptions 应为
//    true、whenUnsupportedEvent 应为 null）——证明 rc5 行为没被兼容层改掉；
// ④ M4：listVisibleTools 不吞异常（去掉 try/catch）→ 「schemas 抛错」与
//    「getAll 抛错」两条红（测试进程里直接抛出）；
// ⑤ M5：listVisibleToolNames 的取值口径加过滤/改名 → 名字顺序/空串断言红
//    （rc5 的 visibleGlobal= 审计行逐字不变靠这条守着）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  detectToolsApi,
  executeToolRegistration,
  listVisibleToolNames,
  listVisibleTools,
  personFallbackMode,
  planToolRegistration,
  registerPersonToolsFallback,
  supportsRegistrationOptions,
} from '../src/host/tools-compat.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildEngineRoomAllowList, makeHomeSetup, pinEngineRoomTools } from '../src/core/orchestrator.js';
// R24：live-reuse 重挂路径（schema 与本单同源，但走 ensureAgent 的复用分支）。
import { ensureAgent, rePinReusedAgent, resetHomeAgent } from '../src/core/orchestrator/home/agent-runtime.js';
import { writeBeatState } from '../src/core/orchestrator/home/beat-state.js';
import { initWorkspace, workspace } from '../src/core/paths.js';
import { createPathGuard } from '../src/core/path-guard.js';
import { sandboxDir } from './_sandbox.js';
import { apply } from '../src/index.js';
import { resetRuntimeForTest } from '../src/core/runtime.js';
import { resetWorkspaceForTest } from '../src/core/paths.js';
import { ENGINE_ROOM_EXTRA_TOOLS } from '../src/core/orchestrator/home/person-tools.js';

/** rc5 形状：schemas(scope) 读可见工具 + register(def, options) 吃第二个参数。 */
function rc5Tools(rows: { name?: string }[] = [{ name: 'corrections' }, { name: 'compress' }]) {
  const schemasCalls: unknown[][] = [];
  const registerCalls: unknown[][] = [];
  const tools = {
    schemas(scope?: unknown) {
      schemasCalls.push([scope]);
      return rows;
    },
    register(definition: unknown, options?: unknown) {
      registerCalls.push([definition, options]);
      return () => {};
    },
    restrict(_filter: unknown) { return undefined; },
  };
  return { tools, schemasCalls, registerCalls };
}

/** a3 形状：getAll(scope) 读可见工具 + register(def) 只收一个参数。 */
function a3Tools(rows: { name?: string }[] = [{ name: 'corrections' }, { name: 'compress' }]) {
  const getAllCalls: unknown[][] = [];
  const registerCalls: unknown[][] = [];
  const tools = {
    getAll(scope?: unknown) {
      getAllCalls.push([scope]);
      return rows;
    },
    get(_name: string) { return undefined; },
    register(definition: unknown) {
      // 第二个参数在 a3 直接被忽略（不抛错）——这正是不能靠 try/catch 探测的原因。
      registerCalls.push([definition]);
      return () => {};
    },
  };
  return { tools, getAllCalls, registerCalls };
}

// ── 能力判定 ─────────────────────────────────────────────────────────────

test('rc5 形状：detectToolsApi=legacy-schemas，supportsRegistrationOptions=true，listVisibleToolNames 走 schemas 且只调一次', () => {
  const { tools, schemasCalls } = rc5Tools();
  assert.equal(detectToolsApi(tools), 'legacy-schemas');
  assert.equal(supportsRegistrationOptions(tools), true, 'rc5 吃 ToolRegistrationOptions');
  assert.deepEqual(listVisibleToolNames(tools), ['corrections', 'compress']);
  assert.equal(schemasCalls.length, 1, 'schemas 只能读一次（rc5 的调用次数不许变）');
  assert.deepEqual(schemasCalls[0], [undefined], '无 scope 参数 = 全局视图，不许传别的东西');
});

test('a3 形状：detectToolsApi=registry-getAll，supportsRegistrationOptions=false，listVisibleToolNames 走 getAll（M1）', () => {
  const { tools, getAllCalls, schemasCalls } = a3Tools() as ReturnType<typeof a3Tools> & { schemasCalls?: never };
  assert.equal(detectToolsApi(tools), 'registry-getAll');
  assert.equal(supportsRegistrationOptions(tools), false, 'a3 的 register 只收一个参数');
  assert.deepEqual(listVisibleToolNames(tools), ['corrections', 'compress']);
  assert.equal(getAllCalls.length, 1, 'getAll 只读一次');
  assert.deepEqual(getAllCalls[0], [undefined]);
  assert.equal(schemasCalls, undefined, 'a3 没有 schemas，不该有别的读法被调用');
});

test('读法绑定回宿主对象（this）：a3 getAll 读 this 上的层', () => {
  const host = {
    rows: [{ name: 'ledger' }, { name: 'notepad' }],
    getAll(_scope?: unknown) { return this.rows; },
    register(_definition: unknown) { return () => {}; },
  };
  assert.deepEqual(listVisibleToolNames(host), ['ledger', 'notepad']);
});

test('带 scope 读取：作用域参数原样透传（rc5 与 a3 同口径）', () => {
  const rc5 = rc5Tools([{ name: 'web_search' }]);
  const scope = { agent: 'engine-room' };
  assert.deepEqual(listVisibleToolNames(rc5.tools, scope), ['web_search']);
  assert.deepEqual(rc5.schemasCalls[0], [scope]);

  const a3 = a3Tools([{ name: 'web_search' }]);
  assert.deepEqual(listVisibleToolNames(a3.tools, scope), ['web_search']);
  assert.deepEqual(a3.getAllCalls[0], [scope]);
});

// ── fail-open（启动路径：读不到就是读不到，绝不抛）──────────────────────

test('空对象 / null / undefined / 原始值：detectToolsApi=none，列表为空，不抛', () => {
  for (const host of [{}, null, undefined, 0, 'tools', true]) {
    assert.equal(detectToolsApi(host), 'none');
    assert.equal(supportsRegistrationOptions(host), false);
    assert.deepEqual(listVisibleTools(host), []);
    assert.deepEqual(listVisibleToolNames(host), []);
  }
});

test('schemas 抛错：listVisibleTools/listVisibleToolNames 吞掉并返回空（M4）', () => {
  const host = {
    schemas(): { name?: string }[] { throw new Error('schema read exploded'); },
    register(_d: unknown, _o?: unknown) { return () => {}; },
  };
  assert.equal(detectToolsApi(host), 'legacy-schemas', '形状判定不受读失败影响');
  assert.doesNotThrow(() => listVisibleTools(host));
  assert.deepEqual(listVisibleTools(host), []);
  assert.deepEqual(listVisibleToolNames(host), []);
});

test('getAll 抛错：同样吞掉并返回空（M4）', () => {
  const host = {
    getAll(): readonly unknown[] { throw new Error('getAll exploded'); },
    register(_d: unknown) { return () => {}; },
  };
  assert.equal(detectToolsApi(host), 'registry-getAll');
  assert.doesNotThrow(() => listVisibleTools(host));
  assert.deepEqual(listVisibleTools(host), []);
  assert.deepEqual(listVisibleToolNames(host), []);
});

test('getAll 返回非数组（undefined / 对象 / 字符串 / null）：一律 []', () => {
  for (const value of [undefined, null, 'tools', { name: 'x' }, 42]) {
    const host = { getAll: () => value as unknown as readonly unknown[], register(_d: unknown) { return () => {}; } };
    assert.deepEqual(listVisibleTools(host), [], `getAll 返回 ${String(value)} 时必须 []`);
    assert.deepEqual(listVisibleToolNames(host), []);
  }
});

test('schemas 返回非数组：同样 []（rc5 的 ?? [] 语义）', () => {
  const host = { schemas: () => undefined as unknown as { name?: string }[], register(_d: unknown, _o?: unknown) { return () => {}; } };
  assert.deepEqual(listVisibleTools(host), []);
});

test('名字口径与 rc5 改造前逐字一致：缺 name 的条目落空串、不过滤不排序（M5）', () => {
  const host = rc5Tools([{ name: 'z_tool' }, {}, { name: 'a_tool' }]);
  assert.deepEqual(listVisibleToolNames(host.tools), ['z_tool', '', 'a_tool']);
});

// ── 接线点 1：断裂 1（allow 名单退化成只有 web_search）──────────────────

test('接线 1：a3 形状取出的名字喂 buildEngineRoomAllowList，ENGINE_ROOM_EXTRA_TOOLS 全部回归', () => {
  // 真要出现 web_search 得靠 preset 行（这里只验 allow 名单本身）；
  // a3 上改造前 schemas 不存在 → names=[] → allow 只剩 web_search。
  // issue #16: a default install ALSO has seed_report globally; the fake host
  // must expose every tool the allow list is expected to carry.
  const { tools } = a3Tools([
    { name: 'corrections' },
    { name: 'compress' },
    { name: 'decompress' },
    { name: 'acp_status' },
    { name: 'seed_report' },
  ]);
  const names = listVisibleToolNames(tools);
  const allow = buildEngineRoomAllowList(names, []);
  for (const extra of ENGINE_ROOM_EXTRA_TOOLS) {
    assert.ok(allow.includes(extra), `a3 上 ${extra} 必须回到引擎室 allow 名单（断裂 1）`);
  }
  assert.deepEqual(allow, ['web_search', ...ENGINE_ROOM_EXTRA_TOOLS], '顺序仍由 ENGINE_ROOM_EXTRA_TOOLS 决定');
  // 对照组：拿不到名字（即断裂 1 的现场）只剩 web_search。
  assert.deepEqual(buildEngineRoomAllowList([]), ['web_search']);
});

test('接线 1（补）：rc5 形状走同一条 allow 名单，结果与 a3 一致', () => {
  const { tools } = rc5Tools([{ name: 'compress' }, { name: 'decompress' }, { name: 'acp_status' }, { name: 'seed_report' }]);
  assert.deepEqual(
    buildEngineRoomAllowList(listVisibleToolNames(tools), []),
    ['web_search', ...ENGINE_ROOM_EXTRA_TOOLS],
  );
});

// ── 接线点 2：断裂 3（when 被静默丢弃）──────────────────────────────────

test('接线 2：a3 形状下 notepad 的 when 被丢弃 → 立刻落 notepad_tool_when_unsupported（M2）', () => {
  const { tools } = a3Tools();
  const plan = planToolRegistration(tools, 'notepad', true);
  assert.deepEqual(plan, {
    passOptions: false,
    whenUnsupportedEvent: 'notepad_tool_when_unsupported',
  }, 'a3 必须 plain 注册 + 落既有事件名，不许出现无审计的静默路径');
  assert.equal(plan.passOptions, false, 'a3 的 register 不吃第二个参数，传了只会被静默忽略');
});

test('接线 2：rc5 形状下同一调用不落 when_unsupported（M3）', () => {
  const { tools } = rc5Tools();
  const plan = planToolRegistration(tools, 'notepad', true);
  assert.deepEqual(plan, { passOptions: true, whenUnsupportedEvent: null });
});

test('接线 2：没有 when 的工具（ledger / corrections / excerpt）两版都纯注册、都不落审计', () => {
  for (const host of [rc5Tools().tools, a3Tools().tools, {}, null]) {
    assert.deepEqual(planToolRegistration(host, 'ledger', false), {
      passOptions: false,
      whenUnsupportedEvent: null,
    });
  }
});

test('接线 2（补）：a3 与 rc5 的 registerGlobalTool 实际调用形态——a3 只传一个参数、rc5 传两个', () => {
  const a3 = a3Tools();
  const plan3 = planToolRegistration(a3.tools, 'projects', true);
  // 复刻 index.ts 的分支：passOptions=false → 纯注册，不传 options。
  a3.tools.register({ name: 'projects' });
  assert.equal(plan3.passOptions, false);
  assert.deepEqual(a3.registerCalls.map((c) => c.length), [1], 'a3 上 register 只许收到一个参数');
  assert.equal(plan3.whenUnsupportedEvent, 'projects_tool_when_unsupported');

  const rc5 = rc5Tools();
  const plan5 = planToolRegistration(rc5.tools, 'projects', true);
  rc5.tools.register({ name: 'projects' }, { when: () => true });
  assert.equal(plan5.passOptions, true);
  assert.deepEqual(rc5.registerCalls.map((c) => c.length), [2], 'rc5 上 register 照旧收到两个参数');
  assert.equal(plan5.whenUnsupportedEvent, null);
});

test('person 回退（断裂 3 同源）：a3 形状判 false → person_mode 落 global-gate；rc5 判 true', () => {
  assert.equal(supportsRegistrationOptions(a3Tools().tools), false, 'a3 → plain 注册 + person_tool_when_unsupported，mode=global-gate');
  assert.equal(supportsRegistrationOptions(rc5Tools().tools), true, 'rc5 → register(def, {when})，mode=global-when');
});

// ── 接线实现行（agent-runtime.ts，不是纯函数）────────────────────────────
// 上面两条接线用例验的是「兼容层取出来的东西喂进去对不对」；这两条验的是
// agent-runtime 真的把实现行改成了兼容层——把 :191 改回 `tools.schemas?.()`
// 或把 wait 块的 `detectToolsApi` 判据改回 `typeof tools?.schemas` 都会红。

test('接线 1（实现行 pinEngineRoomTools）：a3 形状的 getAll 列表真的驱动 restrict 的 allow 名单', () => {
  const restrictCalls: { allow: string[] }[] = [];
  const agentCtx = {
    get(name: string) {
      if (name !== 'tools') return undefined;
      return {
        getAll: () => [
          { name: 'web_search' },
          { name: 'compress' },
          { name: 'decompress' },
          { name: 'acp_status' },
          { name: 'seed_report' },
          { name: 'ledger' },
        ],
        register(_d: unknown) { return () => {}; },
        restrict: (filter: { allow: string[] }) => { restrictCalls.push(filter); return undefined; },
      };
    },
  };
  const notes: string[] = [];
  const deps = { extraTools: undefined } as unknown as Parameters<typeof pinEngineRoomTools>[0];
  pinEngineRoomTools(deps, agentCtx, notes);
  assert.deepEqual(
    restrictCalls,
    [{ allow: ['web_search', ...ENGINE_ROOM_EXTRA_TOOLS] }],
    'a3 上 allow 名单不许退化成只有 web_search（断裂 1）',
  );
  assert.ok(notes.includes('restrict=ok allow=web_search|compress|decompress|acp_status|seed_report'), 'notes: ' + notes.join(' | '));
  assert.ok(
    notes.includes('visibleGlobal=acp_status,compress,decompress,ledger,seed_report,web_search'),
    'visibleGlobal 口径不变（无 scope = 全局视图，排序后拼接）：' + notes.join(' | '),
  );
});

test('接线 1（实现行 pinEngineRoomTools）：rc5 形状仍然走 schemas，allow 名单与 a3 一致', () => {
  const restrictCalls: { allow: string[] }[] = [];
  const agentCtx = {
    get: (name: string) => (name === 'tools' ? {
      schemas: () => [{ name: 'web_search' }, { name: 'compress' }, { name: 'ledger' }],
      restrict: (filter: { allow: string[] }) => { restrictCalls.push(filter); return undefined; },
    } : undefined),
  };
  const notes: string[] = [];
  const deps = { extraTools: undefined } as unknown as Parameters<typeof pinEngineRoomTools>[0];
  pinEngineRoomTools(deps, agentCtx, notes);
  assert.deepEqual(restrictCalls, [{ allow: ['web_search', 'compress'] }]);
});

/** makeHomeSetup 的假宿主：tools 服务按给定形状提供，agentPresets.mount 恒成功，
 *  logger 把 'tool policy' 那一行收下来当断言sink。 */
async function runHomeSetup(tools: unknown, extraTools?: string[]): Promise<string[]> {
  const policyLines: string[] = [];
  const agentCtx = {
    get: (name: string) => (name === 'agentPresets' ? { mount: async () => ({ id: 'heartbeat' }) } : name === 'tools' ? tools : undefined),
  };
  const deps = {
    extraTools,
    agentPreset: 'heartbeat',
    ctx: {
      logger: {
        info: (_fmt: unknown, ...args: unknown[]) => { policyLines.push(args.map(String).join(' ')); },
      },
    },
    paths: { logsDir: path.join(os.tmpdir(), 'hb-tools-compat-test', String(process.pid)) },
  } as unknown as Parameters<typeof makeHomeSetup>[0];
  await makeHomeSetup(deps)(agentCtx);
  return policyLines;
}

test('接线 2（实现行 wait 块）：a3 形状记 toolsReady=compat，且 restrict 仍拿到完整 allow 名单', async () => {
  // issue #16: seed_report is a GLOBAL tool in a default install (the bug was
  // the allow list, not the registration) — the fake host must expose it too,
  // or this case would assert the broken combination as correct.
  const a3 = a3Tools([{ name: 'web_search' }, { name: 'compress' }, { name: 'decompress' }, { name: 'acp_status' }, { name: 'seed_report' }]);
  const restrictCalls: { allow: string[] }[] = [];
  const tools = {
    ...a3.tools,
    restrict: (filter: { allow: string[] }) => { restrictCalls.push(filter); return undefined; },
  };
  const lines = await runHomeSetup(tools);
  const policy = lines.join(' | ');
  assert.match(
    policy,
    /toolsReady=compat\(\d+ms saw=/,
    'a3 必须记带诊断的 toolsReady=compat(<ms>ms saw=<...>)（不是 no-api、也不是无耗时的裸 compat）：' + policy,
  );
  assert.ok(!policy.includes('toolsReady=no-api'), 'a3 有 getAll，不许判 no-api：' + policy);
  assert.deepEqual(restrictCalls, [{ allow: ['web_search', ...ENGINE_ROOM_EXTRA_TOOLS] }], 'policy: ' + policy);
});

test('G-extra-1 makeHomeSetup 把 deps.extraTools 真的传进 restrict 的 allow 名单', async () => {
  // 这条补的是装配链的上半截：G-a2-6 只证明 pinEngineRoomTools 认得 extraTools，
  // 没人证明 makeHomeSetup 会把它递下去——把 deps.extraTools 换成 [] 也全绿过。
  const a3 = a3Tools([{ name: 'web_search' }, { name: 'notepad' }, { name: 'seed_report' }]);
  const restrictCalls: { allow: string[] }[] = [];
  const tools = {
    ...a3.tools,
    restrict: (filter: { allow: string[] }) => { restrictCalls.push(filter); return undefined; },
  };
  const policy = (await runHomeSetup(tools, ['notepad'])).join(' | ');
  // globals only carry web_search / notepad / seed_report, so compress /
  // decompress / acp_status stay out (presence-gated) while the config extra
  // and the prompt-required reporter both land.
  assert.deepEqual(restrictCalls, [{ allow: ['web_search', 'seed_report', 'notepad'] }], 'policy: ' + policy);
});

test('接线 2（实现行 wait 块）：rc5 形状的 toolsReady 文案逐字不变（ok(ms) / timeout(ms saw=...)）', async () => {
  const rc5 = rc5Tools([{ name: 'web_search' }, { name: 'compress' }]);
  const restrictCalls: { allow: string[] }[] = [];
  const tools = {
    ...rc5.tools,
    restrict: (filter: { allow: string[] }) => { restrictCalls.push(filter); return undefined; },
  };
  const policy = (await runHomeSetup(tools)).join(' | ');
  assert.ok(/toolsReady=ok\(\d+ms\)/.test(policy), 'rc5 仍记 toolsReady=ok(<ms>)：' + policy);
  assert.ok(!policy.includes('toolsReady=compat'), 'rc5 不许出现 compat 档：' + policy);
  assert.deepEqual(restrictCalls, [{ allow: ['web_search', 'compress'] }], 'policy: ' + policy);
});

test('接线 2（实现行 wait 块）：两版都没有读法才记 toolsReady=no-api', async () => {
  const policy = (await runHomeSetup({ restrict: () => undefined })).join(' | ');
  assert.ok(policy.includes('toolsReady=no-api'), 'policy: ' + policy);
});


// ── index.ts 接线（源码级断言）──────────────────────────────────────────
// index.ts 的 registerGlobalTool / performPersonFallbackRegister 都是 apply()
// 内部的闭包，够到它们要把整个宿主搬进测试（host emulation in disguise，
// 见 tests/plugin-inject.test.ts 的同款取舍）。这里沿用该文件的既有手法：
// 断言实现行的**形状**——降级路径必须走兼容层判定、且每条路径都落审计。
// 这三条一起钉住「传了 when 但宿主忽略、且无审计」的静默路径不会复活。

const here = path.dirname(fileURLToPath(import.meta.url));
const indexSource = fs.readFileSync(path.join(here, '..', 'src', 'index.ts'), 'utf8');

/** index.ts 的两处接线现在只剩一行调用——真正的分支在 tools-compat 里被
 *  逐条跑（见上面 R3/R4 的行为用例）。源码断言守的是「index.ts 确实接上了
 *  那层，而不是各写一份自己的分支」。 */
test('index.ts 接线：registerGlobalTool / person 回退都委托给兼容层的执行体，不自己复制分支', () => {
  const globalRegion = indexSource.slice(indexSource.indexOf('const registerGlobalTool'), indexSource.indexOf('// ── Ledger as a model tool'));
  assert.match(globalRegion, /executeToolRegistration\(tools, \{ name, build, when \}, audit\);/, 'registerGlobalTool 必须委托 executeToolRegistration');
  assert.match(globalRegion, /audit\(\{ event: `\$\{name\}_tool_register_failed`/, '外层 catch 仍由 index.ts 落 register_failed');

  const personRegion = indexSource.slice(indexSource.indexOf('const performPersonFallbackRegister'), indexSource.indexOf('// R3 守卫本体'));
  assert.match(personRegion, /registerPersonToolsFallback\(tools, defs, homeOnly, why, audit\);/, 'person 回退必须委托 registerPersonToolsFallback');
  assert.match(personRegion, /audit\(\{ event: 'person_tool_register_failed'/, '外层 catch 仍由 index.ts 落 register_failed');
});


// ══ rework a2（R1–R6）：把「怎么改都不会红」的覆盖缺口钉死 ═══════════════

// ── R1：判据顺序（同时具备 schemas 与 getAll 的过渡期宿主）────────────────

/** 过渡期宿主：两版能力同时在（升级窗口里真实存在）。两个计数器分开记，
 *  好断言「只用了 schemas、getAll 一次都没碰」。 */
function dualShapeTools(schemasRows: { name?: string }[], getAllRows: { name?: string }[] = []) {
  const calls = { schemas: 0, getAll: 0 };
  const registerCalls: unknown[][] = [];
  const tools = {
    schemas(_scope?: unknown) {
      calls.schemas += 1;
      return schemasRows;
    },
    getAll(_scope?: unknown) {
      calls.getAll += 1;
      return getAllRows;
    },
    register(definition: unknown, options?: unknown) {
      registerCalls.push([definition, options]);
      return () => {};
    },
  };
  return { tools, calls, registerCalls };
}

test('R1 判据顺序：同时有 schemas 与 getAll → 仍判 legacy-schemas，走 schemas 且只调一次、getAll 零调用', () => {
  const { tools, calls } = dualShapeTools(
    [{ name: 'from-schemas' }],
    [{ name: 'from-getAll' }, { name: 'compressed' }],
  );
  // 把 detectToolsApi 的两条判据对调，这一整块必须红。
  assert.equal(detectToolsApi(tools), 'legacy-schemas', 'schemas 优先：过渡期宿主必须按 rc5 处理');
  assert.equal(supportsRegistrationOptions(tools), true, 'rc5 形状仍吃 ToolRegistrationOptions');
  assert.deepEqual(listVisibleToolNames(tools), ['from-schemas'], '读的必须是 schemas 那份，不是 getAll 那份');
  assert.deepEqual(calls, { schemas: 1, getAll: 0 }, 'schemas 只调一次、getAll 一次都不许调');
});

// ── R2：a3 的等待必须真跑且可观测（耗时 + saw）────────────────────────────

/** 计数型 a3 宿主：getAll 每次调用按给定序列返回（用完取最后一档）。 */
function countingGetAll(sequence: { name?: string }[][]) {
  let index = 0;
  const host = {
    getAll(_scope?: unknown) {
      const rows = sequence[Math.min(index, sequence.length - 1)] ?? [];
      index += 1;
      return rows;
    },
    register(_definition: unknown) { return () => {}; },
  };
  return { host, callCount: () => index };
}

/** 从 tool_policy 行里取出 toolsReady=compat(<ms>ms saw=<...>) 的耗时与 saw。
 *  按空白切成 token 再整体匹配，saw 自己带括号（空列表写作 `(empty)`）也不会截错。 */
function parseCompatNote(policy: string): { waitedMs: number; saw: string } | null {
  const marker = 'toolsReady=compat(';
  const start = policy.indexOf(marker);
  if (start < 0) return null;
  // 括号配平扫描：saw 自己带括号（空列表写作 `(empty)`），正则的非贪婪会截错。
  let depth = 0;
  let end = -1;
  for (let i = start + marker.length - 1; i < policy.length; i += 1) {
    if (policy[i] === '(') depth += 1;
    else if (policy[i] === ')') {
      depth -= 1;
      if (depth === 0) { end = i; break; }
    }
  }
  if (end < 0) return null;
  const body = policy.slice(start + marker.length, end);
  const match = /^(\d+)ms saw=(.*)$/.exec(body);
  if (!match) return null;
  return { waitedMs: Number(match[1] ?? '0'), saw: match[2] ?? '' };
}

test('R2 a3 等待真跑：首次 getAll 空、第 3 次起有 web_search → compat 耗时非 0 且轮询 ≥2 次', async () => {
  const counter = countingGetAll([
    [],
    [],
    [{ name: 'web_search' }, { name: 'compress' }],
  ]);
  const restrictCalls: { allow: string[] }[] = [];
  const lines = await runHomeSetup({
    ...counter.host,
    restrict: (filter: { allow: string[] }) => { restrictCalls.push(filter); return undefined; },
  });
  const policy = lines.join(' | ');
  const note = parseCompatNote(policy);
  assert.ok(note, 'a3 必须落带耗时的 compat 档：' + policy);
  assert.ok(note.waitedMs > 0, '等待必须真的花掉时间（跳过等待伪造 0ms 会红）：' + policy);
  assert.ok(counter.callCount() >= 2, '必须轮询 ≥2 次（一次就读到说明没在等）：' + policy);
  assert.ok(note.saw.includes('web_search'), 'saw 里必须能看到最后读到的名字：' + policy);
});

test('R2 a3 超时档：getAll 永远空 → 耗时到超时档（≥1900ms）且 saw=(empty)', async () => {
  const counter = countingGetAll([[]]);
  const lines = await runHomeSetup({
    ...counter.host,
    restrict: () => undefined,
  });
  const policy = lines.join(' | ');
  const note = parseCompatNote(policy);
  assert.ok(note, 'a3 超时也必须落 compat 档（不落档 = 无法诊断）：' + policy);
  assert.ok(note.waitedMs >= 1900, '未等到 web_search 时必须走满超时档：' + policy);
  assert.equal(note.saw, '(empty)', 'saw 空列表的文案与 rc5 一致（(empty)）：' + policy);
  assert.ok(counter.callCount() >= 2, '超时前必须真的轮询过：' + policy);
});

// ── R3：person 回退的 mode 真值（不是源码文本）──────────────────────────

test('R3 person 回退在 a3 形状下落盘审计的 mode 真值是 global-gate', () => {
  const audit: Record<string, unknown>[] = [];
  const { tools, registerCalls } = a3Tools();
  registerPersonToolsFallback(tools, [{ name: 'person_write' }, { name: 'person_read' }], () => true, 'no-api', (e) => audit.push(e));
  const registered = audit.find((e) => e['event'] === 'person_tool_registered');
  assert.ok(registered, '必须落 person_tool_registered：' + JSON.stringify(audit));
  assert.equal(registered['mode'], 'global-gate', 'a3 上 mode 记反了就把归因整个说错');
  assert.equal(registered['registered'], true);
  assert.equal(registered['reason'], 'no-api');
  assert.deepEqual(
    audit.filter((e) => e['event'] === 'person_tool_when_unsupported').map((e) => e['tool']),
    ['person_write', 'person_read'],
    '每条都要落 when_unsupported',
  );
  assert.deepEqual(registerCalls.map((c) => c.length), [1, 1], 'a3 上 register 只许收到一个参数');
});

test('R3 person 回退在 rc5 形状下 mode 真值是 global-when，且不落 when_unsupported', () => {
  const audit: Record<string, unknown>[] = [];
  const { tools, registerCalls } = rc5Tools();
  registerPersonToolsFallback(tools, [{ name: 'person_write' }, { name: 'person_read' }], () => true, 'no-api', (e) => audit.push(e));
  const registered = audit.find((e) => e['event'] === 'person_tool_registered');
  assert.equal(registered?.['mode'], 'global-when', 'rc5 归因不许被兼容层改掉');
  assert.deepEqual(audit.map((e) => e['event']), ['person_tool_registered'], 'rc5 上不得多出任何审计行');
  assert.deepEqual(registerCalls.map((c) => c.length), [2, 2], 'rc5 上 register 照旧收到两个参数');
});

test('R3 person 回退：声称吃 options 但 register(def, opts) 抛错 → 纯注册 + global-gate', () => {
  const audit: Record<string, unknown>[] = [];
  const registerCalls: unknown[][] = [];
  const tools = {
    schemas: () => [{ name: 'x' }],
    register(definition: unknown, options?: unknown) {
      registerCalls.push([definition, options]);
      if (options !== undefined) throw new Error('ToolRegistrationOptions unsupported');
      return () => {};
    },
  };
  registerPersonToolsFallback(tools, [{ name: 'person_write' }], () => true, 'register-threw', (e) => audit.push(e));
  const registered = audit.find((e) => e['event'] === 'person_tool_registered');
  assert.equal(registered?.['mode'], 'global-gate', '抛错降级后归因必须变成 global-gate');
  assert.deepEqual(
    audit.filter((e) => e['event'] === 'person_tool_when_unsupported').map((e) => e['tool']),
    ['person_write'],
  );
  assert.deepEqual(
    registerCalls.map((c) => c[1] !== undefined),
    [true, false],
    '先试 options、失败后再纯注册（第二次不许再带 options）',
  );
});

test('R3 personFallbackMode 纯函数真值表（入参是「options 真被吃下」标记）', () => {
  assert.equal(personFallbackMode(true), 'global-when', 'options 真被吃下');
  assert.equal(personFallbackMode(false), 'global-gate', '不吃 options，或吃了却抛错降级');
});

// ── R4：rc5 的 catch 分支（声称吃 options 但 register 抛错）─────────────

test('R4 registerGlobalTool：rc5 形状但 register(def, opts) 抛错 → 落 when_unsupported 且纯注册成功', () => {
  const audit: Record<string, unknown>[] = [];
  const registerCalls: unknown[][] = [];
  const built: string[] = [];
  let firstCall = true;
  const tools = {
    // 有 schemas → 判为 rc5 → 走 options 分支 → 这里故意抛错。
    schemas: () => [{ name: 'ledger' }],
    register(definition: unknown, options?: unknown) {
      registerCalls.push([definition, options]);
      if (firstCall) {
        firstCall = false;
        throw new Error('ToolRegistrationOptions unsupported');
      }
      return () => {};
    },
  };
  executeToolRegistration(
    tools,
    { name: 'notepad', build: () => { built.push('notepad'); return { name: 'notepad' }; }, when: () => true },
    (e) => audit.push(e),
  );
  assert.deepEqual(
    audit.map((e) => e['event']),
    ['notepad_tool_when_unsupported', 'notepad_tool_registered'],
    '降级路径必须先落 when_unsupported 再落 registered（删掉那条 audit 会红）',
  );
  assert.deepEqual(
    registerCalls.map((c) => c[1] !== undefined),
    [true, false],
    '先试 options、失败后再纯注册（第二次不许再带 options）',
  );
  assert.equal(built.length, 2, '降级路径会重建一次定义（与改造前一致）');
});

test('R4 registerGlobalTool：正常宿主只落一条 registered，不落 when_unsupported', () => {
  for (const [flavor, make] of [['rc5', rc5Tools], ['a3', a3Tools]] as const) {
    const audit: Record<string, unknown>[] = [];
    const { tools } = make();
    const when = () => true;
    const hasWhen = flavor === 'rc5';
    executeToolRegistration(tools, { name: 'excerpt', build: () => ({ name: 'excerpt' }), ...(hasWhen ? { when } : {}) }, (e) => audit.push(e));
    assert.deepEqual(audit.map((e) => e['event']), ['excerpt_tool_registered'], flavor + '：' + JSON.stringify(audit));
  }
});

// ── R5：函数型服务（宿主工具服务本身是函数对象）──────────────────────────

test('R5 函数型宿主：函数对象上挂 schemas → legacy-schemas；挂 getAll → registry-getAll', () => {
  const schemasFn = Object.assign(
    function toolService() { /* 服务本体是可调用对象（class 实例 / 函数对象） */ },
    { schemas: (_scope?: unknown) => [{ name: 'ledger' }], register(_d: unknown, _o?: unknown) { return () => {}; } },
  );
  assert.equal(detectToolsApi(schemasFn), 'legacy-schemas', '只认 object 会漏掉函数型服务');
  assert.deepEqual(listVisibleToolNames(schemasFn), ['ledger']);
  assert.equal(supportsRegistrationOptions(schemasFn), true);

  const getAllFn = Object.assign(
    function toolService() { /* 同上 */ },
    { getAll: (_scope?: unknown) => [{ name: 'corrections' }], register(_d: unknown) { return () => {}; } },
  );
  assert.equal(detectToolsApi(getAllFn), 'registry-getAll', 'a3 的服务对象同样可能是函数');
  assert.deepEqual(listVisibleToolNames(getAllFn), ['corrections']);
  assert.equal(supportsRegistrationOptions(getAllFn), false);
});

// ── R6：作用域口径（wait 传 agentCtx、pin 不传 scope = 全局）────────────

test('R6 作用域口径：pinEngineRoomTools 读无 scope 的 GLOBAL 视图，makeHomeSetup 的 wait 读 agentCtx 那份', async () => {
  const GLOBAL = [{ name: 'web_search' }, { name: 'compress' }, { name: 'ledger' }];
  const AGENT = [{ name: 'web_search' }, { name: 'compress' }, { name: 'decompress' }, { name: 'acp_status' }];
  const seen: unknown[] = [];
  const routes = [GLOBAL, AGENT];
  const restrictCalls: { allow: string[] }[] = [];

  // 同一个宿主：有无 scope 走不同那份（模拟 rc5/a3 的 view(scope) 语义）。
  const tools = {
    getAll(scope?: unknown) {
      seen.push(scope);
      return scope === undefined ? GLOBAL : AGENT;
    },
    register(_d: unknown) { return () => {}; },
    restrict: (filter: { allow: string[] }) => { restrictCalls.push(filter); return undefined; },
  };
  void AGENT;
  void routes;

  // ① pin：不许传 scope（传了 agentCtx 会读到 AGENT 那份 → allow 会多出两项）。
  const pinNotes: string[] = [];
  pinEngineRoomTools({ extraTools: undefined } as unknown as Parameters<typeof pinEngineRoomTools>[0],
    { get: (name: string) => (name === 'tools' ? tools : undefined) }, pinNotes);
  assert.deepEqual(restrictCalls[0], { allow: ['web_search', 'compress'] }, 'pin 必须读 GLOBAL 那份（allow 只该有 compress）');
  assert.ok(pinNotes.includes('restrict=ok allow=web_search|compress'), 'pin notes: ' + pinNotes.join(' | '));

  // ② wait：必须带 agentCtx（不带 scope 只会读到 GLOBAL，saw 里就看不到 decompress）。
  const policy = (await runHomeSetup(tools)).join(' | ');
  assert.match(policy, /toolsReady=compat\(\d+ms saw=web_search,compress,decompress,acp_status\)/, 'wait 必须读 agentCtx 那份：' + policy);
  assert.ok(seen.some((s) => s !== undefined), 'wait 必须真的把 scope 传下去：' + JSON.stringify(seen));
});

// ── 交叉复核 a2 / 测试员 a2 提出的「改了不红」缺口（S1、S2、G-a2-1..7）──
//
// 这批用例补的是「执行体真的把事件推进 audit 数组」「守卫真的把错抛给
// index.ts 外层 catch」「传给宿主的 when 是同一个谓词引用」——前面 34 条
// 只断到 planToolRegistration 的返回值与文案，改坏执行体照样全绿。

test('S1 a3 形状 + 有 when：executeToolRegistration 先落 when_unsupported 再落 registered', () => {
  const audit: Record<string, unknown>[] = [];
  const { tools, registerCalls } = a3Tools();
  executeToolRegistration(tools, { name: 'excerpt', build: () => ({ name: 'excerpt' }), when: () => true }, (e) => audit.push(e));
  assert.deepEqual(
    audit.map((e) => e['event']),
    ['excerpt_tool_when_unsupported', 'excerpt_tool_registered'],
    'a3 分支必须把事件真的推进 audit（只断 plan 返回值测不出这条）：' + JSON.stringify(audit),
  );
  assert.deepEqual(registerCalls, [[{ name: 'excerpt' }]], 'a3 上 register 只许收一个参数');
});

test('S1 rc5 形状 + 有 when：只落 registered，不落 when_unsupported', () => {
  const audit: Record<string, unknown>[] = [];
  const { tools, registerCalls } = rc5Tools();
  executeToolRegistration(tools, { name: 'excerpt', build: () => ({ name: 'excerpt' }), when: () => true }, (e) => audit.push(e));
  assert.deepEqual(audit.map((e) => e['event']), ['excerpt_tool_registered'], JSON.stringify(audit));
  assert.equal(registerCalls.length, 1);
  assert.equal(registerCalls[0]?.length, 2, 'rc5 上 register 照旧收两个参数');
});

test('S2 宿主没有 register：两个执行体都必须抛错（交给 index.ts 外层落 register_failed）', () => {
  const audit: Record<string, unknown>[] = [];
  const host = { schemas: () => [{ name: 'ledger' }], getAll: () => [], restrict() {} };
  assert.throws(
    () => executeToolRegistration(host, { name: 'ledger', build: () => ({}) }, (e) => audit.push(e)),
    /register unavailable/,
    '无 register 必须抛（静默 return 会让工具凭空消失且零线索）',
  );
  assert.deepEqual(audit.slice(), [], '抛错前不许落任何审计（外层 catch 负责 register_failed）');
  assert.throws(
    () => registerPersonToolsFallback(host, [{ name: 'person_write' }], () => true, 'no-api', (e) => audit.push(e)),
    /register unavailable/,
  );
  assert.deepEqual(audit.slice(), []);
});

test('G-a2-1/2 rc5 直通：宿主收到的 options.when 必须是传进来的那个谓词本身', () => {
  const { tools, registerCalls } = rc5Tools();
  const when = (context: unknown) => context !== 'away';
  executeToolRegistration(tools, { name: 'excerpt', build: () => ({}), when }, () => {});
  const options = registerCalls[0]?.[1] as { when?: unknown } | undefined;
  assert.ok(options, 'rc5 上必须传第二个参数');
  assert.equal(typeof options?.['when'], 'function', '第二个参数必须真的带着 when 函数（传 undefined 等于没门禁）');
  assert.equal(options?.['when'], when, '门禁谓词必须是同一引用（换成 () => true 就是拆门禁）');
});

test('G-a2-3 person 回退 rc5：hello options.when 必须就是 homeOnly 本身', () => {
  const { tools, registerCalls } = rc5Tools();
  const homeOnly = (context: unknown) => context === 'home';
  registerPersonToolsFallback(tools, [{ name: 'person_write' }, { name: 'person_read' }], homeOnly, 'no-api', () => {});
  assert.deepEqual(registerCalls.map((c) => (c[1] as { when?: unknown })?.['when']), [homeOnly, homeOnly],
    'person 的门禁谓词也必须是同一引用（换成恒真就是越权）');
});

test('G-a2-5 pin：读可见工具抛错时 fail-open，allow 仍 restrict 到 web_search', () => {
  const restrictCalls: { allow: string[] }[] = [];
  const notes: string[] = [];
  const agentCtx = {
    get: (name: string) => (name === 'tools' ? {
      getAll: () => { throw new Error('boom'); },
      restrict: (filter: { allow: string[] }) => { restrictCalls.push(filter); return undefined; },
    } : undefined),
  };
  pinEngineRoomTools({ extraTools: undefined } as unknown as Parameters<typeof pinEngineRoomTools>[0], agentCtx, notes);
  assert.deepEqual(restrictCalls, [{ allow: ['web_search'] }], '读失败必须降级到最小 allow 名单，而不是崩或放全量');
  assert.ok(notes.includes('restrict=ok allow=web_search'), notes.join(' | '));
});

test('R13① 空 global 名单：extraTools 一个都不许放行（判空分支不许伪造名单）', () => {
  assert.deepEqual(buildEngineRoomAllowList([], ['compress', 'decompress', 'acp_status']), ['web_search'],
    'global 层读不到工具时，extraTools 一个都不能进 allow');
  // 不变量：allow 里除 web_search 之外的每个名字都必须真的在 globalNames 里。
  // 用「global 层根本没有的名字」做 extra 去撞，任何伪造/兜底的 global 集合
  // （例如判空分支里塞进一个占位名）都会放行它，从而被这条断言抓住。
  for (const junk of ['x', 'not_a_tool', 'shell', 'subagent']) {
    assert.deepEqual(buildEngineRoomAllowList([], [junk]), ['web_search'],
      `global 层没有 ${junk} 时，extraTools 里的同名请求必须被忽略`);
  }
  const mixed = buildEngineRoomAllowList(['compress'], ['compress', 'shell']);
  assert.deepEqual(mixed, ['web_search', 'compress'], '只放行真在 global 层里的那个');
});

test('R12/R17 pin：读名调用抛错时 pin 的 catch 真的接住，restrict 照常执行、allow 退回 web_search', () => {
  const restrictCalls: { allow: string[] }[] = [];
  const notes: string[] = [];
  // 宿主服务被换成 getter 抛错的形状：兼容层已 fail-open（见 R15），
  // 但 pin 不许依赖兼容层的实现细节，读失败时也要照常 restrict。
  const hostile = {
    get schemas(): never { throw new Error('read boom'); },
    restrict: (filter: { allow: string[] }) => { restrictCalls.push(filter); return undefined; },
  };
  const agentCtx = { get: (name: string) => (name === 'tools' ? hostile : undefined) };
  pinEngineRoomTools({ extraTools: undefined } as unknown as Parameters<typeof pinEngineRoomTools>[0], agentCtx, notes);
  assert.deepEqual(restrictCalls, [{ allow: ['web_search'] }], '读异常必须降级到最小名单且照常 pin');
  assert.ok(notes.includes('restrict=ok allow=web_search'), notes.join(' | '));

  // R17：上一版用源码正则锚定「try 罩住调用」，两头都不牢——诱饵 try 块能
  // 绕过（正则的 [\s\S]* 跨块匹配），改一句注释就假红（行为完全没变）。
  // 改成行为断言：注入一个必抛的读名替身，证明 pin 的 catch 真的接住了一次
  // 「从读名调用抛出」的异常，且后续 restrict 照常执行。
  const restrictCalls2: { allow: string[] }[] = [];
  const notes2: string[] = [];
  const readCalls: unknown[] = [];
  const boom = new Error('read-names exploded');
  pinEngineRoomTools(
    { extraTools: ['notepad'] } as unknown as Parameters<typeof pinEngineRoomTools>[0],
    { get: (name: string) => (name === 'tools' ? {
      schemas: () => [{ name: 'web_search' }, { name: 'notepad' }],
      restrict: (filter: { allow: string[] }) => { restrictCalls2.push(filter); return undefined; },
    } : undefined) },
    notes2,
    (tools: unknown) => { readCalls.push(tools); throw boom; },
  );
  assert.equal(readCalls.length, 1, '注入的读名替身必须真的被调用一次（直接调 listVisibleToolNames 就是绕过这层兜底）');
  assert.deepEqual(restrictCalls2, [{ allow: ['web_search'] }],
    '读名抛错后 allow 必须退回 web_search（extraTools 也不能凭猜测放行），restrict 仍要执行');
  assert.ok(notes2.includes('restrict=ok allow=web_search'), notes2.join(' | '));
  assert.ok(!notes2.some((n) => n.includes('read-names exploded')),
    'catch 不许把异常内容塞进 notes（只做兜底，不改变审计行格式）：' + notes2.join(' | '));
});

test('G-a2-6 pin 把 deps.extraTools 真的传进 allow 名单', () => {
  const restrictCalls: { allow: string[] }[] = [];
  const notes: string[] = [];
  const agentCtx = {
    get: (name: string) => (name === 'tools' ? {
      schemas: () => [{ name: 'web_search' }, { name: 'notepad' }, { name: 'ledger' }],
      restrict: (filter: { allow: string[] }) => { restrictCalls.push(filter); return undefined; },
    } : undefined),
  };
  pinEngineRoomTools(
    { extraTools: ['notepad'] } as unknown as Parameters<typeof pinEngineRoomTools>[0],
    agentCtx,
    notes,
  );
  assert.deepEqual(restrictCalls, [{ allow: ['web_search', 'notepad'] }], '配置里的 extraTools 必须进名单');
});

test('G-a2-7 错误文案截断：restrict 抛错 200、register 失败 160', () => {
  const long = 'x'.repeat(500);
  const notes: string[] = [];
  const agentCtx = {
    get: (name: string) => (name === 'tools' ? {
      schemas: () => [{ name: 'web_search' }],
      restrict: () => { throw new Error(long); },
    } : undefined),
  };
  pinEngineRoomTools({ extraTools: undefined } as unknown as Parameters<typeof pinEngineRoomTools>[0], agentCtx, notes);
  const line = notes.find((n) => n.startsWith('restrict=threw(')) ?? '';
  assert.ok(line.length > 0, notes.join(' | '));
  // String(new Error(long)) = 'Error: ' + long —— 截断的是 String(e) 的前 200 个字符。
  assert.equal(line, 'restrict=threw(' + String(new Error(long)).slice(0, 200) + ')',
    '截断长度必须恰是 200（改 0 会让审计行爆掉）');

  // register 失败那一路的 160 截断落在 registerPersonToolsFallback 里，可直接断：
  const audit: Record<string, unknown>[] = [];
  const host = {
    getAll: () => [{ name: 'x' }],
    register() { throw new Error(long); },
  };
  registerPersonToolsFallback(host, [{ name: 'person_write' }], () => true, 'no-api', (e) => audit.push(e));
  const failed = audit.find((e) => e['event'] === 'person_tool_register_failed');
  assert.ok(failed, JSON.stringify(audit));
  assert.equal(String(failed['error']).length, 160, 'register 失败文案必须恰截 160（改 0 会爆审计行）');
  assert.equal(failed['tool'], 'person_write', '必须带 tool 字段（这条是内层 catch 的判据）');
});


// ── R14：index.ts 两处 register_failed 文案的 160 截断 ──────────────────
//
// 截断长度不是装饰：注册失败时 index.ts 把 String(e) 直接塞进审计行，爆掉
// 就是一条顶掉日志的巨型行。断言「长度恰 160 且是被抛消息的前缀」。
// 两处的可达性不同：
//   · registerGlobalTool 的外层 catch（index.ts:657）——apply() 之后手工
//     挂载 tools 服务就能触发，这里真跑一遍 apply()；
//   · person 回退的外层 catch（index.ts:314）——它在 performPersonFallbackRegister
//     的 ctx.inject 回调里，只有编排器在「作用域注册失败」时才会调用
//     deps.personToolsFallback，而 deps 是 apply() 的局部变量。没有整套宿主
//     就够不到，故用源码级断言 + 兼容层同款路径的行为断言（G-a2-7 第二段）
//     一起钉住。
test('R14 registerGlobalTool 外层 catch：错误文案恰截 160 且是原文前缀', async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-r14-'));
  const prevDataDir = process.env.HEARTBEAT_DATA_DIR;
  process.env.HEARTBEAT_DATA_DIR = path.join(sandbox, 'data');
  resetWorkspaceForTest();
  const injected: Array<{ services: string[]; callback: (scoped: unknown) => void }> = [];
  const fakeCtx = {
    logger: {
      info() { throw new Error('stop the scheduler: no beat timer in tests'); },
      warn() { /* quiet */ },
      error() { /* quiet */ },
    },
    inject(services: string[], callback: (scoped: unknown) => void) {
      injected.push({ services, callback });
    },
    get() { return undefined; },
    on() { return undefined; },
    effect() { return () => { /* dispose */ }; },
  };
  const long = 'tool-runtime-'.repeat(30); // 390 字符 > 160
  try {
    assert.throws(() => apply(fakeCtx as never, {}), /stop the scheduler/, 'apply 必须在起调度器前停住');
    // 挂 tools 服务：属性访问就抛（模拟宿主服务读到一半坏掉），异常落到
    // index.ts 的外层 catch。
    const hostileScoped = {
      get tools(): never { throw new Error(long); },
    };
    for (const { services, callback } of injected) {
      if (services.length === 1 && services[0] === 'tools') callback(hostileScoped);
    }
    const logFile = path.join(process.env.HEARTBEAT_DATA_DIR!, 'logs', 'heartbeat.jsonl');
    assert.ok(fs.existsSync(logFile), 'apply 必须已经写过审计文件：' + logFile);
    const lines = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const failed = lines.filter((e) => String(e['event']).endsWith('_tool_register_failed'));
    assert.ok(failed.length > 0, '注册失败必须落审计：' + JSON.stringify(lines.slice(-3)));
    const expected = String(new Error(long)).slice(0, 160);
    for (const e of failed) {
      assert.equal(String(e['error']).length, 160, 'register_failed.error 必须恰截 160：' + String(e['event']));
      assert.equal(String(e['error']), expected, '必须是被抛消息的前缀（不许改 0、也不许全量）');
    }
  } finally {
    resetWorkspaceForTest();
    resetRuntimeForTest();
    if (prevDataDir === undefined) delete process.env.HEARTBEAT_DATA_DIR;
    else process.env.HEARTBEAT_DATA_DIR = prevDataDir;
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('R14 person 回退外层 catch 的 160 截断（源码级：该闭包只能由编排器触发）', () => {
  const personRegion = indexSource.slice(
    indexSource.indexOf('const performPersonFallbackRegister'),
    indexSource.indexOf('// R3 守卫本体'),
  );
  assert.match(personRegion, /error: String\(e\)\.slice\(0, 160\)/,
    'performPersonFallbackRegister 的外层 catch 必须恰截 160');
  const globalRegion = indexSource.slice(indexSource.indexOf('const registerGlobalTool'), indexSource.indexOf('// ── Ledger as a model tool'));
  assert.match(globalRegion, /error: String\(e\)\.slice\(0, 160\)/,
    'registerGlobalTool 的外层 catch 必须恰截 160');
});


// ── R15：宿主服务的属性读取本身抛错时也必须 fail-open ────────────────────
//
// 上一轮只包住了「调用」（read.call），没包住「读属性」：宿主对象换成
// getter / Proxy 之后，api['schemas'] 或 api['getAll'] 在进 try 之前就抛，
// 异常直接穿透到启动路径。三条探针与主审给的原样一致。
test('R15 h1：schemas 正常、getAll 的 getter 抛错 → 仍读得到 schemas，不抛', () => {
  const host = {
    schemas: () => [{ name: 'ok' }],
    get getAll(): never { throw new Error('getAll getter exploded'); },
  };
  assert.deepEqual(listVisibleToolNames(host), ['ok'],
    '无关属性（getAll）的异常不许把本来可用的 schemas 读法拖死');
  assert.equal(listVisibleTools(host).length, 1);
});

test('R15 h2：条目 name 是抛错的 getter → 名字列表逐条兜底，不抛', () => {
  const host = {
    schemas: () => [{ get name(): never { throw new Error('name getter exploded'); } }, { name: 'b' }],
  };
  const names = listVisibleToolNames(host);
  assert.deepEqual(names, ['', 'b'],
    '坏条目按 rc5 的空值口径落空串，且不许吃掉后面那条（位置/顺序是审计行口径）');
  assert.equal(listVisibleTools(host).length, 2);
});

test('R15 h3：schemas 的 getter 抛错 → 两个读法都返回空，不抛', () => {
  const host = {
    get schemas(): never { throw new Error('schemas getter exploded'); },
    getAll: () => [{ name: 'c' }],
  };
  assert.deepEqual(listVisibleToolNames(host), [], '属性读取异常必须被 fail-open 吞掉');
  assert.deepEqual(listVisibleTools(host), []);
});

test('R15 h4：返回值是带坏 iterator 的数组 → 取名不抛，且按位置收全', () => {
  const rows = [{ name: 'a' }, { name: 'b' }];
  const poisoned = new Proxy(rows, {
    get(target, prop, receiver) {
      if (prop === Symbol.iterator) throw new Error('iterator exploded');
      return Reflect.get(target, prop, receiver);
    },
  });
  const host = { schemas: () => poisoned };
  assert.deepEqual(listVisibleToolNames(host), ['a', 'b'],
    '遍历本身抛错也要 fail-open，且能收多少算多少（按位置取，顺序就是审计行口径）');
  assert.equal(listVisibleTools(host).length, 2, 'listVisibleTools 只管读出数组，不做遍历');
});

// ── B1：person_tool_when_unsupported 的 reason 归因字段 ────────────────
test('B1 when_unsupported 必须带 reason（no-api / register-threw 两路）', () => {
  const auditA3: Record<string, unknown>[] = [];
  registerPersonToolsFallback(a3Tools().tools, [{ name: 'person_write' }], () => true, 'no-api', (e) => auditA3.push(e));
  const gate = auditA3.find((e) => e['event'] === 'person_tool_when_unsupported');
  assert.ok(gate, JSON.stringify(auditA3));
  assert.equal(gate['reason'], 'no-api', 'a3 上 when 为何被丢必须落盘（no-api）');

  const auditThrew: Record<string, unknown>[] = [];
  const tools = {
    schemas: () => [{ name: 'x' }],
    register(_definition: unknown, options?: unknown) {
      if (options !== undefined) throw new Error('ToolRegistrationOptions unsupported');
      return () => {};
    },
  };
  registerPersonToolsFallback(tools, [{ name: 'person_write' }], () => true, 'register-threw', (e) => auditThrew.push(e));
  const threw = auditThrew.find((e) => e['event'] === 'person_tool_when_unsupported');
  assert.ok(threw, JSON.stringify(auditThrew));
  assert.equal(threw['reason'], 'register-threw', '降级归因必须与直达路径区分开');
});

// ── B2：无名 def 的兜底名 ────────────────────────────────────────────
test('B2 无名 def 的兜底名必须是 person', () => {
  const audit: Record<string, unknown>[] = [];
  registerPersonToolsFallback(a3Tools().tools, [{}], () => true, 'no-api', (e) => audit.push(e));
  const gate = audit.find((e) => e['event'] === 'person_tool_when_unsupported');
  assert.ok(gate, JSON.stringify(audit));
  assert.equal(gate['tool'], 'person', '无名 def 的审计 tool 字段必须是 person 兜底名');

  const auditFail: Record<string, unknown>[] = [];
  const host = { getAll: () => [{ name: 'x' }], register() { throw new Error('boom'); } };
  registerPersonToolsFallback(host, [{}], () => true, 'no-api', (e) => auditFail.push(e));
  const failed = auditFail.find((e) => e['event'] === 'person_tool_register_failed');
  assert.ok(failed, JSON.stringify(auditFail));
  assert.equal(failed['tool'], 'person', 'register_failed 的 tool 字段同样必须是兜底名');
});

// ── B3：person 循环单条失败后必须继续下一条 ──────────────────────────
test('B3 一条 person 注册失败不许中断循环（后面的工具仍要注册）', () => {
  const audit: Record<string, unknown>[] = [];
  const registered: string[] = [];
  const host = {
    getAll: () => [{ name: 'x' }],
    register(definition: unknown) {
      const name = (definition as { name?: string }).name ?? '';
      // 第一条两种注册形态都失败；第二条正常。
      if (name === 'person_write') throw new Error('write gate exploded');
      registered.push(name);
      return () => {};
    },
  };
  registerPersonToolsFallback(host, [{ name: 'person_write' }, { name: 'person_read' }], () => true, 'no-api', (e) => audit.push(e));
  assert.deepEqual(registered, ['person_read'], '第一条失败后必须继续注册第二条');
  assert.deepEqual(
    audit.filter((e) => e['event'] === 'person_tool_register_failed').map((e) => e['tool']),
    ['person_write'],
    '失败那条照旧落 register_failed',
  );
  const done = audit.find((e) => e['event'] === 'person_tool_registered');
  assert.ok(done, '末条 registered 仍必须落：' + JSON.stringify(audit));
  assert.equal(done['mode'], 'global-gate');
});

// ── R16：detectToolsApi 的属性读取也要 fail-open（启动路径，抛了就整体卡死）──
//
// 主审实测：host={get schemas(){throw}} 时旧版 detectToolsApi 直接抛 'boom'，
// makeHomeSetup 整体 reject → 引擎室 agent 永远拿不到、心跳停摆，连
// tool_policy 审计行都不落。修法要求两个属性**各自**包 try：schemas 读失败
// 只当「没有 schemas」，继续试 getAll（整段一个 try 会丢掉「schemas 坏、
// getAll 可用」的宿主）。
test('R16① schemas 的 getter 抛错但 getAll 可用 → detectToolsApi 不抛且判 registry-getAll', () => {
  const host = {
    get schemas(): never { throw new Error('schemas read boom'); },
    getAll: () => [{ name: 'ledger' }],
  };
  assert.equal(detectToolsApi(host), 'registry-getAll',
    'schemas 读失败只等于「没有 schemas」，必须继续用能读的 getAll');
  assert.equal(supportsRegistrationOptions(host), false, '指纹同源：a3 形状必须判 false（register 不吃 options）');
  // 注意与 R15 h3 的分工：detectToolsApi 是启动闸门，判到 registry-getAll 就
  // 让等待照跑（总比判 none 直接跳过等待好）；「读名」那一路仍按 R15 的契约
  // 整体 fail-open 返回 []——两者不要求一致，缺的是「别抛、别把启动搞挂」。
  assert.doesNotThrow(() => listVisibleToolNames(host), '读名路径也不许抛');
});

test('R16② schemas 与 getAll 的 getter 都抛错 → detectToolsApi 返回 none，不抛', () => {
  const host = {
    get schemas(): never { throw new Error('schemas read boom'); },
    get getAll(): never { throw new Error('getAll read boom'); },
  };
  assert.equal(detectToolsApi(host), 'none', '两个都读不到才是 none');
  assert.deepEqual(listVisibleTools(host), []);
  assert.deepEqual(listVisibleToolNames(host), []);
});

test('R16③ 同形状宿主：detectToolsApi 与 listVisibleToolNames 两条路径都不许抛', () => {
  const hosts = [
    { get schemas(): never { throw new Error('a'); } },
    { get schemas(): never { throw new Error('b'); }, get getAll(): never { throw new Error('c'); } },
    { get getAll(): never { throw new Error('d'); } },
  ];
  for (const host of hosts) {
    assert.doesNotThrow(() => detectToolsApi(host), 'detectToolsApi 跑在启动路径上，任何宿主形状都不许抛');
    assert.doesNotThrow(() => listVisibleToolNames(host), 'listVisibleToolNames 同样不许抛');
  }
});

// ── R24/R25：live-reuse 重挂路径（rePinReusedAgent）的行为守护 ──────────
//
// 2026-10-17 事故：插件重载后引擎室 agent 被复用，per-scope 的 restrict 层随
// 插件一起丢了，模型拿到全部 62 个工具。rePinReusedAgent 就是修这个的，但
// 把里面 pinEngineRoomTools / attachPersonTools 两行都删掉，全量 1295 条一条
// 都不红。这组用例直调它，从审计行与宿主记录两头钉住。
/** 全部 event=tool_policy 且 policy 以 'reuse ' 开头的行（R28：重复记账要能被发现）。 */
function reusePolicyAll(logsDir: string): string[] {
  const file = path.join(logsDir, 'heartbeat.jsonl');
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
  return lines
    .filter((e) => e['event'] === 'tool_policy' && String(e['policy'] ?? '').startsWith('reuse '))
    .map((e) => String(e['policy'] ?? ''));
}

function reusePolicy(logsDir: string): string {
  const hit = reusePolicyAll(logsDir);
  assert.ok(hit.length >= 1, 'reuse 路径必须落一条 tool_policy 审计行：' + JSON.stringify(hit));
  return hit[hit.length - 1] as string;
}

function reuseDeps(logsDir: string) {
  return { extraTools: undefined, guard: {}, policy: {}, paths: { logsDir, dataDir: logsDir } } as unknown as Parameters<typeof rePinReusedAgent>[0];
}

test('R24① 正常宿主：reuse 路径必须真的重挂 restrict 与 person 工具', () => {
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-reuse-ok-'));
  class HostTools {
    seen: { allow: string[] }[] = [];
    registered: string[] = [];
    schemas() { return [{ name: 'web_search' }, { name: 'compress' }]; }
    restrict(filter: { allow: string[] }) { this.seen.push(filter); return undefined; }
    register(definition: unknown) { const n = (definition as { name?: string }).name ?? ''; this.registered.push(n); return () => {}; }
  }
  const host = new HostTools();
  const agent = { ctx: { get: (name: string) => (name === 'tools' ? host : undefined) } };
  assert.doesNotThrow(() => rePinReusedAgent(reuseDeps(logsDir), agent as unknown as Parameters<typeof rePinReusedAgent>[1]));
  const policy = reusePolicy(logsDir);
  assert.ok(policy.includes('reuse restrict=ok allow=web_search|compress'),
    '重挂必须真的把 allow 名单打回宿主（删掉 pinEngineRoomTools 调用就红）：' + policy);
  assert.ok(policy.includes('visibleGlobal=compress,web_search'), '读名口径仍在：' + policy);
  assert.ok(policy.includes('person_tools=scoped(person_write,person_read)'),
    'person 工具必须一起重挂（删掉 attachPersonTools 调用就红）：' + policy);
  assert.equal(host.seen.length, 1, 'restrict 必须恰好落到宿主上一次');
  assert.deepEqual(host.registered, ['person_write', 'person_read'], '两个 person 工具都要重新注册');
  // R28：一次重挂只能记一条账。在函数末尾复制一份 appendAuditLine 时这里必须红
  //（否则运维会在审计里看到两条一模一样的 tool_policy，且没有任何信号）。
  assert.equal(reusePolicyAll(logsDir).length, 1, '一次重挂只能落一条 reuse 审计行：' + JSON.stringify(reusePolicyAll(logsDir)));
});

test('R24② agent 没有可用 ctx：记 reuse-pin=ctx-missing 且不抛', () => {
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-reuse-noctx-'));
  const noCtx = {} as unknown as Parameters<typeof rePinReusedAgent>[1];
  assert.doesNotThrow(() => rePinReusedAgent(reuseDeps(logsDir), noCtx), 'agent 没有 ctx 时不许抛');
  assert.ok(reusePolicy(logsDir).includes('reuse reuse-pin=ctx-missing'),
    'ctx 缺失必须落 ctx-missing 归因：' + reusePolicy(logsDir));

  const badGet = { ctx: { get: {} } } as unknown as Parameters<typeof rePinReusedAgent>[1];
  const logsDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-reuse-badget-'));
  assert.doesNotThrow(() => rePinReusedAgent(reuseDeps(logsDir2), badGet), 'ctx.get 不是函数时不许抛');
  assert.ok(reusePolicy(logsDir2).includes('reuse reuse-pin=ctx-missing'),
    'ctx.get 不是函数与缺失同档：' + reusePolicy(logsDir2));
});

test('R24③ agentCtx.get 抛错：记 reuse-pin=threw(...) 且不抛', () => {
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-reuse-threw-'));
  const boom = 'tools service read exploded';
  const agent = { ctx: { get: () => { throw new Error(boom); } } } as unknown as Parameters<typeof rePinReusedAgent>[1];
  assert.doesNotThrow(() => rePinReusedAgent(reuseDeps(logsDir), agent), 'best-effort：读宿主失败不许把拍子打断');
  const policy = reusePolicy(logsDir);
  assert.ok(policy.includes('reuse reuse-pin=threw('), '读失败必须落 threw 归因：' + policy);
  assert.ok(policy.includes(boom), '归因里要带原文片段，运维才看得懂：' + policy);
});

// ── R27：ensureAgent live 复用分支 → rePinReusedAgent 的调用关系守护 ────
//
// R24 钉住的是「rePinReusedAgent 被调用之后的行为」，钉不住「这行调用还在
// 不在」。2026-10-17 事故的触发点是插件重载 → live agent 被复用 → 重挂那一
// 行漏掉；谁把 agent-runtime.ts 里的 `rePinReusedAgent(deps, agent)` 改成
// void 0（或把 live 分支改走 resume），函数级单测全绿、真机上 62 个工具照旧
// 外泄。这条用例从 ensureAgent 的真实 live 分支走一遍。
test('R27 ensureAgent 的 live 复用分支必须真的调用重挂（删掉那行调用就红）', async () => {
  const sb = sandboxDir('hb-n27-');
  process.env.HEARTBEAT_DATA_DIR = path.join(sb, 'data');
  resetWorkspaceForTest();
  resetHomeAgent();
  initWorkspace();
  const w = workspace();
  const guard = createPathGuard(w.dataDir);
  const logsDir = w.logsDir;

  class HostTools {
    seen: { allow: string[] }[] = [];
    registered: string[] = [];
    schemas() { return [{ name: 'web_search' }, { name: 'compress' }]; }
    restrict(filter: { allow: string[] }) { this.seen.push(filter); return undefined; }
    register(definition: unknown) {
      this.registered.push((definition as { name?: string }).name ?? '');
      return () => {};
    }
  }
  const host = new HostTools();
  const liveAgent = {
    id: 'hb-home',
    ctx: { get: (name: string) => (name === 'tools' ? host : undefined) },
    session: { id: 'session-home' },
    options: { model: 'test-model' },
  };
  writeBeatState(guard, w, { sessionId: 'session-home' });
  const deps = {
    extraTools: undefined,
    guard,
    policy: {},
    paths: w,
    ctx: {
      agents: {
        get: (id: string) => (id === 'session-home' ? liveAgent : undefined),
        resume: async () => { throw new Error('live 分支不许走 resume'); },
        create: async () => { throw new Error('live 分支不许走 create'); },
      },
      get: () => undefined,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    },
  } as unknown as Parameters<typeof ensureAgent>[0];

  try {
    resetHomeAgent();
    const got = await ensureAgent(deps);
    // ① live 分支必须复用那个 agent，不是 create / resume 出来的新对象。
    assert.equal(got, liveAgent, 'ensureAgent 必须直接在 live 分支复用宿主给的 agent');

    // ② 审计序列：agent_reuse_live 必须紧跟一条 policy 以 'reuse ' 开头的 tool_policy。
    const rows = fs.readFileSync(path.join(logsDir, 'heartbeat.jsonl'), 'utf8')
      .trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    const reuseIdx = rows.findIndex((r) => r['event'] === 'agent_reuse_live');
    assert.ok(reuseIdx >= 0, 'live 分支必须先记 agent_reuse_live：' + JSON.stringify(rows.map((r) => r['event'])));
    const after = rows.slice(reuseIdx + 1);
    const pinIdx = after.findIndex((r) => r['event'] === 'tool_policy' && String(r['policy'] ?? '').startsWith('reuse '));
    assert.ok(pinIdx >= 0,
      'agent_reuse_live 之后必须有一条 reuse 重挂审计行（删掉 rePinReusedAgent 调用就红）：'
      + JSON.stringify(rows.map((r) => r['event'])));
    assert.ok(pinIdx <= 1,
      '重挂必须紧跟复用（实测序列 agent_reuse_live, person_tool_registered, tool_policy——中间只许夹 person 注册）：'
      + JSON.stringify(after.map((r) => r['event'])));

    // ③ 那条 policy 的实到值。
    const policy = String(after[pinIdx]?.['policy']);
    assert.ok(policy.startsWith('reuse restrict=ok allow=web_search|compress'),
      'reuse 重挂必须真的把 allow 名单打回宿主：' + policy);
    assert.ok(policy.includes('person_tools=scoped(person_write,person_read)'),
      'live 复用路径必须连 person 工具一起重挂：' + policy);

    // ④ 宿主侧的实到值：restrict 恰好一次，person 两个工具都重注册。
    assert.equal(host.seen.length, 1, 'restrict 必须恰好落到宿主上一次');
    assert.deepEqual(host.seen[0], { allow: ['web_search', 'compress'] });
    assert.deepEqual(host.registered, ['person_write', 'person_read']);
    assert.equal(reusePolicyAll(logsDir).length, 1, '一次复用只许记一条 reuse 审计行');
  } finally {
    // agentPromise 是模块级单例：不复位会污染同文件后续用例。
    resetHomeAgent();
    delete process.env.HEARTBEAT_DATA_DIR;
    resetWorkspaceForTest();
  }
});

// ── R22/R23：pin 把 restrict 绑回宿主 this + 「有但不是函数」的归因 ──────
//
// R21 起 restrict 调用改走局部变量 restrictFn.call(tools, ...)。若退化成裸
// 调用 restrictFn(...)，真宿主（a3 dsh-tools 的 restrict(filter) 用 this.layers
// / this.ctx）会 TypeError → allow 名单根本不生效、审计只留 restrict=threw，
// 而箭头函数/普通函数形状的假宿主照样「成功」。
test('R22 restrict 必须以宿主为 this 调用（class 实例宿主，记录写进 this.seen）', () => {
  class HostTools {
    seen: { allow: string[] }[] = [];
    schemas() { return [{ name: 'web_search' }, { name: 'compress' }]; }
    restrict(filter: { allow: string[] }) { this.seen.push(filter); return undefined; }
  }
  const host = new HostTools();
  const notes: string[] = [];
  const agentCtx = { get: (name: string) => (name === 'tools' ? host : undefined) };
  pinEngineRoomTools(
    { extraTools: undefined } as unknown as Parameters<typeof pinEngineRoomTools>[0],
    agentCtx,
    notes,
  );
  assert.equal(host.seen.length, 1,
    'restrict 必须看见一次调用，且 this 必须是宿主本身（裸调用会让 this 变 undefined）：' + notes.join(' | '));
  assert.deepEqual(host.seen[0], { allow: ['web_search', 'compress'] }, 'allow 名单必须原样送达');
  assert.ok(notes.includes('restrict=ok allow=web_search|compress'),
    '只有 this 绑对了 restrict 才不会抛：' + notes.join(' | '));
  assert.ok(!notes.some((n) => n.startsWith('restrict=threw')),
    '真宿主上不许出现 restrict=threw：' + notes.join(' | '));
});

test('R23 restrict 存在但不是函数 → 记 restrict=no-api（不是 threw）', () => {
  // 区分「根本没有 restrict」与「有个东西但不是函数」：都该记 no-api。
  // 把 typeof 判据写成 !restrictFn 就会把后者当成可调用，调用时抛 TypeError
  // → 记成 restrict=threw，归因就错了。
  const notes: string[] = [];
  const agentCtx = {
    get: (name: string) => (name === 'tools' ? { restrict: {}, schemas: () => [] } : undefined),
  };
  pinEngineRoomTools(
    { extraTools: undefined } as unknown as Parameters<typeof pinEngineRoomTools>[0],
    agentCtx,
    notes,
  );
  assert.ok(notes.includes('restrict=no-api'),
    '不是函数就必须归到 no-api 档：' + notes.join(' | '));
  assert.ok(!notes.some((n) => n.startsWith('restrict=threw')),
    '不许因为调用非函数而落 threw：' + notes.join(' | '));
  // 注意：visibleGlobal= 那行本来就在 restrict 分支内部，rc5 时期也是
  // 「没有 restrict 就不落」——这里只钉归因（no-api 而不是 threw），不改口径。
  assert.ok(!notes.some((n) => n.startsWith('visibleGlobal=')),
    'restrict 不可用时 visibleGlobal= 沿用原有口径（不落）：' + notes.join(' | '));
});

// ── R26：restrict 的宿主形态覆盖（this 绑定在不同对象形状下都要对）──────
//
// R22 只覆盖 class 原型方法。这里补三种更刁钻的形状：getter 返回已绑定
// 函数、Proxy 包住 class 实例（get 透传但 this 是代理）、Object.create(null)
// 的无原型对象。实现本身都已正确，本组只是把行为钉进用例。
test('R26 restrict 宿主形状：getter / Proxy / 无原型对象都要以宿主为 this', () => {
  // ① getter 形态：读取 restrict 走 getter，拿到的是依赖 this 的函数。
  //    （注：若 getter 返回的是 `fn.bind(this)`，this 已被固化、`.call(null)`
  //    也照样成功——那种形状对 this 本就免疫，钉不出东西，所以这里用
  //    「getter 返回方法本身、方法体读 this.seen」这种会真受 this 影响的写法。）
  class GetterHost {
    seen: { allow: string[] }[] = [];
    private _r(filter: { allow: string[] }) { this.seen.push(filter); return undefined; }
    get restrict() { return this._r; }
    schemas() { return [{ name: 'web_search' }, { name: 'compress' }]; }
  }
  const h1 = new GetterHost();
  const notes1: string[] = [];
  pinEngineRoomTools({ extraTools: undefined } as unknown as Parameters<typeof pinEngineRoomTools>[0],
    { get: (n: string) => (n === 'tools' ? h1 : undefined) }, notes1);
  assert.deepEqual(h1.seen, [{ allow: ['web_search', 'compress'] }], 'getter 宿主也必须收到一次调用：' + notes1.join(' | '));
  assert.ok(notes1.includes('restrict=ok allow=web_search|compress'), notes1.join(' | '));

  // ② Proxy 包住 class 实例：get 陷阱原样透传方法（不 bind），this 是代理，
  //    this.seen 要能穿过代理写回 target。
  class ProxyHost {
    seen: { allow: string[] }[] = [];
    schemas() { return [{ name: 'web_search' }, { name: 'compress' }]; }
    restrict(filter: { allow: string[] }) { this.seen.push(filter); return undefined; }
  }
  const target = new ProxyHost();
  const proxied = new Proxy(target, {
    get(t, prop, receiver) { return Reflect.get(t, prop, receiver) as unknown; },
  });
  const notes2: string[] = [];
  pinEngineRoomTools({ extraTools: undefined } as unknown as Parameters<typeof pinEngineRoomTools>[0],
    { get: (n: string) => (n === 'tools' ? proxied : undefined) }, notes2);
  assert.deepEqual(target.seen, [{ allow: ['web_search', 'compress'] }], 'Proxy 宿主也必须收到一次调用：' + notes2.join(' | '));
  assert.ok(notes2.includes('restrict=ok allow=web_search|compress'), notes2.join(' | '));

  // ③ Object.create(null)：没有原型链，restrict 是自有属性且依赖 this。
  const nullProto = Object.create(null) as Record<string, unknown>;
  const seen3: { allow: string[] }[] = [];
  nullProto['schemas'] = () => [{ name: 'web_search' }, { name: 'compress' }];
  nullProto['restrict'] = function (this: { seen: unknown[] }, filter: { allow: string[] }): undefined {
    this.seen.push(filter);
    return undefined;
  };
  nullProto['seen'] = seen3;
  const notes3: string[] = [];
  pinEngineRoomTools({ extraTools: undefined } as unknown as Parameters<typeof pinEngineRoomTools>[0],
    { get: (n: string) => (n === 'tools' ? nullProto : undefined) }, notes3);
  assert.deepEqual(seen3, [{ allow: ['web_search', 'compress'] }], '无原型宿主也必须收到一次调用：' + notes3.join(' | '));
  assert.ok(notes3.includes('restrict=ok allow=web_search|compress'), notes3.join(' | '));
});

// ── R20：启动路径整体 fail-open 的端到端守护（本单的核心目的）──────
//
// R16 只钉住了 detectToolsApi 一个函数，可启动路径上还有别的裸属性读：
// pinEngineRoomTools 的 `tools?.restrict`（R21 修掉）。这条用例从
// makeHomeSetup 整段跑，断言「任意抛错宿主 → setup 仍然 resolve、tool_policy
// 行照落」——谁再往启动路径里插一行裸读，这里就红。
test('R20 启动路径端到端：任意抛错宿主都不许让 makeHomeSetup reject，tool_policy 照落', async () => {
  // (a) schemas 的 getter 抛错、getAll 可用、restrict 正常。
  const restrictCalls: { allow: string[] }[] = [];
  const hostA = {
    get schemas(): never { throw new Error('schemas getter boom'); },
    getAll: () => [{ name: 'ledger' }, { name: 'web_search' }],
    restrict(filter: { allow: string[] }) { restrictCalls.push(filter); return undefined; },
  };
  const linesA = await runHomeSetup(hostA); // 不许 reject
  const policyA = linesA.join(' | ');
  assert.ok(policyA.length > 0, 'tool_policy 行必须照落：' + policyA);
  assert.match(policyA, /toolsReady=/, '必须记到 toolsReady 那一档：' + policyA);
  assert.ok(!policyA.includes('toolsReady=no-api'),
    '(a) 的 getAll 是可用的，不许判成 no-api 直接跳过等待：' + policyA);
  assert.ok(restrictCalls.length >= 1, 'restrict 至少要执行一次（读名失败也不许跳过 pin）');

  // (b) 任何属性读都抛的 Proxy：连 restrict / schemas / getAll 都读不到。
  const boomAll = new Proxy({}, {
    get(): never { throw new Error('property read boom'); },
    has(): never { throw new Error('property read boom'); },
  });
  const linesB = await runHomeSetup(boomAll); // 不许 reject（R21 钉的就是这一步）
  const policyB = linesB.join(' | ');
  assert.ok(policyB.length > 0, '(b) 连审计行都要落下来：' + policyB);
  assert.match(policyB, /toolsReady=no-api/, '两版读法都读不到时必须记 no-api：' + policyB);
  assert.ok(policyB.includes('restrict=no-api'),
    '(b) restrict 读不到必须是 no-api 的降级记录，而不是异常穿透：' + policyB);
});

// ── R19：listVisibleToolNames 的遍历外层 try 只兜「entries.length 抛错」这类形状──
test('R19 遍历外层兜底：Array.isArray 为真但 length 读取抛错的 Proxy → 返回 []，不抛', () => {
  // listVisibleTools 只做 Array.isArray 判定，会把这种 Proxy 原样返回；
  // 随后 for 循环读 entries.length 就会抛——只有外层 try 能接住。
  const arr = [1, 2];
  const hostileArray = new Proxy(arr, {
    get(target, prop, receiver) {
      if (prop === 'length') throw new Error('length read boom');
      return Reflect.get(target, prop, receiver) as unknown;
    },
  });
  assert.equal(Array.isArray(hostileArray), true, '前提：Proxy 的 target 是数组，listVisibleTools 会原样返回它');
  const host = { getAll: () => hostileArray };
  assert.equal(listVisibleTools(host) as unknown, hostileArray,
    '前提复核：listVisibleTools 只判 Array.isArray，会把这个 Proxy 原样返回（不读 length 就不许抛）');
  let names: string[] = ['sentinel'];
  assert.doesNotThrow(() => { names = listVisibleToolNames(host); }, '遍历失败不许向上抛（启动路径）');
  assert.deepEqual(names, [], '读不到任何条目时按空列表返回');
});

// ── R18：rc5 降级路径里 register_failed 之后的续跑（三方确认的零守护点）──
//
// 第一条 def 先试 register(def, {when}) 抛错、随后降级 register(def) 也抛错
// → 它在 catch 里落了 register_failed 之后**必须继续下一条 def**。
// 若有人在该 catch 末尾加 throw e2 或把降级改成「失败即放弃」，rc5 真机上
// person 工具会静默少注册，而现有用例一条都不会红。
test('R18 rc5 降级路径：一条 def 两种形态都失败后，下一条仍必须注册', () => {
  const calls: string[][] = [];
  const host = {
    schemas: () => [{ name: 'x' }],
    register(definition: unknown, options?: unknown) {
      const name = (definition as { name?: string }).name ?? '';
      calls.push([name, options === undefined ? 'plain' : 'opts']);
      if (name === 'person_write') throw new Error('write gate exploded');
      return () => {};
    },
  };
  const audit: Record<string, unknown>[] = [];
  registerPersonToolsFallback(host, [{ name: 'person_write' }, { name: 'person_read' }], () => true, 'no-api', (e) => audit.push(e));
  assert.deepEqual(calls, [
    ['person_write', 'opts'], ['person_write', 'plain'], ['person_read', 'opts'],
  ], '第一条两种形态都失败后，第二条必须继续走注册流程（少一条就是静默不注册）');
  assert.deepEqual(
    audit.filter((e) => e['event'] === 'person_tool_register_failed').map((e) => e['tool']),
    ['person_write'],
    '失败那条照旧落 register_failed',
  );
  const done = audit.find((e) => e['event'] === 'person_tool_registered');
  assert.equal(done?.['mode'], 'global-gate', '降级后归因必须是 global-gate');
  assert.deepEqual(audit.map((e) => e['event']), ['person_tool_register_failed', 'person_tool_registered'],
    '整体审计序列（不许多出或吞掉条目）');
});
