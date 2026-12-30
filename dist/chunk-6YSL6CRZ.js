import {
  atomicWriteFileSync
} from "./chunk-66IUDHCY.js";

// src/core/audit-log.ts
import fs from "fs";
import path from "path";
function appendAuditLine(file, event) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const line = JSON.stringify({ ts: event.ts ?? (/* @__PURE__ */ new Date()).toISOString(), ...event });
    fs.appendFileSync(file, line + "\n", "utf8");
    return true;
  } catch (e) {
    process.stderr.write(`[heartbeat] audit append failed: ${file}: ${String(e)}
`);
    return false;
  }
}
function readAuditLines(file) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  const raw = fs.readFileSync(file, "utf8");
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      out.push({ ts: "", corrupt: true, raw: trimmed.slice(0, 200) });
    }
  }
  return out;
}
function pruneAuditFile(file, maxAgeMs, now = Date.now()) {
  if (!fs.existsSync(file)) return 0;
  const lines = readAuditLines(file);
  const kept = lines.filter((e) => {
    const ev = e;
    const ts = Date.parse(ev.ts ?? "");
    if (!Number.isFinite(ts)) return true;
    return now - ts <= maxAgeMs;
  });
  const removed = lines.length - kept.length;
  if (removed === 0) return 0;
  const body = kept.map((e) => JSON.stringify(e)).join("\n");
  atomicWriteFileSync(file, body ? body + "\n" : "");
  return removed;
}

export {
  appendAuditLine,
  readAuditLines,
  pruneAuditFile
};
//# sourceMappingURL=chunk-6YSL6CRZ.js.map