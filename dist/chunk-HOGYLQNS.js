import {
  appendExcerpt,
  readExcerpts,
  recentExcerpts,
  removeExcerpt
} from "./chunk-5E46OCRP.js";
import {
  CORRECTIONS_DONE_HEADER,
  CORRECTIONS_HEADER,
  LEDGER_DONE_HEADER,
  LEDGER_HEADER,
  appendArchiveLines,
  appendEntry,
  correctionsDoneFilePath,
  correctionsFilePath,
  ledgerDoneFilePath,
  ledgerFilePath,
  markDone,
  parseLedgerLine,
  readLedger,
  scanPending
} from "./chunk-NFRUFSJ3.js";
import {
  readText,
  withFileLock,
  writeText
} from "./chunk-CAD57SUD.js";

// src/ledger/tool.ts
var MAX_TEXT = 120;
function clean(v) {
  return String(v ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_TEXT);
}
function fmtEntry(e) {
  return `#${e.id} [${e.status}] ${e.date} ${e.text}`;
}
function buildBookTool(guard, file, labels, audit) {
  return {
    name: labels.name,
    description: labels.description,
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["add", "list", "done"], description: "add=\u767B\u8BB0\uFF0Clist=\u67E5\u672A\u5B8C\u6210\uFF0Cdone=\u52FE\u6389" },
        text: { type: "string", description: labels.textHint },
        key: { type: "string", description: labels.keyHint }
      },
      required: ["action"],
      additionalProperties: false
    },
    output: {
      schema: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          message: { type: "string" }
        },
        required: ["ok", "message"],
        additionalProperties: false
      },
      render: (_args, value) => {
        const v = value;
        return [{ type: "text", text: String(v.message ?? "") }];
      }
    },
    timeoutMs: 5e3,
    // Both books write through read-modify-write on one file; never parallel.
    isConcurrencySafe: () => false,
    async execute(args) {
      const a = args ?? {};
      const action = String(a.action ?? "");
      if (action === "add") {
        const text = clean(a.text);
        if (!text) return { ok: false, message: "add \u9700\u8981\u975E\u7A7A text" };
        const e = appendEntry(guard, file, text, Date.now(), labels.header);
        return { ok: true, message: `${labels.addedVerb} ${fmtEntry(e)}` };
      }
      if (action === "done") {
        const key = clean(a.key);
        if (!key) return { ok: false, message: `done \u9700\u8981 key\uFF08#id \u6216\u6587\u672C\u5B50\u4E32\uFF09` };
        const e = markDone(guard, file, key, Date.now(), void 0, void 0, audit);
        if (!e) return { ok: false, message: `\u6CA1\u6709\u627E\u5230\u5339\u914D\u300C${key}\u300D\u7684${labels.listNoun}\uFF08\u5148\u7528 list \u67E5\uFF09` };
        return { ok: true, message: `${labels.doneVerb} ${fmtEntry(e)}` };
      }
      if (action === "list") {
        const items = scanPending(guard, file).map(fmtEntry);
        return {
          ok: true,
          message: items.length > 0 ? `${labels.listTitle} ${items.length} \u9879\uFF1A
${items.join("\n")}` : `${labels.bookName}\u91CC\u6CA1\u6709${labels.listNoun}`
        };
      }
      const total = readLedger(guard, file).entries.length;
      return { ok: false, message: `\u672A\u77E5 action\uFF0C${labels.bookName}\u5171 ${total} \u6761` };
    }
  };
}
var LEDGER_LABELS = {
  name: "ledger",
  header: LEDGER_HEADER,
  description: '\u5171\u4EAB\u8D26\u672C\u5DE5\u5177\uFF08\u5FC3\u8DF3\u63D2\u4EF6\u7684\u5F85\u529E\u4E0E\u4E8B\u9879\u8BB0\u5F55\uFF09\u3002\u5F53\u7528\u6237\u63D0\u5230\u8BA1\u5212\u3001\u5F85\u529E\u3001\u627F\u8BFA\u3001\u60F3\u505A\u7684\u4E8B\uFF0C\u6216\u8005\u67D0\u4EF6\u4E8B\u5DF2\u7ECF\u5B8C\u6210\u65F6\uFF0C\u4E3B\u52A8\u8C03\u7528\u672C\u5DE5\u5177\u767B\u8BB0\u6216\u52FE\u6389\u2014\u2014\u4E0D\u9700\u8981\u7B49\u7528\u6237\u660E\u786E\u8BF4"\u8BB0\u4E00\u4E0B"\u3002action=add \u767B\u8BB0\u65B0\u4E8B\u9879\uFF08text \u5FC5\u586B\uFF09\uFF1Baction=list \u67E5\u770B\u5F53\u524D\u672A\u5B8C\u6210\u4E8B\u9879\uFF1Baction=done \u52FE\u6389\u4E00\u6761\uFF08key \u4E3A #id \u6216\u6587\u672C\u5B50\u4E32\uFF09\u3002',
  addedVerb: "\u5DF2\u767B\u8BB0",
  doneVerb: "\u5DF2\u5B8C\u6210",
  listTitle: "\u5F53\u524D\u672A\u5B8C\u6210",
  listNoun: "\u672A\u5B8C\u6210\u4E8B\u9879",
  bookName: "\u8D26\u672C",
  textHint: "action=add \u65F6\u5FC5\u586B\uFF1A\u4E8B\u9879\u5185\u5BB9\uFF08\u4E00\u53E5\u8BDD\uFF09",
  keyHint: "action=done \u65F6\u5FC5\u586B\uFF1A#id \u6216\u4E8B\u9879\u6587\u672C\u7684\u552F\u4E00\u5B50\u4E32"
};
var CORRECTIONS_LABELS = {
  name: "corrections",
  header: CORRECTIONS_HEADER,
  description: '\u9519\u9898\u672C\u5DE5\u5177\uFF08\u8BB0\u5F55\u7528\u6237\u5BF9\u4F60\u7684\u7EA0\u6B63\uFF09\u3002\u5F53\u7528\u6237\u6307\u51FA\u4F60\u8BF4\u9519\u4E86\u3001\u505A\u9519\u4E86\u3001\u8BB0\u9519\u4E86\uFF0C\u6216\u8005\u7EA0\u6B63\u4F60\u7684\u8BF4\u6CD5\u4E0E\u505A\u6CD5\u65F6\uFF0C\u4E3B\u52A8\u8C03\u7528\u672C\u5DE5\u5177\u8BB0\u4E00\u6761\u2014\u2014\u4E0D\u9700\u8981\u7B49\u7528\u6237\u8BF4"\u8BB0\u4E00\u4E0B"\u3002action=add \u8BB0\u4E00\u6761\u7EA0\u6B63\uFF08text \u5FC5\u586B\uFF0C\u4E00\u53E5\u8BDD\u5199\u6E05\u7528\u6237\u7EA0\u6B63\u4E86\u4EC0\u4E48\uFF09\uFF1Baction=list \u67E5\u770B\u8FD8\u6CA1\u590D\u76D8\u7684\u6761\u76EE\uFF1Baction=done \u52FE\u6389\u4E00\u6761\uFF08key \u4E3A #id \u6216\u6587\u672C\u5B50\u4E32\uFF09\u2014\u2014\u52FE\u6389\u8868\u793A\u8FD9\u6761\u6559\u8BAD\u5DF2\u7ECF\u5199\u8FDB\u4EBA\u8BBE\u5361\u6216\u957F\u671F\u8BB0\u5FC6\u3002',
  addedVerb: "\u5DF2\u8BB0\u4E0B",
  doneVerb: "\u5DF2\u590D\u76D8",
  listTitle: "\u5F85\u590D\u76D8",
  listNoun: "\u5F85\u590D\u76D8\u6761\u76EE",
  bookName: "\u9519\u9898\u672C",
  textHint: "action=add \u65F6\u5FC5\u586B\uFF1A\u7528\u6237\u7EA0\u6B63\u4E86\u4EC0\u4E48\uFF08\u4E00\u53E5\u8BDD\uFF09",
  keyHint: "action=done \u65F6\u5FC5\u586B\uFF1A#id \u6216\u7EA0\u6B63\u6587\u672C\u7684\u552F\u4E00\u5B50\u4E32"
};
function buildLedgerTool(guard, file, audit) {
  return buildBookTool(guard, file, LEDGER_LABELS, audit);
}
function buildCorrectionsTool(guard, file, audit) {
  return buildBookTool(guard, file, CORRECTIONS_LABELS, audit);
}

// src/ledger/archive.ts
import fs from "fs";
import path from "path";
var STATE_FILE = "state.json";
function stateFilePath(settingsDir) {
  return path.join(settingsDir, STATE_FILE);
}
function readState(guard, settingsDir) {
  try {
    const raw = readText(guard, stateFilePath(settingsDir), "");
    if (!raw.trim()) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}
function writeState(guard, settingsDir, state) {
  writeText(guard, stateFilePath(settingsDir), JSON.stringify(state, null, 2) + "\n");
}
function bookSpecs(dataDir) {
  return [
    {
      label: "ledger",
      marker: "ledgerDoneMigrated",
      mainFile: ledgerFilePath(dataDir),
      doneFile: ledgerDoneFilePath(dataDir),
      mainHeader: LEDGER_HEADER,
      doneHeader: LEDGER_DONE_HEADER
    },
    {
      label: "corrections",
      marker: "correctionsDoneMigrated",
      mainFile: correctionsFilePath(dataDir),
      doneFile: correctionsDoneFilePath(dataDir),
      mainHeader: CORRECTIONS_HEADER,
      doneHeader: CORRECTIONS_DONE_HEADER
    }
  ];
}
function pad2(n) {
  return String(n).padStart(2, "0");
}
function backupPathFor(guard, file, now) {
  const d = new Date(now);
  const stamp = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
  const base = `${file}.bak-${stamp}`;
  let out = base;
  for (let i = 1; fs.existsSync(guard.assert(out)); i += 1) out = `${base}-${i}`;
  return out;
}
function migrateBookDone(guard, spec, settingsDir, audit, now = Date.now()) {
  return withFileLock(spec.mainFile, () => {
    const state = readState(guard, settingsDir);
    if (state[spec.marker] === true) return { skipped: true, count: 0, backup: null };
    const doneLines = [];
    const keptLines = [];
    const exists = fs.existsSync(guard.assert(spec.mainFile));
    if (exists) {
      for (const line of readText(guard, spec.mainFile, spec.mainHeader).split("\n")) {
        const entry = parseLedgerLine(line);
        if (entry && entry.status === "done") doneLines.push(line);
        else keptLines.push(line);
      }
    }
    let backup = null;
    let appended = 0;
    if (doneLines.length > 0) {
      backup = backupPathFor(guard, spec.mainFile, now);
      fs.copyFileSync(guard.assert(spec.mainFile), guard.assert(backup));
      appended = appendArchiveLines(guard, spec.doneFile, spec.doneHeader, doneLines, now);
      writeText(guard, spec.mainFile, keptLines.join("\n").replace(/\n*$/, "\n"));
    }
    state[spec.marker] = true;
    writeState(guard, settingsDir, state);
    audit({ event: `${spec.label}_done_migrated`, count: appended, found: doneLines.length });
    return { skipped: false, count: appended, backup };
  });
}
function runBookDoneMigrations(guard, dataDir, settingsDir, audit, now = Date.now()) {
  return bookSpecs(dataDir).map((spec) => migrateBookDone(guard, spec, settingsDir, audit, now));
}

// src/excerpt/tool.ts
var MAX_TEXT2 = 300;
var LIST_LIMIT = 10;
function clean2(v) {
  return String(v ?? "").replace(/\s+/g, " ").trim();
}
function fmtEntry2(e) {
  return `#${e.id} ${e.date} ${e.time} ${e.text}`;
}
function buildExcerptTool(guard, file) {
  return {
    name: "excerpt",
    description: '\u4F60\u81EA\u5DF1\u7684\u6458\u6284\u672C\uFF1A\u7559\u53E5\u5B50\u548C\u5C0F\u4E8B\u7684\u5730\u65B9\u3002\u60F3\u8BF4"\u8FD9\u53E5\u6211\u8981\u8BB0\u4E0B\u6765"\u7684\u65F6\u5019\u7528\u2014\u2014\u4ED6\u8BF4\u8FC7\u7684\u8BDD\u3001\u770B\u5230\u7684\u53E5\u5B50\u3001\u5FC3\u91CC\u8FC7\u4E86\u4E00\u4E0B\u7684\u5C0F\u4E8B\u3002\u5B83\u548C\u8D26\u672C\u3001\u5FC3\u4E8B\u5323\u90FD\u4E0D\u4E00\u6837\uFF1A\u8D26\u672C\u8BB0\u7684\u662F\u5F85\u529E\u548C\u627F\u8BFA\uFF08\u4F1A\u52FE\u6389\uFF09\uFF0C\u5FC3\u4E8B\u5323\u662F\u7559\u7ED9\u4E0B\u4E00\u8DF3\u7684\u4E00\u53E5\u5F15\u5B50\uFF08\u53EA\u6709\u4E00\u683C\u3001\u4F1A\u88AB\u76D6\u6389\uFF09\uFF0C\u6458\u6284\u672C\u53EA\u589E\u4E0D\u51CF\uFF0C\u9664\u975E\u4F60\u4E3B\u52A8 remove\u3002\u5199\u7684\u65F6\u5019\u628A\u8BDD\u539F\u6837\u7559\u4E0B\uFF0C\u4E0D\u7528\u89E3\u91CA\u3002action=add \u6284\u4E00\u6761\uFF08text \u5FC5\u586B\uFF09\uFF1Baction=list \u7FFB\u6700\u8FD1\u5341\u6761\uFF1Baction=remove \u62B9\u6389\u4E00\u6761\uFF08key \u4E3A #id \u6216\u6B63\u6587\u91CC\u7684\u552F\u4E00\u5B50\u4E32\uFF09\u3002',
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["add", "list", "remove"], description: "add=\u6284\u4E00\u6761\uFF0Clist=\u7FFB\u6700\u8FD1\u5341\u6761\uFF0Cremove=\u62B9\u6389\u4E00\u6761" },
        text: { type: "string", description: "action=add \u65F6\u5FC5\u586B\uFF1A\u8981\u7559\u4E0B\u7684\u90A3\u53E5\u8BDD\u6216\u90A3\u4EF6\u5C0F\u4E8B" },
        key: { type: "string", description: "action=remove \u65F6\u5FC5\u586B\uFF1A#id \u6216\u6B63\u6587\u91CC\u7684\u552F\u4E00\u5B50\u4E32" }
      },
      required: ["action"],
      additionalProperties: false
    },
    output: {
      schema: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          message: { type: "string" }
        },
        required: ["ok", "message"],
        additionalProperties: false
      },
      render: (_args, value) => {
        const v = value;
        return [{ type: "text", text: String(v.message ?? "") }];
      }
    },
    timeoutMs: 5e3,
    // Read-modify-write on one file; never parallel.
    isConcurrencySafe: () => false,
    async execute(args) {
      const a = args ?? {};
      const action = String(a.action ?? "");
      if (action === "add") {
        const text = clean2(a.text).slice(0, MAX_TEXT2);
        if (!text) return { ok: false, message: "add \u9700\u8981\u975E\u7A7A text" };
        const e = appendExcerpt(guard, file, text);
        return { ok: true, message: `\u5DF2\u6284\u4E0B ${fmtEntry2(e)}` };
      }
      if (action === "remove") {
        const key = clean2(a.key);
        if (!key) return { ok: false, message: "remove \u9700\u8981 key\uFF08#id \u6216\u6B63\u6587\u91CC\u7684\u552F\u4E00\u5B50\u4E32\uFF09" };
        const e = removeExcerpt(guard, file, key);
        if (!e) return { ok: false, message: `\u6458\u6284\u672C\u91CC\u6CA1\u6709\u5339\u914D\u300C${key}\u300D\u7684\u4E00\u6761\uFF08\u5148\u7528 list \u7FFB\uFF09` };
        return { ok: true, message: `\u5DF2\u62B9\u6389 ${fmtEntry2(e)}` };
      }
      if (action === "list") {
        const total2 = readExcerpts(guard, file).entries.length;
        if (total2 === 0) return { ok: true, message: "\u6458\u6284\u672C\u8FD8\u662F\u7A7A\u7684" };
        const items = recentExcerpts(guard, file, LIST_LIMIT).map(fmtEntry2);
        return { ok: true, message: `\u6458\u6284\u672C\u5171 ${total2} \u6761\uFF0C\u6700\u8FD1 ${items.length} \u6761\uFF1A
${items.join("\n")}` };
      }
      const total = readExcerpts(guard, file).entries.length;
      return { ok: false, message: `\u672A\u77E5 action\uFF0C\u6458\u6284\u672C\u5171 ${total} \u6761` };
    }
  };
}

export {
  buildLedgerTool,
  buildCorrectionsTool,
  runBookDoneMigrations,
  buildExcerptTool
};
//# sourceMappingURL=chunk-HOGYLQNS.js.map