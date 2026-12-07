// 批次8a · s1：沟通边界派生（纯只读派生层）。
//
// 这一层只验证「过滤口径 / 三级派生 / 上限与截断 / 只读 / fail-open」的边界，
// 不碰接线（那是 s3）。时间字段一律写死字面量，避免挂钟与排序用例摆动。
//
// 口径的关键不是词表准，而是**宁缺毋滥**：漏一条（该避没避）的代价小于误杀
// 一条（能说的被拦）。所以三条误杀防护反例（行为规则型 / 工作纪律型 /
// 非 comm 分区）必须钉死在「不入选」。

import { sandboxDir } from './_sandbox.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initWorkspace, resetWorkspaceForTest, workspace } from '../src/core/paths.js';
import { createPathGuard } from '../src/core/path-guard.js';
import { profileFilePath } from '../src/profile/store.js';
import { emptyProfile, type Partition, type ProfileDoc, type ProfileEntry } from '../src/profile/types.js';
import {
  COMM_BOUNDARY_MAX_CHARS,
  COMM_BOUNDARY_MAX_ITEMS,
  buildCommBoundary,
  composeCommBoundary,
  selectAvoidPreferences,
} from '../src/profile/comm-boundary.js';

let sandbox = '';
let guard: ReturnType<typeof createPathGuard>;
let dataDir = '';
let seq = 0;

beforeEach(() => {
  sandbox = sandboxDir('hb-commboundary-');
  process.env.HEARTBEAT_DATA_DIR = path.join(sandbox, 'data');
  resetWorkspaceForTest();
  initWorkspace();
  dataDir = workspace().dataDir;
  guard = createPathGuard(dataDir);
  seq = 0;
});

after(() => {
  delete process.env.HEARTBEAT_DATA_DIR;
  resetWorkspaceForTest();
});

/** 一条形制完整的 comm 条目；每个用例只覆盖它关心的字段。 */
function entry(over: Partial<ProfileEntry> = {}): ProfileEntry {
  seq += 1;
  return {
    id: 'p' + String(seq).padStart(4, '0'),
    partition: 'comm',
    topic: '沟通',
    subTopic: 'chat',
    content: '',
    confidence: 0.5,
    temporal: 'stable',
    validFrom: '2026-11-01T00:00:00.000Z',
    validTo: null,
    supersededBy: null,
    evidence: [],
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    updateCount: 0,
    ...over,
  };
}

/** 把条目装进一个完整文档（四个分区都在，只有 comm 有内容）。 */
function docWith(entries: ProfileEntry[]): ProfileDoc {
  const doc = emptyProfile();
  doc.partitions.comm = { entries };
  return doc;
}

/** 常用：content 命中兜底口径的合格条目。 */
const avoidEntry = (over: Partial<ProfileEntry> = {}) =>
  entry({ topic: '话题', subTopic: 'chat', content: '反感这个话题，不要再谈这玩意了', ...over });

/** 码点长度（不是 UTF-16 code unit）。 */
const cps = (value: string): number => Array.from(value).length;

/** dataDir 的「文件列表 + 大小 + mtime」指纹，用来钉死只读。 */
function snapshotTree(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const name of fs.readdirSync(d).sort()) {
      const full = path.join(d, name);
      const st = fs.statSync(full);
      if (st.isDirectory()) walk(full);
      else out.push(path.relative(dir, full) + '|' + st.size + '|' + st.mtimeMs);
    }
  };
  walk(dir);
  return out;
}

// ── 1. 约定优先 ────────────────────────────────────────────────────────────

test('subTopic=avoid 直接入选，即使 content 一个回避标记都没有', () => {
  const doc = docWith([
    entry({ topic: '番', subTopic: 'avoid', content: '他说过那部番的内容以后少提几句', confidence: 0.6 }),
  ]);
  const picked = selectAvoidPreferences(doc);
  assert.equal(picked.length, 1);
  assert.equal(picked[0]?.subTopic, 'avoid');
});

test("约定优先只认 subTopic==='avoid'：前缀词不蹭约定", () => {
  const doc = docWith([entry({ subTopic: 'avoidance', content: '他说过那部番的内容以后少提几句' })]);
  assert.equal(selectAvoidPreferences(doc).length, 0);
});

// ── 2. 正则兜底命中 ────────────────────────────────────────────────────────

test('兜底命中：含回避标记 + 含话题对象词 + 无行为语境词', () => {
  const doc = docWith([entry({ content: '他反感那类话题，不要再谈这玩意了' })]);
  const picked = selectAvoidPreferences(doc);
  assert.equal(picked.length, 1);
});

test('兜底命中：口语「不想聊…那部番」也认', () => {
  const doc = docWith([entry({ content: '他不想聊那部番的剧情' })]);
  assert.equal(selectAvoidPreferences(doc).length, 1);
});

// ── 3. 三条误杀防护反例 ───────────────────────────────────────────────────

test('误杀防护·行为规则型：「不喜欢他闷头干活不叫我」不入选', () => {
  const doc = docWith([entry({ content: '不喜欢他闷头干活不叫我' })]);
  assert.deepEqual(selectAvoidPreferences(doc), []);
});

test('误杀防护·工作纪律型：「做完活要清掉临时文件」不入选', () => {
  const doc = docWith([entry({ content: '做完活要清掉临时文件' })]);
  assert.deepEqual(selectAvoidPreferences(doc), []);
});

test('误杀防护·工作纪律型（带贬义词但讲的是干活）：不入选', () => {
  const doc = docWith([entry({ content: '讨厌在临时文件里私自动手改代码' })]);
  assert.deepEqual(selectAvoidPreferences(doc), []);
});

test('误杀防护·非 comm 分区：partition=boundary 即使词面全中也 不入选', () => {
  const doc = docWith([
    entry({
      partition: 'boundary' as unknown as Partition,
      content: '反感这个话题，不要再谈这玩意了',
    }),
  ]);
  assert.deepEqual(selectAvoidPreferences(doc), []);
});

test('误杀防护·只会命中一个贬义词的长技术条目（972 字形态）不入选', () => {
  const pad = '这段是技术细节说明，'.repeat(40); // 400 字
  const doc = docWith([entry({ content: pad + '其中一段的写法让人厌恶，' + pad })]);
  assert.deepEqual(selectAvoidPreferences(doc), []);
});


// ── 3b. 第三条件（行为语境词）独立覆盖：测试员变异探针 G1 ─────────────────

test('误杀防护·第三条件独立生效：回避标记+话题词都在，只被行为语境词拦下', () => {
  // 这两条同时满足前两个条件，唯一落选原因是命中行为语境词（干活 / 叫我 / 改代码）。
  // 删掉 BEHAVIOR_WORDS 检查它们就会入选——本用例就是为了让那一行变异变红。
  const doc = docWith([
    entry({ id: 'probe1', topic: 'p1', content: '不喜欢边干活边聊这个话题' }),
    entry({ id: 'probe2', topic: 'p2', content: '讨厌改代码的时候还聊这个话题' }),
  ]);
  assert.deepEqual(selectAvoidPreferences(doc), []);
});

test('第三条件对照：同句去掉行为语境词后仍入选（证明前两个条件确实满足）', () => {
  const doc = docWith([entry({ id: 'control', content: '不喜欢边吃饭边聊这个话题' })]);
  assert.equal(selectAvoidPreferences(doc).length, 1);
});

test('行为语境词逐词生效（参数化）：每个词出现即整条丢弃', () => {
  const words = ['干活', '叫我', '闷头', '改代码', '临时文件', '心事匣', 'momo', '私自动手'];
  for (const word of words) {
    const doc = docWith([entry({ content: '反感这个话题，' + word + '的时候别再聊这个玩意' })]);
    assert.deepEqual(selectAvoidPreferences(doc), [], 'word should block: ' + word);
  }
});

// ── 4. 三条件缺一 ─────────────────────────────────────────────────────────

test('只含回避标记、无话题对象词 → 不入选', () => {
  const doc = docWith([entry({ content: '我厌恶这种天气' })]);
  assert.deepEqual(selectAvoidPreferences(doc), []);
});

test('只含话题对象词、无回避标记 → 不入选', () => {
  const doc = docWith([entry({ content: '聊聊那个话题吧' })]);
  assert.deepEqual(selectAvoidPreferences(doc), []);
});

// ── 5. 时效三道硬筛 ───────────────────────────────────────────────────────

test("temporal='volatile' → 不入选", () => {
  const doc = docWith([avoidEntry({ temporal: 'volatile' } as Partial<ProfileEntry>)]);
  assert.deepEqual(selectAvoidPreferences(doc), []);
});

test('validTo 非 null（已失效）→ 不入选', () => {
  const doc = docWith([avoidEntry({ validTo: '2026-11-20T00:00:00.000Z' })]);
  assert.deepEqual(selectAvoidPreferences(doc), []);
});

test('supersededBy 非空 → 不入选；空串当未取代 → 仍入选', () => {
  const doc = docWith([
    avoidEntry({ id: 'old', supersededBy: 'newer', content: '反感这个话题，不要再谈这玩意了' }),
    avoidEntry({ id: 'keep', topic: '另一个', supersededBy: '', content: '讨厌聊那个玩意' }),
  ]);
  const picked = selectAvoidPreferences(doc);
  assert.equal(picked.length, 1);
  assert.equal(picked[0]?.id, 'keep');
});

// ── 6. 冲突按最新 ────────────────────────────────────────────────────────

test('同 topic+subTopic 两条不同 updatedAt → 只留最新那条', () => {
  const doc = docWith([
    avoidEntry({ id: 'older', updatedAt: '2026-11-02T00:00:00.000Z', content: '反感这个话题 A' }),
    avoidEntry({ id: 'newer', updatedAt: '2026-11-20T00:00:00.000Z', content: '反感这个话题 B' }),
  ]);
  const picked = selectAvoidPreferences(doc);
  assert.equal(picked.length, 1);
  assert.equal(picked[0]?.id, 'newer');
});

test('updatedAt 解析不出按 0：坏时间不会顶掉可解析的旧条目', () => {
  const doc = docWith([
    avoidEntry({ id: 'garbage', updatedAt: 'not-a-date', content: '反感这个话题 A' }),
    avoidEntry({ id: 'dated', updatedAt: '2026-11-02T00:00:00.000Z', content: '反感这个话题 B' }),
  ]);
  const picked = selectAvoidPreferences(doc);
  assert.equal(picked.length, 1);
  assert.equal(picked[0]?.id, 'dated');
});

test('不同 subTopic 不算冲突：两条都留', () => {
  const doc = docWith([
    avoidEntry({ id: 'a', subTopic: 'chat', content: '反感这个话题 A' }),
    avoidEntry({ id: 'b', subTopic: 'style', content: '反感这个话题 B' }),
  ]);
  assert.equal(selectAvoidPreferences(doc).length, 2);
});

// ── 7. 排序与上限 ────────────────────────────────────────────────────────

test('排序：confidence 降序，同值按 updatedAt 降序', () => {
  const doc = docWith([
    avoidEntry({ id: 'low', topic: 't1', confidence: 0.3, updatedAt: '2026-11-30T00:00:00.000Z' }),
    avoidEntry({ id: 'high', topic: 't2', confidence: 0.9, updatedAt: '2026-11-01T00:00:00.000Z' }),
    avoidEntry({ id: 'tieOld', topic: 't3', confidence: 0.6, updatedAt: '2026-11-01T00:00:00.000Z' }),
    avoidEntry({ id: 'tieNew', topic: 't4', confidence: 0.6, updatedAt: '2026-11-20T00:00:00.000Z' }),
  ]);
  const ids = selectAvoidPreferences(doc).map((e) => e.id);
  assert.deepEqual(ids, ['high', 'tieNew', 'tieOld', 'low']);
  assert.equal(COMM_BOUNDARY_MAX_ITEMS, 5);
});

test('上限：8 条合格条目 → 只留 5 条', () => {
  const entries = Array.from({ length: 8 }, (_unused, i) =>
    avoidEntry({ topic: 't' + i, confidence: 0.5 - i * 0.01, content: '反感这个话题 ' + i }),
  );
  const picked = selectAvoidPreferences(docWith(entries));
  assert.equal(picked.length, 5);
  assert.deepEqual(
    picked.map((e) => e.topic),
    ['t0', 't1', 't2', 't3', 't4'],
  );
});


// ── 7b. 覆盖补强（测试员变异报告 G2 / G3 / G5 / G6） ───────────────────────

test('composeCommBoundary 自身的 5 条上限：直接喂 6 条 → 输出 5 条（G2）', () => {
  const entries = Array.from({ length: 6 }, (_unused, i) =>
    entry({ topic: 't' + i, subTopic: 'avoid', content: '边界 ' + i }),
  );
  assert.equal(composeCommBoundary(entries).length, COMM_BOUNDARY_MAX_ITEMS);
});

test('冲突平局契约：同 topic+subTopic 且 updatedAt 相同 → 保留先出现者（G3）', () => {
  const doc = docWith([
    avoidEntry({ id: 'first', content: '反感这个话题 A' }),
    avoidEntry({ id: 'second', content: '反感这个话题 B' }),
  ]);
  const picked = selectAvoidPreferences(doc);
  assert.equal(picked.length, 1);
  assert.equal(picked[0]?.id, 'first');
});

test("isConventionAvoid 容忍首尾空白：subTopic=' avoid ' 仍入选（G5）", () => {
  const doc = docWith([entry({ subTopic: ' avoid ', content: '他说过那部番以后少提几句' })]);
  assert.equal(selectAvoidPreferences(doc).length, 1);
});

test("行为语境词大小写归一：content 含 'MOMO' 也拦得住（G6）", () => {
  const doc = docWith([entry({ content: '反感这个话题，MOMO 在场时别再聊这个玩意' })]);
  assert.deepEqual(selectAvoidPreferences(doc), []);
});

// ── 8. 短句派生 / 长度 ────────────────────────────────────────────────────

test('composeCommBoundary：空数组 → []（不是 null）', () => {
  assert.deepEqual(composeCommBoundary([]), []);
});

test('composeCommBoundary：300 字 content → ≤60 码点且以 … 结尾', () => {
  const lines = composeCommBoundary([avoidEntry({ subTopic: 'avoid', content: '啊'.repeat(300) })]);
  assert.equal(lines.length, 1);
  assert.equal(cps(lines[0] as string), COMM_BOUNDARY_MAX_CHARS);
  assert.ok((lines[0] as string).endsWith('…'));
});

test('composeCommBoundary：61 码点整句 → 截断；60 码点整句 → 原样', () => {
  const exactly60 = '啊'.repeat(60);
  const one61 = '啊'.repeat(61);
  const lines = composeCommBoundary([
    avoidEntry({ topic: 'a', subTopic: 'avoid', content: exactly60 }),
    avoidEntry({ topic: 'b', subTopic: 'avoid', content: one61 }),
  ]);
  assert.equal(lines.length, 2);
  assert.equal(lines[0], exactly60);
  assert.equal(cps(lines[1] as string), 60);
  assert.equal(lines[1], '啊'.repeat(59) + '…');
});

test('composeCommBoundary：不劈代理对（emoji 按 1 码点截）', () => {
  const emoji = '😀'.repeat(100);
  const line = composeCommBoundary([avoidEntry({ subTopic: 'avoid', content: emoji })])[0] as string;
  assert.equal(cps(line), 60);
  assert.ok(line.endsWith('…'));
  // 60 码点 = 59 个 emoji + 省略号；渲染成 UTF-16 长度是 119。若劈开代理对会出 lone surrogate。
  assert.equal(line.length, 59 * 2 + 1);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u.test(line.slice(0, -1)));
});

test('composeCommBoundary：只取第一句（按 。！？；换行切）', () => {
  const lines = composeCommBoundary([
    avoidEntry({ subTopic: 'avoid', content: '反感这个话题。后面这句是解释，不该进短句。' }),
  ]);
  assert.deepEqual(lines, ['反感这个话题']);
});

test('三级派生兜底：content 空 → subTopic；subTopic 空 → topic；全空 → 丢弃', () => {
  const lines = composeCommBoundary([
    entry({ id: 'c1', topic: '话题', subTopic: 'avoid', content: '' }),
    entry({ id: 'c2', topic: '某话题', subTopic: '', content: '   ' }),
    entry({ id: 'c3', topic: '', subTopic: '', content: '' }),
  ]);
  assert.deepEqual(lines, ['avoid', '某话题']);
});

test('控制字符/零宽字符清洗：\\u200b 与换行被清掉、空白折叠', () => {
  const lines = composeCommBoundary([
    avoidEntry({ subTopic: 'avoid', content: '反感\u200b这个\t话题\n 别再提了' }),
  ]);
  const line = lines[0] as string;
  assert.equal(line, '反感这个 话题');
  assert.ok(!line.includes('\u200b'));
  assert.ok(!line.includes('\t'));

  // 裸 \p{Cc}（BEL / ESC）同样清掉；连续空白折成一个。
  const withControl = composeCommBoundary([
    avoidEntry({ topic: 'b', subTopic: 'avoid', content: '讨厌\u0007聊这个\u001b话题' }),
  ])[0] as string;
  assert.equal(withControl, '讨厌聊这个话题');
});

// ── 9. 只读 / fail-open ──────────────────────────────────────────────────

test('只读：buildCommBoundary 前后 dataDir 的文件列表与 mtime 完全一致', () => {
  fs.writeFileSync(profileFilePath(dataDir), JSON.stringify(docWith([avoidEntry()])), 'utf8');
  fs.mkdirSync(path.join(dataDir, 'settings'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'settings', 'policy.json'), '{"a":1}', 'utf8');

  const before = snapshotTree(dataDir);
  const lines = buildCommBoundary(guard, workspace());
  const after = snapshotTree(dataDir);

  assert.equal(lines.length, 1);
  assert.deepEqual(after, before);
});

test('fail-open：画像文件不存在 → [] 且不抛', () => {
  assert.ok(!fs.existsSync(profileFilePath(dataDir)));
  assert.deepEqual(buildCommBoundary(guard, workspace()), []);
});

test('fail-open：坏 JSON → [] 且不抛', () => {
  fs.writeFileSync(profileFilePath(dataDir), '{ this is not json ', 'utf8');
  assert.deepEqual(buildCommBoundary(guard, workspace()), []);
});

test('fail-open：doc/partitions 形状不对 → []（select 与 compose 都不抛）', () => {
  assert.deepEqual(selectAvoidPreferences(null as unknown as ProfileDoc), []);
  assert.deepEqual(selectAvoidPreferences({} as unknown as ProfileDoc), []);
  assert.deepEqual(composeCommBoundary(null as unknown as ProfileEntry[]), []);
});

test('坏条目（null / 非对象）混在数组里不砸整条链路', () => {
  const doc = docWith([null as unknown as ProfileEntry, avoidEntry()]);
  assert.equal(selectAvoidPreferences(doc).length, 1);
});

// ── 10. 真实数据回归 ─────────────────────────────────────────────────────

test('真实形态回归：rh8e93（番名回避，comm/stable，无 avoid 约定）恰好命中 1 条', () => {
  const rh8e93 = entry({
    id: 'rh8e93',
    topic: '番',
    subTopic: 'preference',
    content: '对那部番里的某个角色很反感，以后再不要再谈这玩意',
    confidence: 0.6,
    temporal: 'stable',
    validTo: null,
    supersededBy: null,
    updatedAt: '2026-12-05T09:12:00.000Z',
  });
  // 同一分区里混进真实数据的其余形态：行为规则型 / 工作纪律型，都不能被算进来。
  const noise = [
    entry({ id: 'pc1052', topic: '协作', subTopic: 'rule', content: '不喜欢他闷头干活不叫我' }),
    entry({ id: 'p3a58a', topic: '工程', subTopic: 'discipline', content: '做完活要清掉临时文件' }),
  ];

  const doc = docWith([...noise, rh8e93]);
  const picked = selectAvoidPreferences(doc);
  assert.equal(picked.length, 1);
  assert.equal(picked[0]?.id, 'rh8e93');

  const lines = composeCommBoundary(picked);
  assert.deepEqual(lines, ['对那部番里的某个角色很反感，以后再不要再谈这玩意']);
  assert.ok(cps(lines[0] as string) <= COMM_BOUNDARY_MAX_CHARS);
  // 短句里不该出现行为规则 / 工作纪律条目的词面噪音。
  for (const word of ['闷头', '临时文件', '干活']) {
    assert.ok(!(lines[0] as string).includes(word), 'output leaked: ' + word);
  }
});

test('buildCommBoundary 与 select+compose 走同一条口径（真实数据端到端）', () => {
  const doc = docWith([
    entry({ id: 'rh8e93', topic: '番', subTopic: 'preference', content: '很反感动漫里那个番的内容，不要再谈这玩意了', confidence: 0.6 }),
    entry({ id: 'x2', topic: '天气', subTopic: 'chat', content: '厌恶这种天气' }),
  ]);
  fs.writeFileSync(profileFilePath(dataDir), JSON.stringify(doc), 'utf8');

  const fromDisk = buildCommBoundary(guard, workspace());
  const inMemory = composeCommBoundary(selectAvoidPreferences(doc));
  assert.deepEqual(fromDisk, inMemory);
  assert.deepEqual(fromDisk, ['很反感动漫里那个番的内容，不要再谈这玩意了']);
});
