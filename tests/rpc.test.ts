// H-85: regression cover for the settings-card RPC surface. The route is the
// plugin's only inbound browser entry point and had no test file at all.
//
// The fake context mirrors the host contract `installHeartbeatRpc` depends on:
// `ctx.inject(['connection'], cb)` hands back a scoped context whose
// `connection.fetch.register()` we capture, plus `agents` and `effect`.

import { sandboxDir } from './_sandbox.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initWorkspace, resetWorkspaceForTest, workspace } from '../src/core/paths.js';
import { createPathGuard } from '../src/core/path-guard.js';
import { loadPolicy, updateUserPolicy } from '../src/config/load.js';
import type { Policy } from '../src/config/schema.js';
import { saveEncryptedText } from '../src/vault/vault.js';
import { gateFilePath, resumeFocus } from '../src/core/orchestrator.js';
import { bindingsFilePath } from '../src/core/bindings.js';
import { installHeartbeatRpc, RPC_ROUTE_PATH } from '../src/rpc.js';
import { commitOps } from '../src/profile/commit.js';
import {
  PROJECTS_TTL_DEFAULT,
  PROJECTS_STATE_VERSION,
  PROJECTS_TTL_DAYS,
  findProject,
  loadProjectsState,
  saveProjectsState,
} from '../src/profile/projects.js';
import { resolveProjectsTtlDays } from '../src/profile/projects.js';
import { profileFilePath } from '../src/profile/store.js';
import type { ProjectState } from '../src/profile/projects.js';

interface Route {
  path: string;
  methods: string[];
  requestBody?: string;
  fetch(request: Request): Promise<Response>;
}

interface RpcResult {
  ok: boolean;
  value?: unknown;
  error?: { code: string; message: string };
}

let sandbox = '';
let guard: ReturnType<typeof createPathGuard>;
let policy: Policy;
let route: Route;
let configValue: Record<string, unknown>;
let setCalls: unknown[];
let uiGetThrows = false;

const UI_DEFAULTS = {
  intervalMin: 20,
  maxDailySend: 3,
  timeInjectMin: 25,
  statusbar: true,
  idleMode: false,
  tokenSaver: false,
  // v2.2.1-native.1: '' = follow data/settings/vision.json / built-in auto.
  visionEngine: '',
  psyEnabled: false,
  // v2.5: focus-following observation is a policy-layer field surfaced here.
  autoObserve: false,
};

beforeEach(() => {
  sandbox = sandboxDir('hb-rpc-');
  process.env.HEARTBEAT_DATA_DIR = path.join(sandbox, 'data');
  resetWorkspaceForTest();
  initWorkspace();
  guard = createPathGuard(workspace().dataDir);
  policy = loadPolicy(guard, workspace().configDir, workspace().settingsDir);
  configValue = { ...UI_DEFAULTS };
  setCalls = [];
  uiGetThrows = false;

  const ui = {
    get: () => {
      if (uiGetThrows) throw new Error('runtime not initialized');
      return { ...configValue };
    },
    set: (patch: unknown) => {
      setCalls.push(patch);
      Object.assign(configValue, patch as Record<string, unknown>);
    },
  };

  let captured: Route | undefined;
  const scoped = {
    connection: {
      // H-41: the host's /api gate (`connection.admit` → `requestRejection`).
      // Its presence is what lets the destructive endpoints serve at all.
      admit() { /* host gate */ },
      fetch: {
        register(r: Route) { captured = r; return () => { /* dispose */ }; },
      },
    },
    agents: { get: () => undefined },
    effect(fn: () => unknown) { fn(); return () => { /* dispose */ }; },
  };
  const ctx = {
    inject(_services: string[], callback: (s: unknown) => void) { callback(scoped); },
    logger: { info() { /* quiet */ } },
  };

  installHeartbeatRpc(
    ctx as never,
    { paths: workspace(), guard, policy, ui } as never,
  );
  assert.ok(captured, 'the route must be registered during install');
  route = captured;
  // Focus mode is module-level state: a case that pauses must not leak into
  // the next one (file state lives in each case's own sandbox).
  resumeFocus();
});

after(() => {
  if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true });
});

async function callRaw(body: string): Promise<Response> {
  return route.fetch(new Request('http://127.0.0.1/api/heartbeat', { method: 'POST', body }));
}

async function call(envelope: unknown): Promise<Response> {
  return callRaw(JSON.stringify(envelope));
}

async function result(payload: unknown): Promise<RpcResult> {
  const res = await call({ type: 'client-request', rpcId: 'r1', payload });
  assert.equal(res.status, 200);
  const body = await res.json() as { type: string; rpcId: string; result: RpcResult };
  assert.equal(body.type, 'server-response');
  assert.equal(body.rpcId, 'r1');
  return body.result;
}

// ── route registration ───────────────────────────────────────────────────

test('the card route is registered under /api, POST, buffered body', () => {
  assert.equal(route.path, RPC_ROUTE_PATH);
  assert.deepEqual(route.methods, ['POST']);
  assert.equal(route.requestBody, 'buffered');
});

// ── envelope validation ──────────────────────────────────────────────────

test('a non-JSON body is rejected with 400 before any endpoint runs', async () => {
  const res = await callRaw('not json at all');
  assert.equal(res.status, 400);
  assert.equal(await res.text(), 'body is not JSON');
});

test('a malformed envelope is rejected with 400', async () => {
  const cases: unknown[] = [
    { type: 'server-response', rpcId: 'r1', payload: {} },  // wrong type
    { type: 'client-request', rpcId: 7, payload: {} },      // rpcId not a string
    { type: 'client-request', rpcId: 'r1', payload: null }, // null payload
    { type: 'client-request', rpcId: 'r1', payload: 'x' },  // payload not an object
  ];
  for (const envelope of cases) {
    const res = await call(envelope);
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(envelope)}`);
    assert.equal(await res.text(), 'invalid envelope');
  }
});

test('an unknown endpoint is a bad-request result, not a 5xx', async () => {
  const r = await result({ endpoint: 'no.such.endpoint' });
  assert.equal(r.ok, false);
  assert.equal(r.error!.code, 'bad-request');
  assert.match(r.error!.message, /unknown endpoint/);
});

test('a throwing endpoint is reported as an internal error, never as a crash', async () => {
  uiGetThrows = true;
  const r = await result({ endpoint: 'config.get' });
  assert.equal(r.ok, false);
  assert.equal(r.error!.code, 'internal');
  assert.match(r.error!.message, /runtime not initialized/);
});

// ── bindings ─────────────────────────────────────────────────────────────

test('bindings.get: an empty workspace reports an empty binding list', async () => {
  const r = await result({ endpoint: 'bindings.get' });
  assert.equal(r.ok, true);
  assert.deepEqual((r.value as { bindings: unknown[] }).bindings, []);
});

test('bindings.add: only session-… ids are accepted, and the file is written', async () => {
  const bad = await result({ endpoint: 'bindings.add', sessionId: 'lobby' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error!.code, 'bad-request');

  const good = await result({ endpoint: 'bindings.add', sessionId: 'session-abc', observe: true });
  assert.equal(good.ok, true);
  assert.equal((good.value as { sessionId: string }).sessionId, 'session-abc');
  assert.equal((good.value as { deliver: boolean }).deliver, true, 'deliver defaults on');
  assert.equal((good.value as { observe: boolean }).observe, true);

  const saved = JSON.parse(fs.readFileSync(bindingsFilePath(workspace().settingsDir), 'utf8')) as { bindings: unknown[] };
  assert.equal(saved.bindings.length, 1);
});

test('bindings.add: the home session cannot be bound (the decision always runs there)', async () => {
  saveEncryptedText(guard, gateFilePath(workspace()), JSON.stringify({ sessionId: 'session-home' }));
  const r = await result({ endpoint: 'bindings.add', sessionId: 'session-home' });
  assert.equal(r.ok, false);
  assert.equal(r.error!.code, 'bad-request');
  assert.match(r.error!.message, /正身/);
});

test('H-09/H-45: bindings.remove on the home releases gate.json through the shared path', async () => {
  const home = 'session-home';
  saveEncryptedText(guard, gateFilePath(workspace()), JSON.stringify({ sessionId: home }));
  await result({ endpoint: 'bindings.add', sessionId: home }); // refused, but harmless here

  const r = await result({ endpoint: 'bindings.remove', sessionId: home });
  assert.equal(r.ok, true);
  const value = r.value as { removed: boolean; homeReset: boolean };
  assert.equal(value.homeReset, true, 'removing the home must reset it');
  assert.equal(fs.existsSync(gateFilePath(workspace())), false);

  const audit = fs.readFileSync(path.join(workspace().logsDir, 'heartbeat.jsonl'), 'utf8');
  assert.match(audit, /"event":"home_reset"/);
  assert.match(audit, /session-home/);
});

test('bindings.remove: a foreign id leaves the gate file alone', async () => {
  saveEncryptedText(guard, gateFilePath(workspace()), JSON.stringify({ sessionId: 'session-home' }));
  const r = await result({ endpoint: 'bindings.remove', sessionId: 'session-other' });
  assert.equal(r.ok, true);
  assert.equal((r.value as { homeReset: boolean }).homeReset, false);
  assert.equal(fs.existsSync(gateFilePath(workspace())), true);
});

// ── config ───────────────────────────────────────────────────────────────

test('config.get: the card reads the seven live values', async () => {
  const r = await result({ endpoint: 'config.get' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.value, UI_DEFAULTS);
});

test('config.set: an empty or unrecognised patch is a bad-request', async () => {
  const none = await result({ endpoint: 'config.set' });
  assert.equal(none.ok, false);
  assert.equal(none.error!.code, 'bad-request');
  assert.match(none.error!.message, /no recognized field/);

  const unknownKey = await result({ endpoint: 'config.set', nope: 1 });
  assert.equal(unknownKey.ok, false);
});

test('config.set: the card vision engine is a recognised field', async () => {
  const r = await result({ endpoint: 'config.set', visionEngine: 'modlens' });
  assert.equal(r.ok, true);
  assert.equal(setCalls.length, 1);
  assert.equal((r.value as { visionEngine: string }).visionEngine, 'modlens');
});

test('config.set: v2.5 autoObserve is recognised on its own and audited', async () => {
  const r = await result({ endpoint: 'config.set', autoObserve: true });
  assert.equal(r.ok, true, 'the policy-layer switch must pass the whitelist alone');
  assert.equal(setCalls.length, 1);
  assert.equal((r.value as { autoObserve: boolean }).autoObserve, true);
  const audit = fs.readFileSync(path.join(workspace().logsDir, 'heartbeat.jsonl'), 'utf8');
  assert.match(audit, /autoObserve/);
});

test('config.set: the experimental concludeSilentTurn switch is recognised on its own', async () => {  const r = await result({ endpoint: 'config.set', concludeSilentTurn: true });
  assert.equal(r.ok, true, 'the fixed key name must pass the whitelist alone');
  assert.equal(setCalls.length, 1);
  assert.equal((r.value as { concludeSilentTurn: boolean }).concludeSilentTurn, true);
  const audit = fs.readFileSync(path.join(workspace().logsDir, 'heartbeat.jsonl'), 'utf8');
  assert.match(audit, /concludeSilentTurn/);
});

test('config.set: a recognised patch goes to the setter and is audited', async () => {
  const r = await result({ endpoint: 'config.set', intervalMin: 45, maxDailySend: 5 });
  assert.equal(r.ok, true);
  assert.equal(setCalls.length, 1);
  assert.equal((r.value as { intervalMin: number }).intervalMin, 45);

  const audit = fs.readFileSync(path.join(workspace().logsDir, 'heartbeat.jsonl'), 'utf8');
  assert.match(audit, /ui_config_set/);
  assert.match(audit, /intervalMin/);
});

// ── read-only listings ───────────────────────────────────────────────────

test('seeds.list / interests.list on an empty workspace answer ok, not an error', async () => {
  const seeds = await result({ endpoint: 'seeds.list' });
  assert.equal(seeds.ok, true);
  const sv = seeds.value as { active: unknown[]; archived: unknown[]; cap: number };
  assert.deepEqual(sv.active, []);
  assert.deepEqual(sv.archived, []);
  assert.equal(typeof sv.cap, 'number');

  const interests = await result({ endpoint: 'interests.list' });
  assert.equal(interests.ok, true);
  assert.ok(interests.value, 'the effective interests document is returned');
});

test('seeds.archive with an unknown id is a not-found result', async () => {
  const r = await result({ endpoint: 'seeds.archive', id: 's-nope' });
  assert.equal(r.ok, false);
  assert.equal(r.error!.code, 'not-found');
});

// ── H-41: the host gate is a declared dependency, not an assumption ──────

test('H-41/⑦A: without the host gate only the low-sensitivity read-only verbs serve', async () => {
  let captured: Route | undefined;
  const scoped = {
    connection: {
      // No `admit` / `requestRejection` — a host that dropped the /api gate.
      fetch: { register(r: Route) { captured = r; return () => { /* dispose */ }; } },
    },
    agents: { get: () => undefined },
    effect(fn: () => unknown) { fn(); return () => { /* dispose */ }; },
  };
  const ctx = {
    inject(_services: string[], callback: (s: unknown) => void) { callback(scoped); },
    logger: { info() { /* quiet */ } },
  };
  const ui = { get: () => ({ ...UI_DEFAULTS }), set: () => { /* unused */ } };
  installHeartbeatRpc(ctx as never, { paths: workspace(), guard, policy, ui } as never);
  assert.ok(captured, 'the route still registers so the read-only card keeps working');

  const post = async (payload: Record<string, unknown>): Promise<RpcResult> => {
    const res = await captured!.fetch(new Request('http://127.0.0.1/api/heartbeat', {
      method: 'POST',
      body: JSON.stringify({ type: 'client-request', rpcId: 'r1', payload }),
    }));
    const body = (await res.json()) as { result: RpcResult };
    return body.result;
  };

  const refused = await post({ endpoint: 'seeds.delete', id: 's-nope' });
  assert.equal(refused.ok, false);
  assert.equal(refused.error!.code, 'forbidden');
  assert.match(refused.error!.message, /H-41/);

  // ⑦A (2026-10-17): a verb that only READS memory is refused too — H-41 left
  // every non-destructive verb open, which included the whole profile.
  for (const endpoint of ['seeds.list', 'interests.list', 'profile.digest', 'profile.partitions', 'migrate.export']) {
    const r = await post({ endpoint });
    assert.equal(r.ok, false, `${endpoint} must be refused without the host gate`);
    assert.equal(r.error!.code, 'forbidden');
  }

  // …while the liveness/settings verbs the card needs still serve.
  const allowed = await post({ endpoint: 'status' });
  assert.equal(allowed.ok, true);
  const cfg = await post({ endpoint: 'config.get' });
  assert.equal(cfg.ok, true);

  // HB-19: a prototype key is not an endpoint. On a plain-object table these
  // resolved to Object.prototype members instead of reporting bad-request.
  for (const endpoint of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    const r = await post({ endpoint });
    assert.equal(r.ok, false);
    assert.equal(r.error!.code, 'bad-request', `${endpoint} must not resolve to an endpoint`);
  }

  const audit = fs.readFileSync(path.join(workspace().logsDir, 'heartbeat.jsonl'), 'utf8');
  assert.match(audit, /rpc_host_gate_missing/);
});

// ── focus mode (v2.1.0 ①) ────────────────────────────────────────────────
//
// The settings card drives the pause through these three verbs. The review
// found the operational CLI wrote only a module variable in its OWN process,
// so the file half is what actually carries a CLI pause to the host; these
// cases pin both halves and the merge in focus.status.

test('focus: status starts off, pause writes both halves, resume clears the file', async () => {
  const off = await result({ endpoint: 'focus.status' });
  assert.equal(off.ok, true);
  const offValue = off.value as { paused: boolean; until: string | null };
  assert.equal(offValue.paused, false);
  assert.equal(offValue.until, null);

  const paused = await result({ endpoint: 'focus.pause', minutes: 45 });
  assert.equal(paused.ok, true);
  const state = paused.value as { paused: boolean; minutes: number; clock: string; until: string };
  assert.equal(state.paused, true);
  assert.equal(state.minutes, 45);
  assert.match(state.clock, /^\d{2}:\d{2}$/);
  assert.ok(Date.parse(state.until) > Date.now());

  // The cross-process half is on disk under the sandbox data dir.
  const filePath = path.join(workspace().dataDir, 'focus.json');
  const file = JSON.parse(fs.readFileSync(filePath, 'utf8')) as { until: number; minutes: number; via: string };
  assert.equal(file.minutes, 45);
  assert.equal(file.via, 'settings-card');
  assert.ok(file.until > Date.now());

  const status = await result({ endpoint: 'focus.status' });
  assert.equal((status.value as { paused: boolean }).paused, true);

  const resumed = await result({ endpoint: 'focus.resume' });
  assert.equal(resumed.ok, true);
  assert.deepEqual(resumed.value, { paused: false, removed: true });
  assert.equal(fs.existsSync(filePath), false);

  const after = await result({ endpoint: 'focus.status' });
  assert.equal((after.value as { paused: boolean }).paused, false);
});

test('focus.pause refuses a non-positive or non-numeric span and writes nothing', async () => {
  for (const minutes of [0, -5, 'abc']) {
    const r = await result({ endpoint: 'focus.pause', minutes });
    assert.equal(r.ok, false, `minutes=${String(minutes)} must be refused`);
    assert.equal(r.error!.code, 'bad-request');
  }
  assert.equal(fs.existsSync(path.join(workspace().dataDir, 'focus.json')), false);

  // An omitted/null span is not an error: the card may post the field empty,
  // and 30 minutes is the documented default.
  const dflt = await result({ endpoint: 'focus.pause', minutes: null });
  assert.equal(dflt.ok, true);
  assert.equal((dflt.value as { minutes: number }).minutes, 30);
  await result({ endpoint: 'focus.resume' });
});

test('a file-only pause (the CLI path) is visible to focus.status', async () => {
  // Exactly what `heartbeat focus 15` leaves behind: no module state at all.
  resumeFocus();
  const { writeFocusState } = await import('../src/core/focus-store.js');
  writeFocusState(guard, workspace(), 15, Date.now(), 'cli');

  const status = await result({ endpoint: 'focus.status' });
  assert.equal(status.ok, true);
  const value = status.value as { paused: boolean; minutes: number; via: string };
  assert.equal(value.paused, true);
  assert.equal(value.minutes, 15);
  assert.equal(value.via, 'cli');

  const resumed = await result({ endpoint: 'focus.resume' });
  assert.equal(resumed.ok, true);
  assert.deepEqual(resumed.value, { paused: false, removed: true });
});


// ── 批次5：项目视图三端点 + TTL config.set ───────────────────────────────

const NOW5 = Date.now();
const DAY5 = 86_400_000;
const iso5 = (ms: number): string => new Date(ms).toISOString();

/** 真实写入路径种一条 projects 画像条目（返回 id），再给投影文件造三条：
 *  active（2 天前提过）/ dormant（20 天前提过）/ closed（已结案）。 */
function seedProjectsFixture(): { activeId: string; dormantId: string; closedId: string } {
  const seed = (topic: string): string => {
    const outcome = commitOps(guard, workspace().dataDir, [{
      op: 'ADD',
      partition: 'projects',
      topic,
      subTopic: 'ongoing',
      content: `CONTENT-${topic}`,
      temporal: 'volatile',
      why: '种子：rpc 用例前提',
      evidence: [{ kind: 'chat', at: iso5(NOW5 - 5 * DAY5), ref: 'logs/heartbeat.jsonl#k0' }],
    }], { runId: 'seed-rpc', policy, now: NOW5 - 5 * DAY5 });
    assert.equal(outcome.applied.length, 1, '种子条目必须写成功');
    return String(outcome.applied[0]!.id);
  };
  const activeId = seed('项目甲');
  const dormantId = seed('项目乙');
  const closedId = seed('项目丙');
  const mk = (id: string, over: Partial<ProjectState>): ProjectState => ({
    id,
    lastBySource: {},
    lastWanderedAt: null,
    closedAt: null,
    closedBy: null,
    searches: [],
    ...over,
  });
  saveProjectsState(guard, workspace().dataDir, {
    version: PROJECTS_STATE_VERSION,
    seq: 0,
    projects: [
      mk(activeId, { lastBySource: { chat: iso5(NOW5 - 2 * DAY5) } }),
      mk(dormantId, { lastBySource: { chat: iso5(NOW5 - 20 * DAY5) } }),
      mk(closedId, { lastBySource: { chat: iso5(NOW5 - 2 * DAY5) }, closedAt: iso5(NOW5 - DAY5), closedBy: 'panel' }),
    ],
  });
  return { activeId, dormantId, closedId };
}

test('projects.list：空态 ok，counts 全 0', async () => {
  const r = await result({ endpoint: 'projects.list' });
  assert.equal(r.ok, true);
  const v = r.value as { projects: unknown[]; total: number; counts: { active: number; dormant: number; closed: number } };
  assert.deepEqual(v.projects, []);
  assert.equal(v.total, 0);
  assert.deepEqual(v.counts, { active: 0, dormant: 0, closed: 0 });
});

test('projects.list：行形状 + 画像回填 + counts + includeClosed/limit', async () => {
  const { activeId, dormantId, closedId } = seedProjectsFixture();

  const all = await result({ endpoint: 'projects.list', includeClosed: true });
  assert.equal(all.ok, true);
  const va = all.value as { projects: Record<string, unknown>[]; total: number; counts: { active: number; dormant: number; closed: number } };
  assert.equal(va.total, 3);
  assert.deepEqual(va.counts, { active: 1, dormant: 1, closed: 1 });
  const closedRow = va.projects.find((p) => p.id === closedId)!;
  assert.equal(closedRow.status, 'closed');
  assert.equal(closedRow.closedBy, 'panel');
  assert.equal(closedRow.topic, '项目丙');
  assert.equal(closedRow.content, 'CONTENT-项目丙');
  const activeRow = va.projects.find((p) => p.id === activeId)!;
  assert.equal(activeRow.status, 'active');
  assert.equal(typeof activeRow.activeUntil, 'string');
  // 行形状：恰好这 8 个键（id/status/topic/subTopic/content/closedAt/closedBy/activeUntil）。
  assert.deepEqual(Object.keys(activeRow).sort(), ['activeUntil', 'closedAt', 'closedBy', 'content', 'id', 'status', 'subTopic', 'topic']);

  // 缺省不含已结案。
  const open = await result({ endpoint: 'projects.list' });
  assert.equal(open.ok, true);
  const vo = open.value as { projects: { id: string }[]; total: number };
  assert.equal(vo.total, 2);
  assert.equal(vo.projects.some((p) => p.id === closedId), false);

  // limit 生效。
  const limited = await result({ endpoint: 'projects.list', includeClosed: true, limit: 2 });
  assert.equal((limited.value as { projects: unknown[]; total: number }).projects.length, 2);
  assert.equal((limited.value as { total: number }).total, 3);

  // limit 越界是 bad-request。
  const badLimit = await result({ endpoint: 'projects.list', limit: 51 });
  assert.equal(badLimit.ok, false);
  assert.equal(badLimit.error!.code, 'bad-request');
});

test('projects.close：结案落 journal（by=rpc）→ 投影 closed → 审计一行', async () => {
  const { activeId } = seedProjectsFixture();
  const before = loadProjectsState(guard, workspace().dataDir).state.seq;

  const r = await result({ endpoint: 'projects.close', id: activeId });
  assert.equal(r.ok, true);
  const v = r.value as { id: string; status: string; closedAt: string; closedBy: string };
  assert.equal(v.status, 'closed');
  assert.equal(v.closedBy, 'rpc');
  assert.ok(v.closedAt);

  const st = loadProjectsState(guard, workspace().dataDir);
  assert.equal(st.state.seq, before + 1, 'close 事件落 journal，水位 +1');
  const target = findProject(st.state, activeId)!;
  assert.equal(target.closedAt, v.closedAt);
  assert.equal(target.closedBy, 'rpc');

  const audit = fs.readFileSync(path.join(workspace().logsDir, 'heartbeat.jsonl'), 'utf8');
  assert.match(audit, /project_close/);
  assert.match(audit, /"by":"rpc"/);
});

test('projects.close：幂等——重复 close ok 且 closedAt 不变', async () => {
  const { activeId } = seedProjectsFixture();
  const first = await result({ endpoint: 'projects.close', id: activeId });
  assert.equal(first.ok, true);
  const again = await result({ endpoint: 'projects.close', id: activeId });
  assert.equal(again.ok, true);
  const v1 = first.value as { closedAt: string };
  const v2 = again.value as { closedAt: string; already: boolean };
  assert.equal(v2.closedAt, v1.closedAt, '重复结案不重写时间');
  assert.equal(v2.already, true);
});

test('projects.close：画像分区不存在 → not-found；状态里没有 → not-found', async () => {
  const r = await result({ endpoint: 'projects.close', id: 'no-such-entry' });
  assert.equal(r.ok, false);
  assert.equal(r.error!.code, 'not-found');

  // 画像条目在、投影没有 → 也是 not-found（没有可结案的进行中状态）。
  const outcome = commitOps(guard, workspace().dataDir, [{
    op: 'ADD', partition: 'projects', topic: '项目丁', subTopic: 'ongoing',
    content: 'CONTENT-项目丁', temporal: 'volatile', why: 'seed',
    evidence: [{ kind: 'chat', at: iso5(NOW5 - 5 * DAY5), ref: 'logs/heartbeat.jsonl#k0' }],
  }], { runId: 'seed-rpc-2', policy, now: NOW5 });
  const idOnlyProfile = String(outcome.applied[0]!.id);
  const r2 = await result({ endpoint: 'projects.close', id: idOnlyProfile });
  assert.equal(r2.ok, false);
  assert.equal(r2.error!.code, 'not-found');
});

test('projects.wake：active → 幂等 ok/changed:false，不写事件', async () => {
  const { activeId } = seedProjectsFixture();
  const seq0 = loadProjectsState(guard, workspace().dataDir).state.seq;
  const w0 = await result({ endpoint: 'projects.wake', id: activeId });
  assert.equal(w0.ok, true, '活跃项目唤醒是幂等 ok，不是 bad-request');
  const v0 = w0.value as { status: string; changed: boolean };
  assert.equal(v0.status, 'active');
  assert.equal(v0.changed, false);
  assert.equal(loadProjectsState(guard, workspace().dataDir).state.seq, seq0, '活跃项目 wake 不写事件');
});

test('projects.wake：dormant → hand 来源 TOUCH 续期（project_refresh 审计，by=rpc）', async () => {
  const { dormantId } = seedProjectsFixture();
  const w = await result({ endpoint: 'projects.wake', id: dormantId });
  assert.equal(w.ok, true);
  const v = w.value as { status: string; changed: boolean };
  assert.equal(v.status, 'active');
  assert.equal(v.changed, true);
  const target = findProject(loadProjectsState(guard, workspace().dataDir).state, dormantId)!;
  assert.equal(typeof target.lastBySource.hand, 'string', 'dormant 续期必须落 hand 来源');
  assert.equal(target.closedAt, null, '续期不是结案撤销，closedAt 保持 null');

  const audit = fs.readFileSync(path.join(workspace().logsDir, 'heartbeat.jsonl'), 'utf8');
  assert.match(audit, /project_refresh/);
  assert.match(audit, /"by":"rpc"/);
  assert.doesNotMatch(audit, /project_wake/, '休眠续期不得写成撤销结案');
});

test('projects.wake：已结案 → 撤销结案成功且审计 project_wake 一行', async () => {
  const { closedId } = seedProjectsFixture();
  const w1 = await result({ endpoint: 'projects.wake', id: closedId });
  assert.equal(w1.ok, true);
  const target = findProject(loadProjectsState(guard, workspace().dataDir).state, closedId)!;
  assert.equal(target.closedAt, null);
  assert.equal(target.closedBy, null);

  const audit = fs.readFileSync(path.join(workspace().logsDir, 'heartbeat.jsonl'), 'utf8');
  assert.match(audit, /project_wake/);
  // R3：wake 审计行归因必须带 by:'rpc'（对照 close 侧双断言口径）。
  assert.match(audit, /"by":"rpc"/);
});

test('projects.wake：id 不存在 → not-found；缺 id → bad-request', async () => {
  const noId = await result({ endpoint: 'projects.wake' });
  assert.equal(noId.ok, false);
  assert.equal(noId.error!.code, 'bad-request');

  const unknown = await result({ endpoint: 'projects.wake', id: 'no-such-entry' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error!.code, 'not-found');
});

// ── R1：第一道守卫（画像 projects 分区存在且未作废）单独可辨 ──────────────
// 上面 'no-such-entry' 用例画像与投影两边都缺，分不出守卫次序；下面两态都把
// 另一侧造齐，只有第一道守卫能命中——journal 零新增 + closedAt 保持 null。

test('projects.close/wake：投影有 id 但画像条目不存在（ghost-id）→ 第一道守卫 not-found 且不写事件', async () => {
  // 只造投影行，不种画像条目：若第一道守卫被删，close 会直接成功。
  const ghostId = 'ghost-id-r1a';
  saveProjectsState(guard, workspace().dataDir, {
    version: PROJECTS_STATE_VERSION,
    seq: 0,
    projects: [{
      id: ghostId,
      lastBySource: { chat: iso5(NOW5 - 2 * DAY5) },
      lastWanderedAt: null,
      closedAt: null,
      closedBy: null,
      searches: [],
    }],
  });
  const st0 = loadProjectsState(guard, workspace().dataDir);
  assert.equal(st0.state.seq, 0);

  const rc = await result({ endpoint: 'projects.close', id: ghostId });
  assert.equal(rc.ok, false);
  assert.equal(rc.error!.code, 'not-found');

  const rw = await result({ endpoint: 'projects.wake', id: ghostId });
  assert.equal(rw.ok, false);
  assert.equal(rw.error!.code, 'not-found');

  // 第一道守卫命中：journal 零新增、closedAt 保持 null。
  const st1 = loadProjectsState(guard, workspace().dataDir);
  assert.equal(st1.state.seq, st0.state.seq, 'close/wake 都不许写事件');
  const row = findProject(st1.state, ghostId)!;
  assert.equal(row.closedAt, null);
  assert.equal(row.closedBy, null);
});

test('projects.close/wake：画像条目已作废（validTo 非空）→ 第一道守卫 not-found 且不写事件', async () => {
  // stable 条目才能手工作废（volatile 过期是 code-owned，store.ts:511）。
  const added = commitOps(guard, workspace().dataDir, [{
    op: 'ADD', partition: 'projects', topic: '项目戊', subTopic: 'ongoing',
    content: 'CONTENT-项目戊', temporal: 'stable', why: 'seed',
    evidence: [{ kind: 'chat', at: iso5(NOW5 - 5 * DAY5), ref: 'logs/heartbeat.jsonl#k0' }],
  }], { runId: 'seed-r1b', policy, now: NOW5 - 5 * DAY5 });
  assert.equal(added.applied.length, 1, 'stable 种子必须写成功');
  const staleId = String(added.applied[0]!.id);
  const invalidated = commitOps(guard, workspace().dataDir, [{
    op: 'INVALIDATE', id: staleId,
    why: 'R1 用例：手工造一条 validTo 非空的 projects 条目',
    evidence: [{ kind: 'chat', at: iso5(NOW5 - DAY5), ref: 'logs/heartbeat.jsonl#k1' }],
  }], { runId: 'seed-r1b-inv', policy, now: NOW5 });
  assert.equal(invalidated.applied.length, 1, 'stable INVALIDATE 必须成功');
  // 投影里给它造一条进行中的行：若第一道守卫被删，close 会成功——R2 变异靠它变红。
  saveProjectsState(guard, workspace().dataDir, {
    version: PROJECTS_STATE_VERSION,
    seq: 0,
    projects: [{
      id: staleId,
      lastBySource: { chat: iso5(NOW5 - 2 * DAY5) },
      lastWanderedAt: null,
      closedAt: null,
      closedBy: null,
      searches: [],
    }],
  });

  const rc = await result({ endpoint: 'projects.close', id: staleId });
  assert.equal(rc.ok, false);
  assert.equal(rc.error!.code, 'not-found');
  const rw = await result({ endpoint: 'projects.wake', id: staleId });
  assert.equal(rw.ok, false);
  assert.equal(rw.error!.code, 'not-found');

  const st1 = loadProjectsState(guard, workspace().dataDir);
  assert.equal(st1.state.seq, 0, 'journal 零新增');
  const row = findProject(st1.state, staleId)!;
  assert.equal(row.closedAt, null);
  assert.equal(row.closedBy, null);
});

test('projects.list：缺省 limit=20 截断；显式 limit 21+ 生效；上限钳制不变', async () => {
  // 造 22 行投影（不种画像条目，topic/content 允许为 null）。
  const rows = [];
  for (let i = 1; i <= 22; i++) {
    rows.push({
      id: `bulk-${String(i).padStart(2, '0')}`,
      lastBySource: { chat: iso5(NOW5 - 2 * DAY5) },
      lastWanderedAt: null,
      closedAt: null,
      closedBy: null,
      searches: [],
    });
  }
  saveProjectsState(guard, workspace().dataDir, {
    version: PROJECTS_STATE_VERSION,
    seq: 0,
    projects: rows,
  });

  const def = await result({ endpoint: 'projects.list' });
  assert.equal(def.ok, true);
  const vd = def.value as { projects: unknown[]; total: number };
  assert.equal(vd.total, 22);
  assert.equal(vd.projects.length, 20, '缺省视图截断到 20');

  const l21 = await result({ endpoint: 'projects.list', limit: 21 });
  assert.equal((l21.value as { projects: unknown[] }).projects.length, 21, '显式 limit 21 生效');

  const l50 = await result({ endpoint: 'projects.list', limit: 50 });
  assert.equal((l50.value as { projects: unknown[] }).projects.length, 22, 'limit 50 上限内全量返回');

  const over = await result({ endpoint: 'projects.list', limit: 51 });
  assert.equal(over.ok, false);
  assert.equal(over.error!.code, 'bad-request', '上限钳制行为不变');
});

test('projects.list：activeUntil 无任何来源 → null（不许 1970）', async () => {
  saveProjectsState(guard, workspace().dataDir, {
    version: PROJECTS_STATE_VERSION,
    seq: 0,
    projects: [{
      id: 'never-touched',
      lastBySource: {},
      lastWanderedAt: null,
      closedAt: null,
      closedBy: null,
      searches: [],
    }],
  });
  const r = await result({ endpoint: 'projects.list' });
  assert.equal(r.ok, true);
  const row = (r.value as { projects: Record<string, unknown>[] }).projects.find((p) => p.id === 'never-touched')!;
  assert.equal(row.activeUntil, null, '无任何来源必须是 null，不是 1970 的 ISO 串');
});

test('projects.list：缺省视图 counts 是未过滤全集（与 includeClosed 视图同源）', async () => {
  seedProjectsFixture();
  const open = await result({ endpoint: 'projects.list' });
  assert.equal(open.ok, true);
  const vo = open.value as { total: number; counts: { active: number; dormant: number; closed: number } };
  assert.equal(vo.total, 2, '缺省视图行数不含 closed');
  assert.deepEqual(vo.counts, { active: 1, dormant: 1, closed: 1 }, 'counts 按全集累加，不随 includeClosed 过滤漂移');
  const all = await result({ endpoint: 'projects.list', includeClosed: true });
  assert.equal(all.ok, true);
  const va = all.value as { counts: { active: number; dormant: number; closed: number } };
  assert.deepEqual(vo.counts, va.counts, '两视图 counts 同源不漂移');
});

// 二次 install：ui.get/uiSet 复刻 src/index.ts 的真实接线（TTL 走 user policy 层），
// 用于压 config.set 的落盘与回显——共享 beforeEach 的 fake ui 不写 policy。
async function installPolicyBackedUi(): Promise<(payload: Record<string, unknown>) => Promise<RpcResult>> {
  let captured: Route | undefined;
  const scoped = {
    connection: {
      admit() { /* host gate */ },
      fetch: { register(r: Route) { captured = r; return () => { /* dispose */ }; } },
    },
    agents: { get: () => undefined },
    effect(fn: () => unknown) { fn(); return () => { /* dispose */ }; },
  };
  const ctx = {
    inject(_services: string[], callback: (s: unknown) => void) { callback(scoped); },
    logger: { info() { /* quiet */ } },
  };
  const ui = {
    // 与 src/index.ts uiGet 同款：TTL 每次现读 resolver。
    get: () => ({ ...UI_DEFAULTS, projectsTtlDays: resolveProjectsTtlDays(guard, workspace().dataDir) }),
    set: (patch: unknown) => {
      const p = (patch ?? {}) as Record<string, unknown>;
      if (p.projectsTtlDays !== undefined) {
        const v = p.projectsTtlDays;
        if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 60) {
          throw new Error('projectsTtlDays must be an integer within [1, 60]');
        }
        updateUserPolicy(guard, workspace().settingsDir, { profile: { projectsTtlDays: v } });
      }
    },
  };
  installHeartbeatRpc(ctx as never, { paths: workspace(), guard, policy, ui } as never);
  assert.ok(captured, 'the second route must register');
  const route2 = captured;
  return async (payload: Record<string, unknown>): Promise<RpcResult> => {
    const res = await route2!.fetch(new Request('http://127.0.0.1/api/heartbeat', {
      method: 'POST',
      body: JSON.stringify({ type: 'client-request', rpcId: 'r1', payload }),
    }));
    const body = (await res.json()) as { result: RpcResult };
    return body.result;
  };
}

test('config.set：projectsTtlDays=30 落 user policy 层并回显', async () => {
  const post = await installPolicyBackedUi();
  const policyFile = path.join(workspace().settingsDir, 'policy.json');

  const r = await post({ endpoint: 'config.set', projectsTtlDays: 30 });
  assert.equal(r.ok, true);
  const user = JSON.parse(fs.readFileSync(policyFile, 'utf8')) as { profile?: { projectsTtlDays?: unknown } };
  assert.equal(user.profile!.projectsTtlDays, 30, 'user policy 落盘 30');
  assert.equal((r.value as { projectsTtlDays: number }).projectsTtlDays, 30, 'config.set 回显 30');
  const get = await post({ endpoint: 'config.get' });
  assert.equal((get.value as { projectsTtlDays: number }).projectsTtlDays, 30, 'config.get 回显 30');
  assert.equal(PROJECTS_TTL_DEFAULT, PROJECTS_TTL_DAYS, '默认常量口径：缺省仍 14');
});

test('config.set：projectsTtlDays 越界/非整数 → bad-request 且 user policy 未写', async () => {
  const post = await installPolicyBackedUi();
  const policyFile = path.join(workspace().settingsDir, 'policy.json');

  for (const bad of [61, 0, -5, 14.5, 'abc', null]) {
    const before = fs.existsSync(policyFile) ? fs.readFileSync(policyFile, 'utf8') : '';
    const r = await post({ endpoint: 'config.set', projectsTtlDays: bad });
    assert.equal(r.ok, false, `bad=${String(bad)} 必须被拒`);
    assert.equal(r.error!.code, 'bad-request');
    const after = fs.existsSync(policyFile) ? fs.readFileSync(policyFile, 'utf8') : '';
    assert.equal(after, before, `bad=${String(bad)} 不得写盘`);
  }
});

test('projects.* 不在 GATE_SAFE：闸门缺失时一律 forbidden', async () => {
  let captured: Route | undefined;
  const scoped = {
    connection: {
      // 无 admit / requestRejection —— H-41 的闸门缺失场景。
      fetch: { register(r: Route) { captured = r; return () => { /* dispose */ }; } },
    },
    agents: { get: () => undefined },
    effect(fn: () => unknown) { fn(); return () => { /* dispose */ }; },
  };
  const ctx = {
    inject(_services: string[], callback: (s: unknown) => void) { callback(scoped); },
    logger: { info() { /* quiet */ } },
  };
  installHeartbeatRpc(ctx as never, { paths: workspace(), guard, policy, ui: { get: () => ({ ...UI_DEFAULTS }), set: () => { /* unused */ } } } as never);
  assert.ok(captured);

  for (const endpoint of ['projects.list', 'projects.close', 'projects.wake']) {
    const res = await captured!.fetch(new Request('http://127.0.0.1/api/heartbeat', {
      method: 'POST',
      body: JSON.stringify({ type: 'client-request', rpcId: 'r1', payload: { endpoint, id: 'x' } }),
    }));
    const body = (await res.json()) as { result: RpcResult };
    assert.equal(body.result.ok, false, `${endpoint} 必须被拒`);
    assert.equal(body.result.error!.code, 'forbidden');
    assert.match(body.result.error!.message, /H-41/);
  }
});
