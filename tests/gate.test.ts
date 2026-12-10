import { sandboxDir } from './_sandbox.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initWorkspace, resetWorkspaceForTest, workspace } from '../src/core/paths.js';
import { createPathGuard } from '../src/core/path-guard.js';
import { loadPolicy } from '../src/config/load.js';
import type { Policy } from '../src/config/schema.js';
import { loadBusyRules, classifyProcess, classifyWindow } from '../src/gate/busy-rules.js';
import { executeBurn } from '../src/vault/burn-list.js';
import {
  evaluateGate,
  inQuietHours,
  readSentState,
  canSend,
  canSendLive,
  confirmSend,
  gateStatus,
  runGate,
} from '../src/gate/gate.js';

// Quiet hours are wall-clock windows resolved in the *process* time zone, and the
// fixtures below are written as +08:00 instants. Pin the zone so the suite gives
// the same verdict on a developer machine and on a CI runner (UTC).
process.env.TZ = 'Asia/Shanghai';

const NOON = Date.parse('2026-09-06T12:00:00.000+08:00'); // 12:00 local
const NIGHT = Date.parse('2026-09-06T02:00:00.000+08:00'); // inside quiet hours 01:00-08:00

let sandbox = '';
let guard: ReturnType<typeof createPathGuard>;
let policy: Policy;

function sentWith(count: number, lastTs: number) {
  return {
    today: '2026-09-06',
    items: Array.from({ length: count }, (_, i) => ({
      ts: lastTs,
      iso: new Date(lastTs).toISOString(),
      kind: 'topic',
      summary: `#${i}`,
    })),
  };
}

beforeEach(() => {
  sandbox = sandboxDir('hb-gate-');
  process.env.HEARTBEAT_DATA_DIR = path.join(sandbox, 'data');
  resetWorkspaceForTest();
  initWorkspace();
  guard = createPathGuard(workspace().dataDir);
  policy = loadPolicy(guard, workspace().configDir, workspace().settingsDir);
});

after(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
  delete process.env.HEARTBEAT_DATA_DIR;
  resetWorkspaceForTest();
});

const speak = (over: Partial<Parameters<typeof evaluateGate>[0]>) =>
  evaluateGate({
    now: NOON,
    policy,
    sent: sentWith(0, 0),
    presence: 'present',
    frontClass: 'idle',
    frontWhy: 'chrome',
    frontSource: 'live',
    ...over,
  } as never);

test('quiet hours silence everything', () => {
  const d = evaluateGate({
    now: NIGHT, policy, sent: sentWith(0, 0), presence: 'present',
    frontClass: 'idle', frontWhy: 'chrome', frontSource: 'live',
  });
  assert.equal(d.verdict, 'SILENT');
  assert.match(d.reason, /quiet hours/);
  assert.equal(inQuietHours(policy, NIGHT), true);
  assert.equal(inQuietHours(policy, NOON), false);
});

test('busy window class silences (live probe wins)', () => {
  const d = speak({ frontClass: 'busy', frontWhy: 'idea64' });
  assert.equal(d.verdict, 'SILENT');
  assert.match(d.reason, /busy window \(idea64\)/);
});

test('active presence (typing) silences', () => {
  const d = speak({ presence: 'active' });
  assert.equal(d.verdict, 'SILENT');
  assert.match(d.reason, /actively typing/);
});

test('daily cap silences', () => {
  const d = speak({ sent: sentWith(policy.gate.maxDailySend, NOON - 3600_000) });
  assert.equal(d.verdict, 'SILENT');
  assert.match(d.reason, /daily cap/);
});

test('cooldown silences within 30 min of last send', () => {
  const d = speak({ sent: sentWith(1, NOON - 10 * 60_000) });
  assert.equal(d.verdict, 'SILENT');
  assert.match(d.reason, /cooldown 20min left/);
});

test('all clear -> SPEAK with window info', () => {
  const d = speak({});
  assert.equal(d.verdict, 'SPEAK');
  assert.equal(d.sentToday, 0);
  assert.equal(d.cap, policy.gate.maxDailySend);
  assert.equal(d.window.cls, 'idle');
});

test('sent state rolls over on a new day', () => {
  const yesterday = Date.parse('2026-09-05T12:00:00.000+08:00');
  const s = confirmSend(guard, policy, workspace(), 'topic', '昨天的话', yesterday);
  assert.equal(s.ok, true);
  // re-read "today" (2026-09-06): yesterday's items must not count
  const st = readSentState(guard, workspace(), NOON);
  assert.equal(st.items.length, 0);
  assert.equal(st.today, '2026-09-06');
});

test('confirmSend persists and gateStatus reflects it (encrypted at rest)', () => {
  const r = confirmSend(guard, policy, workspace(), 'topic', '今天的第一句', NOON);
  assert.equal(r.ok, true);
  const st = gateStatus(guard, policy, workspace(), NOON + 31 * 60_000);
  assert.equal(st.sent, 1);
  assert.equal(st.cap, policy.gate.maxDailySend);
  assert.equal(st.quiet, false);
  // sent.json must be DPAPI-encrypted
  const raw = fs.readFileSync(path.join(workspace().dataDir, 'sent.json'));
  assert.equal(raw.subarray(0, 5).toString('ascii'), 'KHBV2');
});

test('confirmSend books the sentence even when the gate had moved on (H-67/HB-13)', () => {
  const st = { today: '2026-09-06', items: sentWith(policy.gate.maxDailySend, NOON - 3600_000).items };
  fs.writeFileSync(path.join(workspace().dataDir, 'sent.json'), JSON.stringify(st), 'utf8');
  const r = confirmSend(guard, policy, workspace(), 'topic', '超限', NOON);
  assert.equal(r.ok, false);
  assert.match(r.reason, /daily cap/);
  // HB-13: the words are already out, so the books settle either way - a refusal
  // only reports that a second look found the gate closed.
  const after = readSentState(guard, workspace(), NOON);
  assert.equal(after.items.length, policy.gate.maxDailySend + 1);
  assert.equal(after.items.at(-1)?.summary, '超限');
});

test('canSend re-judges the cooldown at the moment of speaking (HB-14)', () => {
  fs.writeFileSync(
    path.join(workspace().dataDir, 'sent.json'),
    JSON.stringify(sentWith(1, NOON - 60_000)),
    'utf8',
  );
  const r = canSend(guard, policy, workspace(), NOON);
  assert.equal(r.ok, false);
  assert.match(r.reason, /cooldown 29min left/);
});

test('canSendLive settles the cheap checks before probing (HB-14)', async () => {
  const st = { today: '2026-09-06', items: sentWith(policy.gate.maxDailySend, NOON - 3600_000).items };
  fs.writeFileSync(path.join(workspace().dataDir, 'sent.json'), JSON.stringify(st), 'utf8');
  const r = await canSendLive(guard, policy, workspace(), NOON);
  assert.equal(r.ok, false);
  assert.match(r.reason, /daily cap/);
});

test('busy-rules classification from the factory table', () => {
  const rules = loadBusyRules(workspace().configDir);
  assert.equal(classifyProcess('idea64', rules), 'busy');
  assert.equal(classifyProcess('chrome', rules), 'idle');
  assert.equal(classifyProcess('somegame', rules), 'unknown');
  // fullscreen game rule: unknown process covering the screen -> busy
  const full = classifyWindow(
    { process: 'somegame.exe', rect: { left: 0, top: 0, right: 1920, bottom: 1080 }, screen: [1920, 1080] },
    rules,
  );
  assert.equal(full.cls, 'busy');
  assert.match(full.why, /fullscreen/);
  // windowed game -> idle (v0.9 rule)
  const windowed = classifyWindow(
    { process: 'somegame.exe', rect: { left: 0, top: 0, right: 1600, bottom: 900 }, screen: [1920, 1080] },
    rules,
  );
  assert.equal(windowed.cls, 'idle');
  // idle-class fullscreen (video) stays idle
  const video = classifyWindow(
    { process: 'mpv', rect: { left: 0, top: 0, right: 1920, bottom: 1080 }, screen: [1920, 1080] },
    rules,
  );
  assert.equal(video.cls, 'idle');
});

test('v2.5 F1 sibling: a burn of data/tmp does not break the next live window probe', async () => {
  const paths = workspace();
  executeBurn(guard, paths, { all: true });
  assert.equal(fs.existsSync(paths.tmpDir), false, 'the burn removed data/tmp');
  const d = await runGate(guard, policy, paths, NOON);
  assert.equal(typeof d.verdict, 'string');
  assert.equal(fs.existsSync(paths.tmpDir), true, 'the gate probe re-created data/tmp');
});

test('presenceOf tiers (v0.9 rules)', async () => {
  const { presenceOf } = await import('../src/env/envpulse.js');
  assert.equal(presenceOf(-1, 'busy'), 'unknown');
  assert.equal(presenceOf(1500, 'busy'), 'away');
  assert.equal(presenceOf(60, 'busy'), 'present');
  assert.equal(presenceOf(5, 'busy'), 'active');
  assert.equal(presenceOf(5, 'idle'), 'present');
});

// ── v2.5 error boundary (gpt-6.2-sol): a failing mkdir must not escape ───
// The live window probe sits behind ensureTmpDir(); when the window cannot be
// created the probe has to answer "no live window" and let the existing
// snapshot fallback decide, not reject out of runGate.

test('v2.5 error boundary: a failing mkdir degrades the live window probe instead of throwing', async (t) => {
  const paths = workspace();
  executeBurn(guard, paths, { all: true });
  assert.equal(fs.existsSync(paths.tmpDir), false, 'the burn removed data/tmp');
  const mkdir = t.mock.method(fs, 'mkdirSync', () => {
    throw Object.assign(new Error(`EACCES: permission denied, mkdir '${paths.tmpDir}'`), { code: 'EACCES' });
  });
  try {
    const d = await runGate(guard, policy, paths, NOON);
    assert.equal(typeof d.verdict, 'string', 'runGate resolves; the mkdir failure never escapes the probe');
    const win = d as { window?: { source?: string } };
    assert.notEqual(win.window?.source, 'live', 'the failed live probe must not report a live window');
    assert.equal(win.window?.source, 'none', 'it fell through the snapshot fallback and found no snapshot');
  } finally {
    mkdir.mock.restore();
  }
});
