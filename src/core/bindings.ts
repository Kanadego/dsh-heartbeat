// Session bindings (design doc D13): binding = ①被心跳观察对话事件（inbox
// 来源）＋ ②主动消息投递目标。Canonical storage: data/settings/bindings.json
// (user layer - survives uninstall/reinstall, D15). Edited via CLI or hand.

import fs from 'node:fs';
import path from 'node:path';
import type { PathGuard } from './path-guard.js';
import { atomicWriteFileSync } from './atomic-fs.js';

export interface SessionBinding {
  sessionId: string;
  /** Deliver heartbeat expressions into this session's inbox (live only). */
  deliver: boolean;
  /** Observe this session's new user messages into the profile inbox. */
  observe: boolean;
  addedAt: string;
  /** v2.5 auto-focus: created by the "follow the session I am talking in"
   *  mechanism, not by a user click. Only one such binding exists at a time;
   *  it is released when the focus moves. A manual edit clears the flag. */
  auto?: boolean;
}

export interface BindingsFile {
  bindings: SessionBinding[];
}

export function bindingsFilePath(settingsDir: string): string {
  return path.join(settingsDir, 'bindings.json');
}

export function loadBindings(guard: PathGuard, settingsDir: string): BindingsFile {
  const file = bindingsFilePath(settingsDir);
  try {
    const raw = JSON.parse(fs.readFileSync(guard.assert(file), 'utf8')) as BindingsFile;
    return { bindings: Array.isArray(raw.bindings) ? raw.bindings : [] };
  } catch {
    return { bindings: [] };
  }
}

export function saveBindings(guard: PathGuard, settingsDir: string, data: BindingsFile): void {
  const file = guard.assert(bindingsFilePath(settingsDir));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicWriteFileSync(file, JSON.stringify(data, null, 2));
}

export function addBinding(
  guard: PathGuard,
  settingsDir: string,
  sessionId: string,
  opts: { deliver?: boolean; observe?: boolean } = {},
): SessionBinding {
  const data = loadBindings(guard, settingsDir);
  const existing = data.bindings.find((b) => b.sessionId === sessionId);
  if (existing) {
    // A manual edit takes ownership: the auto-focus must not release it later.
    delete existing.auto;
    existing.deliver = opts.deliver ?? existing.deliver;
    existing.observe = opts.observe ?? existing.observe;
    saveBindings(guard, settingsDir, data);
    return existing;
  }
  const binding: SessionBinding = {
    sessionId,
    deliver: opts.deliver ?? true,
    observe: opts.observe ?? false,
    addedAt: new Date().toISOString(),
  };
  data.bindings.push(binding);
  saveBindings(guard, settingsDir, data);
  return binding;
}

export function removeBinding(guard: PathGuard, settingsDir: string, sessionId: string): boolean {
  const data = loadBindings(guard, settingsDir);
  const before = data.bindings.length;
  data.bindings = data.bindings.filter((b) => b.sessionId !== sessionId);
  if (data.bindings.length === before) return false;
  saveBindings(guard, settingsDir, data);
  return true;
}

export function deliverTargets(data: BindingsFile): SessionBinding[] {
  return data.bindings.filter((b) => b.deliver);
}

export function observeTargets(data: BindingsFile): SessionBinding[] {
  return data.bindings.filter((b) => b.observe);
}

// ── v2.5 auto-focus: the observed session follows the one being talked in ──
//
// The complaint this answers: every new session needed a manual click before
// the profile could see it. Auto-focus keeps exactly ONE auto binding on the
// session the user is currently writing in and releases the previous one, so
// the binding table mirrors the user's focus instead of accumulating.
//
// Manual bindings are sacred: `auto` is only set by this module, and any
// user-side write (RPC/CLI addBinding) clears it, so a click always takes
// ownership of that session. A released auto entry that still carries
// `deliver: true` is kept (delivery is a separate decision the user turned on)
// and only loses its observe half.

export interface FocusBindingResult {
  sessionId: string;
  /** true when this session now observes user messages. */
  bound: boolean;
  /** Sessions whose auto binding this move released (audit/debug aid). */
  released: string[];
}

export function setFocusBinding(
  guard: PathGuard,
  settingsDir: string,
  sessionId: string,
  now: Date = new Date(),
): FocusBindingResult {
  const data = loadBindings(guard, settingsDir);
  const released: string[] = [];
  let changed = false;
  for (const b of [...data.bindings]) {
    if (b.sessionId === sessionId || b.auto !== true) continue;
    released.push(b.sessionId);
    changed = true;
    if (b.deliver) {
      // Keep the user's delivery choice; drop only the auto half.
      b.observe = false;
      delete b.auto;
    } else {
      data.bindings = data.bindings.filter((x) => x !== b);
    }
  }
  const existing = data.bindings.find((b) => b.sessionId === sessionId);
  let bound = false;
  if (existing) {
    // A manual binding is an explicit configuration; leave it alone unless it
    // is a stale auto entry that lost its observe flag.
    if (existing.auto === true && !existing.observe) {
      existing.observe = true;
      changed = true;
    }
    bound = existing.observe;
  } else {
    data.bindings.push({
      sessionId,
      deliver: false,
      observe: true,
      addedAt: now.toISOString(),
      auto: true,
    });
    bound = true;
    changed = true;
  }
  if (changed) saveBindings(guard, settingsDir, data);
  return { sessionId, bound, released };
}
