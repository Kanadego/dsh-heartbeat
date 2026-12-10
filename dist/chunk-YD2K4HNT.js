import {
  atomicWriteFileSync
} from "./chunk-66IUDHCY.js";

// src/core/bindings.ts
import fs from "fs";
import path from "path";
var MAX_AUTO_EXCLUDED = 50;
function bindingsFilePath(settingsDir) {
  return path.join(settingsDir, "bindings.json");
}
function loadBindings(guard, settingsDir) {
  const file = bindingsFilePath(settingsDir);
  try {
    const raw = JSON.parse(fs.readFileSync(guard.assert(file), "utf8"));
    const out = { bindings: Array.isArray(raw.bindings) ? raw.bindings : [] };
    if (Array.isArray(raw.autoExcluded)) {
      const ids = raw.autoExcluded.filter((x) => typeof x === "string");
      if (ids.length) out.autoExcluded = ids;
    }
    return out;
  } catch {
    return { bindings: [] };
  }
}
function saveBindings(guard, settingsDir, data) {
  const file = guard.assert(bindingsFilePath(settingsDir));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicWriteFileSync(file, JSON.stringify(data, null, 2));
}
function addBinding(guard, settingsDir, sessionId, opts = {}) {
  const data = loadBindings(guard, settingsDir);
  if (data.autoExcluded?.includes(sessionId)) {
    data.autoExcluded = data.autoExcluded.filter((id) => id !== sessionId);
    if (!data.autoExcluded.length) delete data.autoExcluded;
  }
  const existing = data.bindings.find((b) => b.sessionId === sessionId);
  if (existing) {
    delete existing.auto;
    existing.deliver = opts.deliver ?? existing.deliver;
    existing.observe = opts.observe ?? existing.observe;
    saveBindings(guard, settingsDir, data);
    return existing;
  }
  const binding = {
    sessionId,
    deliver: opts.deliver ?? true,
    observe: opts.observe ?? false,
    addedAt: (/* @__PURE__ */ new Date()).toISOString()
  };
  data.bindings.push(binding);
  saveBindings(guard, settingsDir, data);
  return binding;
}
function removeBinding(guard, settingsDir, sessionId, opts = {}) {
  const data = loadBindings(guard, settingsDir);
  const before = data.bindings.length;
  data.bindings = data.bindings.filter((b) => b.sessionId !== sessionId);
  const removed = data.bindings.length !== before;
  let excluded = false;
  if (opts.remember && removed && !(data.autoExcluded ?? []).includes(sessionId)) {
    const next = [...data.autoExcluded ?? [], sessionId];
    data.autoExcluded = next.slice(-MAX_AUTO_EXCLUDED);
    excluded = true;
  }
  if (!removed && !excluded) return false;
  saveBindings(guard, settingsDir, data);
  return removed;
}
function deliverTargets(data) {
  return data.bindings.filter((b) => b.deliver);
}
function observeTargets(data) {
  return data.bindings.filter((b) => b.observe);
}
function setFocusBinding(guard, settingsDir, sessionId, now = /* @__PURE__ */ new Date()) {
  const data = loadBindings(guard, settingsDir);
  const released = [];
  let changed = false;
  for (const b of [...data.bindings]) {
    if (b.sessionId === sessionId || b.auto !== true) continue;
    released.push(b.sessionId);
    changed = true;
    if (b.deliver) {
      b.observe = false;
      delete b.auto;
    } else {
      data.bindings = data.bindings.filter((x) => x !== b);
    }
  }
  const excluded = data.autoExcluded ?? [];
  const existing = data.bindings.find((b) => b.sessionId === sessionId);
  let bound = false;
  if (existing) {
    if (existing.auto === true && !existing.observe) {
      existing.observe = true;
      changed = true;
    }
    bound = existing.observe;
  } else if (!excluded.includes(sessionId)) {
    data.bindings.push({
      sessionId,
      deliver: false,
      observe: true,
      addedAt: now.toISOString(),
      auto: true
    });
    bound = true;
    changed = true;
  }
  if (changed) saveBindings(guard, settingsDir, data);
  return { sessionId, bound, released };
}
function releaseFocusBindings(guard, settingsDir) {
  const data = loadBindings(guard, settingsDir);
  const released = [];
  for (const b of [...data.bindings]) {
    if (b.auto !== true) continue;
    released.push(b.sessionId);
    if (b.deliver) {
      b.observe = false;
      delete b.auto;
    } else {
      data.bindings = data.bindings.filter((x) => x !== b);
    }
  }
  if (released.length) saveBindings(guard, settingsDir, data);
  return released;
}

export {
  MAX_AUTO_EXCLUDED,
  bindingsFilePath,
  loadBindings,
  saveBindings,
  addBinding,
  removeBinding,
  deliverTargets,
  observeTargets,
  setFocusBinding,
  releaseFocusBindings
};
//# sourceMappingURL=chunk-YD2K4HNT.js.map