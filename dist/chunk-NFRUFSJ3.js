import {
  localDayKey
} from "./chunk-BKUJVA3L.js";
import {
  readText,
  withFileLock,
  writeText
} from "./chunk-CAD57SUD.js";
import {
  atomicCreateFileSync
} from "./chunk-66IUDHCY.js";

// src/ledger/ledger.ts
import path from "path";
import { randomUUID } from "crypto";
var DAY_MS = 864e5;
var LEDGER_HEADER = "# \u8D26\u672C\n";
var LEDGER_DONE_HEADER = "# \u8D26\u672C\u5F52\u6863\uFF08\u4E0D\u662F\u8D26\u672C\uFF1A\u8FD9\u91CC\u53EA\u653E\u5DF2\u5B8C\u6210\u7684\u6761\u76EE\uFF09\n\n> \u7531\u5FC3\u8DF3\u81EA\u52A8\u7EF4\u62A4\uFF1A\u8D26\u672C\u91CC\u52FE\u6389\u7684\u6761\u76EE\u4F1A\u4ECE ledger.md \u6458\u51FA\u6765\uFF0C\u539F\u6837\u8FFD\u52A0\u5230\u8FD9\u91CC\uFF1B\u624B\u7F16\u4E0D\u4F1A\u88AB\u8986\u76D6\u3002\n";
var CORRECTIONS_HEADER = "# \u9519\u9898\u672C\n";
var CORRECTIONS_DONE_HEADER = "# \u9519\u9898\u672C\u5F52\u6863\uFF08\u4E0D\u662F\u9519\u9898\u672C\uFF1A\u8FD9\u91CC\u53EA\u653E\u5DF2\u590D\u76D8\u7684\u6761\u76EE\uFF09\n\n> \u7531\u5FC3\u8DF3\u81EA\u52A8\u7EF4\u62A4\uFF1A\u9519\u9898\u672C\u91CC\u52FE\u6389\u7684\u6761\u76EE\u4F1A\u4ECE corrections.md \u6458\u51FA\u6765\uFF0C\u539F\u6837\u8FFD\u52A0\u5230\u8FD9\u91CC\uFF1B\u624B\u7F16\u4E0D\u4F1A\u88AB\u8986\u76D6\u3002\n";
function ledgerFilePath(dataDir) {
  return path.join(dataDir, "ledger.md");
}
function ledgerDoneFilePath(dataDir) {
  return path.join(dataDir, "ledger-done.md");
}
function correctionsFilePath(dataDir) {
  return path.join(dataDir, "corrections.md");
}
function correctionsDoneFilePath(dataDir) {
  return path.join(dataDir, "corrections-done.md");
}
function doneFilePathFor(file) {
  const ext = path.extname(file);
  return `${file.slice(0, file.length - ext.length)}-done${ext}`;
}
function doneHeaderFor(file) {
  return path.basename(file).toLowerCase().startsWith("corrections") ? CORRECTIONS_DONE_HEADER : LEDGER_DONE_HEADER;
}
var LINE_RE = /^- \[(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})\]\[(open|done)\]\[#([^\]\s]+)\] (.*)$/;
function renderEntry(e) {
  return `- [${e.date} ${e.time}][${e.status}][#${e.id}] ${e.text}`;
}
var RETRY_WINDOW_MS = 10 * 6e4;
var RETRY_WALL_GRACE_MS = 60 * 6e4;
var FUTURE_GRACE_MS = 24 * 60 * 6e4;
function completionStamp(e) {
  const [y, mo, d] = e.date.split("-").map(Number);
  const [h, mi] = e.time.split(":").map(Number);
  return Date.UTC(y, mo - 1, d, h, mi);
}
function localWallStamp(now) {
  const d = new Date(now);
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes());
}
function parseLedgerLine(line) {
  const m = LINE_RE.exec(line);
  if (!m) return null;
  return { date: m[1], time: m[2], status: m[3], id: m[4], text: m[5] };
}
function readLedger(guard, file, header = LEDGER_HEADER) {
  const raw = readText(guard, file, header);
  const lines = raw.split("\n");
  const entries = [];
  const rawLines = [];
  for (const line of lines) {
    const e = parseLedgerLine(line);
    if (e) entries.push(e);
    rawLines.push(line);
  }
  return { header: lines[0] ?? header, entries, rawLines };
}
function seedBookFile(guard, file, header) {
  try {
    atomicCreateFileSync(guard.assert(file), header);
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
}
function appendEntry(guard, file, text, now = Date.now(), header = LEDGER_HEADER) {
  const textTrimmed = text.trim();
  if (!textTrimmed) throw new Error("ledger entry must not be empty");
  return withFileLock(file, () => {
    const d = new Date(now);
    const pad = (n) => String(n).padStart(2, "0");
    const entry = {
      id: randomUUID().slice(0, 6),
      date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
      time: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
      status: "open",
      text: textTrimmed.replace(/\r?\n/g, " ")
    };
    const { rawLines } = readLedger(guard, file, header);
    rawLines.push(renderEntry(entry));
    writeText(guard, file, rawLines.join("\n").replace(/\n*$/, "\n"));
    return entry;
  });
}
function appendArchiveLines(guard, file, header, lines, now = Date.now(), onDedupe) {
  if (lines.length === 0) return 0;
  const { rawLines, entries } = readLedger(guard, file, header);
  const rawSeen = new Set(rawLines);
  const archived = entries.filter((e) => e.status === "done");
  const nowWall = localWallStamp(now);
  const fresh = lines.filter((line) => {
    const e = parseLedgerLine(line);
    if (!e) {
      if (rawSeen.has(line)) return false;
      rawSeen.add(line);
      return true;
    }
    const stamp = completionStamp(e);
    let hit = null;
    for (const x of archived) {
      if (x.id !== e.id || x.text !== e.text || x.status !== e.status) continue;
      const stampX = completionStamp(x);
      if (stampX === stamp) {
        hit = { id: e.id, reason: "same-stamp", date: x.date, time: x.time };
        break;
      }
      const delta = nowWall - stampX;
      if (delta < 0) {
        if (delta >= -FUTURE_GRACE_MS) {
          hit = { id: e.id, reason: "future-stamp", date: x.date, time: x.time };
          break;
        }
        continue;
      }
      if (delta <= RETRY_WINDOW_MS) {
        hit = { id: e.id, reason: "retry-window", date: x.date, time: x.time };
        break;
      }
      if (delta <= RETRY_WINDOW_MS + RETRY_WALL_GRACE_MS) {
        hit = { id: e.id, reason: "retry-window-extended", date: x.date, time: x.time };
        break;
      }
    }
    if (hit) {
      onDedupe?.(hit);
      return false;
    }
    archived.push(e);
    return true;
  });
  if (fresh.length === 0) return 0;
  const out = rawLines.concat(fresh);
  writeText(guard, file, out.join("\n").replace(/\n*$/, "\n"));
  return fresh.length;
}
var HEX_ID_RE = /^[0-9a-f]{6}$/;
function markDone(guard, file, key, now = Date.now(), doneFile = doneFilePathFor(file), doneHeader = doneHeaderFor(file), audit) {
  return withFileLock(file, () => {
    const { rawLines, entries } = readLedger(guard, file);
    const target = entries.find((e) => e.status === "open" && (e.id === key || e.text.includes(key)));
    if (!target) return null;
    const d = new Date(now);
    const pad = (n) => String(n).padStart(2, "0");
    const doneDate = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const doneTime = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const isTargetRow = (line) => {
      const e = parseLedgerLine(line);
      return e !== null && e.status === "open" && e.id === target.id && e.text === target.text;
    };
    const targetIndex = rawLines.findIndex(isTargetRow);
    const doneLine = renderEntry({
      ...parseLedgerLine(rawLines[targetIndex]),
      status: "done",
      date: doneDate,
      time: doneTime
    });
    let dedupeHits = [];
    const appended = appendArchiveLines(guard, doneFile, doneHeader, [doneLine], now, (info) => {
      dedupeHits.push(info);
    });
    const out = rawLines.filter((_, i) => i !== targetIndex);
    writeText(guard, file, out.join("\n").replace(/\n*$/, "\n"));
    if (appended === 0 && dedupeHits.length > 0) {
      const hit = dedupeHits[0];
      audit?.({
        event: "book_done_deduped",
        // Hand-written ids may carry personal text; only generated 6-hex ids
        // are audited (the archive file name locates the row regardless).
        ...HEX_ID_RE.test(target.id) ? { id: target.id } : {},
        archive: path.basename(doneFile),
        // The matched archive row's OWN stamp locates the swallowed line; the
        // done stamp below is this retry's fresh minute, useless for finding
        // the row it deduped against (N16② review 低4).
        rowDate: hit.date,
        rowTime: hit.time,
        doneDate,
        doneTime,
        reason: hit.reason
      });
    }
    return target;
  });
}
function recentDone(guard, doneFile, sinceMs, limit = 2, now = Date.now()) {
  let entries = [];
  try {
    entries = readLedger(guard, doneFile, LEDGER_DONE_HEADER).entries;
  } catch {
    return [];
  }
  const stamped = [];
  for (const e of entries) {
    if (e.status !== "done") continue;
    const t = ledgerDoneStampMs(e);
    if (t === null || t <= sinceMs || t > now) continue;
    stamped.push({ entry: e, t });
  }
  stamped.sort((a, b) => b.t - a.t);
  return stamped.slice(0, Math.max(0, Math.floor(limit))).map((x) => x.entry);
}
function ledgerDoneStampMs(e) {
  const [y, mo, d] = e.date.split("-").map(Number);
  const [h, mi] = e.time.split(":").map(Number);
  if (![y, mo, d, h, mi].every((n) => typeof n === "number" && Number.isFinite(n))) return null;
  const dt = new Date(y, mo - 1, d, h, mi, 0, 0);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d || dt.getHours() !== h || dt.getMinutes() !== mi) return null;
  return dt.getTime();
}
function scanPending(guard, file, now = Date.now()) {
  const { entries } = readLedger(guard, file);
  return entries.filter((e) => e.status === "open").sort((a, b) => a.date < b.date ? -1 : 1);
}
function pendingOlderThan(guard, file, days, now = Date.now()) {
  const cutoff = localDayKey(new Date(now - days * DAY_MS));
  return scanPending(guard, file, now).filter((e) => e.date <= cutoff);
}

export {
  LEDGER_HEADER,
  LEDGER_DONE_HEADER,
  CORRECTIONS_HEADER,
  CORRECTIONS_DONE_HEADER,
  ledgerFilePath,
  ledgerDoneFilePath,
  correctionsFilePath,
  correctionsDoneFilePath,
  parseLedgerLine,
  readLedger,
  seedBookFile,
  appendEntry,
  appendArchiveLines,
  markDone,
  recentDone,
  ledgerDoneStampMs,
  scanPending,
  pendingOlderThan
};
//# sourceMappingURL=chunk-NFRUFSJ3.js.map