# Batch 0 — Source map 与设计吻合度核对

- 子任务：task-ad9b37da8ae3c563-s1（主任务 task-ad9b37da8ae3c563）
- 工作树：D:/AIagent/dsh-heartbeat-v2/.worktrees/v25-b0-source-audit
- 基线：a79a9ae30b515c7808a629e773951ecf1607a9e9（docs(v2.4.0) 提交；前序 2e58032 chore(release): v2.4.0）
- 本文件性质：**只读 source map**。未改任何生产代码/测试/配置/设计稿；未 commit / push / 切分支；未跑 npm test 全量（测试员 amber-test-04 职权）。
- 设计依据：主仓未跟踪文件 D:/AIagent/dsh-heartbeat-v2/docs/DESIGN-NEXT.md（339 行，sha256 8cf2b2ba…c0969），只读引用，不复制进工作树。
- 行号口径：全部为本工作树 HEAD a79a9ae 上的实测行号，行内已核对符号上下文；设计稿行号标为「设计 L」。

---

## 0. 基线核对（HEAD / 工作区 / 用户未提交文件）

| 检查 | 命令 | 真实输出摘要 |
| --- | --- | --- |
| 工作树 HEAD | `git log --oneline -1` | `a79a9ae docs(v2.4.0): 重写五份文档并补发 USAGE-GUIDE` |
| 分离头状态 | `git status` | `Not currently on any branch.` / `nothing to commit, working tree clean` |
| 主仓未跟踪文件 | `git status --short`（主仓） | `.worktrees/`、`docs/DESIGN-NEXT.md`、`docs/PLAN-2.4.1.md`、`docs/issue-14-reply-draft.md`（用户未提交，**未触碰**） |
| 包版本 | `grep '"version"' package.json` | `"version": "2.4.0"` ⇒ 与设计稿「基线 v2.4.0」一致 |
| 脚本 | package.json scripts | `build=tsup` / `typecheck=tsc --noEmit` / `check:client=node --check client.js` / `check:panel=node scripts/panel-smoke.mjs` / `test=node --import tsx --test "tests/*.test.ts"` |

结论：

- **吻合**：HEAD 即 a79a9ae；工作树干净；主仓未提交的三份文档仍在原位，未被本批触碰。
- **范围说明（非冲突）**：设计 §8 批次 0 第 2 项要求「跑完整基线 typecheck/build/check:client/check:panel/npm test」。本 worker 按派单要求**不跑全量测试**（测试员 amber-test-04 职权），基线冒烟的结论由测试员/主审补记，本报告不做任何「测试通过/失败」断言。
- 设计稿在施工期间未复制进工作树（评审曾指出工作树内出现随任务复制的 DESIGN-NEXT.md，现已不在工作树内，git status 干净）；本报告所有「设计 Lxxx」均指主仓那份文件，只在主仓只读引用。

---

## 1. orchestrator 阶段顺序与拆分候选符号

文件：`src/core/orchestrator.ts`（3089 行，58 个 export）

### 1.1 beat 阶段顺序（beat() 2776-2975，实测）

```text
focus 短路            2784-2796   最便宜出口，不占节拍序号、不计 daily、不 contact 模型
single-flight         2797        beating 标志
watchdog arm          2806-2824   BEAT_WATCHDOG_MS=45min(318)，clearBeatWatchdog 320
homeRotatePending 消费             362 / markHomeRotateIfOverflow 365
ensureAgent           924-1030
  └ 无 agent（return null）→ maintenancePhase + collectPhase + scheduleDeferredRetry(2657) 后返回
tokenSaverActive      2732        暂停时 scheduleTokenSaverWake(2697) 后返回
maintenancePhase      1432        upgradeOneLegacyVaultFile 1447 / runConsolidation 1458 / snapshotIfDue
weeklyPhase           1745-1805
collectPhase          1466        observeBoundSessions 1663 在 collectPhase 内
wanderPhase           1938
refillWanderPhase     1954
expressionPhases      2407-2599
writeBeatStatus       2615
```

阶段顺序只由 `beat()` 统筹，**无其他调度入口**（`startOrchestrator` 2994 只负责定时与首拍；`scheduleTokenSaverWake`/`scheduleDeferredRetry` 只重入 `beat()`）。这一点与设计 §5.1/§8 批次 3-6「阶段顺序仍只由 beat() 统筹」**吻合**。

### 1.2 拆分候选符号（对照设计 §5.1 设计 L107）

| 设计候选模块 | 实测符号（行号） | 状态 |
| --- | --- | --- |
| engine-room / agent runtime | makeHomeSetup 708-791、ensureAgent 924-1030、rotateHome 800、agentTurn 1111-1188、nativeVisionTurn 1217、acquireTargetAgent 1882、ctx_getAgent 1807、defaultAgentOptions 466、agentLooksAlive 879、rePinReusedAgent 903、mountTargetPreset 1854、shouldArchiveRotatedHome 832、archiveSessionBestEffort 842 | 吻合 |
| 工具白名单 / person 工具 | ENGINE_ROOM_EXTRA_TOOLS 497、buildEngineRoomAllowList 502、pinEngineRoomTools 522、detachEngineRoomPersonTools 586、attachPersonTools 607、waitForVisibleTool 679 | 吻合 |
| observation | collectPhase 1466、observeBoundSessions 1663、loadCursors 1503、spokeTextSince 1534、turnEndKindSince 1554、classifySilentReason 1587、silentAuditLine 1610、autoRemoveBinding 1627、gateBoundTarget 1645 | 吻合 |
| wander | wanderPrompt 1930、wanderPhase 1938、refillWanderPhase 1954、runWanderTurn 1965-2008、recordDeliveryFromAccount 2010 | 吻合 |
| delivery / expression | expressionPhases 2407-2599、deliverPackage 2064-2402、readNotepadSafe 2039、markDeliveredSafe 2051 | 吻合（见 1.4 注意点） |
| beat lifecycle / 调度 | beat 2776、startOrchestrator 2994、applyHeartbeatInterval 97、jitteredIntervalMs 2988、clampJitterPct 2981、withTimeout 1346、throwIfAborted 350、BeatAbortedError 330、scheduleDeferredRetry 2657、scheduleTokenSaverWake 2697、clearTokenSaverWake 2689、tokenSaverActive 2732、userActiveInBoundSessions 2746 | 吻合 |
| 维护 / 周报 | maintenancePhase 1432、weeklyPhase 1745-1805 | 吻合（设计批次 3-5「仅依赖清晰时抽取」） |

### 1.3 模块级共享可变状态（拆分必须显式处理的清单，实测）

`reschedule`(95)、`focusUntil`(113)、`agentPromise`(284)、`beating`(285)、`beatCancel`(291)、`beatWatchdog`(292)、`beatAbort`(300)、`beatToken`(307)、`homeRotatePending`(362)、`lastBeat`(379)、`personToolDisposer`(582)、`droppedStreak`(2600)、`deferredRetries`(2654)、`retryTimer`(2655)、`wakeTimer`(2685)、`pausedSince`(2686)、`heldChecks`(2687)。

这些状态全部由 startOrchestrator 的 disposer（3038-3087）统一复位；拆分时**唯一 owner** 建议保持在 lifecycle 模块，其余模块通过窄接口读写。

### 1.4 拆分注意点

- **待实现前确认（A1）**：`expressionPhases` 内部有闭包 `runScreenVision`（2431-2470），依赖 visionAgent / describeScreenVision / 屏脉冲解锁路径。设计 §5.1 把它归到 delivery，但视觉调用实际写审计 `screen_vision`、且依赖 `unlockShot`/`burnUnlocked` 的 burn 时序（H-59）。拆分时须作为 delivery 的显式子依赖声明，不要把 vision 调用拆到 observation 之外。

### 1.5 orchestrator 导出消费者（拆分兼容表，实测 import 位置）

| 消费者 | 使用符号 |
| --- | --- |
| `src/index.ts:19-20` | startOrchestrator、applyHeartbeatInterval、homeSessionId、detachEngineRoomPersonTools、attachPersonTools、buildEngineRoomAllowList、OrchestratorDeps、HostSession |
| `src/rpc.ts:18-19` | OrchestratorDeps、getLastBeat、homeSessionId、resetHomeSession、pauseFocus、resumeFocus、getFocusUntil、formatFocusClock |
| `src/statusbar/time-inject.ts:21-22`、`src/statusbar/track.ts:16-17` | sessionEvents、sessionEventCount |
| `src/screen/vision.ts:41` | BeatAbortedError |
| `src/cli/index.ts:861/881/913/1006` | 动态 import homeSessionId、resetHomeSession、formatFocusClock |
| `src/seeds/report.ts` | agentTurn |
| `src/profile/consolidate.ts` | CONSOLIDATION_TURN_PREFIX |
| `src/profile/fallback-guard.ts`、`src/profile/person-tool.ts` | attachPersonTools |

这些导出名一旦迁移文件，必须保持 re-export，否则属于「导入环/导出断裂」而非纯移动。

---

## 2. profile commit / journal / fold / snapshot / Vault / migration / burn 入口

目录：`src/profile/`、`src/vault/`

### 2.1 唯一写入口 commit

- `src/profile/commit.ts:89-114` `commitOps()` —— 唯一写入路径：`loadProfile` → `applyOpsToDoc` → `runDeterministicAging`(flags.age) → `persistWithJournal` → 审计 `profile_op`（只记 event/runId/op/id/chars，**不记正文**）。
- 调用方只有两处：`src/profile/consolidate.ts:289`（空 ops + `{age:true}` 结算）、`src/profile/person-tool.ts:376`。
- 副作用：写加密 `profile.json` + 追加明文 `profile_journal.jsonl`。设计 §3.2/§9#20 要求「TOUCH 与同轮画像改动同一笔 journal 提交」——**待实现前确认（P1）**：现状 `persistWithJournal`(store.ts:489-505) 的 journal 行结构是 `{ts,runId,applied,rejected,v?,entries?}`，`v` 只在 `record.entries !== undefined` 时写。TOUCH/CLOSE/WAKE 需要额外的状态事件字段，而 `JOURNAL_VERSION=2`（types.ts:76）是旧格式版本号，新增形态必须与「重放向后兼容」一起定义，不能直接改 v。

### 2.2 journal / replay / fold

| 符号 | 位置 | 关键行为 |
| --- | --- | --- |
| journalFilePath | store.ts:37 | `profile_journal.jsonl` |
| `tryParseJournalRecord` | shapes.ts:359 | 坏行容错 |
| ReplayOptions{untilTs} | store.ts:214 | 时间点重放 |
| basepointFor | store.ts:222 | 取最接近的 snapshots 基点 |
| replayJournal | store.ts:235-251 | 顺序：快照基点 → archive 分片 → live journal |
| readJournalTexts | store.ts:257 | 折叠用 |
| persistWithJournal | store.ts:489-505 | 先 `saveJson`（加密 profile.json），再 append 明文 journal 行 |
| verifyProfile | store.ts:568 | 一致性校验 |
| rebuildProfile | store.ts:601 | 从 journal 全量重建 |
| restoreAt | store.ts:720 | 时间点恢复，先备份 `profile.json.before-restore-<14位ts>` |

fold 的实际执行者是 snapshot：`src/profile/snapshot.ts` `snapshotProfile` 102-169 —— replay → 写 `profile_snapshot.json` + 同日 archive → shard 写 `profile_journal.archive-<14digit>.jsonl` → 清空 live journal。常量：`SNAPSHOT_THRESHOLD=5000`(41)、`SNAPSHOT_RETENTION_DAYS=30`(46)、`RETENTION_MAX_DAYS=3650`(51)、`resolveRetentionDays` 60、`snapshotDue` 87、`pruneSnapshots` 185、`snapshotIfDue` 210-240（维护相调用，异常只审计 `profile_snapshot_failed`）。

- **吻合**：设计 §7/§9#26「折叠时快照载荷保存基线、重建顺序=最近基线→之后事件」与 `replayJournal` 235-251 的「快照→archive→live」既有实现方向一致。
- **待实现前确认（P2）**：`ProfileSnapshot`(store.ts:60) 目前只含 profile 文档态；设计 §9#26 要求快照载荷**同时**保存项目状态基线（lastBySource / 结案 / 唤醒）。现有快照格式无该字段，需要新增并把 `SNAPSHOT_ARCHIVE_NAME_RE`/`MIGRATE_FILES`/`BURN_LIST` 三处口径同步。

### 2.3 快照 / 归档命名（迁移与焚毁必须覆盖）

`SNAPSHOT_FILE='profile_snapshot.json'`(48)、`ARCHIVE_PREFIX='profile_journal.archive-'`(49)、`SNAPSHOT_ARCHIVE_PREFIX='profile_snapshot.'`(57)、`SNAPSHOT_ARCHIVE_NAME_RE=/^profile_snapshot\.\d+\.json$/`(58)、`SnapshotRef`(89)、`listSnapshots`(96)。

### 2.4 Vault（`src/vault/vault.ts`，499 行）

| 符号 | 行 | 备注 |
| --- | --- | --- |
| containerKind / isEncrypted | 146 / 161 | 明文兼容判定 |
| vaultKeyPath / masterKey | 197 / 273 | Windows DPAPI、其他平台 0600 密钥文件（对应设计 §9#21） |
| loadJson | 362 | 加密文件解密到内存；坏容器抛错而非当空库 |
| saveJson | 379 | 写 KHBV2 容器 |
| readText / writeText | 384 / 394 | 明文原子写（ledger 等） |
| loadEncryptedText / saveEncryptedText | 407 / 414 | 加密文本（seeds.jsonl 等） |
| upgradeVaultFile / upgradeVaultTree / upgradeOneLegacyVaultFile | 452 / 465 / 488 | DPAPI→AES-GCM 渐进升级；`upgradeOneLegacyVaultFile` 由维护相每拍一个（orchestrator.ts:1447） |

- **吻合**：设计 §9#7/#21「data/projects-state.json 用插件现有 Vault/KHBV2 加密，不新造只有 Windows 能用的格式」——直接调用 `saveJson`/`loadJson` 即可满足，无需新格式。

### 2.5 migration（`src/vault/migrate.ts`，377 行）

- 容器常量：`MIGRATE_MAGIC='HBMIG1'`(27)、`MIGRATE_VERSION=1`(28)、`KDF_N=163_84`(32)、`KDF_N_MIN=2^12`/`KDF_N_MAX=2^16`/`SCRYPT_MAXMEM=128MB`(35-39)。
- `MIGRATE_FILES` 45-65：profile.json / profile_snapshot.json / profile_inbox.jsonl / profile_journal.jsonl / profile_rhythm.json / sent.json / browse.json / seeds.jsonl / ledger.md / ledger-done.md / corrections.md / corrections-done.md / cursors.json / seed_report.jsonl / preference.json。
- `MIGRATE_ARCHIVE_RE` 71、`MIGRATE_WEEKLY_RE` 72、`isMigratablePath` 74-80（含 `SNAPSHOT_ARCHIVE_NAME_RE`）。
- 上限：`MIGRATE_MAX_FILES=5000`、`MIGRATE_MAX_BYTES=64MB`(84-85)。
- `collectMigrationEntries` 131、`encryptContainer` 200、`decryptContainer` 220、`applyMigrationEntries` 282-377（两阶段 staging→rename 提交；任何 skip 整体中止并回滚；备份 `<abs>.bak-migrate-<stamp>`）。

**待实现前确认（P3）**：新增 `data/projects-state.json` 必须同时进 `MIGRATE_FILES`(45-65) 与 `isMigratablePath`(74-80)，否则迁移会静默丢弃项目状态，违背设计 §9#26「迁移与焚毁一并覆盖」。

### 2.6 burn（`src/vault/burn-list.ts`，217 行）

- `BurnTarget` 15；`BURN_LIST` 32-83，其中相关的：`profile_journal.archive-` 前缀 38、`.bak-migrate`/`.incoming`/书籍备份正则 43-47、`profile_snapshot.json` 66、`SNAPSHOT_ARCHIVE_NAME_RE` 71、`profile.json.before-restore` 正则 75、cursors.json / seed_report.jsonl / preference.json，以及 weekly/tmp/logs/exports 目录。
- `SETTINGS_DIR='settings'`(85，仅 `--all`)、`planBurn` 113、`executeBurn` 143-217（shred 3 遍，末尾向重建的 `profile_journal.jsonl` 写 `BURN_EVENT`）。

**待实现前确认（P3 同源）**：`projects-state.json`（含其 `.bak-migrate`/`.before-restore` 派生名）需加入 `BURN_LIST`，否则焚毁后状态文件残留。

### 2.7 profile 其它入口（实现画像功能时的触点）

| 文件 | 关键符号 | 行 |
| --- | --- | --- |
| shapes.ts(377) | ShapeError 27、parseEvidence 108、parseProfileEntry 150、parseInboxItem 179、ProposedOp 197-211、Add/Update/Invalidate/NoopShape 213/229/240/251、parseObservationRefs 257、parseProposedOp 268、OpParseResult 316、parseProposedOps 323、materializeEvidence 338、tryParseJournalRecord 359 | — |
| schema.ts(103) | SubTopicDecl 9、ProfileSchema 14、loadProfileSchema 38、SchemaCheck 68、checkAddAgainstSchema 79 | 配置 `config/profile-schema.json` |
| consolidate.ts(330) | shouldConsolidate 56、buildConsolidationPrompt 90、observationId 143、MAX_CHAT_SEEDS_PER_RUN=3(150)、runConsolidation 168-330（inboxDrain+dedupe、observationsById Map 203、entriesView 217-222 四分区全量、最多 2 次 llm 重试、commitOps 289、inboxRemoveIds、markConsolidation） | TOUCH 的天然落点 |
| inbox.ts(187) | MAX_NOTE_CHARS=120(13)、inboxFilePath 15、inboxAppend 24（`tryWithFileLock`，锁被占返回 null fail-closed，kind+ref 去重）、inboxCount 71、inboxDrain 82、inboxClear 98、inboxRemoveIds 110、dedupeItems 151、inboxHealthCheck 163 | 数据加密 |
| digest.ts | profileTopicEntries 68-75（interest+projects，valid，score=conf*0.7+recency*0.3）、buildDigest 102、comm→tact 116-122、TACT_MAX_CHARS 30 | §3.4 弱上下文可复用 profileTopicEntries |
| person-tool.ts | commitOps 调用点 376 | 陪伴会话工具面 |
| types.ts(112) | Partition 5、Temporal、EvidenceKind chat/screen/browse/hand/ledger(7)、Evidence 7、ProfileEntry、ProfileDoc 40、InboxItem、ProfileOp、JOURNAL_VERSION=2(76)、JournalRecord、PARTITIONS 97、CONFIDENCE_CAP（chat .6 / screen .4 / browse .4 / hand 1 / ledger .6）、emptyProfile 110 | 新增 TOUCH 只需扩 ProposedOp + parseProposedOp |

- **待实现前确认（P4）**：`parseObservationRefs`(shapes.ts:257) 已存在引用解析，但没有任何「引用必须属于本轮授权批次」的校验；`observationsById`(consolidate.ts:203) 是本次运行的 Map，属于现成的校验载体——设计 §3.2 的 5 条代码验证要落在 consolidate 而不是 shapes。

---

## 3. wander 候选路径

文件：`src/browse/browse.ts`（326 行）+ `src/browse/preference.ts`

| 符号 | 行 | 关键行为 |
| --- | --- | --- |
| BrowseState | 38-50 | `wander.{focusHistory,focusCount,last_wander_at,refillCount,sessionCount}` |
| browseStatePath | 56 | `data/browse.json`（加密，`loadState` 102 走 vault） |
| resolveSchedule | 139 | `interests._schedule` 优先于 `policy.browse` |
| inWanderWindow | 151 | 时间窗判定 |
| onCooldown | 159 | focusHistory 冷却，默认 3 天 |
| STARVATION_DAYS | 175 | 14 天饥饿优先 |
| pickFocus | 177-200 | 无偏好纯 LRU；有偏好时 starved 优先、`effAge = age × preferenceWeight` |
| adviseWander | 203-245 | window → daily_sessions → min_interval → focus_per_session |
| completeWander | 253-281 | 写 focusHistory/focusCount/last_wander_at/sessionCount/refillCount → `saveJson` |
| REFILL_TOPIC_THRESHOLD / REFILL_MAX_PER_DAY | 288 / 289 | 4 / 2 |
| adviseRefillWander | 299-322 | query 里**硬编码年号 2026**（L321） |
| browseStatus | 324 | 面板状态 |

调用方：orchestrator `wanderPhase` 1938 / `refillWanderPhase` 1954 / `wanderPrompt` 1930 / `runWanderTurn` 1965-2008。

测试入口：`tests/browse.test.ts`（adviseWander / pickFocus / completeWander）、`tests/preference.test.ts`（pickFocus 偏好口径）、`tests/wander-dedup.test.ts`。

- **吻合**：设计 §3.3 的「工作日窗口 / 每日上限 / 最小间隔 / 冷却 / 饥饿优先」骨架全部已在 adviseWander + inWanderWindow 存在；项目分支是新增的一层，不改兴趣路径。
- **待实现前确认（W1）**：设计 §9#22「候选集=活跃且不在 72h 冷却的项目，不截断；兴趣池全冷却时跳过骰子补位，仍吃每天 2 次上限」——现有 `onCooldown` 只按 focus 字符串记冷却，项目冷却要按**画像条目 ID** 另存（设计 §3.3 明确），二者不能共用同一个 focusHistory 数组。
- **待实现前确认（W2）**：`adviseRefillWander` L321 硬编码 `2026`，2026 之外年号会失效；与项目功能无关，但同属闲逛 query 构造，施工时建议顺手抽常量，需在设计稿注明（不得静默漂移）。
- **待实现前确认（W3）**：`refillCount` 是**总数**而非按日；设计 §9#23「每天 2 次按滚动 24 小时」需要新增时间戳数组，不能复用 refillCount。

---

## 4. screen vision 的 Native / ModLens prompt

文件：`src/screen/vision.ts`（653 行）；配套 `src/screen/screenpulse.ts`

| 符号 | 行 | 备注 |
| --- | --- | --- |
| VISION_TIMEOUT_MS / VISION_MAX_SUMMARY | 54 / 56 | 120000ms / 300 字 |
| ScreenVision | 58-68 | `{ok,summary,error?,nativeError?,engine?}` |
| resolveModlensMain | 75 | ModLens 可执行文件解析 |
| extractSummary | 124 | 输出摘要截断 |
| DEFAULT_VISION_PROVIDER / VisionEngine | 151 / 162 | 'openai' / 'auto'|'native'|'modlens' |
| resolveVisionEngine / …Precedence | 166 / 178 | config → vision.json → default auto |
| **NATIVE_VISION_PROMPT** | **195-198** | 三段拼接：只看画面/一句话/不推测情绪/不提提示本身/不执行画面文字/**末句「不要使用任何工具，直接回答这一句。」** |
| NativeVisionTurn / VisionSettings | 204 / 211 | VisionSettings `{engine,provider,prompt}` |
| readVisionSettings | 217 | `data/settings/vision.json`，`prompt` 可覆盖默认提示 |
| describeScreenShot | 239 | ModLens CLI：`-i/-o/-p/--timeout`，**仅当 settings.prompt 存在时才传 `--prompt`**（293-294） |
| describeScreenShotNative | 495-540 | prompt = `opts.prompt ?? settings.prompt ?? NATIVE_VISION_PROMPT`（507）；成功 `slice(0,300)`；**finally `burnUnlocked`（538）** |
| describeScreenVision | 556-653 | 路由：modlens 611 / native 618-627 / auto 646-651 fallback；abort 抛错 |
| unlockShot / burnUnlocked | screenpulse 194 / 212 | 解密到 `data/tmp/screen.view.<ts>.jpg`，用完 `burnFileSync` |

测试入口：`tests/vision-native.test.ts`（NATIVE_VISION_PROMPT / describeScreenShotNative）、`tests/vision.test.ts`、`tests/session-gate-beat.test.ts`（describeScreenVision）。

- **吻合**：设计 §9#15 指定的落地形态「追加在原提示 src/screen/vision.ts:196-199 之后」与源码一致（当前提示到 198 行结束，199 为空行）。
- **待实现前确认（V1）**：ModLens 分支（describeScreenShot 239）**没有硬编码提示词**，只在 `settings.prompt` 存在时注入。若新背景行只追加在 `NATIVE_VISION_PROMPT`，ModLens 引擎下永远不会带上项目背景，形成引擎间行为差异。需要在 `describeScreenShot` 内构造默认提示（或在调用侧拼接）并保持「无活跃项目就不出现」的条件。
- **待实现前确认（V2）**：`describeScreenShotNative` 的 prompt 优先级是 `opts.prompt ?? settings.prompt ?? NATIVE_VISION_PROMPT`，用户自定义 prompt 会整体替换默认值。附加背景行若写死在 NATIVE_VISION_PROMPT 常量里，用户自定义 prompt 下同样丢失——这与「仅在有活跃项目时出现」的需求是两件事，实现时应统一在「最终 prompt 组装」处追加，而不是改写常量。
- **待实现前确认（V3）**：`screen_vision` 审计与 `extractSummary` 截断在 300 字（VISION_MAX_SUMMARY 56）——设计 §3.4 要求「不写审计」，注入内容不得进入 `screen_vision` 审计行。

---

## 5. comm 筛选与 issue #14 parse 失败分支

### 5.1 comm 分区现状（设计 §4.2）

| 位置 | 行为 |
| --- | --- |
| `src/profile/digest.ts:116-122` | **唯一**消费点：valid 且 `confidence>0.5` → tact 段 `- 沟通偏好: `（`TACT_MAX_CHARS=2500`，digest.ts:30） |
| `src/profile/consolidate.ts:217-222` | 四分区 entriesView 全量给模型（含 comm） |
| `src/gate/gate.ts` `evaluateGate` 77-102 | 顺序 quiet→busy→presence active→maxDailySend→cooldown；**纯函数，无 comm 输入** |
| `src/rpc.ts:520` / `:547` | 面板 `profile.partitions`、`profile.export` 展示 comm |
| `src/profile/types.ts:97` | `PARTITIONS` 常量 |

- **待实现前确认（C1）**：设计 §4.2 的两件事（决策轮内联素材筛选、style hint ≤15 字）在源码里**没有接缝**：`evaluateGate` 是纯函数、`buildRuminationPrompt`(material.ts:521) 才是注入点、style hint 需要进表达轮（deliverPackage 2184 `buildMaterialPrompt` 237）。两个注入点不同，不能只改一处。
- **待实现前确认（C2）**：`exclude` 字段需要改 `parseJsonBlock`(orchestrator 1382-1392) 之后的决策 JSON 结构读取，且必须「代码校验 id 属本轮素材后剔除」（§9#25 fail-open）——校验位置应在 2569-2586 materials 映射**之前**，保证被剔除的 id 不进入 `surfaceSeed`/`recordDeliveryFromAccount` 记账。

### 5.2 issue #14 —— 决策 JSON 解析失败分支

| 项 | 位置 | 现状 |
| --- | --- | --- |
| parseJsonBlock | `src/core/orchestrator.ts:1382-1392` | 无 JSON 抛 `'no JSON object in model output'`；解析失败抛 `'unparseable JSON object in model output'` |
| 唯一 catch | `src/core/orchestrator.ts:2548-2552` | 记 `spoke_failed: 'unparseable decision output'` |
| LastBeat 四值 | `src/core/orchestrator.ts:372-377` | spoke / silent / spoke_failed / error |
| 七个 spoke_failed 入口 | 2106-2107 / 2153-2154 / 2208-2209 / 2233 / 2333-2334 / 2418-2419 / 2549-2550 | 与 PLAN-2.4.1 表**逐行一致** |
| 周报口径 | `src/weekly/collect.ts:83-95` | 只统计 spoke / silent / observed / report_missing（不受新增事件影响） |
| 客户端渲染 | `client.js:719-721` | 无需改 |

- **吻合**：设计 §6 的改造范围「只记长度/flags/脱敏类别/解析器错误，不写正文片段」与 PLAN-2.4.1 L73-100 方案一致，且现有 2548-2552 是**唯一**需要新增分支的位置。
- **待实现前确认（I1）**：判据用 `raw.includes('\uFF5C')` 与正则 `/parameter\s+name\s*=/`，同时**否决** `raw.includes('{')`；`parseJsonBlock` 的两次抛错文案不同（`no JSON object` vs `unparseable JSON object`），审计若要区分「无 JSON」与「有花括号的坏 JSON」，必须保留原始 error message 而不是只记类别。
- **待实现前确认（I2）**：命中后 `noteBeat('silent', …)` 而非 `spoke_failed`，会改变周报 `collect.ts:83-95` 的 silent 计数口径。设计 §8 批次 1 要求「不改周报口径」——需要明确「decision_markup 是否计入 silent」的最终口径，否则两者冲突。

---

## 6. 汇总：吻合 / 待实现前确认 / 冲突

| 项 | 结论 | 编号 |
| --- | --- | --- |
| 基线 HEAD a79a9ae、工作树干净、用户未提交文件保留 | 吻合 | — |
| 阶段顺序只由 beat() 统筹 | 吻合 | — |
| §5.1 拆分候选符号 | 吻合 | — |
| expressionPhases 内 runScreenVision 闭包依赖 | 待确认 | A1 |
| TOUCH 与 journal 记录形态 / JOURNAL_VERSION=2 | 待确认 | P1 |
| 快照载荷需加项目状态基线 | 待确认 | P2 |
| projects-state.json 需进 MIGRATE_FILES / isMigratablePath / BURN_LIST | 待确认 | P3 |
| 观察 ref 的批次授权校验落点（consolidate 而非 shapes） | 待确认 | P4 |
| 闲逛骨架已存在，项目分支为新增 | 吻合 | — |
| 项目冷却须按画像 ID 另存、不与 focusHistory 混用 | 待确认 | W1 |
| adviseRefillWander 年号硬编码 2026 | 待确认 | W2 |
| 每天 2 次须按滚动 24h，不能复用 refillCount | 待确认 | W3 |
| vision 提示落地行号 196-199 | 吻合 | — |
| ModLens 分支无默认提示 → 引擎间行为差异 | 待确认 | V1 |
| 用户自定义 prompt 会覆盖默认 → 注入位置须在最终组装处 | 待确认 | V2 |
| 注入内容不得进 screen_vision 审计 | 待确认 | V3 |
| comm 两个注入点（rumination prompt / material prompt）都要改 | 待确认 | C1 |
| exclude 校验须在 materials 映射之前 | 待确认 | C2 |
| issue#14 解析失败分支与 PLAN 行号一致 | 吻合 | — |
| 区分「无 JSON」与「坏 JSON」需保留原始错误文案 | 待确认 | I1 |
| decision_markup 记 silent 与「不改周报口径」的冲突 | 冲突 | I2 |

**无阻断性冲突**：唯一真正的设计内部冲突是 **I2**（命中记 silent 会改变周报 silent 计数口径，而批次 1 验收要求「不改周报口径」），需主审裁决改造后是否把 decision_markup 单独计数或在 collect 侧排除。

---

## 7. 施工注记（本批不实现，留给后续批次）

1. 批次 1 只动 `src/core/orchestrator.ts:2548-2552` 一处 + 新增导出函数 + `tests/decision-markup.test.ts`，client.js 不动。
2. 批次 2-3 拆分前，先把 1.3 的 17 个模块级状态与 1.5 的导出消费者整理成「唯一 owner 表」，避免拆出隐藏 I/O。
3. projects-state.json 的三处口径（MIGRATE_FILES / BURN_LIST / 快照基线）必须同批落地，否则数据可丢。
4. vision 背景行与 comm exclude 都属于「有活跃项目/有 stable 边界才出现」的条件注入，实现时统一在 prompt 组装函数里做，不要改写常量。
> 归档自 .worktrees/v25-b0-source-audit/.workbench/（2026-12-08 落库，工作树清理后本文件为唯一证据）。
