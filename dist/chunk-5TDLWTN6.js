import {
  readText,
  writeText
} from "./chunk-NIZMKK7U.js";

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
function appendExcerpt(guard, file, text, now = Date.now()) {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("excerpt must not be empty");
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
}
function removeExcerpt(guard, file, key) {
  const { rawLines, entries } = readExcerpts(guard, file);
  const target = entries.find((e) => e.id === key || e.text.includes(key));
  if (!target) return null;
  const out = rawLines.filter((line) => !line.startsWith(`- [${target.date} ${target.time}][#${target.id}] `));
  writeText(guard, file, out.join("\n").replace(/\n*$/, "\n"));
  return target;
}
function recentExcerpts(guard, file, limit) {
  const { entries } = readExcerpts(guard, file);
  return limit > 0 ? entries.slice(-limit) : [];
}

// src/core/preset-install.ts
import fs2 from "fs";
import os from "os";
import path3 from "path";
import { fileURLToPath } from "url";
var COMPOSITION_FILE = "agent.cordis.yml";
var METADATA_FILE = "preset.yml";
var BUNDLED_PRESET_ID = "heartbeat";
function bundledPresetDir(moduleUrl, id = BUNDLED_PRESET_ID) {
  let dir;
  try {
    dir = path3.dirname(fileURLToPath(moduleUrl));
  } catch {
    return void 0;
  }
  for (let depth = 0; depth < 5; depth += 1) {
    const candidate = path3.join(dir, "assets", "presets", id);
    if (fs2.existsSync(path3.join(candidate, COMPOSITION_FILE))) return candidate;
    const parent = path3.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return void 0;
}
function userPresetRoot(roots) {
  const found = roots?.find(
    (root) => root?.trust === "user" && typeof root.path === "string" && root.path.length > 0
  );
  return found?.path === void 0 ? void 0 : path3.resolve(found.path);
}
function conventionalUserPresetRoot(env = process.env, home = os.homedir()) {
  const override = env.DSH_HOME?.trim();
  const root = override && override.length > 0 ? override : path3.join(home, ".dsh");
  return path3.join(root, ".agent-presets");
}
function installBundledPreset(options) {
  const id = options.id && options.id.length > 0 ? options.id : BUNDLED_PRESET_ID;
  if (options.enabled === false) {
    return { action: "skipped-disabled", id, detail: "installPreset=false" };
  }
  const bundledDir = bundledPresetDir(options.moduleUrl, BUNDLED_PRESET_ID);
  if (id !== BUNDLED_PRESET_ID) {
    return {
      action: "skipped-custom-id",
      id,
      ...bundledDir === void 0 ? {} : { bundledDir },
      detail: `only "${BUNDLED_PRESET_ID}" ships with the plugin; "${id}" is yours to provide`
    };
  }
  if (bundledDir === void 0) {
    return {
      action: "error",
      id,
      detail: "bundled template not found next to the plugin (assets/presets/heartbeat)"
    };
  }
  const root = options.root ?? (options.rosterKnown ? void 0 : conventionalUserPresetRoot());
  if (root === void 0) {
    return {
      action: "skipped-no-root",
      id,
      bundledDir,
      detail: "the roster mounts no user preset root (includeUserRoot=false)"
    };
  }
  const dir = path3.join(root, id);
  const composition = path3.join(dir, COMPOSITION_FILE);
  try {
    if (fs2.existsSync(composition)) {
      if (options.force !== true) {
        const drifted = !sameBytes(composition, path3.join(bundledDir, COMPOSITION_FILE));
        return {
          action: "exists",
          id,
          dir,
          bundledDir,
          detail: drifted ? "kept as-is (differs from the bundled template)" : "kept as-is"
        };
      }
      fs2.copyFileSync(path3.join(bundledDir, COMPOSITION_FILE), composition);
      return {
        action: "restored",
        id,
        dir,
        bundledDir,
        detail: "composition replaced from the bundled template"
      };
    }
    const existed = fs2.existsSync(dir);
    fs2.mkdirSync(dir, { recursive: true });
    fs2.copyFileSync(path3.join(bundledDir, COMPOSITION_FILE), composition);
    const metadata = path3.join(dir, METADATA_FILE);
    if (!fs2.existsSync(metadata)) fs2.copyFileSync(path3.join(bundledDir, METADATA_FILE), metadata);
    return {
      action: existed ? "repaired" : "created",
      id,
      dir,
      bundledDir,
      detail: existed ? "directory existed without a composition file (it occupied the id as a broken row)" : void 0
    };
  } catch (error) {
    return { action: "error", id, dir, bundledDir, detail: String(error).slice(0, 200) };
  }
}
function describeInstall(result) {
  const where = result.dir === void 0 ? "" : ` (${result.dir})`;
  const why = result.detail === void 0 ? "" : ` \u2014 ${result.detail}`;
  return `preset ${result.id} ${result.action}${where}${why}`;
}
function presetStatus(moduleUrl, id = BUNDLED_PRESET_ID, root = conventionalUserPresetRoot()) {
  const dir = path3.join(root, id);
  const bundledDir = bundledPresetDir(moduleUrl, id);
  const installed = fs2.existsSync(path3.join(dir, COMPOSITION_FILE));
  return {
    id,
    dir,
    ...bundledDir === void 0 ? {} : { bundledDir },
    installed,
    compositionMatches: installed && bundledDir !== void 0 && sameBytes(path3.join(dir, COMPOSITION_FILE), path3.join(bundledDir, COMPOSITION_FILE)),
    metadataMatches: bundledDir !== void 0 && fs2.existsSync(path3.join(dir, METADATA_FILE)) && sameBytes(path3.join(dir, METADATA_FILE), path3.join(bundledDir, METADATA_FILE))
  };
}
function sameBytes(left, right) {
  try {
    return fs2.readFileSync(left).equals(fs2.readFileSync(right));
  } catch {
    return false;
  }
}

export {
  createPathGuard,
  EXCERPT_HEADER,
  excerptFilePath,
  readExcerpts,
  appendExcerpt,
  removeExcerpt,
  recentExcerpts,
  BUNDLED_PRESET_ID,
  userPresetRoot,
  conventionalUserPresetRoot,
  installBundledPreset,
  describeInstall,
  presetStatus
};
//# sourceMappingURL=chunk-5TDLWTN6.js.map