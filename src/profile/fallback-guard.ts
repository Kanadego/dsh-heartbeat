// person-tool fallback idempotency guard (v2.4.0 R3) — extracted from
// index.ts:271-282 so tests/person-fallback.test.ts can pin the behavior
// without a host. Pure logic: guard flag + one registration action + the
// `already` audit; index.ts keeps the wiring (audit sink, ctx.inject body).
//
// Why the flag must be set SYNCHRONOUSLY: on legacy hosts attachPersonTools
// fails and reaches the fallback on EVERY engine-room create/resume/rotation.
// The registration itself is attached through ctx.inject(['tools'], …), whose
// callback may run later — if the flag were only set inside that callback,
// back-to-back fallbacks would each pass the guard and stack N global copies
// of person_write/person_read (the 2026-10-17 62-tool leak, same class).
//
// Lifecycle: dispose resets the guard (index.ts, `personFallback.reset()`),
// so a plugin reload re-registers instead of silently never doing it again.
//
// Audit contract (unchanged by the extraction): the repeat path emits exactly
// `person_tool_fallback_already` with a `reason` field — that is the only
// fallback-ladder event emitted here; first-registration events
// (person_tool_registered / person_tool_when_unsupported /
// person_tool_register_failed) stay inside index.ts's performRegister body.

export interface PersonFallbackGuard {
  /** One fallback entry: first call → set the flag synchronously and run the
   *  registration action once; repeat call → only the `already` audit. */
  register(why: string): void;
  /** dispose 复位：重载后可以重新注册。 */
  reset(): void;
}

export function createPersonFallbackGuard(deps: {
  /** 审计落盘（index.ts 提供心跳日志写入实现）。 */
  audit(entry: Record<string, unknown>): void;
  /** 一次注册动作（index.ts 的 ctx.inject(['tools'], …)），守卫置位后才执行。 */
  performRegister(why: string): void;
}): PersonFallbackGuard {
  let registered = false;
  return {
    register(why: string): void {
      if (registered) {
        try {
          deps.audit({ event: 'person_tool_fallback_already', reason: why });
        } catch {
          /* audit must never break startup */
        }
        return;
      }
      // Sync set BEFORE the action — see the header note (R3).
      registered = true;
      deps.performRegister(why);
    },
    reset(): void {
      registered = false;
    },
  };
}
