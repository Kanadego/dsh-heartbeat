import {
  readText,
  withFileLock,
  writeText
} from "./chunk-CAD57SUD.js";

// src/core/path-guard.ts
import fs from "fs";
import path from "path";
var PathOutsideWorkspaceError = class extends Error {
  constructor(target, workspace) {
    super(`path outside workspace: "${target}" (workspace: "${workspace}")`);
    this.name = "PathOutsideWorkspaceError";
  }
};
function canonicalize(target) {
  const abs = path.resolve(target);
  try {
    return fs.realpathSync(abs);
  } catch {
    const tail = [];
    let dir = abs;
    for (; ; ) {
      const base = path.basename(dir);
      const parent = path.dirname(dir);
      if (parent === dir) {
        throw new Error(`cannot canonicalize "${target}": no existing ancestor`);
      }
      tail.push(base);
      dir = parent;
      try {
        const realDir = fs.realpathSync(dir);
        return path.join(realDir, ...tail.reverse());
      } catch {
        continue;
      }
    }
  }
}
function isInsideWorkspace(workspaceCanon, targetCanon) {
  const norm = (p) => {
    let n = path.normalize(p).toLowerCase();
    if (!n.endsWith(path.sep)) n += path.sep;
    return n;
  };
  const w = norm(workspaceCanon);
  const t = norm(targetCanon);
  return t === w || t.startsWith(w);
}
function createPathGuard(workspaceDir) {
  const workspace = canonicalize(workspaceDir);
  const guard = {
    workspace,
    check(target) {
      const canon = canonicalize(target);
      return isInsideWorkspace(workspace, canon) ? canon : null;
    },
    assert(target) {
      const canon = guard.check(target);
      if (canon === null) throw new PathOutsideWorkspaceError(target, workspace);
      return canon;
    }
  };
  return guard;
}

// src/excerpt/excerpt.ts
import path2 from "path";
import { randomUUID } from "crypto";
var EXCERPT_HEADER = "# \u6458\u6284\u672C\n\n> \u7559\u53E5\u5B50\u548C\u5C0F\u4E8B\u7684\u5730\u65B9\u3002\u53EF\u4EE5\u76F4\u63A5\u624B\u7F16\uFF0C\u6539\u4E71\u4E86\u4E5F\u4E0D\u5F71\u54CD\uFF1A\u8BA4\u4E0D\u51FA\u7684\u884C\u4F1A\u539F\u6837\u7559\u7740\u3002\n\n";
function excerptFilePath(dataDir) {
  return path2.join(dataDir, "excerpts.md");
}
var LINE_RE = /^- \[(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})\]\[#([0-9a-f]{6})\] (.*)$/;
function renderEntry(e) {
  return `- [${e.date} ${e.time}][#${e.id}] ${e.text}`;
}
function readExcerpts(guard, file) {
  const raw = readText(guard, file, EXCERPT_HEADER);
  const rawLines = [];
  const entries = [];
  for (const line of raw.split("\n")) {
    const m = LINE_RE.exec(line);
    if (m) entries.push({ date: m[1], time: m[2], id: m[3], text: m[4] });
    rawLines.push(line);
  }
  return { entries, rawLines };
}
function appendExcerpt(guard, file, text, now = Date.now(), lockOpts) {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("excerpt must not be empty");
  return withFileLock(file, () => {
    const d = new Date(now);
    const pad = (n) => String(n).padStart(2, "0");
    const entry = {
      id: randomUUID().slice(0, 6),
      date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
      time: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
      text: trimmed.replace(/\r?\n/g, " ")
    };
    const { rawLines } = readExcerpts(guard, file);
    rawLines.push(renderEntry(entry));
    writeText(guard, file, rawLines.join("\n").replace(/\n*$/, "\n"));
    return entry;
  }, lockOpts);
}
function removeExcerpt(guard, file, key, lockOpts) {
  return withFileLock(file, () => {
    const { rawLines, entries } = readExcerpts(guard, file);
    const target = entries.find((e) => e.id === key || e.text.includes(key));
    if (!target) return null;
    const prefix = `- [${target.date} ${target.time}][#${target.id}] `;
    const idx = rawLines.findIndex((line) => line.startsWith(prefix));
    const out = idx >= 0 ? rawLines.filter((_, i) => i !== idx) : rawLines;
    writeText(guard, file, out.join("\n").replace(/\n*$/, "\n"));
    return target;
  }, lockOpts);
}
function recentExcerpts(guard, file, limit) {
  const { entries } = readExcerpts(guard, file);
  return limit > 0 ? entries.slice(-limit) : [];
}

export {
  createPathGuard,
  EXCERPT_HEADER,
  excerptFilePath,
  readExcerpts,
  appendExcerpt,
  removeExcerpt,
  recentExcerpts
};
//# sourceMappingURL=chunk-5E46OCRP.js.map