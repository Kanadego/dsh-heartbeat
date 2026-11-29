// person-tool fallback 幂等守卫测试（v2.4.0 测试债 D2，变异 M7 / R2 补钉 M2b）。
//
// 守卫逻辑抽在 src/profile/fallback-guard.ts（createPersonFallbackGuard），
// index.ts 只保留接线：audit 落盘 + ctx.inject 注册动作 + dispose 复位
// （personFallback.reset()）。这里用假回调直测守卫行为——不引宿主。
//
// 变异判据（怎么删会让它变红）：
// ① 删掉 register() 里的 `if (registered) {…return}`（M7，守卫失效）→
//    「第一次触发注册/第二次 already」「异步窗口连续两次」「重入」「审计形状」
//    四条全红（重入场景会连环注册）；
// ② 把同步置位 `registered = true` 挪到 performRegister(...) 之后（M2b）→
//    只有「重入」一条红：守卫旗标在注册动作执行期间仍未置位，重入调用
//    会穿过守卫再注册一次。排队用例观测不到这个差别（performRegister 同步
//    返回后置位与否，第二次 register 都在两次调用之后）——钉时序靠重入；
// ③ 删掉 reset() 的复位（对应 index.ts dispose 处 personFallbackRegistered
//    = false 被删）→ 「dispose 复位后可再注册」红；
// ④ 审计载荷断言是 deepEqual 的精确形状：改名/加字段/丢 reason 都会红。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPersonFallbackGuard } from '../src/profile/fallback-guard.js';

interface Call {
  register: string[];
  audit: Record<string, unknown>[];
}

/** 直接执行的 performRegister：回调同步跑完（第一类宿主时序）。 */
function immediateGuard(): { guard: ReturnType<typeof createPersonFallbackGuard>; calls: Call } {
  const calls: Call = { register: [], audit: [] };
  const guard = createPersonFallbackGuard({
    audit: (e) => calls.audit.push(e),
    performRegister: (why) => calls.register.push(why),
  });
  return { guard, calls };
}

/** 排队型 performRegister：模拟 ctx.inject(['tools'], cb) 异步挂载——
 *  register 返回时注册动作还没执行，flush() 才跑（R3 泄漏的真实时序）。 */
function queuedGuard(): { guard: ReturnType<typeof createPersonFallbackGuard>; calls: Call; flush: () => void } {
  const calls: Call = { register: [], audit: [] };
  const queue: string[] = [];
  const guard = createPersonFallbackGuard({
    audit: (e) => calls.audit.push(e),
    performRegister: (why) => { queue.push(why); },
  });
  const flush = (): void => {
    while (queue.length > 0) calls.register.push(queue.shift()!);
  };
  return { guard, calls, flush };
}

test('第一次 fallback 触发注册动作一次，第二次不再注册、只落一条 already 审计（带 reason）', () => {
  const { guard, calls } = immediateGuard();
  guard.register('no-api');
  guard.register('register-threw');
  assert.deepEqual(calls.register, ['no-api'], '第二次 fallback 不得再次注册');
  assert.equal(calls.audit.length, 1, '第二次只落一条审计');
  assert.deepEqual(calls.audit[0], { event: 'person_tool_fallback_already', reason: 'register-threw' });
});

test('异步窗口内连续两次 fallback：只排队一次注册、第二次只落 already 审计', () => {
  const { guard, calls, flush } = queuedGuard();
  guard.register('no-api'); // 排队，尚未真正挂载
  guard.register('no-disposer'); // 必须被守卫拦下
  flush(); // inject 回调此时才执行
  assert.deepEqual(calls.register, ['no-api'], '异步挂载完成前连续两次 fallback 只能挂一份');
  assert.deepEqual(calls.audit, [{ event: 'person_tool_fallback_already', reason: 'no-disposer' }]);
});

test('重入钉住同步置位（M2b）：注册动作执行期间再调 register，不得穿过守卫', () => {
  // performRegister 内部同步重入一次 guard.register（一次性布尔防无限递归）
  // ——复刻真实风险：inject 动作体如果间接再进 fallback，置位晚一步就会
  // 连环注册。M2b（把 registered = true 挪到 performRegister 之后）只有
  // 这条能观测到：重入会穿过未置位的守卫，register 回调执行两次、already
  // 审计一条都不落。
  let reentered = false;
  let registerCount = 0;
  const audit: Record<string, unknown>[] = [];
  const guard = createPersonFallbackGuard({
    audit: (e) => audit.push(e),
    performRegister: (why) => {
      registerCount += 1;
      if (!reentered) {
        reentered = true;
        guard.register('re-entrant');
      }
    },
  });
  guard.register('no-api');
  assert.equal(registerCount, 1, '注册回调总共只执行一次');
  assert.deepEqual(audit, [{ event: 'person_tool_fallback_already', reason: 're-entrant' }]);
});

test('dispose 复位后可以再注册（对应 index.ts 生命周期复位语义）', () => {
  const { guard, calls } = immediateGuard();
  guard.register('no-api');
  guard.reset(); // dispose
  guard.register('reload-after-dispose');
  assert.deepEqual(calls.register, ['no-api', 'reload-after-dispose'], '复位后必须允许重新注册');
  assert.equal(calls.audit.length, 0, '复位后的首次注册不是重复 fallback');
});

test('审计事件名与参数保持不变：person_tool_fallback_already + reason，无多余字段', () => {
  const { guard, calls } = immediateGuard();
  guard.register('no-api');
  guard.register('no-api');
  guard.register('no-api');
  assert.equal(calls.audit.length, 2, '两次重复各落一条');
  for (const entry of calls.audit) {
    assert.deepEqual(Object.keys(entry).sort(), ['event', 'reason'], '字段集合不得漂移');
    assert.equal(entry.event, 'person_tool_fallback_already');
    assert.equal(entry.reason, 'no-api', 'reason 必须原样带回本次 fallback 的 why');
  }
});
