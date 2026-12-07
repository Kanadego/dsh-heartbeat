# 批次 2B：beat 全时序 · 五契约现状 · 唯一 owner · 候选依赖图

> 基线：`feat/v25-b2b-contract` @ `bd79069`（v2.5 批次 2 工作树）。`src/core/orchestrator.ts` 共 3115 行。
> 方法：逐文件 `cat -n` / `sed -n` 通读，所有行号在本工作树 HEAD 上实测；符号名一律写原名，便于 reviewer 直接 grep。
> 标注约定：每节标题下注【沿用 batch0】【本批新增】【本批更正】。本文件只描述现状与缺口，不提重构方案。
> 已知基线：`docs/DESIGN-NEXT.md` 在主仓未跟踪，本工作树无此文件，故按主仓路径只读引用。

---

## A. beat() 全时序（12 项）

【本批新增】batch0 只给了阶段顺序与旧行号；本节补「触发条件 → 副作用 → 取消/异常落点」，行号全部重核。

### A0 总览表

| # | 时点（orchestrator.ts） | 条件 | 本条永久副作用 | 可取消 | 审计/状态 |
|---|---|---|---|---|---|
| 1 | 2809-2820 focus 短路 | `resolveFocusUntil` 非 0 | 无（不占序号、不计额度、不碰模型） | 不适用（纯同步） | `silent reason=focus-mode until=…` + `writeBeatStatus(focusUntil)` |
| 2 | 2821-2822 单飞 | `beating` 已为 true | 无 | 不适用 | 无（静默丢弃本次 tick） |
| 3 | 2827-2845 看门狗 | 每拍必装 | 45 分钟后 abort 本拍 ctl | 由看门狗触发 | `beat_watchdog` |
| 4 | 2848-2855 开场 | 每拍必跑 | 占心事匣序号（startup 除外） | 否（同步写） | `beat_start` / `notepad_dropped` / `notepad_write_failed` |
| 5 | 2864-2870 + 2941-2950 agent | `ensureAgent` 结果 | 无 agent 时仍跑 maintenance/collect | 是 | `beat_agentless`、`agent_deferred` |
| 6 | 2875-2902 旋转 | 三种来源任一非 null | 本轮不表达 | 仅在 rotateHome 内部 | `home_rotate_failed` / `silent reason=home rotated…` |
| 7 | 2906-2923 省流 | `tokenSaverActive` 为 true | 挂起整拍，定时唤醒 | 探针带 signal | `silent reason=token-saver` / `token_saver_resumed` |
| 8 | 2925-2939 阶段链 | agent 存在且未省流 | maintenance/collect/wander/refill 落盘 | 是（withTimeout + ctl） | `phase_done` 各一次 |
| 9 | 2951 状态落盘 | 正常路径 | `lastBeat`/状态卡 | 否 | `status_written` / `status_write_failed` |
| 10 | 2952-2985 catch | 任意 throw | 取消=不记错误；真错才记 error | 归口处 | `beat_aborted` / `beat_error` |
| 11 | 2986-2995 finally | 恒执行 | 只有 owner token 才释放共享标志 | — | 无 |
| 12 | 各跳取消/重试 | withTimeout / BeatAbortedError | 见 A12 | — | 见 A12 |

### A1 focus 短路（2809-2820）

- 入口先取模块态与文件态的 OR：`focusPendingAt(focusNow)`（146-148）与 `resolveFocusUntil(guard, paths, pending, focusNow)`（`src/core/focus-store.ts:83-86`，实现为 `Math.max(memory > now ? memory : 0, file)`），任一来源都生效。
- 位置在 `if (beating) return` 之前、`beginBeat` 之前、`ensureAgent` 之前：不占单飞标志、不占心事匣节拍序号（`beginBeat` 在 2855 才跑）、不计每日额度（`confirmSend` 在 2355 才跑）、不 contact 模型。
- 只做两件事：`appendAuditLine({event:'silent', reason:'focus-mode', until})`（2814-2816，event 行 2815）与 `writeBeatStatus({beatStart, wandered:false, focusUntil})`（2817），整段包在 try/catch 里，审计/状态失败不打断暂停（2818）。
- 与「节拍序号」相关的既有测试：`tests/focus-mode.test.ts:129`『beat during the pause: one silent line, focus status, no agent, no beat ordinal』；文件态单独生效：同文件 162。

### A2 single-flight（2821-2822）

- `if (beating) return;` 之后立刻 `beating = true`。重入的 tick 不留任何审计、不写状态，命令式地丢弃。
- 释放点只有两处：watchdog 回调 2839（`beating = false`）与 finally 2991（且必须 `token === beatToken`）。

### A3 看门狗（2827-2845）

- 每拍新建 `ctl = new AbortController()`（2827）、`token = ++beatToken`（2828）、`beatAbort = ctl`（2829）。
- `clearBeatWatchdog()`（2832）先清旧计时器，再 `setTimeout(..., BEAT_WATCHDOG_MS)`（2833-2845）。`BEAT_WATCHDOG_MS = 45 * 60_000`（318）。
- 回调首行是归属判断 `if (!beating || token !== beatToken) return`（2834）：旧拍的计时器不能打新拍。
- 命中时：`ctl.abort('watchdog: still running after 45 min')`（2838）→ `beating = false`（2839）→ `beatCancel = undefined`（2840）→ `beat_watchdog` 审计（2841-2844）。
- 关键事实：看门狗不改 `beatToken`。所以被判超时那拍的 finally 里 `token === beatToken` 仍成立（2989），会再执行一次 `clearBeatWatchdog()`、`beating = false`、`beatCancel = undefined`；这些操作幂等，但意味着"看门狗已放行"与"旧拍 finally 释放"会重复发生。若在此期间新拍已启动（`++beatToken`），旧 finally 的 token 判断不成立，不会碰新拍的 `beating/beatCancel/beatAbort`。

### A4 beat_start 与 beginBeat（2848-2861）

- `appendAuditLine({event:'beat_start', trigger})`（2848）是每拍第一条审计；`beatStart` 用进入拍时捕获的 `now`（2824）。
- `beginBeat(guard, notepadFilePath(dataDir), trigger === 'startup')`（2855；`src/notepad/store.ts:138-155`）：非 startup 才 `counters.beats += 1`，并放掉 `shownAtBeat > touchedAtBeat` 的旧心事（148-151）；`startup` 不占序号、不放心事（145）。
- 返回的 `opened.dropped` 记 `notepad_dropped`（2856-2858）；读/写失败吞掉并记 `notepad_write_failed where=begin_beat`（2859-2862）。**序号一旦消耗即不可回滚**，即便本拍随后 abort/失败。

### A5 ensureAgent 与 agentless（2864-2870、2906、2941-2950）

- `const agent = await ensureAgent(deps)`（2864）之后才挂 `beatCancel`（2866-2870，调用 `agent.cancel({kind:'disposed'})`）。
- agent 存在：`deferredRetries = 0`（2906）——"成功拿到 agent 就重置退避阶梯"。
- agent 为 null（`ensureAgent` 返回 null 的路径：deferred 989/990、acquire 失败 1025/1026）：走 2941-2950 的 agentless 分支——仍跑 `maintenancePhase`（2946）与 `collectPhase`（2947），记 `beat_agentless`（2948），再 `scheduleDeferredRetry(deps)`（2949）；**不跑** weekly/wander/refill/expression。
- 重试阶梯：`scheduleDeferredRetry`（2683-2691）`delay = Math.min(60_000 * 2 ** deferredRetries, 30 * 60_000)`（2685），`deferredRetries += 1`，定时器到点重入 `beat(deps,'retry')`（2689）。

### A6 home rotation（2875-2902）

三种来源，优先级如下（后两种都要求 `homeRotatePending === null`）：

1. 反应式旗标：`markHomeRotateIfOverflow`（365-369）在 `agentTurn` 溢出分支（1186）与 beat 的错误分支（2980）调用，写入 `homeRotatePending` 文本。
2. 尺寸阈值（2875-2877）：`shouldRotateHome({eventCount: sessionEventCount(agent.session)})`（269-271 用 `HOME_ROTATE_EVENT_COUNT = 3000`，261）为真时写 `homeRotatePending = "size threshold (N events ≥ 3000)"`（2876）。
3. 已归档 home（2884-2889）：`isArchivedSession(loadArchivedSessionIds(), homeId)` 为真时写 `homeRotatePending = "home session archived (<id>)"`（2887）。

有旗标则 `rotateHome(deps, homeRotatePending)`（2892；定义 800-828：`home_rotate_start` 804 → `ctx.agents.create` 807-816 → `writeBeatState` 819 → `agentPromise = null` 820 → `home_rotate_done` 821 → 旧 home 归档 825-827）。成功后清旗标（2893）；失败只记 `home_rotate_failed` 并**保留旗标**等下拍重试（2895-2898，注释写明"fat home 只会再溢出"）。

无论成败，随后 `writeBeatStatus({beatStart, wandered:false})`（2899）、`silent reason='home rotated, next beat starts fresh'`（2900）、`return`（2901）：本拍不跑任何 phase、不表达。注意此时 `beat_start` 与 `beginBeat` 已执行（2848/2855），所以"旋转拍不表达"成立，但"不占序号"不成立。

### A7 token-saver 短路（2908-2923）

- 判定 `tokenSaverActive(deps, ctl.signal)`（2908；定义 2758-2764）：`flags.tokenSaver()` 关 → false；`userActiveInBoundSessions`（2772-2794）有未消费的用户消息 → false（presence 优先）；`probeWorkstationLocked` → true；`probeIdleSeconds >= TOKEN_SAVER_IDLE_SECONDS`（2696 = 1800s）→ true；探针失败 `idle < 0` fail-open。
- 命中：`silent reason='token-saver'`（2911）、`noteBeat('silent', {reason:'token-saver（你不在，心跳挂起）'})`（2912）、`pausedAway = true`（2913，让 `writeBeatStatus` 写 away 而不是普通 scene）、`scheduleTokenSaverWake(deps)`（2914；定义 2723-2746，最多每 3 分钟复探一次，恢复即 `beat('wake')`）。
- 位置：在 `ensureAgent`（2864）与 `beginBeat`（2855）**之后**、`maintenancePhase`（2925）**之前**。所以"不 contact 模型、不做 consolidation/collect/expression"成立；"不占节拍序号、不拿 agent"不成立。
- 恢复分支 2916-2923：`pausedSince` 非 0 时记 `token_saver_resumed via=interval heldMin=…`（2917-2919），随后 `clearTokenSaverWake()`、`pausedSince = 0`、`heldChecks = 0`。

### A8 阶段链与超时（2925-2939）

| 阶段 | 行号 | 超时包装 | 超时常量 | phase_done |
|---|---|---|---|---|
| maintenance | 2925 | `withTimeout` | `MAINTENANCE_TIMEOUT_MS` = 10min（357） | 2926（无条件下一条） |
| weekly | 2927 | 无外层包装 | 内部 `agentTurn` 用 `IDLE_WAIT_TIMEOUT_MS` | 无 |
| collect | 2928 | `withTimeout` | `COLLECT_TIMEOUT_MS` = 5min（358） | 2929 |
| wander | 2930 | `withTimeout` | `WANDER_TIMEOUT_MS` = 15min（359） | 2931 |
| refill_wander | 2934 | `withTimeout` | `WANDER_TIMEOUT_MS`（同一个） | 仅当 `refilled` 为真才记（2935-2937） |
| expression | 2939 | 无外层包装 | 决策轮 `IDLE_WAIT_TIMEOUT_MS`（274 = 240s）；投递轮 `TURN_TIMEOUT_MS`（273 = 180s） | 无 |

`withTimeout`（1346-1375）：已 abort 立即抛（1349-1352）；否则起定时器，到点 `cancelBeat.abort(`${label}: whenIdle timeout after …`)`（1356-1360）并抛 `BeatAbortedError(stage, why)`；最后 `Promise.race`（1370）。

### A9 writeBeatStatus（2641-2675）

- 只在三处调用：focus 短路 2817、旋转 2899、正常收尾 2951。
- 状态来源：`readPulse(guard, paths)`（2644）、本拍是否说过话 `spokeThisBeat`（2646，由 `noteBeat('spoke', …)` 2390 置位）、`focusActive`（2652，来自 `getFocusUntil`）、`deriveScene`（2653，away 由 `pausedAway` 传入）。
- 写卡成功记 `status_written`（2671），失败吞掉记 `status_write_failed`（2673）。

### A10 catch 归口（2952-2985）

- 取消判定：`const cancelled = e instanceof BeatAbortedError || ctl.signal.aborted;`（2960）——**信号而非错误类**决定是否算取消（注释 N18 说明：视觉轮在 abort 中抛普通 Error，若按错误类记 `beat_error` 会误跑 `markHomeRotateIfOverflow`）。
- 取消分支（2961-2978）：`stage = e instanceof BeatAbortedError ? e.stage : 'unknown'`；`why = e instanceof BeatAbortedError ? e.why : abortText(ctl.signal)`；`beat_aborted` 审计（2967-2975）中，`BeatAbortedError` 不带 `error` 字段，普通 Error 额外带 `error: String(e).slice(0,120)`；然后 `logger.info`（2977）。**不写状态卡、不改 lastBeat、不旋转**。
- 真错分支（2979-2984）：`logger.error`（2979）→ `markHomeRotateIfOverflow(e)`（2980）→ `beat_error`（2982）→ `noteBeat('error', {reason})`（2983）。

### A11 finally（2986-2995）

- `if (token === beatToken)`（2989）才执行：`clearBeatWatchdog()`（2990）、`beating = false`（2991）、`beatCancel = undefined`（2992）、`if (beatAbort === ctl) beatAbort = null`（2993）。
- 与 A3 呼应：watchdog 已把 `beating` 放行后，旧拍 finally 会重复释放一次；这是"owner token"设计的直接后果，新拍不会被误清（token 不等）。

### A12 各跳的取消/异常/重试 + 既知窗口

- 四类阶段被 `withTimeout` 包裹（maintenance/collect/wander/refill，见 A8），因此它们的 hang 会转成 `BeatAbortedError(stage=…)`；weekly/expression 阶段自身不设外层超时，靠内部 turn 超时。
- 各阶段内部的取消检查点：`collectPhase` 的 1475/1485/1488；`expressionPhases` 的 2416；`deliverPackage` 的 2077、2210；`observeBoundSessions` 的 1672 与 catch 里的 `if (bc.signal.aborted) throw e`（1742）。
- 重试只有两处：agent 获取失败的 `scheduleDeferredRetry`（2949 → 2689），以及省流恢复的 `beat('wake')`（2741）。
- **既知窗口（描述现状，不是缺陷报告）**：`deliverPackage` 在 2210 `throwIfAborted` 之后、2355 `confirmSend` 之前不再检查 abort；返回 `expressionPhases` 后到 2951 `writeBeatStatus` 之间也没有 abort 检查。因此若看门狗在"句子已落会话、账未记完"之间触发，本拍仍会把状态写下去（`writeBeatStatus` 自身不检查 signal）。`confirmSend` 的注释（2344-2354 H-67/HB-13）明确说明这一段必须无条件记账——窗口是设计选择，不是遗漏。

---

## B. 五条契约现状（实现落点 / 既有测试 / 缺口）

【本批新增】batch0 未列契约与测试的对应关系；本节逐条给用例名，reviewer 可直接 `grep -n`。

| # | 契约 | 实现落点 | 既有测试 | 判定 / 缺口 |
|---|---|---|---|---|
| B1 | focus / token-saver 短路 | focus：2809-2820；token-saver：2908-2914 | focus：`tests/focus-mode.test.ts:129`『beat during the pause: one silent line, focus status, no agent, no beat ordinal』、`:162`『a file-only pause silences the beat without pauseFocus()』、`:179`（max wins）；token-saver：**无直接用例**（`grep -rn tokenSaver tests` 只有 stub：`conclude-silent.test.ts:265`、`decision-markup.test.ts:141`、`orchestrator-cancel.test.ts:230`、`session-gate-beat.test.ts:230/363/1309`、`ui-config.test.ts:68/69`） | focus 覆盖；token-saver **缺失**。缺口：无断言"flags.tokenSaver=true 且不活跃时只写 silent/away、不跑 maintenance/collect/expression、并 scheduleTokenSaverWake"；亦无"bound session 新消息视为 presence、不省流"的直连用例（`tests/orchestrator.test.ts:346` 只测 `userActiveInBoundSessions` 本身） |
| B2 | 旋转拍不表达 | 2875-2902，`return` 在 2901，早于 2925 的阶段链 | `tests/home-rotation.test.ts` 仅 17 行，只测 `isContextOverflowError`；`tests/session-gate-beat.test.ts` 无旋转用例 | **缺失**。缺口：无断言"flag 非 null 时 rotateHome 被调、expressionPhases 未被调、audit 有 `silent reason='home rotated, next beat starts fresh'`"；也无"rotate 失败保留 flag + `home_rotate_failed`、下拍重试" |
| B3 | 成功投递后才 confirmSend | `confirmSend` 唯一调用点 2355，位于 `reconcileReply`（2286）与 silent 早退（2303-2345）之后 | `tests/gate.test.ts:137`『confirmSend books the sentence even when the gate had moved on (H-67/HB-13)』（测的是 confirmSend 本身无条件记账）；`:125`『confirmSend persists and gateStatus reflects it』 | **部分**。缺口：无"silent 分支不调用 confirmSend、sent.json 的 daily 计数不变"的直连断言；只能从 sent.json 文件间接证明 |
| B4 | 失败投递不消耗额度 | 2214-2219 `canSendLive` 不 ok → `spoke_failed` + return；2228-2249 轮失败 → `spoke_deferred/spoke_late`；silent 2303-2345 → return，均未到 2355 | 无直接用例（`gate.test.ts` 只覆盖 confirmSend 语义；`session-gate-beat.test.ts` 覆盖 abort 归类） | **缺失**。缺口：无"canSendLive 拒绝后 confirmSend 未调用、daily/cooldown 未推进"的用例；注意 silent 分支仍调用 `recordDeliveryFromAccount`（2331，偏好记账），那是另一本账，不是发送额度 |
| B5 | 观察游标只推进已处理内容 | 游标：1733-1737（`if (seq > cursor)` 才落盘 1734）；每条事件先 `seq += 1`（1705）；`added >= perBeat` 才 break（1703） | `tests/orchestrator.test.ts:259/267`（`loadCursors`）、`:318/333`（`spokeTextSince`）；`tests/session-gate-beat.test.ts:1069`（observe abort） | **部分 + 源码缺口**。游标会跨过非 user 事件（合理，"已处理"=已检查）；但 `inboxAppend` 返回 null（`inbox_locked`，1723-1728 记审计）时，1729 仍 `added += 1`，游标照常前进（1733-1737）→ 被锁丢弃的观察**不会重试**，与"只推进已处理内容"冲突。无测试覆盖 `inbox_locked` 分支 |

---

## C. 唯一 owner 表

【本批更正】batch0 称 orchestrator 有 18 项模块级可变状态；实测 **17 项**（下表），`heldChecks` 与 `pausedSince` 是省流专用，不应并入通用生命周期状态计数。

### C1 模块级可变状态（17 项）

| # | 状态 | 行号 | 写入点 | 读取点 | 建议 owner |
|---|---|---|---|---|---|
| 1 | `reschedule` | 95 | `startOrchestrator` 的 `reschedule = scheduleRecurring()`（3057-3060）；disposer 置 null（3090） | disposer（3066-3113） | beat lifecycle/scheduling |
| 2 | `focusUntil` | 113 | `pauseFocus`（122-126）/ `resumeFocus`（129-131）；disposer 归零（3102） | `getFocusUntil`（116） | beat lifecycle（专注态） |
| 3 | `agentPromise` | 284 | `ensureAgent`（989/1000-1007/1013/1025）；`resetHomeAgent`（434-441）；disposer（3091） | `ensureAgent`（925-933） | engine-room/agent runtime |
| 4 | `beating` | 285 | beat（2822/2839/2991）；disposer（3094） | beat（2821） | beat lifecycle |
| 5 | `beatCancel` | 291 | beat（2866/2840/2992）；disposer（3095） | 本模块 | beat lifecycle |
| 6 | `beatWatchdog` | 292 | `clearBeatWatchdog`（320-325）、beat（2833）、finally（2990）、disposer（3073） | 同上 | beat lifecycle |
| 7 | `beatAbort` | 300 | beat（2829/2993）；disposer（3093） | disposer 的 `abort(DISPOSE_ABORT_TEXT)`（3083） | beat lifecycle |
| 8 | `beatToken` | 307 | beat（2828）、disposer（3092） | watchdog（2834）、finally（2989） | beat lifecycle |
| 9 | `homeRotatePending` | 362 | `markHomeRotateIfOverflow`（365-369）、beat（2876/2887/2893）、disposer（3096） | beat（2875/2890） | engine-room/agent runtime |
| 10 | `lastBeat` | 379 | `noteBeat`（385-387）；disposer（3097） | `getLastBeat`（381-383）、`writeBeatStatus` | statusbar 投影（可外移） |
| 11 | `personToolDisposer` | 582（赋值 656） | `attachPersonTools`（656）/ `detachEngineRoomPersonTools`（586-594 消费并置空） | 同上 | engine-room/agent runtime |
| 12 | `droppedStreak` | 2626 | `noteDroppedStreak`（2632-2636）、expressionPhases 归零（2614）、disposer（3098） | 同上 | delivery/expression |
| 13 | `deferredRetries` | 2680 | `scheduleDeferredRetry`（2683-2691）、beat 归零（2906）、disposer（3099） | 同上 | beat lifecycle/scheduling |
| 14 | `retryTimer` | 2681 | `scheduleDeferredRetry`（2683-2691）、disposer（3107-3110） | 同上 | beat lifecycle/scheduling |
| 15 | `wakeTimer` | 2711 | `clearTokenSaverWake`（2715-2720）、`scheduleTokenSaverWake`（2723-2746）、disposer（3104） | 同上 | beat lifecycle/scheduling |
| 16 | `pausedSince` | 2712 | `scheduleTokenSaverWake`（2724）、beat（2917/2921）、disposer（3105） | beat（2916-2923） | beat lifecycle/scheduling |
| 17 | `heldChecks` | 2713 | `scheduleTokenSaverWake`（2731）、beat（2922）、disposer（3106） | beat | beat lifecycle/scheduling |

### C2 文件 I/O 的唯一入口

| 层 | 文件 | 管什么 | 不管什么 |
|---|---|---|---|
| 路径派生 | `src/core/paths.ts` | `WorkspacePaths`（17-33）、`initWorkspace`（88-134，explicit/env > `$DSH_HOME/heartbeat-data` > legacy 迁移）、`defaultDataDir`（61）、`dshHomeDir`（76） | 不做路径合法性判定 |
| 路径守卫 | `src/core/path-guard.ts` | `canonicalize`（24-49）、`isInsideWorkspace`（56-65）、`createPathGuard().assert`（76-91） | 不做原子写 |
| 原子写 | `src/core/atomic-fs.ts` | `atomicWriteFileSync`（16-36，fsync+rename）、`atomicWriteJsonSync`（38）、`atomicCreateFileSync`（72-98，link/EEXIST）、`shredFileSync`（101）、`burnFileSync`（116） | 不加密（加密在 vault.ts） |
| 跨进程锁 | `src/core/file-lock.ts` | `STALE_MS`=15s（25）、`WAIT_MS`=3s（26）、`tryAcquire`（73）、`withFileLock`（118-127）、`tryWithFileLock`（134-143） | 不做业务重试 |
| 审计 | `src/core/audit-log.ts` | `appendAuditLine`（24-34）、`readAuditLines`（36）、`pruneAuditFile`（57-71） | 不做事件 schema 校验 |

**绕过/直连 `node:fs` 的模块（`grep -rln "from 'node:fs'" src`，39 个文件）**：`browse/browse.ts`、`browse/interests-edit.ts`、`cli/bili-login.ts`、`cli/index.ts`、`config/load.ts`、`config/ui-config.ts`、`core/archived-sessions.ts`、`core/atomic-fs.ts`、`core/audit-log.ts`、`core/bindings.ts`、`core/data-relocate.ts`、`core/file-lock.ts`、`core/focus-store.ts`、`core/fs-walk.ts`、`core/orchestrator.ts`、`core/path-guard.ts`、`core/paths.ts`、`core/preset-install.ts`、`core/session-gate.ts`、`env/envpulse.ts`、`gate/busy-rules.ts`、`gate/gate.ts`、`ledger/archive.ts`、`profile/inbox.ts`、`profile/schema.ts`、`profile/snapshot.ts`、`profile/store.ts`、`rhythm/rhythm.ts`、`rpc.ts`、`screen/screenpulse.ts`、`screen/vision.ts`、`sources/bilibili.ts`、`statusbar/store.ts`、`statusbar/time-inject.ts`、`vault/burn-list.ts`、`vault/migrate.ts`、`vault/vault.ts`、`weekly/collect.ts`、`weekly/report.ts`。

需要单独点名的直连（不是"忘了走原子写"，而是读/删语义）：

- `orchestrator.ts:422` `fs.rmSync(guard.assert(gateFilePath(paths)), {force:true})`（`resetHomeAgent` 删 gate.json）。
- `orchestrator.ts:1272` `fs.readFileSync(shotPath)`（native 视觉读图字节）。
- `orchestrator.ts:1513` `fs.readFileSync(file)`（`loadCursors` 读 cursors.json）。
- `archived-sessions.ts:37` `fs.readFileSync`（读 `<dshHome>/storages/workspace.json`，fail-open）。
- `bindings.ts:30/40` 读直接用 `fs.readFileSync`、写走 `atomicWriteFileSync`（37-41）。

### C3 审计的唯一入口

- 唯一追加入口是 `appendAuditLine(file, obj)`（`src/core/audit-log.ts:24-34`）：内部 `fs.appendFileSync`（28），失败时写 stderr 并返回 false（31），调用方无需 try。
- 使用者（15 个文件）：`src/index.ts`、`src/rpc.ts`、`src/weekly/report.ts`、`src/vault/burn-list.ts`、`src/statusbar/time-inject.ts`、`src/statusbar/track.ts`、`src/profile/commit.ts`、`src/profile/consolidate.ts`、`src/profile/person-tool.ts`、`src/profile/snapshot.ts`、`src/env/envpulse.ts`、`src/core/session-gate.ts`、`src/core/orchestrator.ts`、`src/cli/index.ts`、`src/core/audit-log.ts` 自身。
- `session_gate` 的 `session_skipped`（`session-gate.ts:294-298`）也走 `appendAuditLine`，并包在 try 里（"audit must never break a beat"）。
- 未发现裸 `fs.appendFile`/`appendFileSync` 绕过（`grep -rn "appendFile" src` 只命中 `audit-log.ts:28`）。

### C4 agent 生命周期 owner

| 职责 | 符号（行号） | 谁调用 | 关键副作用 |
|---|---|---|---|
| 家会话建立 | `makeHomeSetup`（708-791） | `ensureAgent` 首次/重建时 | preset 注册 733、`presets.mount` 745、`waitForVisibleTool` 766、`pinEngineRoomTools` 777、`attachPersonTools` 784、tool_policy 789 |
| 获取/复用/自愈 | `ensureAgent`（924-1030） | beat 2864 | live 复用 951-957（`agent_reuse_live`、`rePinReusedAgent`）；resume 959-963；失败分支 964-1009（deferred 985-991）；首次 1011-1018；`agent_acquire_failed` 1023 |
| 转轮 | `agentTurn`（1111-1188） | weekly 1779、wander 1982、decision 2529、投递 2227 | `withTimeout(whenIdle)` 1122-1136、`turn_concluded` 1169、`turn_extraction_empty` 1180、溢出标旗 1186 |
| 视觉转轮 | `nativeVisionTurn`（1217-1330） | expressionPhases 2452（经 `describeScreenVision` 回调） | 图片字节读取 1272 |
| 轮转 | `rotateHome`（800-828） | beat 2892 | 新 home + `writeBeatState` 819 + `agentPromise=null` 820 + 归档旧 home 825-827 |
| 归档 best-effort | `archiveSessionBestEffort`（842-868） | 轮转链 | `workspaceRegistry.archiveSession` 860，异常吞 |
| 重钉工具 | `rePinReusedAgent`（903-922） | `ensureAgent` 957 | 复用 agent 的工具策略重新生效 |
| 目标会话 acquire/release | `acquireTargetAgent`（1890-1933） | `deliverPackage` 2119-2150 | live 1894 / resume 1900-1905 / preset 1913 / `release` 1916-1925 |
| `agentPromise` 创建与失效 | 284 | 创建：1000-1007（create）、1011-1018；失效：989、1025、820、`resetHomeAgent` 434-441、disposer 3091 | 缓存单实例 |
| 状态复位 | `resetHomeSession`（419-427）、`resetHomeAgent`（434-441） | RPC/测试 | 删 gate.json 422、清 agentPromise |

### C5 session 生命周期 owner

| 层 | 文件 | 边界 |
|---|---|---|
| 绑定存储 | `src/core/bindings.ts`（83 行） | `data/settings/bindings.json` 的唯一读写：`loadBindings` 27-35、`saveBindings` 37-41、`addBinding` 43-66（默认 deliver=true/observe=false）、`removeBinding` 68-75、`deliverTargets` 77-79、`observeTargets` 81-83。**不判断会话健康** |
| 健康/归档门 | `src/core/session-gate.ts`（351 行） | 60s verdict 缓存（110、138-151）、archived→subagent→broken 顺序（154-165）、broken-strike 计数（218-244）、`gateBoundSession`（268-313）决定 `removeBinding`、`checkSessionGate`（134-152）、`checkDeliverySession`（336-351，notepad/statusbar 用）。**不删绑定**（只给 `removeBinding:true` 结论） |
| 归档真相 | `src/core/archived-sessions.ts`（66 行） | 读 `<dshHome>/storages/workspace.json` 的 `global.archivedSessionIds`（34-41），fail-open；`isArchivedSession` 兼容 `session-` 前缀（46-48）；`splitDeliverTargets`（55-66）已标注 LEGACY，仅测试用 |
| 删除决策 | `autoRemoveBinding`（`orchestrator.ts:1635-1648`） | 唯一删除点：`removeBinding` + `clearBrokenStrikes` + `binding_auto_removed`；调用方只有 observe 的 `gateBoundTarget`（1653-1669）与 deliver 的两处 gate（预 gate 2110、resume 后 2135-2143，其中删除在 2141） |
| 绑定存活判定 | 同上 | archived/subagent 首次即删；broken 需 `BROKEN_STRIKES_TO_REMOVE`=3 次（`session-gate.ts:33`）；deliver 的 resume 失败走 `recordUnreachableStrike`（231-244），阈值同为 3 |

### C6 startOrchestrator disposer 复位点（3065-3113）

按执行顺序：`disposed=true`（3066）→ 清定时器（3068）→ `cancelledInFlight`（3072）→ `clearBeatWatchdog`（3073）→ 调 `beatCancel`（3080）→ `abort(DISPOSE_ABORT_TEXT)`（3083）→ `orchestrator_disposed` 审计（3085）→ `reschedule=null`（3090）→ `agentPromise=null`（3091）→ `beatToken += 1`（3092）→ `beatAbort=null`（3093）→ `beating=false`（3094）→ `beatCancel=undefined`（3095）→ `homeRotatePending=null`（3096）→ `lastBeat=null`（3097）→ `droppedStreak=0`（3098）→ `deferredRetries=0`（3099）→ `focusUntil=0`（3102）→ `lastScheduled=null`（3103）→ `clearTokenSaverWake`（3104）→ `pausedSince=0`（3105）→ `heldChecks=0`（3106）→ 清 `retryTimer`（3107-3110）。

**未在 disposer 复位**：`personToolDisposer`（582）不在此列（由 attach/detach 自身管理）、`agent` 本体不做 `cancel` 之外的销毁（宿主负责）。`beatToken += 1` 使得任何在飞拍的 finally 不再通过 owner 判断。

---

## D. 批次 3 候选模块依赖图

【本批新增】batch0 只给符号清单；本节给"子批 → 符号 → 外部依赖 → 隐藏 I/O"。

### D1 六子批边界

| 子批 | 主要符号（行号） | 直接依赖 | 隐藏 I/O / 副作用 |
|---|---|---|---|
| D1 运行时基础 | `ensureAgent`（924-1030）、`makeHomeSetup`（708-791）、`rotateHome`（800-828）、`agentTurn`（1111-1188）、`nativeVisionTurn`（1217-1330）、`withTimeout`（1346-1375）、`defaultAgentOptions`（466-484）、工具白名单 497-706 | 宿主 ctx（agents/presets/tools）、`agentPromise`、`homeRotatePending` | `fs.readFileSync` 读图（1272）、`writeBeatState`（402-404）、preset 注册落盘 |
| D2 观察 | `collectPhase`（1474-1494）、`observeBoundSessions`（1671-1745）、`loadCursors`（1511-1525）、`spokeTextSince`（1542-1556）、`turnEndKindSince`（1562-1570）、`classifySilentReason`（1595-1608）、`silentAuditLine`（1618-1631） | `bindings.js`、`profile/inbox.js`、`session-gate.js`、`env/envpulse.js`、`rhythm` | `cursors.json` 原子写（1735）、inbox 全文件加密重写（`profile/inbox.ts:67`）、`readFileSync` 1513 |
| D3 闲逛 | `wanderPhase`（1946-1955）、`refillWanderPhase`（1962-1970）、`runWanderTurn`（1973-2007）、`wanderPrompt`（1938-1944） | `browse.js`（advise/complete/state）、`seeds/pool.js`（addSeed/completeWander） | 搜索走 `agentTurn`；`browseStatePath` 落盘 |
| D4 表达投递 | `expressionPhases`（2415-2621）、`deliverPackage`（2072-2410）、`acquireTargetAgent`（1890-1933）、`recordDeliveryFromAccount`（2018-2042）、`readNotepadSafe`（2047-2056）、`markDeliveredSafe`（2059-2067） | `gate.js`（runGate/canSendLive/confirmSend）、`material.js`（纯函数）、`seeds/report.js`、`notepad/store.js`、`screen/vision.js`、`screen/screenpulse.js`、`bindings/session-gate` | `sent.json`（`confirmSend` → `saveJson`，gate.ts:268）、`reportFilePath`、`notepad.json`（加密）、`preferenceFilePath` |
| D5 维护/周报/调度 | `maintenancePhase`（1440-1471）、`weeklyPhase`（1753-1813）、`writeBeatStatus`（2641-2675）、`scheduleDeferredRetry`（2683-2691）、`scheduleTokenSaverWake`（2723-2746）、`tokenSaverActive`（2758-2764）、`userActiveInBoundSessions`（2772-2794） | `profile/consolidate.js`（shouldConsolidate/runConsolidation）、`profile/snapshot.js`、`weekly/collect.js`、`weekly/report.js`、`env/envpulse.js`、`statusbar/store.js` | consolidation 写 profile/journal/vault；`snapshotIfDue`；`writeStatus` 写状态卡；三个 timer |
| D6 通用检查 | `looksPermanentResumeFailure`（165-171）、`isContextOverflowError`（264-266）、`shouldRotateHome`（269-271）、`shouldArchiveRotatedHome`（832-834）、`agentLooksAlive`（879-886）、`looksLikeToolCallMarkup`（1380-1383）、`parseJsonBlock`（1390-1399） | 无（纯函数/宿主查询） | 无 I/O |

### D2 隐藏 I/O 清单（拆分时不能丢的隐式副作用）

| 隐藏点 | 位置 | 说明 |
|---|---|---|
| `confirmSend` → `saveJson` | `gate.ts:247-270`（`saveJson` 268） | 每一句"真的说了"都写 `sent.json`；H-67 要求无条件记账 |
| `observeBoundSessions` → `atomicWriteJsonSync` | `orchestrator.ts:1735` | 每会话每拍一次游标落盘 + `observed` 审计 |
| `inboxAppend` → 全文件加密重写 | `profile/inbox.ts:67` | 单条追加是整文件 decrypt+encrypt+写；锁失败即丢（HB-03） |
| `markDelivered` | `notepad/store.ts:169-178` | 投递**成功之后**才 bump wake/shown；deferred 不算 |
| `surfaceSeed` / `recordDelivery` | `seeds/pool.js`、`browse/preference.js` | 素材归账 + 偏好记账（`preferenceFilePath`） |
| `writeBeatStatus` → `writeStatus` | `statusbar/store.js` | 状态卡是外部可读投影 |
| `snapshotIfDue` / `runConsolidation` | `profile/snapshot.js`、`profile/consolidate.js` | 维护阶段的重写入 |
| `rotateHome` → `writeBeatState` + 归档 | 819/825-827 | gate.json 与旧 home 归档 |
| `probeWorkstationLocked` / `probeIdleSeconds` | `env/envpulse.js`（经 orchestrator 导入） | 拉起 PowerShell 探针（`core/ps.js`） |
| `describeScreenVision` | `screen/vision.js` | 内部 unlockShot/burnUnlocked（`screenpulse.ts:194/212`）与 PowerShell 截屏 |

### D3 环风险

| 潜在环 | 现状 | 说明 |
|---|---|---|
| `session-gate.ts` ↔ `orchestrator.ts` | `session-gate.ts:28` 只 `import type { HostSession }` | 纯类型导入，编译期擦除，无运行时环；但拆分后 HostSession 应移到独立 types 模块，否则新模块仍会反向依赖 orchestrator |
| `orchestrator` → `bindings.js` / `profile/inbox.js` | 函数内 `await import()`（1676、2081） | 动态导入，规避顶层环；拆分时若改静态导入，会引入 ①bindings→path-guard→… 的浅链，需复查 |
| `screen/vision.ts` → `screenpulse.ts` | 静态（vision.ts:35） | 单向；screenpulse 不反向 import vision（它 import ps/vault） |
| `gate.ts` → `env/envpulse`、`screen/screenpulse`、`core/ps` | 静态（gate.ts:10/18/19） | 表达投递子批会拖入探针与截屏依赖——若 D2 观察子批也要 `readPulse`，注意不要让 D2→D4 反向 |
| `weekly/collect.ts` → 5 个 store（profile/seeds/ledger/rhythm） | 静态（collect.ts:11-16） | D5 抽取时依赖面最大 |

### D4 两个必须显式处理的耦合点

**D4-A `expressionPhases` 的 `runScreenVision` 闭包（2439-2478）**

- 闭包捕获 `deps`、`visionAgent = bc.agent`（2433）、`bc.signal`，调用 `describeScreenVision(guard, paths, {moduleUrl: import.meta.url, signal, configuredEngine: getRuntime().flags.visionEngine(), turn: (shot,prompt,o)=>nativeVisionTurn(deps, visionAgent, shot, prompt, {...})})`（2446-2458）。
- 时序耦合：`describeScreenVision` 内部 `unlockShot`（解密并断言路径）与 `burnUnlocked`（烧掉临时图）；`screenVision.ok` 才把 summary 与 taskbar titles 交给后续轮次（2460-2470），失败保持 `screen: undefined`（"不编造我在干嘛"）。
- 拆分含义：视觉调用必须与"本拍 agent 的生命周期"同生共死（用同一个 `bc.signal` 与同一个 agent）；`import.meta.url` 被用作 moduleUrl 以定位原生附件服务，搬进新模块后这个 URL 会变，需改为显式传入。

**D4-B `deliverPackage`（2072-2410）**

- 依赖顺序：`loadBindings`（2081，动态）→ 去重 2094-2099 → 预 gate（archived-only）2101-2111 → `acquireTargetAgent` 2119-2150（含 `recordUnreachableStrike` 2126）→ 二次 gate 2135 → `canSendLive` 2214 → `agentTurn` 2227 → `reconcileReply` 2286 → `turnEndKindSince` 2301 → `deliveryVerdict` 2302 → silent/spoke 分支 2303-2345 → `confirmSend` 2355 → 归账 2363-2379 → `noteBeat('spoke')` 2390；finally 2392-2409 释放 `liveTarget` 并只清自己的 delivery id（2404）。
- 任何一个环节的 return 都必须经过 finally 释放 resumed agent；同时 `setCurrentDeliveryId`（2186）是全局态，拆分后不能出现两个模块同时持有它。

---

## E. 设计与源码的偏差（只列事实，建议留给 reviewer 裁）

【本批新增】依据 `docs/DESIGN-NEXT.md`（主仓未跟踪，339 行）§5.1、§5.2、§8。

| # | 设计说 X | 源码是 Y | 影响 | 建议 |
|---|---|---|---|---|
| E1 | §5.1：「orchestrator.ts 保留 … 主生命周期状态及跨阶段决策」 | 17 项模块态里，`droppedStreak`、`deferredRetries`、`retryTimer`、`wakeTimer`、`pausedSince`、`heldChecks` 共 6 项属于"表达/调度子模块"的内部状态，却都留在 orchestrator 顶层（2626-2713） | 拆分 beat lifecycle 时若把这 6 项一起搬走，`beat()` 直接引用点（2614/2906/2908-2923/2949）全部要改；若留下，beat 文件仍持有省流与退避的实现细节 | 交由批次 3 子批 5 决策：状态随 owner 走，还是留一个薄 accessor |
| E2 | §5.1：「engine-room / agent runtime：… agent turn 与超时/终态读取」 | `withTimeout`（1346-1375）与 `BeatAbortedError`（330-339）、`abortText`（341-346）是通用原语，被运行时、观察（`throwIfAborted` 350）与调度共同使用；它们不属于 agent runtime 专属 | 若随 D1 搬走，D2/D5 需反向 import D1，形成"运行时基础 ← 所有子批"的扇入（可接受但需在依赖图里写明） | 建议放独立 `core/abort`（或留在 orchestrator）作为共享底层，而非 D1 私有 |
| E3 | §5.2：「beat() 阶段顺序、短路、取消、重试、轮转、投递成功后记账等已有契约不变」 | 现状有 3 条契约**没有直接护栏测试**（B1 token-saver、B2 旋转不表达、B4 失败不耗额度，见 B 节） | 批次 3 拆 D4/D5 时，这三处若被移动或改写，回归网抓不住 | 交 reviewer 裁：是否在批次 3 开工前补这三条护栏（与 §8「护栏在重构开始前通过」一致） |
| E4 | §8 批次 2：「观察游标只推进已处理内容」列为要补测试的契约 | 源码在 `inbox_locked` 丢弃观察时仍 `added += 1` 并推进游标（1729→1734），被丢的观察不会重扫 | 该契约当前**源码即不满足**，不只是缺测试；批次 3 观察子批若原样搬移，缺口会跟着搬 | 需要 reviewer 决定是"修源码"还是"把缺口写进契约边界"，本文件不擅自改 |
| E5 | §8 批次 3 子批 6：「每子批检查 import 环、共享可变状态和隐藏 I/O」 | 目前已经存在 3 类隐式共享：`getCurrentDeliveryId`（`runtime.ts:49-57`，全局单值）、`gateCache`（`session-gate.ts:110`，进程级 60s 缓存）、`personToolDisposer`（582，工具挂载态） | 共享单值在拆分后需要"谁写谁读"的白纸黑字，否则 D4 拆出后 `conclude` 只认最后一个 module 实例 | 建议每个子批交付时附一张"共享可变状态 → owner"小表（本文件 C1 可作模板） |
| E6 | §8 批次 2：「只增加行为护栏、不改生产代码」 | 本任务为只读梳理，未改任何生产代码；但 B5/E4 显示"补护栏"若覆盖真实缺口，测试会红——需要先裁决缺口是否算预期行为 | 若直接补"游标不推进"的测试，当前代码必挂；补"游标推进"的测试则等于把缺口固化 | 建议护栏先按**现状**钉住并显式标注 `KNOWN-GAP`，修复另立批 |

---

## 附：复核命令（reviewer 抽检用）

```bash
cd D:/AIagent/dsh-heartbeat-v2/.worktrees/v25-b2b-contract
grep -n "resolveFocusUntil(deps.guard" src/core/orchestrator.ts          # A1 → 2810
grep -n "if (beating) return" src/core/orchestrator.ts                    # A2 → 2821
grep -n "if (!beating || token !== beatToken) return" src/core/orchestrator.ts  # A3 → 2834
grep -n "beginBeat(deps.guard" src/core/orchestrator.ts                   # A4 → 2855
grep -n "scheduleDeferredRetry(deps)" src/core/orchestrator.ts            # A5 → 2949
grep -n "home rotated, next beat starts fresh" src/core/orchestrator.ts   # A6 → 2900
grep -n "reason: 'token-saver'" src/core/orchestrator.ts                  # A7 → 2911
grep -n "withTimeout(refillWanderPhase" src/core/orchestrator.ts          # A8 → 2934
grep -n "const cancelled = e instanceof BeatAbortedError" src/core/orchestrator.ts  # A10 → 2960
grep -n "if (token === beatToken)" src/core/orchestrator.ts               # A11 → 2989
grep -n "const confirm = confirmSend" src/core/orchestrator.ts            # B3 → 2355
grep -n "const appended = inboxAppend" src/core/orchestrator.ts           # B5 → 1714
grep -n "added += 1" src/core/orchestrator.ts                             # B5 缺口 → 1729
grep -n "cursors\[b.sessionId\] = seq" src/core/orchestrator.ts          # B5 → 1734
grep -n "event: 'silent', reason: 'focus-mode'" src/core/orchestrator.ts  # A1 → 2815（调用起于 2814）
grep -n "BEAT_WATCHDOG_MS = " src/core/orchestrator.ts                    # A3 → 318
grep -n "export function beginBeat" src/notepad/store.ts                  # A4 → 138
grep -n "export function gateBoundSession" src/core/session-gate.ts       # C5 → 268
grep -n "export function appendAuditLine" src/core/audit-log.ts           # C3 → 24
grep -n "const cancelledInFlight" src/core/orchestrator.ts                # C6 → 3072
```
> 归档自 .worktrees/v25-b2b-contract/.workbench/（2026-12-08 落库，工作树清理后本文件为唯一证据）。
