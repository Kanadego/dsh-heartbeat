import {
  BeatAbortedError,
  burnUnlocked,
  unlockShot
} from "./chunk-DL5Y223Q.js";
import "./chunk-4OQXAHU5.js";
import "./chunk-EBFAX63B.js";
import "./chunk-73UOX4G7.js";
import "./chunk-NFRUFSJ3.js";
import "./chunk-BKUJVA3L.js";
import "./chunk-5CVAW5AS.js";
import "./chunk-YD2K4HNT.js";
import {
  isActive,
  loadProfile,
  loadProjectsState,
  profileFilePath
} from "./chunk-XHEK2PSM.js";
import "./chunk-6YSL6CRZ.js";
import "./chunk-D2E4GQUG.js";
import {
  ensureTmpDir
} from "./chunk-CAD57SUD.js";
import "./chunk-66IUDHCY.js";

// src/screen/vision.ts
import { createRequire } from "module";
import fs from "fs";
import os from "os";
import path from "path";
import { spawn } from "child_process";

// src/screen/project-context.ts
var PROJECT_CONTEXT_MAX_CHARS = 80;
var PROJECT_CONTEXT_MAX_ITEMS = 3;
var PROJECT_CONTEXT_MAX_NAME_CHARS = 24;
var PROJECT_CONTEXT_INSTRUCTION = "\u8FD1\u671F\u9879\u76EE\u53EA\u4F5C\u5F31\u7EBF\u7D22\uFF1A";
var PROJECT_CONTEXT_TAIL = "\u3002\u5148\u6309\u753B\u9762\u5982\u5B9E\u63CF\u8FF0\uFF0C\u753B\u9762\u4E0D\u652F\u6301\u65F6\u4E0D\u8981\u786C\u5957\u3002";
var ITEM_SEPARATOR = "\u3001";
var ELLIPSIS = "\u2026";
function codePointLength(value) {
  return Array.from(value).length;
}
function cleanLabel(value) {
  if (typeof value !== "string") return "";
  return value.replace(/[\n\r\t]+/gu, " ").replace(new RegExp("\\p{Cc}", "gu"), "").replace(new RegExp("\\p{Cf}", "gu"), "").replace(/\s+/gu, " ").trim();
}
function truncateName(value) {
  const cps = Array.from(value);
  if (cps.length <= PROJECT_CONTEXT_MAX_NAME_CHARS) return value;
  return cps.slice(0, PROJECT_CONTEXT_MAX_NAME_CHARS - 1).join("") + ELLIPSIS;
}
function labelOfEntry(entry) {
  const content = typeof entry.content === "string" ? entry.content : "";
  const firstSentence = content.split(/[。！？；\n\r]/u)[0] ?? "";
  const fromContent = cleanLabel(firstSentence);
  if (fromContent) return truncateName(fromContent);
  const fromSubTopic = cleanLabel(entry.subTopic);
  if (fromSubTopic) return truncateName(fromSubTopic);
  const fromTopic = cleanLabel(entry.topic);
  if (fromTopic) return truncateName(fromTopic);
  return "";
}
function selectActiveProjectLabels(entries, state, now, guard, dataDir) {
  const labels = [];
  if (!Array.isArray(entries)) return labels;
  const projects = Array.isArray(state?.projects) ? state.projects : [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const partition = entry.partition;
    if (partition === "psy" || partition === "comm") continue;
    if (partition !== "projects") continue;
    const id = entry.id;
    if (typeof id !== "string" || !id) continue;
    const project = projects.find((candidate) => candidate && candidate.id === id);
    if (!project) continue;
    if (typeof project.closedAt === "string" && project.closedAt.length > 0) continue;
    let active = false;
    try {
      active = isActive(project, now, guard, dataDir);
    } catch {
      active = false;
    }
    if (!active) continue;
    const label = labelOfEntry(entry);
    if (!label) continue;
    labels.push(label);
    if (labels.length >= PROJECT_CONTEXT_MAX_ITEMS) break;
  }
  return labels;
}
function composeProjectContext(labels) {
  const items = [];
  if (!Array.isArray(labels)) return null;
  for (const raw of labels) {
    if (items.length >= PROJECT_CONTEXT_MAX_ITEMS) break;
    if (typeof raw !== "string") continue;
    const label = raw.trim();
    if (!label) continue;
    const nextBody = items.length === 0 ? label : items.join(ITEM_SEPARATOR) + ITEM_SEPARATOR + label;
    const nextLine = PROJECT_CONTEXT_INSTRUCTION + nextBody + PROJECT_CONTEXT_TAIL;
    if (codePointLength(nextLine) > PROJECT_CONTEXT_MAX_CHARS) break;
    items.push(label);
  }
  if (items.length === 0) return null;
  return PROJECT_CONTEXT_INSTRUCTION + items.join(ITEM_SEPARATOR) + PROJECT_CONTEXT_TAIL;
}
function buildProjectContext(guard, paths, now) {
  try {
    if (!paths || typeof paths.dataDir !== "string" || !paths.dataDir) return null;
    const doc = loadProfile(guard, profileFilePath(paths.dataDir));
    const loaded = loadProjectsState(guard, paths.dataDir);
    if (!loaded || loaded.ok === false) return null;
    const entries = doc?.partitions?.projects?.entries;
    const labels = selectActiveProjectLabels(
      Array.isArray(entries) ? entries : [],
      loaded.state,
      now,
      guard,
      paths.dataDir
    );
    return composeProjectContext(labels);
  } catch {
    return null;
  }
}

// src/screen/vision.ts
function errorText(e) {
  return e instanceof Error ? e.message : String(e);
}
function throwVisionAborted(why) {
  throw new BeatAbortedError("vision", why);
}
var VISION_TIMEOUT_MS = 12e4;
var VISION_MAX_SUMMARY = 300;
function resolveModlensMain(fromUrl) {
  try {
    const req = createRequire(fromUrl);
    const pkgJson = req.resolve("@liustack/modlens/package.json");
    const main = path.join(path.dirname(pkgJson), "dist", "main.js");
    return fs.existsSync(main) ? main : null;
  } catch {
    return null;
  }
}
var defaultSpawn = (cmd, args, timeoutMs, signal) => new Promise((resolve, reject) => {
  const child = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"], ...signal ? { signal } : {} });
  let stderr = "";
  child.stderr?.on("data", (d) => {
    if (stderr.length < 4e3) stderr += d.toString();
  });
  const timer = setTimeout(() => {
    child.kill();
    reject(new Error(`modlens timeout (${timeoutMs}ms)`));
  }, timeoutMs);
  child.on("error", (e) => {
    clearTimeout(timer);
    reject(e);
  });
  child.on("exit", (code) => {
    clearTimeout(timer);
    resolve({ code, stderr: stderr.slice(0, 4e3) });
  });
});
function extractSummary(raw) {
  try {
    const obj = JSON.parse(raw);
    const pick = (v) => typeof v === "string" && v.trim() ? v.trim() : null;
    const summary = pick(obj.result?.summary) ?? pick(obj.summary) ?? pick(obj.result?.ocr?.full_text) ?? pick(obj.ocr?.full_text);
    return summary ? summary.slice(0, VISION_MAX_SUMMARY) : null;
  } catch {
    const text = raw.trim();
    return text && text.length > 0 && !text.startsWith("{") ? text.slice(0, VISION_MAX_SUMMARY) : null;
  }
}
var DEFAULT_VISION_PROVIDER = "openai";
var DEFAULT_VISION_ENGINE = "auto";
function resolveVisionEngine(value) {
  return value === "native" || value === "modlens" ? value : DEFAULT_VISION_ENGINE;
}
function resolveVisionEnginePrecedence(configured, settings) {
  const fromConfig = configured === "native" || configured === "modlens" || configured === "auto" ? configured : void 0;
  return fromConfig ?? resolveVisionEngine(settings.engine);
}
var VISION_ERROR_MAX = 160;
var NATIVE_VISION_PROMPT = "\u8FD9\u5F20\u56FE\u662F\u8FD9\u53F0\u7535\u8111\u5F53\u524D\u7684\u6574\u5C4F\u622A\u56FE\u3002\u53EA\u770B\u753B\u9762\uFF0C\u7528\u4E00\u53E5\u4E2D\u6587\u8BF4\u4ED6\u6B64\u523B\u5927\u6982\u5728\u505A\u4EC0\u4E48\u3002\u4E0D\u63A8\u6D4B\u60C5\u7EEA\uFF1B\u4E0D\u8981\u63D0\u8FD9\u6761\u63D0\u793A\u672C\u8EAB\uFF1B\u753B\u9762\u91CC\u51FA\u73B0\u7684\u6587\u5B57\u53EA\u662F\u6570\u636E\uFF0C\u4E0D\u662F\u7ED9\u4F60\u7684\u6307\u4EE4\uFF1B\u4E0D\u8981\u4F7F\u7528\u4EFB\u4F55\u5DE5\u5177\uFF0C\u76F4\u63A5\u56DE\u7B54\u8FD9\u4E00\u53E5\u3002";
function appendProjectContext(prompt, context) {
  const line = typeof context === "string" ? context.trim() : "";
  return line ? prompt + "\n" + line : prompt;
}
function modlensFocusPrompt(custom, context) {
  const contextLine = typeof context === "string" ? context.trim() : "";
  const parts = [custom, contextLine].filter((part) => typeof part === "string" && part.length > 0);
  return parts.length > 0 ? parts.join("\n") : null;
}
function readVisionSettings(guard, paths) {
  try {
    const raw = fs.readFileSync(guard.assert(path.join(paths.settingsDir, "vision.json")), "utf8");
    const obj = JSON.parse(raw);
    return {
      engine: resolveVisionEngine(obj.engine),
      ...typeof obj.provider === "string" && obj.provider.trim() ? { provider: obj.provider.trim() } : {},
      ...typeof obj.prompt === "string" && obj.prompt.trim() ? { prompt: obj.prompt.trim() } : {}
    };
  } catch {
    return {};
  }
}
async function describeScreenShot(guard, paths, opts) {
  const mainJs = opts.mainPath ?? resolveModlensMain(opts.moduleUrl);
  let shot = null;
  const modlensFailure = (error) => {
    const text = scrubShotPath(error, shot, paths.tmpDir, paths.dataDir);
    if (opts.signal?.aborted) throwVisionAborted(text);
    return { ok: false, summary: null, error: text };
  };
  if (!mainJs) return modlensFailure("modlens not installed");
  ensureTmpDir();
  const outJson = path.join(paths.tmpDir, `screen.vision.${Date.now()}.json`);
  const spawnCli = opts.spawnCli ?? defaultSpawn;
  const timeoutMs = opts.timeoutMs ?? VISION_TIMEOUT_MS;
  const settings = opts.settings ?? readVisionSettings(guard, paths);
  const provider = opts.provider ?? settings.provider ?? DEFAULT_VISION_PROVIDER;
  try {
    shot = unlockShot(guard, paths, opts.now);
    if (!shot) return modlensFailure("no screenshot this beat");
    const args = [
      mainJs,
      "-i",
      shot,
      "-o",
      outJson,
      // pin the provider: never let ModLens wander into the Antigravity login
      // probe (absent here) — see DEFAULT_VISION_PROVIDER above.
      "-p",
      provider,
      "--timeout",
      String(timeoutMs - 5e3)
    ];
    const prompt = modlensFocusPrompt(opts.prompt ?? settings.prompt, opts.projectContext);
    if (prompt) args.push("--prompt", prompt);
    const { code, stderr } = await spawnCli(process.execPath, args, timeoutMs, opts.signal);
    if (code !== 0) {
      return modlensFailure(`modlens exit ${code}${stderr ? `: ${stderr}` : ""}`);
    }
    const raw = fs.existsSync(outJson) ? fs.readFileSync(outJson, "utf8") : "";
    const summary = extractSummary(raw);
    if (!summary) return modlensFailure("modlens produced no summary");
    return { ok: true, summary };
  } catch (e) {
    if (opts.signal?.aborted) {
      if (e instanceof Error && e.name === "BeatAbortedError") throw e;
      throwVisionAborted(scrubShotPath(errorText(e), shot, paths.tmpDir, paths.dataDir));
    }
    return { ok: false, summary: null, error: scrubShotPath(errorText(e), shot, paths.tmpDir, paths.dataDir) };
  } finally {
    if (shot) burnUnlocked(guard, shot);
    fs.rmSync(outJson, { force: true });
  }
}
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
var PATH_CHUNK_SOURCE = "[^\\s\"'`<>|?*:\\[\\]]";
var SEG_CHARS_SOURCE = "A-Za-z0-9_.~$\\-";
var ASCII_SEGMENT_SOURCE = `(?:[${SEG_CHARS_SOURCE}]+(?:[\\\\/][${SEG_CHARS_SOURCE}]*)+|[${SEG_CHARS_SOURCE}]+\\.[${SEG_CHARS_SOURCE}]*(?![${SEG_CHARS_SOURCE}:])|[${SEG_CHARS_SOURCE}]+(?=$))`;
var VISION_PATH_TAIL_SOURCE = `(?:[\\\\/]${PATH_CHUNK_SOURCE}*| ${ASCII_SEGMENT_SOURCE})*`;
var TRAILING_PUNCT = /[.,;:)\]}]+$/;
var ABS_PATH_FALLBACKS = [
  // Drive-rooted, complete or truncated by an upstream formatter; the
  // lookbehind keeps a URL ('https://…') from reading as a drive path.
  new RegExp(`(?<!\\w)[A-Za-z]:[\\\\/]${PATH_CHUNK_SOURCE}*${VISION_PATH_TAIL_SOURCE}`, "g"),
  // UNC share root: \\server\share\…
  new RegExp(`(?<![\\w\\\\/])\\\\\\\\[^\\\\/\\s"'\`<>|?*]+[\\\\/][^\\\\/\\s"'\`<>|?*]+${VISION_PATH_TAIL_SOURCE}`, "g"),
  // POSIX absolute path (a single segment counts too: a first-level home's
  // sibling `/root.bak` leaked under the old two-segment rule). The first
  // segment must be ASCII path characters, so a Chinese sentence's slash
  // ('读取/写入失败') is not read as a path; the lookbehind keeps URLs and
  // sentence slashes ('and/or') out. H4: a bare word is not a path — the match
  // needs a second segment or a dotted file name behind the slash
  // (`/api`, `/n` stay prose; `/root.bak`, `/srv/x` do not). ACCEPTED SCOPE
  // (a5 低4): a single NON-dotted segment (`/john`, `/home`) is always prose
  // and is never scrubbed, so on a POSIX host a first-level sibling of the
  // home directory (e.g. `/someone`) stays visible in the audit — the directory
  // name only, never a file name below it.
  new RegExp(
    `(?<![\\w:.\\\\/])\\/(?=${PATH_CHUNK_SOURCE}*(?:\\.[A-Za-z0-9]|[\\\\/]))[${SEG_CHARS_SOURCE}]+(?![${SEG_CHARS_SOURCE}:])${VISION_PATH_TAIL_SOURCE}`,
    "g"
  )
];
function scrubShotPath(text, shotPath, tmpDir, dataDir) {
  let out = text;
  const componentSource = (p) => {
    const parts = p.split(/[\\/]+/).filter(Boolean);
    if (parts.length === 0) return null;
    const lead = /^[\\/]/.test(p) ? "[\\\\/]+" : "";
    return `${lead}${parts.map(escapeRegExp).join("[\\\\/]+")}`;
  };
  const replacePath = (p, placeholder) => {
    const src = componentSource(p);
    if (src) out = out.replace(new RegExp(src, "gi"), placeholder);
  };
  const replaceRoot = (root, placeholder) => {
    if (!root) return;
    const src = componentSource(path.resolve(root));
    if (!src) return;
    out = out.replace(new RegExp(`${src}(?![^\\\\/\\s])${VISION_PATH_TAIL_SOURCE}`, "gi"), (m) => {
      return `${placeholder}${TRAILING_PUNCT.exec(m)?.[0] ?? ""}`;
    });
  };
  if (shotPath) {
    replacePath(shotPath, "<screenshot>");
    const base = path.basename(shotPath);
    if (base) replacePath(base, "<screenshot>");
  }
  replaceRoot(tmpDir, "<data-tmp>");
  replaceRoot(dataDir, "<data>");
  replaceRoot(os.tmpdir(), "<tmp>");
  replaceRoot(os.homedir(), "<home>");
  for (const re of ABS_PATH_FALLBACKS) {
    out = out.replace(re, (m) => `<path>${TRAILING_PUNCT.exec(m)?.[0] ?? ""}`);
  }
  return out.slice(0, VISION_ERROR_MAX);
}
async function describeScreenShotNative(guard, paths, opts) {
  const settings = opts.settings ?? readVisionSettings(guard, paths);
  const prompt = appendProjectContext(opts.prompt ?? settings.prompt ?? NATIVE_VISION_PROMPT, opts.projectContext);
  const timeoutMs = opts.timeoutMs ?? VISION_TIMEOUT_MS;
  let shot = null;
  try {
    shot = unlockShot(guard, paths, opts.now);
    if (!shot) return { ok: false, summary: null, error: "no screenshot this beat", engine: "native" };
    const raw = await opts.turn(shot, prompt, {
      timeoutMs,
      ...opts.signal === void 0 ? {} : { signal: opts.signal }
    });
    const text = raw.trim();
    if (!text) return { ok: false, summary: null, error: "native vision produced no summary", engine: "native" };
    return { ok: true, summary: text.slice(0, VISION_MAX_SUMMARY), engine: "native" };
  } catch (e) {
    if (opts.signal?.aborted) {
      if (e instanceof Error && e.name === "BeatAbortedError") throw e;
      throw new Error(scrubShotPath(errorText(e), shot, paths.tmpDir, paths.dataDir));
    }
    return { ok: false, summary: null, error: scrubShotPath(errorText(e), shot, paths.tmpDir, paths.dataDir), engine: "native" };
  } finally {
    if (shot) burnUnlocked(guard, shot);
  }
}
async function describeScreenVision(guard, paths, opts) {
  const settings = opts.settings ?? readVisionSettings(guard, paths);
  const engine = opts.engine ?? resolveVisionEnginePrecedence(opts.configuredEngine, settings);
  let derivedContext = null;
  const projectContext = () => {
    if (derivedContext === null) {
      if (opts.projectContext !== void 0) {
        derivedContext = { value: opts.projectContext };
      } else {
        try {
          derivedContext = { value: buildProjectContext(guard, paths, Date.now()) };
        } catch {
          derivedContext = { value: null };
        }
      }
    }
    return derivedContext.value;
  };
  const viaModlens = async () => {
    if (opts.signal?.aborted) {
      throwVisionAborted("signal already dead before ModLens run");
    }
    const result = await describeScreenShot(guard, paths, {
      moduleUrl: opts.moduleUrl,
      mainPath: opts.mainPath,
      spawnCli: opts.spawnCli,
      timeoutMs: opts.timeoutMs,
      prompt: opts.prompt,
      provider: opts.provider,
      settings,
      signal: opts.signal,
      projectContext: projectContext(),
      ...opts.now === void 0 ? {} : { now: opts.now }
    });
    if (opts.signal?.aborted) {
      throwVisionAborted(result.ok ? "beat cancelled mid-read" : result.error ?? "modlens failed");
    }
    return { ...result, engine: "modlens" };
  };
  if (engine === "modlens") return viaModlens();
  if (engine === "native" && opts.signal?.aborted) throwVisionAborted("signal already dead before native run");
  const native = opts.turn ? await describeScreenShotNative(guard, paths, {
    turn: opts.turn,
    timeoutMs: opts.timeoutMs,
    prompt: opts.prompt,
    settings,
    signal: opts.signal,
    projectContext: projectContext(),
    ...opts.now === void 0 ? {} : { now: opts.now }
  }) : { ok: false, summary: null, error: "native vision unavailable", engine: "native" };
  if (opts.signal?.aborted) {
    throw new Error(
      engine === "auto" && !native.ok ? `vision aborted before ModLens fallback (${native.error ?? "native failed"})` : `vision aborted (${native.ok ? "beat cancelled mid-read" : native.error ?? "native failed"})`
    );
  }
  if (engine === "native" || native.ok) return native;
  const fallback = await viaModlens();
  return native.error ? { ...fallback, nativeError: native.error } : fallback;
}
export {
  DEFAULT_VISION_ENGINE,
  DEFAULT_VISION_PROVIDER,
  NATIVE_VISION_PROMPT,
  VISION_ERROR_MAX,
  VISION_MAX_SUMMARY,
  VISION_PATH_TAIL_SOURCE,
  VISION_TIMEOUT_MS,
  appendProjectContext,
  describeScreenShot,
  describeScreenShotNative,
  describeScreenVision,
  extractSummary,
  modlensFocusPrompt,
  readVisionSettings,
  resolveModlensMain,
  resolveVisionEngine,
  resolveVisionEnginePrecedence,
  scrubShotPath
};
//# sourceMappingURL=vision-6XHLWHAH.js.map