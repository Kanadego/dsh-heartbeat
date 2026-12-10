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
  /** v2.5 auto-focus: sessions the user explicitly unbound. The focus hook
   *  must not re-add them on the next message (an unbind that a turn later
   *  undoes itself is not an unbind); a manual addBinding clears the entry and
   *  hands the session back to the user. Bounded, oldest dropped first. */
  autoExcluded?: string[];
}

/** How many explicit unbinds the auto-focus remembers (ring, oldest dropped). */
export const MAX_AUTO_EXCLUDED = 50;

export function bindingsFilePath(settingsDir: string): string {
  return path.join(settingsDir, 'bindings.json');
}

export function loadBindings(guard: PathGuard, settingsDir: string): BindingsFile {
  const file = bindingsFilePath(settingsDir);
  try {
    const raw = JSON.parse(fs.readFileSync(guard.assert(file), 'utf8')) as BindingsFile;
    const out: BindingsFile = { bindings: Array.isArray(raw.bindings) ? raw.bindings : [] };
    // Unknown keys are dropped on load (the file is a projection of this
    // interface), so every declared field must be carried over explicitly —
    // dropping autoExcluded here would silently resurrect an unbound session.
    if (Array.isArray(raw.autoExcluded)) {
      const ids = raw.autoExcluded.filter((x): x is string => typeof x === 'string');
      if (ids.length) out.autoExcluded = ids;
    }
    return out;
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
  // A click is a decision: it also cancels an earlier unbind, so the session
  // can be auto-followed again if the user turns the focus mechanism back on.
  if (data.autoExcluded?.includes(sessionId)) {
    data.autoExcluded = data.autoExcluded.filter((id) => id !== sessionId);
    if (!data.autoExcluded.length) delete data.autoExcluded;
  }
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

/** Remove one binding. `remember` is for USER removals (panel / CLI): it also
 *  records the session in `autoExcluded` so the focus hook cannot resurrect
 *  the row on the next message — an unbind that a turn later undoes itself is
 *  not an unbind. Automatic removals (archived / broken session gates) pass
 *  nothing and stay re-bindable. */
export function removeBinding(
  guard: PathGuard,
  settingsDir: string,
  sessionId: string,
  opts: { remember?: boolean } = {},
): boolean {
  const data = loadBindings(guard, settingsDir);
  const before = data.bindings.length;
  data.bindings = data.bindings.filter((b) => b.sessionId !== sessionId);
  const removed = data.bindings.length !== before;
  let excluded = false;
  if (opts.remember && removed && !(data.autoExcluded ?? []).includes(sessionId)) {
    const next = [...(data.autoExcluded ?? []), sessionId];
    data.autoExcluded = next.slice(-MAX_AUTO_EXCLUDED);
    excluded = true;
  }
  if (!removed && !excluded) return false;
  saveBindings(guard, settingsDir, data);
  return removed;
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
  const excluded = data.autoExcluded ?? [];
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
  } else if (!excluded.includes(sessionId)) {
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

/** Drop every auto-managed binding (v2.5). Used when the user switches
 *  `bindings.autoObserve` off: the row the mechanism added must not keep
 *  observing behind a switch the user just turned off. A row that also carries
 *  the user's own `deliver: true` is kept and only loses its observe half. */
export function releaseFocusBindings(guard: PathGuard, settingsDir: string): string[] {
  const data = loadBindings(guard, settingsDir);
  const released: string[] = [];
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
