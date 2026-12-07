#!/usr/bin/env node
/**
 * check-imports.mjs — 静态 import/export 相对路径环检测。
 *
 * 纯 Node（>=22）实现，无第三方依赖：
 * - 扫描 src/ 下全部 .ts/.tsx/.mts/.cts（含 .d.ts）；
 * - 只解析静态 `import ... from '...'`、副作用 `import '...'`、`export ... from '...'`；
 * - `import type` / `export type` 语句跳过；`import(...)` 动态导入跳过；
 * - 非相对 specifier（node: 内置、外部包、绝对路径别名）一律忽略；
 * - 相对 specifier 解析成仓库内真实文件（支持 NodeNext 的 .js → .ts 后缀映射与目录 index）。
 *
 * 有环：逐环打印完整路径链（仓库相对路径，→ 连接），退出码 1。
 * 无环：打印 `check-imports: 0 cycles (N modules scanned)`，退出码 0。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = path.join(REPO_ROOT, 'src');
const SCAN_EXTS = ['.ts', '.tsx', '.mts', '.cts'];
const RESOLVE_EXTS = ['.ts', '.tsx', '.mts', '.cts'];
const JS_EXTS = ['.js', '.jsx', '.mjs', '.cjs'];

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function walk(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walk(full, out);
    } else if (ent.isFile() && SCAN_EXTS.some((ext) => ent.name.endsWith(ext))) {
      out.push(full);
    }
  }
}

/** 把注释替换成空白（保留字符串字面量，specifier 要用），避免注释里的 from '...' 误命中。 */
function stripComments(code) {
  let out = '';
  let i = 0;
  const n = code.length;
  let mode = null; // null | 'line' | 'block' | 'sq' | 'dq' | 'tpl'
  while (i < n) {
    const c = code[i];
    const d = i + 1 < n ? code[i + 1] : '';
    if (mode === null) {
      if (c === '/' && d === '/') {
        mode = 'line';
        i += 2;
        continue;
      }
      if (c === '/' && d === '*') {
        mode = 'block';
        i += 2;
        out += ' ';
        continue;
      }
      if (c === "'" || c === '"' || c === '`') {
        mode = c === "'" ? 'sq' : c === '"' ? 'dq' : 'tpl';
        out += c;
        i += 1;
        continue;
      }
      out += c;
      i += 1;
      continue;
    }
    if (mode === 'line') {
      if (c === '\n') {
        mode = null;
        out += c;
      }
      i += 1;
      continue;
    }
    if (mode === 'block') {
      if (c === '*' && d === '/') {
        mode = null;
        i += 2;
      } else {
        if (c === '\n') out += c;
        i += 1;
      }
      continue;
    }
    // 字符串内部：原样保留，处理转义
    out += c;
    if (c === '\\') {
      out += d;
      i += 2;
      continue;
    }
    if ((mode === 'sq' && c === "'") || (mode === 'dq' && c === '"') || (mode === 'tpl' && c === '`')) {
      mode = null;
    }
    i += 1;
  }
  return out;
}

const RE_IMPORT_FROM = /\bimport\s+(type\s+)?([\s\S]*?)\bfrom\s*(['"])([^'"\n]+)\3/g;
const RE_IMPORT_BARE = /(^|[;{}()\s])import\s*(['"])([^'"\n]+)\2/g;
const RE_EXPORT_FROM =
  /\bexport\s+(type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[\s\S]*?\})\s*from\s*(['"])([^'"\n]+)\2/g;

/** 抽静态 import/export 的 specifier；type-only 语句丢弃。 */
function extractSpecifiers(code) {
  const src = stripComments(code);
  const specs = [];
  for (const m of src.matchAll(RE_IMPORT_FROM)) {
    if (m[1]) continue; // import type ...
    specs.push(m[4]);
  }
  for (const m of src.matchAll(RE_IMPORT_BARE)) {
    specs.push(m[3]);
  }
  for (const m of src.matchAll(RE_EXPORT_FROM)) {
    if (m[1]) continue; // export type ... from ...
    specs.push(m[3]);
  }
  return specs;
}

function isRelative(spec) {
  return spec.startsWith('./') || spec.startsWith('../');
}

/** 相对 specifier → 仓库内真实文件；解析不到返回 null。 */
function resolveSpecifier(fromFile, spec) {
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidates = [];
  if (SCAN_EXTS.some((ext) => base.endsWith(ext))) {
    candidates.push(base);
  } else if (JS_EXTS.some((ext) => base.endsWith(ext))) {
    const stem = base.slice(0, -path.extname(base).length);
    for (const ext of RESOLVE_EXTS) candidates.push(stem + ext);
  } else {
    for (const ext of RESOLVE_EXTS) candidates.push(base + ext);
  }
  for (const ext of RESOLVE_EXTS) candidates.push(path.join(base, 'index' + ext));
  for (const candidate of candidates) {
    if (isFile(candidate)) return fs.realpathSync(candidate);
  }
  return null;
}

function toRepoRel(absPath) {
  return path.relative(REPO_ROOT, absPath).split(path.sep).join('/');
}

function canonicalCycleKey(cycle) {
  // cycle 不含首尾重复结点；以字典序最小的结点为首做旋转，保证同一环只报一次
  let best = null;
  for (let i = 0; i < cycle.length; i += 1) {
    const rotated = cycle.slice(i).concat(cycle.slice(0, i)).join('\u0000');
    if (best === null || rotated < best) best = rotated;
  }
  return best;
}

function main() {
  const files = [];
  walk(SRC_DIR, files);
  files.sort();

  const graph = new Map(); // absPath -> [absPath]
  const unresolved = [];
  for (const file of files) {
    const code = fs.readFileSync(file, 'utf8');
    const targets = [];
    for (const spec of extractSpecifiers(code)) {
      if (!isRelative(spec)) continue;
      const resolved = resolveSpecifier(file, spec);
      if (resolved === null) {
        unresolved.push({ from: toRepoRel(file), spec });
        continue;
      }
      if (!targets.includes(resolved)) targets.push(resolved);
    }
    graph.set(fs.realpathSync(file), targets);
  }

  // DFS 找环（三色标记），同一环按旋转归一化去重
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map();
  for (const node of graph.keys()) color.set(node, WHITE);
  const stack = [];
  const seenCycles = new Set();
  const cycles = [];

  function dfs(node) {
    color.set(node, GRAY);
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      if (!graph.has(next)) continue;
      const c = color.get(next);
      if (c === GRAY) {
        const start = stack.indexOf(next);
        const cycle = stack.slice(start);
        const key = canonicalCycleKey(cycle);
        if (!seenCycles.has(key)) {
          seenCycles.add(key);
          cycles.push(cycle);
        }
      } else if (c === WHITE) {
        dfs(next);
      }
    }
    stack.pop();
    color.set(node, BLACK);
  }

  for (const node of graph.keys()) {
    if (color.get(node) === WHITE) dfs(node);
  }

  for (const item of unresolved) {
    process.stderr.write(`check-imports: warning: unresolved relative import "${item.spec}" in ${item.from}\n`);
  }

  const scanned = graph.size;
  if (cycles.length === 0) {
    process.stdout.write(`check-imports: 0 cycles (${scanned} modules scanned)\n`);
    process.exitCode = 0;
    return;
  }

  cycles.forEach((cycle, index) => {
    const chain = cycle.map(toRepoRel);
    chain.push(chain[0]);
    process.stdout.write(`cycle ${index + 1}: ${chain.join(' → ')}\n`);
  });
  process.stdout.write(`check-imports: ${cycles.length} cycle(s) found (${scanned} modules scanned)\n`);
  process.exitCode = 1;
}

main();
