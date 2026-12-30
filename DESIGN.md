# @kanadego/dsh-heartbeat — 开发者设计与维护手册

> **当前版本**：v2.5.3 · **宿主兼容**：DSH `^0.2.2-rc.1 || ^0.2.3-0 || ^0.3.0-rc.1 || ^0.4.0-0` · **平台**：Windows / Linux / macOS
>
> 本文面向插件维护者与二次开发者。正文先解释系统为什么这样设计、模块如何协作；文件名、参数名和常量名会就近保留在真正需要说明它的位置，并在源码表、配置表和常量表中集中索引。这样既不打断阅读，也能直接按名字检索和修改。

---

## 1. 核心架构与设计原则

### 1.1 双会话分离（Dual-Session Architecture）

心跳插件不把后台任务塞进用户的日常聊天会话，而是把**后台思考**与**前台陪伴**拆成两类会话。

**引擎室**是插件自己创建并持有的后台会话。它挂载内置的 `heartbeat` 预设，拥有上下文折叠和联网搜索能力，默认没有 shell、文件工具或子代理。插件还会在运行时再次收紧工具白名单，只放行搜索、少量宿主能力以及用户显式配置的 `extraTools`；因此这不是不可突破的安全边界，部署时不应把敏感工具放进 `extraTools`。闲逛搜索、屏幕读图、画像整合、每周回顾和投递前的决策都在这里完成。

引擎室是长寿命对象，但不是永久对象。事件数达到 `HOME_ROTATE_EVENT_COUNT`（3000）、遇到 `CONTEXT_WINDOW_EXCEEDED` 或被宿主归档时，插件会旋转正身：旧会话默认在 `workspace.json` 中归档而不是删除，当前拍只负责重建，下一拍再使用新引擎室。这样后台上下文的增长不会污染用户对话。

**陪伴会话**就是用户日常聊天的会话。用户可以在 Web 面板或命令行里把它绑定为观察目标、投递目标，或两者兼任。观察与投递是两个独立开关：观察只增量读取用户发言并提炼画像，摘录长度受 `policy.observe.maxChars` 限制，不向会话注入内容；投递则在门禁放行且确有素材时，把 `kind: 'heartbeat'` 的素材包交给陪伴 Agent，由它决定说不说、说什么，并调用 `seed_report` 报账。

绑定关系与正身身份分开保存。`settings/bindings.json` 只描述普通会话的 `observe` / `deliver` 开关，不保存引擎室身份；正身身份由加密的 `gate.json` 维护。观察和投递都经过同一套会话健康检查：归档会话和子代理首次出现就被摘绑，坏会话或真正拉起失败累计满三拍才自动解绑。

**自动跟随当前会话（v2.5，可选）**：面板的会话页顶部有一个开关。打开以后，在哪个会话里说话，那个会话就自动成为观察目标；换到另一个会话说话，观察就跟着换过去，绑定列表不会越积越长。它只负责观察，不负责投递，投递始终是用户在会话页里的设置。

它也不会抢别人的位置。只认由真实用户消息开启的轮次：引擎室、子代理、已归档会话，以及时间注入、投递这类插件自己发起的轮次，都不会改变焦点。用户亲手绑过或解绑过的行归用户，自动机制把这行交还之后就不再动它；手动解绑过的会话也不会被下一句话自动加回来，直到用户再次手动绑定。关掉开关时，它把自己加的那条观察放掉，用户自己绑的行只摘观察、投递保留。

开关默认关，值存在用户策略层，与面板的读写走同一条回写路径，不写界面配置文件。绑定表里用一个字段记下自动解绑过的会话（`autoExcluded`），焦点移动时据此跳过。

**为什么拆开会话？** 后台任务需要长上下文、专用工具面和可轮换生命周期；用户会话需要保持自然、低干扰，并拥有完整日常工具。拆开后，两端可以独立演进，也不会互相继承不需要的能力。

### 1.2 零闲置 Token 原则

心跳首先追求的不是“每拍都做最多的事”，而是“没有表达理由时不做表达评估”。

专注模式、安静时段、忙碌窗口、用户正在输入、每日额度、冷却间隔和省流状态都由本地代码判断，不调用模型。专注与省流会直接短路；素材池为空且未启用 `idleMode` 时，直接记 `silent`，原因为 `no candidates`，不会看图或进入决策回合。投递前还会用 `canSendLive` 再复查一次实时门禁，避免排队期间状态已经变化；省流命中使用 `token-saver` 原因码。

需要说明的是，维护、采集、闲逛和画像整合排在表达闸门之前。因此即使用户不在，闲逛或整合到期仍可能调用模型。“零闲置”指的是**不做无意义的表达评估**，不是承诺每一拍零成本。

### 1.3 画像写入的一致性与可恢复性

v2.5.0 在 v2.4.0 的画像统一写入路径上，增加项目续期与状态的事务化持久化：

```text
person_write / consolidation → commitOps → 现读当前投影 → 应用操作 → 持久化
                                                                 ├─ 加密画像投影
                                                                 └─ 明文权威流水
```

`commitOps` 是运行时画像裁决与老化的统一写出口。每次调用都重新读取 `profile.json`，避免一轮整理结束时用旧内存覆盖期间的新写入。

画像的逻辑权威由当前快照、归档流水和 live journal 共同组成，`profile.json` 只是可重建投影。live `profile_journal.jsonl` 采用追加写，但达到折叠条件后会把旧记录轮转到 `profile_journal.archive-*.jsonl` 并清空 live 文件；逻辑历史不可删，物理文件会轮转。快照是流水的折叠基点，不是第二份权威；当前快照 `profile_snapshot.json` 和按天归档的 `profile_snapshot.<baselineMs>.json` 都加密保存。

时间旅行恢复只改写当前投影：先备份当前画像，再写入目标时刻的视图，流水保持完整。`profile restore --at <ISO>` 支持 `--dry-run` 预览；no-op 判断只比较条目 id/content 集合。恢复后 `profile verify` 报告投影与流水差异是预期行为，`profile rebuild` 可回到最新。

---

### 1.4 进行中项目状态与决策上下文

projects 分区仍保存项目画像条目，运行状态由 `projects-state.json` 投影维护。画像 journal 是事件权威，项目事件与画像变更按同一提交边界持久化；投影携带 journal 水位，可从事件重放修复。TOUCH 只接受代码验证过的当前观察证据，时间戳由代码从证据生成。有效提及续期活跃期，超时进入休眠而保留画像，结案与唤醒使用显式 CLOSE / WAKE 操作。

项目运行态参与闲逛选题和截屏识别，但只传递从活跃项目派生的短上下文。闲逛按项目候选过滤、冷却和搜索记录控制参与度；识图上下文排除 psy 与 comm 分区，并在项目状态不可读时保持原有识图提示。陪伴会话可列出、结案和唤醒项目，面板提供进行中项目视图与活跃期设置。

沟通偏好由 comm 分区派生为决策轮的候选排除声明和跨跳提示。声明每跳覆盖，提示只用于决策上下文，不改变素材池生命周期或硬性表达门禁。

### 1.5 单跳编排与调度所有权

`src/core/orchestrator.ts` 保留单跳编排入口，轮次、阶段、投递、状态和引擎室运行时分置于职责模块。interval、startup、retry、wake 与 watchdog 调度由唯一 owner 管理；startup 首次 15 秒窗口在模块生命周期内保持稳定，重复启动不会重置窗口。

## 2. 源码目录与数据落盘索引

### 2.1 源码结构

代码按“编排、领域逻辑、持久化、集成适配”分层。入口负责装配，主循环负责时序，领域模块只处理自己的规则，持久化层统一处理加密、原子写和文件锁。

| 目录 / 文件                                                          | 核心职责                                                               |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `src/index.ts`                                                       | Cordis 入口：配置、工作区、预设、工具、RPC、状态栏、B 站源与主循环装配 |
| `src/core/orchestrator.ts`                                           | 单跳编排入口；轮次/阶段/投递/引擎室运行时分置 `src/core/orchestrator/` |
| `src/core/material.ts`                                               | 候选组装、素材包、事实沉默判定、报账对账与反刍提示词                   |
| `src/core/decision-filter.ts`                                        | 决策轮 `exclude` 声明解析、候选过滤与风格提示派生                      |
| `src/core/session-gate.ts`、`bindings.ts` | 会话健康判定、观察/投递绑定、自动摘绑 |
| `src/core/focus-store.ts`、`archived-sessions.ts`、`data-relocate.ts` | 专注状态、归档集合解析、旧数据搬迁 |
| `src/core/paths.ts`、`path-guard.ts`、`atomic-fs.ts`、`file-lock.ts` | 数据目录、路径沙箱、原子写、跨进程锁与安全删除 |
| `src/core/preset-definition.ts`、`preset-install.ts` | 心跳预设定义、运行时注册与文件系统自装 |
| `src/core/audit-log.ts` | 追加式审计、读取与保留期裁剪 |
| `src/config/schema.ts`、`load.ts`、`ui-config.ts` | 策略类型、校验、合并与面板运行时配置 |
| `src/gate/gate.ts`、`busy-rules.ts` | 表达分寸、忙闲分类、每日额度、冷却与投递前复查 |
| `src/seeds/pool.ts`、`report.ts` | 素材池、去重、配额、报账工具与静默收尾 |
| `src/browse/browse.ts`、`preference.ts`、`interests-edit.ts` | 兴趣、闲逛、补货与话题偏好 |
| `src/sources/bilibili.ts` | B 站历史源 |
| `src/screen/screenpulse.ts`、`vision.ts` | 桌面采集、加密截图与读图路由 |
| `src/env/envpulse.ts` | 环境与 presence 脉冲 |
| `src/profile/store.ts`、`commit.ts`、`consolidate.ts`、`person-tool.ts`、`snapshot.ts`、`inbox.ts`、`digest.ts`、`types.ts`、`schema.ts`、`comm-boundary.ts` | 四分区画像、收件箱、整合、工具、快照与恢复、沟通边界派生 |
| `src/notepad/store.ts`、`tool.ts` | 单格加密便签与工具 |
| `src/ledger/ledger.ts`、`archive.ts`、`tool.ts` | 账本、错题本、归档与工具 |
| `src/excerpt/excerpt.ts`、`tool.ts` | 明文摘抄本、跨进程文件锁与工具 |
| `src/mcp/books-server.ts`、`antigravity/` | 三本明文册子（`ledger` / `corrections` / `excerpt`）的 stdio MCP 服务与 Antigravity 原生插件壳 |
| `src/weekly/report.ts`、`collect.ts` | 周报、锚点与保留裁剪 |
| `src/rhythm/rhythm.ts` | 作息统计 |
| `src/statusbar/store.ts`、`track.ts`、`time-inject.ts` | 双轨状态栏、状态卡、时间注入与子代理门控 |
| `src/vault/vault.ts`、`migrate.ts`、`burn-list.ts` | KHBV2 加密、平台密钥、口令迁移与焚毁清单 |
| `src/notify/` | Windows toast 提示通道 |
| `src/rpc.ts`、`client.js` | 面板 JSON-RPC 与七标签原生面板 |
| `src/cli/index.ts`、`bili-login.ts` | 18 个一级运维命令及 B 站扫码登录 |
| `tests/`                                                             | 配置、门禁、素材、画像、工具、RPC、UI、迁移与跨平台回归测试            |

### 2.2 数据目录与加密约定

数据目录优先级为 `HEARTBEAT_DATA_DIR` > 插件配置 `dataDir` > `$DSH_HOME/heartbeat-data`；`DSH_HOME` 未设置时回退 `~/.dsh`。显式指定的目录永远优先，且不会自动搬迁。旧版本写在插件包内的数据，只在没有显式配置时尝试搬出；搬迁失败时会暂时继续使用原目录。插件自身数据写入受 `PathGuard` 约束；宿主附件库、预设安装目录和 OS 临时目录是显式例外。重要状态写入还会使用原子写和文件锁。

加密采用 KHBV2（AES-256-GCM）。Windows 主密钥由 DPAPI 保护，Linux/macOS 使用权限为 `0600` 的密钥文件。读取兼容旧 KHBV1，写入一律使用 KHBV2；旧 KHBV1 只属于 Windows。加密读写使用 `loadJson` / `saveJson`、`loadEncryptedText` / `saveEncryptedText`，明文读写使用 `readText` / `writeText`。

| 相对路径 | 加密层级 | 责任模块 | 用途 |
| --- | --- | --- | --- |
| `vault.key` | 平台保护 | `src/vault/vault.ts` | 32 字节主密钥；Windows 为 DPAPI 容器，Linux/macOS 为 `0600` 文件 |
| `gate.json` | KHBV2 | `src/core/orchestrator/home/beat-state.ts`（`orchestrator.ts` 只做 re-export） | 引擎室 sessionId、运行时状态与最近一次排除声明 `lastExclude`（≤8 条） |
| `sent.json` | KHBV2 | `src/gate/gate.ts` | 今日表达记录，门禁计数与冷却依据 |
| `focus.json` | 明文 | `src/core/focus-store.ts` | 专注模式 `{until,minutes,since,via}` |
| `cursors.json` | 明文 | `src/core/orchestrator/observe.ts` | 各观察会话已消费到的事件 seq 游标 |
| `seeds.jsonl` | KHBV2 | `src/seeds/pool.ts` | 活跃与归档素材池 |
| `seed_report.jsonl` | KHBV2 | `src/seeds/report.ts` | 报账环，最多保留 400 条 |
| `notepad.json` | KHBV2 | `src/notepad/store.ts` | 单格心事匣 |
| `preference.json` | KHBV2 | `src/browse/preference.ts` | 话题偏好统计 |
| `browse.json` | KHBV2 | `src/browse/browse.ts` | 各兴趣上次闲逛时间、当日次数与冷却 |
| `bilibili-session.json` | KHBV2 | `src/cli/bili-login.ts` | B 站 SESSDATA 登录态 |
| `bilibili-source.json` | KHBV2 | `src/sources/bilibili.ts` | B 站历史源高水位与拉取节流 |
| `profile.json` | KHBV2 | `src/profile/store.ts` | 四分区画像物化视图 |
| `profile_journal.jsonl` | 明文 | `src/profile/store.ts` | live 画像流水；追加写，折叠后轮转清空 |
| `profile_snapshot.json` | KHBV2 | `src/profile/snapshot.ts` | journal 折叠快照，重放基点 |
| `profile_snapshot.<baselineMs>.json` | KHBV2 | `src/profile/snapshot.ts` | 按天归档的还原点；同日只留最后一份 |
| `profile.json.before-restore-<ts>` | KHBV2 密文文本副本 | `src/profile/store.ts` | 恢复前自动备份；当前使用 UTF-8 读写，不保证字节级一致 |
| `profile_journal.archive-*.jsonl` | 明文 | `src/profile/snapshot.ts` | 已折叠流水归档分片 |
| `profile_inbox.jsonl` | KHBV2 | `src/profile/inbox.ts` | 待整合观察队列 |
| `profile_rhythm.json` | 明文 | `src/rhythm/rhythm.ts` | 30 天滚动 presence 直方图 |
| `envpulse.json` | 明文 | `src/env/envpulse.ts` | 最新环境快照 |
| `screen.json` / `screen.jpg` | KHBV2 | `src/screen/screenpulse.ts` | 前台窗口列表与截图 |
| `screen.capture` | 明文 | `src/screen/screenpulse.ts` | 本拍截图时间戳，判断截图是否新鲜 |
| `ledger.md` / `ledger-done.md` | 明文 | `src/ledger/ledger.ts` | 账本活页与归档 |
| `corrections.md` / `corrections-done.md` | 明文 | `src/ledger/ledger.ts` | 错题本活页与归档 |
| `excerpts.md` | 明文 | `src/excerpt/excerpt.ts` | 摘抄本 |
| `time-inject-state.json` | 明文 | `src/statusbar/time-inject.ts` | 时间注入节流状态 |
| `weekly/report-YYYY-MM-DD.json` | KHBV2 | `src/weekly/report.ts` | 历次周报 |
| `weekly/state.json` | 明文 | `src/weekly/report.ts` | 周报锚点 |
| `settings/bindings.json` | 明文 | `src/core/bindings.ts` | 会话绑定表 |
| `settings/ui.json` | 明文 | `src/config/ui-config.ts` | 面板运行时开关 |
| `settings/policy.json` | 明文 | `src/config/load.ts` | 用户策略覆盖层 |
| `settings/profile-schema.json` | 明文 | `src/profile/schema.ts` | 用户层画像结构覆盖 |
| `settings/interests.json` | 明文 | `src/browse/interests-edit.ts` | 用户兴趣与浏览时段 |
| `settings/vision.json` | 明文 | `src/screen/vision.ts` | 读图引擎、provider 与 prompt 覆盖 |
| `settings/state.json` | 明文 | `src/core/session-gate.ts` / `src/ledger/archive.ts` | 坏会话振数与书籍迁移标记 |
| `settings/status.json` | 明文 | `src/statusbar/store.ts` | 最近一跳状态卡 |
| `logs/heartbeat.jsonl` | 明文 | `src/core/audit-log.ts` | 核心审计与错误日志；允许 `spoke` 文本摘要 ≤80 字，不记完整聊天正文、窗口标题、截图路径、Cookie 或口令 |
| `logs/envpulse.jsonl` | 明文 | `src/env/envpulse.ts` | 环境脉冲流 |
| `logs/consolidation.txt` | 明文 | `src/profile/consolidate.ts` | 上次画像整合 ISO 时间 |
| `logs/rebuild-report.txt` | 明文 | `src/profile/store.ts` | 重建时发现流水尾部截断的诊断报告 |
| `.bak-migrate-*`、`.incoming-*`、书籍 `.bak-*` | 按原文件 | 迁移、归档与画像存储路径 | 迁移或写入前的备份与暂存 |
| `tmp/` | 明文瞬态 | 各模块 | 解密窗口与下载暂存；敏感明文窗口焚毁，其余文件删除 |
| `exports/profile-export-*.md` | 明文 | `src/profile/store.ts` | 画像 Markdown 导出 |
| `exports/heartbeat-memory-*.hbmig` | scrypt + AES-256-GCM | `src/vault/migrate.ts` | 口令加密的记忆迁移容器 |

口令迁移只搬记忆类文件。引擎室身份、屏幕数据、用户设置和主密钥不在迁移清单里；它们要么与机器绑定，要么可以重建。v2.4.0 起，历史快照、恢复前备份、周报和账本归档也纳入相应迁移或焚毁边界。

## 3. 单跳执行流水线与核心机制

### 3.1 单跳的完整生命周期

一次心跳由四种情况触发：定时器到期、插件启动后的首跳、省流恢复，以及引擎室获取失败后的延迟重试。`src/core/orchestrator/beat.ts` 的 `beat(deps, trigger)` 是主入口，`trigger` 取 `interval` / `startup` / `wake` / `retry`；阶段名与审计一致，包括 `maintenance`、`collect`、`wander`、`refill_wander`、`expression`。启动首跳不消耗心事匣序号；重试采用指数退避，最长等待 30 分钟。

主循环按固定顺序执行。前面的阶段决定本拍是否继续，后面的阶段只在条件满足时运行。

| 阶段           | 做什么                                                     | 何时提前结束                             |
| -------------- | ---------------------------------------------------------- | ---------------------------------------- |
| 专注检查       | 读取本地专注状态                                           | 专注期间直接沉默                         |
| 单飞锁与看门狗 | 防止两跳重叠，并限制单跳最长 45 分钟                       | 上一跳未结束则跳过                       |
| 心事匣开格     | 推进拍号，清理展示过但未续写的旧便签                       | 启动首跳不推进拍号                       |
| 获取引擎室     | 复用活实例、恢复或新建                                     | 瞬态失败本拍只跑本地阶段；永久损坏则重建 |
| 旋转检查       | 检查上下文溢出、事件数和归档状态                           | 需要旋转时本拍只重建，下一拍再运行       |
| 省流检查       | 判断绑定会话是否有未读消息、是否锁屏或长时间空闲           | 命中后进入三分钟廉价探测                 |
| 维护           | 清理素材池和日志、折叠画像流水、升级旧加密、判断整合与快照 | 阶段超时为 10 分钟                       |
| 每周回顾       | 到期时收集事实并生成周报，失败回落模板                     | 默认保留最近三份                         |
| 采集           | 截屏、读取窗口与环境、增量观察会话                         | 阶段超时为 5 分钟                        |
| 自主闲逛       | 在允许窗口内搜索并写入素材                                 | 受次数、间隔和焦点冷却限制               |
| 补货闲逛       | 话题不足时绕过部分窗口限制补货                             | 仍保留焦点冷却                           |
| 表达与投递     | 过闸门、组装候选、按需看图、决策（含沟通边界排除）、投递、报账与记账 | 无候选或门禁拒绝时沉默                   |
| 收尾           | 正常路径写状态卡；取消与未捕获错误只记审计，不保证更新状态卡 | — |

### 3.2 关键子系统约定

#### 素材池：三层去重与三维配额

素材池同时考虑活跃素材和最近 30 天的归档，归档上限由 `DEDUP_ARCHIVE_MAX` 控制为 50 条。去重分三层：完全一致、归一化后一致、文本相似度足够高；相似度阈值由 `SEED_SIMILARITY_THRESHOLD` 控制为 0.85，实际判重条件为 `similarity > 0.85`。归一化后不足 `DEDUP_SIMILAR_MIN_CHARS`（12 字）的短文本跳过相似度判断，避免标题误撞。

普通入池路径会按来源 `SEED_SOURCE_CAPS`、类目 `SEED_CATEGORY_CAPS` 和全局 `seeds.maxActive` 依次裁剪。B 站来源最多 6 条，单次投递包通常最多带 2 条；非 B 站话题不足时可超过该软上限。同话题素材可以合并，`noMerge` 可豁免。素材使用次数、过期天数和低活跃天数也会影响退役，原因包括已消费、过期、冷板凳、池满、来源超限和已完成。当前 `seeds.restore` 只检查类目与全局上限，不检查来源配额。

#### 沟通边界、候选排除与风格提示

候选排除没有单独开一次模型调用，是在决策轮（反刍备料）里内联完成的。反刍提示词本身会多出一小段「他的沟通边界（只作排除用）」，用途只有一个：告诉模型这轮哪些方向别提。

这一段的内容取自画像 comm 分区，而且只挑同时满足三个条件的条目——`temporal` 为 `stable`、当前有效（未失效）、没有被 `supersededBy` 顶替。至于它算不算「明确负面偏好」，由派生逻辑自己判，不交给模型现场发挥。

判定口径是「约定优先、正则兜底」。`subTopic` 写 `avoid` 的条目直接认，正文不再过筛；其余条目要走一道正则：正文得同时命中回避标记和话题对象词，并且不含行为指令语境词。两条路都走不通就丢掉，宁缺毋滥；读盘或解析出任何异常，一律 fail-open 返回空数组，提示词里就当没有这一段。

条数和长度都有硬顶：最多 `COMM_BOUNDARY_MAX_ITEMS`（5）条，每条 `COMM_BOUNDARY_MAX_CHARS`（60）码点，超长按码点截断并补省略号，不会劈开代理对。这段逻辑集中在 `src/profile/comm-boundary.ts`，是纯函数，不额外读写磁盘。

决策 JSON 在既有的 `{seed_ids, doing}` 之外多一个可选字段 `exclude: [{id, why}]`，`why` 只接受 `offTopic` / `repeat` / `sharp` / `flat` 四个固定枚举码，含义都是「本轮不递」。`src/core/decision-filter.ts` 负责解析与过滤：id 去空白后必须是非空字符串，未知码只作废该条、重复 id 只留第一条；模型没给、字段格式不对、或 id 不属于本轮候选，一律等于没筛（fail-open），不抛错、不补默认码。过滤只作用本轮候选副本，素材池记录、去重与生命周期都不变；剔空后按既有 `silent` 收尾（`reason=no material`，与素材池为空的 `no candidates` 区分），不投递、不计表达额度、不触发不透明重试。

风格提示最多一行、≤ `STYLE_HINT_MAX_CHARS`（15）码点，按固定文案逐级取第一个命中：sharp「轻一点」→ flat「说点有分量的」→ repeat「换个角度」→ offTopic「换个话题」→ 四条都不命中且窗口 idle 时才回落「他这会儿闲，可以多说两句」。这样排序是因为 `src/gate/gate.ts` 在窗口 busy 时直接 SILENT，能进决策轮的只有 idle/unknown，把 idle 排在最前会让四条排除派生提示几乎永不出现；idle 只作兜底。它只进决策轮，不进投递包、不进陪伴会话；没有提示时完全不输出该行，人格仍优先于提示。

排除声明同时落进 `gate.json` 的可选字段 `lastExclude`（`{id, why}` 数组，`why` 必须是合法码、最多 8 条，每跳无条件覆盖），供下一跳派生风格提示；它只表示「那一轮不递」，不删素材池，也不在下一跳继续剔除候选。本轮 `{id, why}` 就缓存在这里（`id` 与 `why` 都保留），但它不进审计日志、不写正文，也不落任何画像原文——审计只记条数与原因计数。

落地按三步走：

- 纯函数层先落地：`src/profile/comm-boundary.ts` 与 `src/core/decision-filter.ts`，随 `cb6df78` 合入。
- 接线其次：提示词加沟通边界段、`decision_exclude` 审计事件、`gate.json` 的 `lastExclude` 落盘，随 `4607f09` 合入。
- 排序后修：styleHint 的优先级在 `7a0fb9f` 改成 claims 优先、idle 兜底，配套用例见 `6ae0c8b`。

#### 五个陪伴 Agent 工具

日常会话共有五个工具，注册在全局层；引擎室被预设白名单挡住，不会直接看到它们。

| 工具 | 动作 / 关键字段 | 关键约束 | 实现 |
| --- | --- | --- | --- |
| `notepad` | `action=write/read/clear`；`text?` | 单格，写新盖旧；同文本保留年龄；上限 160 字；只在投递会话可见 | `src/notepad/tool.ts` |
| `ledger` | `action=add/list/done`；`text?`；`key?` | 与 `corrections` 共用 `ledgerTool` 开关；单条上限 120 字；`done` 接受裸 id 或文本子串，当前取首个匹配且不校验唯一性 | `src/ledger/tool.ts` |
| `corrections` | 同 `ledger` | 同一开关 `ledgerTool`；`done` 表示已复盘并移入归档 | `src/ledger/tool.ts` |
| `excerpt` | `action=add/list/remove`；`text?`；`key?` | 明文；单条上限 300 字；`list` 返回最近 10 条；只增不减除非主动删除 | `src/excerpt/tool.ts` |
| `seed_report` | `spoken=material/heartfelt/silent`；`delivery_id`；`seed_ids?`；`profile_ids?`；`reason?` | `material` 必须给 `seed_ids`；`delivery_id` 必须等于当前投递；`reason` 仅接受“不想说话 / 素材不搭 / 在忙或刚聊过”；超时 15 秒；同号只能报一次 | `src/seeds/report.ts` |

#### 引擎室画像工具

`src/profile/person-tool.ts` 提供 `person_write` 和 `person_read`。`person_write` 只能在画像整合回合调用，一次只接受一条裁决，支持新增、更新、失效、无操作和聊天种子；工具级字段错误会当场返回原因且不写盘，store 级拒绝仍可能写入拒绝流水。`person_read` 只返回画像条目字段，不返回证据原文。

| 工具 / 操作 | 关键字段 | 约束 |
| --- | --- | --- |
| `person_write` 通用 | `op` | 必填；`ADD` / `UPDATE` / `INVALIDATE` / `NOOP` / `CHAT_SEED` |
| `ADD` | `partition`、`topic`、`subTopic`、`content`、`evidenceRefs` | 正常 schema 下前三项必须逐字命中白名单；schema 降级时只校验 partition；`temporal=stable/volatile` 可选；`confidence` 为 0–1 |
| `UPDATE` | `id`、`changes` | `changes` 至少含 `content` 或 `confidence`；`why` 可选；置信度提升受固定 `CONFIDENCE_CAP` 和第二证据约束，`profile.confidenceCap` 当前未接线 |
| `INVALIDATE` | `id`、`evidenceRefs` | stable 条目还必须提供更新的矛盾观察 |
| `NOOP` | — | 表示本轮无画像变化 |
| `CHAT_SEED` | `text`、`topicHint?` | `text` 必填且 ≤60 字，超长会截断；`topicHint` 截断到 24 字；每轮最多 `MAX_CHAT_SEEDS_PER_RUN`（3）条 |
| `person_read` | `partition?`、`keyword?`、`includeInvalidated?`、`limit?` | 默认 20、上限 50；正常注册边界只允许引擎室会话，sessionless 直接调用是测试例外 |

画像工具优先注册在引擎室自己的作用域。旧宿主不支持作用域时，才回退到全局注册，并用声明条件或执行层会话校验限制到正身。创建、复用和轮换三条路径都必须先摘后挂，避免工具叠层。写入工具超时为 5 秒，声明为非并发安全，最终通过 `commitOps` 落盘；轮次边界由 `getTurnContext` 提供。

#### 画像整合：逐条交单，代码拍板

收件箱积压达到 `profile.consolidation.inboxBacklog`，或距上次整合超过 `profile.consolidation.minIntervalHours` 且收件箱非空时，触发一轮画像整合。单飞锁保证不会重叠；提示词只给当前画像字段、观察编号和简短备注，不给原始对话、屏幕正文或完整证据。

模型不再返回一个 JSON 数组，而是在引擎室回合里逐条调用写入工具。每条独立校验、独立提交，一条被拒不会拖垮整轮。`wrote` 只统计成功写入，`noop` 单独统计；只要出现任意一条 `NOOP` 就能结束重试并进入结算。`CHAT_SEED` 只增加 `chatSeeds`，不增加 `wrote` 或 `noop`，因此只提交聊天种子仍可能被当作空交单。两次都没有 `wrote` 或 `noop` 时保留收件箱并记录 `consolidation_empty`。

结算阶段通过 `commitOps([], {age:true})` 执行确定性老化：易变条目到期失效，稳定条目长期低活跃只打标记不删除。结算会移除本轮开始时 drained 的全部观察，不只是操作实际引用的证据；整合期间新到的观察继续保留。

#### 画像快照与时间旅行恢复

画像逻辑历史是唯一权威。为了减少长时间重放的成本，系统会定期把历史记录折叠成快照：未折叠记录达到 `SNAPSHOT_THRESHOLD`（5000 条），或当天还没有快照但已经产生新记录时触发。这样即使某天没有画像变化，也会留下一个可还原的基点。

每次折叠会保留一份当前快照和一份带时间的历史快照；同一天只保留最后一次历史快照。历史快照默认保留 30 天，由 `profile.retentionDays` 控制，合法范围为 `0 < days <= 3650`，可为小数。这项配置只从用户策略读取，没有进入核心策略类型和工厂默认，面板也没有编辑入口。裁剪只在成功折叠后执行，降低保留值不会立即删除旧快照。

恢复时先找到目标时间之前最近的快照，再重放其后直到目标时间为止的记录，最后只更新画像投影，不改动原始流水。`profile restore --at <ISO>` 在正式恢复前会保留当前画像副本；当前实现是 UTF-8 密文文本副本，不保证字节级一致。`--dry-run` 只计算差异，不写文件。目标时间已经是最新状态且条目 id/content 集合无差异时，不会产生实际写入。

由于恢复有意不改动流水，恢复后的投影可能与流水的最新状态不同，`profile verify` 会按归一化后的语义比较报告差异；`profile rebuild` 可重新以流水为准生成最新投影。

#### 会话闸门

会话闸门负责识别归档会话、子代理和坏会话。归档会话与子代理首次出现就被摘绑；坏会话和真正拉起失败共享 `settings/state.json` 中的振数账本，达到 `BROKEN_STRIKES_TO_REMOVE`（3 拍）自动解绑，完整通过一次即清零。裁决结果由 `SESSION_GATE_TTL_MS` 缓存 60 秒，同一跳的观察与投递复用缓存，避免重复探测和重复审计。

心事匣和状态栏使用 `checkDeliverySession` 做被动投递检查：先过健康闸门，再要求会话已绑定且 `deliver: true`。被动检查不增加振数。

#### 报账锁与事实沉默

报账编号 `delivery_id` 必须存在且等于当前素材包编号。重复检查与追加在 `withFileLock` 的同一个临界区完成，避免并发重复入账。编号未知或重复会被拒绝；锁超时和写失败在审计后抛给宿主。

是否沉默由 `reconcileReply` 按回合事实裁决，而不是以 Agent 的自报为准。正文为空或只有沉默声明行时，只有正常完成的回合才允许记事实沉默；失败型结束一律走表达失败。报账口径与事实不符时记录 `spoken_mismatch`，并以事实为准。

开启 `concludeSilentTurn` 后，Agent 可以通过 `concludeTurn()` 请求宿主结束空回合；最终仍以宿主回合事件为准。四道检查全部通过才记正常收尾，否则保留“取不到正文”的故障线。

#### 账本与错题本归档

账本和错题本都只保留活页，`markDone` 先把完成项追加进归档，再改写活页，因此崩溃时不会丢完成记录。归档去重覆盖同章重放、`RETRY_WINDOW_MS`（10 分钟）重试、`RETRY_WALL_GRACE_MS`（1 小时）夏令时墙钟差和 `FUTURE_GRACE_MS`（24 小时）未来日期宽限。

首次运行会把旧活页中的完成行搬进归档，并在 `settings/state.json` 写入迁移标记前完成备份。已知限制是时区向东移动时，墙钟差可能让同一次完成产生两行；当前不扩大去重窗口，周报可能多计一次。

三本明文册子（`ledger`、`corrections`、`excerpt`）在运行时均无内存缓存，写路径统一持 `.lock` 跨进程文件锁并经 `fsync` 原子替换落盘。仓库通过 `src/mcp/books-server.ts` 与 `antigravity/` 插件目录额外提供轻量 `stdio` MCP 入口，供 Antigravity 等外部宿主实时共用同一 `dataDir` 下的三本册子；绑定心跳节拍或单进程事务边界的 `notepad`、`seed_report` 与 `projects` 不在跨宿主 MCP 暴露范围内。

#### 原生看图

读图支持 `native` / `modlens` / `auto` 三种模式，优先级为插件配置、面板设置、视觉配置文件，最后回退自动模式。原生模式先通过 `inputModalities` 探测模型是否支持图片，再依次调用 `attachments.saveImage`、`createUserMessage` 和 `followup`；任何原生失败在自动模式下都会回退 ModLens。ModLens 默认使用 `openai` 提供方，超时由 `VISION_TIMEOUT_MS` 控制为 120 秒。

错误文本会清洗截图路径和数据目录片段，长度由 `VISION_ERROR_MAX` 限制为 160 字，解密截图用完即焚。原生图片会进入宿主附件库并发送给模型提供方，附件库没有插件侧清理接口，这是与 ModLens 路径不同的隐私边界。

#### B 站源、周报与状态栏

B 站源独立于心跳主循环，由 `BILI_FETCH_INTERVAL_MS` 控制为每两小时最多拉一次。它过滤不足 90 秒、直播间和进度低于 10% 的记录，同一视频 24 小时内不重复入池；素材有效期由 `BILI_SEED_TTL_DAYS` 控制为 2 天。登录态优先从加密存储读取，也允许通过 `sources.bilibili.cookieFile` 配置外部凭据文件。

素材文案本身不带时间词（2026-12-13 修正）：入池文本固定为「他看完了《X》」或「《X》他看到第 N 分钟」，新鲜度由接口的 `view_at` 写成 `seed.observedAt`，再在组包时由 `freshnessNote` 算成「约 N 分钟／小时／天前」。素材可在池里躺满 2 天，所以固定写成「刚看完」等于凭模板断言，不是事实；`view_at` 缺失时不附加任何时间说明。

周报由 `WEEKLY_INTERVAL_MS` 控制为七天滚动周期，首个可用的 weekly phase 建立锚点后一周生成首份。模型失败时回落到确定性模板，默认通过 `weekly.keepReports` 只保留最近三份；裁剪只在生成新周报后执行，降低保留值不会立即删除旧周报。

状态栏只在投递会话渲染，分两条轨道：支持 `in-history` 能力的模型走 Track A（审计值 `system-prompt`），只显示稳定场景标签；其余走 Track B（审计值 `pre-step`），通过 `renderStatusText` 渲染备注，专注模式备注包含具体时间。时间注入仍只发生在 `step===1` 的用户回合，并受节流控制；子代理跳过。

## 4. 参数与配置去哪里查

配置分四层，但不同字段的优先级并不完全相同。日常使用优先改面板；只有部署固定、跨机器迁移或需要覆盖工厂策略时，才需要直接编辑配置文件。

| 字段组 | 当前优先级与行为 |
| --- | --- |
| `intervalMin`、`maxDailySend` | 工厂策略 < 用户策略 < `ui.json` < 宿主插件配置 |
| `timeInjectMin`、`statusbar`、`idleMode`、`tokenSaver` | 启动时取 `ui.json ?? config`；存在 `settings` 服务时，宿主配置可通过 `applySettingsOverrides()` 再次覆盖 |
| `visionEngine` | 宿主插件配置 > `ui.json` > `settings/vision.json` > `auto` |
| `concludeSilentTurn` | 只读 `ui.json`，没有宿主配置覆盖 |
| `quietStart`、`quietEnd`、`psyEnabled` | 面板保存到用户策略层，不写入 `ui.json` |

当前实现有一个接线缺口：启动时只有 `intervalMin` 和 `maxDailySend` 从 `ui.json` 同步回策略；持久化的 `ui.idleMode` 或宿主 `config.idleMode` 都需要可选 `settings` 回调才能同步到 `policy.heartbeat.idleMode`。因此无该服务时，空闲模式可能看起来已开启，但实际兜底仍关闭。

### 4.1 宿主插件配置

宿主配置决定数据目录、插件身份和少量全局行为。配置 schema 定义在 `src/index.ts`，包内 `cordis.patch.yml` 只插入插件声明；预设改为运行时注册，避免预设包被重复实例化。要固定数据目录，在用户自己的 DSH 配置文件中覆盖插件配置即可。

| 设置（字段）                    | 默认        | 说明                                                        |
| ------------------------------- | ----------- | ----------------------------------------------------------- |
| 数据目录（`dataDir`）           | 空          | 空值使用 DSH 用户目录下的默认位置；显式目录优先且不自动搬迁 |
| 心跳间隔（`intervalMin`）       | 0           | 0 表示使用策略层，非 0 覆盖策略层                           |
| 每日上限（`maxDailySend`）      | 0           | 0 表示使用策略层，非 0 覆盖策略层                           |
| 引擎室预设（`agentPreset`）     | `heartbeat` | 引擎室挂载的预设标识                                        |
| 安装预设（`installPreset`）     | 开启        | 是否注册并写入预设；已有 composition 不覆盖，缺失时修复 |
| 时间注入间隔（`timeInjectMin`） | 未设置      | 缺省 25 分钟；0 关闭                                        |
| 时区（`timeZone`）              | 空          | 空值使用系统本地时区                                        |
| 状态栏（`statusbar`）           | 未设置      | 只有显式开启才启用                                          |
| 空闲模式（`idleMode`）          | 未设置      | 素材池为空时用画像话题兜底                                  |
| 省流模式（`tokenSaver`）        | 未设置      | 无活动时暂停表达评估                                        |
| 账本工具（`ledgerTool`）        | 开启        | 账本与错题本共用开关                                        |
| 报账工具（`seedReportTool`）    | 开启        | 是否注册投递报账工具                                        |
| 心事匣工具（`notepadTool`）     | 开启        | 是否注册心事匣工具                                          |
| 摘抄本工具（`excerptTool`）     | 开启        | 是否注册摘抄本工具                                          |
| 额外工具（`extraTools`）        | 空          | 逗号分隔；只放行实际存在的全局工具                          |
| 读图引擎（`visionEngine`）      | 空          | 空值依次读取面板、视觉配置，最后回退自动模式                |

### 4.2 面板运行时设置

面板设置由 `src/config/ui-config.ts` 净化并保存，面板通过 `src/rpc.ts` 的 `config.set` 修改。修改后通常下一跳生效，间隔例外，会立即重排定时器。这里没有插件总开关，也没有单独的截屏开关；进入采集阶段时每拍都会截图，读图只在准备表达时运行。

| 设置（字段） | 默认 | 说明 |
| --- | --- | --- |
| 心跳间隔（`intervalMin`） | 60 分钟 | 1–1440 分钟 |
| 每日上限（`maxDailySend`） | 10 | 1–50 |
| 时间注入间隔（`timeInjectMin`） | 25 分钟 | 0–1440；0 关闭 |
| 状态栏（`statusbar`） | 关 | 是否显示心跳状态 |
| 空闲模式（`idleMode`） | 关 | 空池时使用画像话题 |
| 省流模式（`tokenSaver`） | 关 | 离开或锁屏时暂停 |
| 读图引擎（`visionEngine`） | 空 | 自动、原生或 ModLens |
| 静默收尾（`concludeSilentTurn`） | 关 | 实验性功能，允许请求宿主结束空回合 |

安静时段的起止时间（`quietStart` / `quietEnd`）和心理分区开关（`psyEnabled`）也由面板保存，但写入用户策略层，不写入运行时设置。

### 4.3 用户策略

策略层由 `src/config/schema.ts` 定义和校验，`src/config/load.ts` 负责把 `settings/policy.json` 深度合并到出厂 `config/policy.json`。它控制心跳节奏、表达分寸、素材生命周期、画像整合和保留周期；用户文件可以只写局部字段。

**心跳与表达**

| 设置（字段）                                       | 默认        | 说明                   |
| -------------------------------------------------- | ----------- | ---------------------- |
| 心跳间隔（`heartbeat.intervalMin`）                | 60 分钟     | 1–1440 分钟            |
| 间隔抖动（`heartbeat.intervalJitterPct`）          | 20%         | 0–50%；0 关闭          |
| 空闲模式（`heartbeat.idleMode`）                   | 关          | 工厂默认值             |
| 归档旋转后的正身（`heartbeat.archiveRotatedHome`） | 开 | 是否自动归档旧引擎室；关闭后旧会话仍保留但可能继续显示在侧栏 |
| 每日上限（`gate.maxDailySend`）                    | 10          | 本地自然日重置         |
| 冷却间隔（`gate.cooldownMinutes`）                 | 30 分钟     | 两次主动搭话的最短间隔 |
| 安静时段（`gate.quietHours`）                      | 01:00–08:00 | 支持跨午夜，左闭右开   |

**闲逛与素材**

| 设置（字段）                                | 默认                               | 说明                   |
| ------------------------------------------- | ---------------------------------- | ---------------------- |
| 闲逛窗口（`browse.windows`）                | 11:00–15:00、17:00–21:00           | 本地时间               |
| 闲逛最小间隔（`browse.minIntervalHours`）   | 4 小时                             | 必须大于 0             |
| 单次访问素材数（`browse.maxSeedsPerVisit`） | 4                                  | 至少 1                 |
| 活跃池上限（`seeds.maxActive`）             | 30                                 | 至少 1                 |
| 素材存活天数（`seeds.ttlDays`）             | 新闻 3、粉丝 14、场景 60、约定 90  | 按标签区分             |
| 冷板凳天数（`seeds.coldBenchDays`）         | 21                                 | 从未使用素材到期后归档 |
| 归档上限（`seeds.archiveCap`）              | 50                                 | 至少 1                 |
| 使用后退役次数（`seeds.retireAfterUsed`）   | 2                                  | 非 chat 素材使用多少次后退役；chat 固定 1 次 |
| 打分权重（`seeds.scoreWeights`）            | 新鲜度 0.4、未使用 0.3、置信度 0.3 | 候选排序               |

**画像与观察**

| 设置（字段） | 默认 | 说明 |
| --- | --- | --- |
| 整合最小间隔（`profile.consolidation.minIntervalHours`） | 12 小时 | 距上次整合的最短时间 |
| 收件箱触发阈值（`profile.consolidation.inboxBacklog`） | 30 | 积压达到该值触发整合 |
| 单分区条目上限（`profile.partitionCap`） | 50 | 至少 1 |
| 单轮写入配额（`profile.maxOpsPerRun`） | 10 | 至少 1 |
| 来源置信度上限（`profile.confidenceCap`） | 聊天 0.6、屏幕 0.4、浏览 0.4 | 当前未接线；实际使用 `CONFIDENCE_CAP`，另含手工 1.0、账本 0.6 |
| 易变条目到期（`profile.volatileDays`） | 14 天 | 至少 1 |
| 稳定条目低活跃标记（`profile.stableLowActivityDays`） | 180 天 | 至少 1 |
| 心理分区（`profile.psyEnabled`） | 关 | 是否允许写入 |
| 单条观察摘录（`observe.maxChars`） | 80 字 | 20–2000 |
| 单跳单会话观察数（`observe.perBeat`） | 10 | 1–100 |
| 自动跟随观察（`bindings.autoObserve`） | 关 | 布尔；打开后当前会话自动加入观察，焦点移动时释放上一条自动绑定 |

**周报、保留与来源**

| 设置（字段） | 默认 | 说明 |
| --- | --- | --- |
| 自动周报（`weekly.enabled`） | 开 | 是否启用 |
| 周报保留（`weekly.keepReports`） | 3 份 | 1–52 |
| 环境脉冲保留（`retention.envPulseHours`） | 48 小时 | 日志清理使用 |
| 审计日志保留（`retention.decisionLogDays`） | 30 天 | 日志清理使用 |
| B 站源（`sources.bilibili.enabled`） | 有凭据时开启 | 可显式关闭 |
| B 站外部凭据文件（`sources.bilibili.cookieFile`） | 未设置 | 加密登录态不可用时的回退 |

快照保留天数（`profile.retentionDays`）是特例：默认 30 天，合法范围为 `0 < days <= 3650`，可为小数；只从用户策略读取，不在核心策略类型、工厂默认或面板字段中。非法值回退默认值，当前快照永不删除。

兴趣文件中的浏览日程会覆盖策略层的对应值，包括窗口、最小间隔、单焦点素材数、每日次数、单次焦点数和焦点冷却天数。用户首次编辑会继承工厂兴趣文件，之后整体替换。

### 4.4 源码内部约束

有些值刻意不暴露成配置，用于保护调度、锁和资源边界。修改它们前应先确认对应测试。

| 常量 | 当前值 | 实现位置 | 说明 |
| --- | --- | --- | --- |
| `HOME_ROTATE_EVENT_COUNT` | `3000` | `src/core/orchestrator/home/agent-runtime.ts` | 引擎室主动旋转阈值 |
| `IDLE_WAIT_TIMEOUT_MS` | `240_000` | `src/core/orchestrator/turn.ts` | 引擎室回合等待空闲默认超时 |
| `EXPRESSION_IDLE_WAIT_MS` | `600_000` | `src/core/orchestrator/delivery.ts` | 表达回合等待目标空闲上限 |
| `BEAT_WATCHDOG_MS` | `2_700_000` | `src/core/orchestrator/beat.ts` | 单跳看门狗 |
| `MAINTENANCE_TIMEOUT_MS` | `600_000` | `src/core/orchestrator/beat.ts` | 维护阶段超时 |
| `COLLECT_TIMEOUT_MS` | `300_000` | `src/core/orchestrator/beat.ts` | 采集阶段超时 |
| `WANDER_TIMEOUT_MS` | `900_000` | `src/core/orchestrator/beat.ts` | 闲逛 / 补货阶段超时 |
| `TOKEN_SAVER_IDLE_SECONDS` | `1800` | `src/core/orchestrator/beat.ts` | 省流空闲阈值 |
| `TOKEN_SAVER_WAKE_MS` | `180_000` | `src/core/orchestrator/beat.ts` | 省流唤醒探测间隔 |
| `SESSION_GATE_TTL_MS` | `60_000` | `src/core/session-gate.ts` | 会话闸门缓存 |
| `BROKEN_STRIKES_TO_REMOVE` | `3` | `src/core/session-gate.ts` | 坏会话自动解绑振数 |
| `REPORT_KEEP` | `400` | `src/seeds/report.ts` | 报账环上限 |
| `RETRY_WINDOW_MS` | `600_000` | `src/ledger/ledger.ts` | 归档去重重试窗口 |
| `RETRY_WALL_GRACE_MS` | `3_600_000` | `src/ledger/ledger.ts` | 夏令时墙钟宽限 |
| `FUTURE_GRACE_MS` | `86_400_000` | `src/ledger/ledger.ts` | 未来章宽限 |
| `DEDUP_ARCHIVE_MAX` | `50` | `src/seeds/pool.ts` | 去重归档上限 |
| `DEDUP_SIMILAR_MIN_CHARS` | `12` | `src/seeds/pool.ts` | 相似度去重最短文本 |
| `SEED_CATEGORY_CAPS` | topic 16 / chat 14 | `src/seeds/pool.ts` | 类目配额 |
| `SEED_SOURCE_CAPS` | bilibili 6 | `src/seeds/pool.ts` | 来源配额 |
| `SEED_SIMILARITY_THRESHOLD` | `0.85` | `src/seeds/pool.ts` | Dice 近似去重阈值 |
| `BILI_TOPIC_SOFT_CAP` | `2` | `src/core/material.ts` | 单包 B 站素材软上限 |
| `BUDGET_CHARS` | `6000` | `src/profile/digest.ts` | 处境摘要总预算 |
| `SNAPSHOT_THRESHOLD` | `5000` | `src/profile/snapshot.ts` | journal 折叠阈值 |
| `SNAPSHOT_RETENTION_DAYS` | `30` | `src/profile/snapshot.ts` | 快照归档默认保留 |
| `VISION_TIMEOUT_MS` | `120_000` | `src/screen/vision.ts` | 看图回合超时 |
| `VISION_ERROR_MAX` | `160` | `src/screen/vision.ts` | 错误脱敏后长度 |
| `BILI_FETCH_INTERVAL_MS` | `7_200_000` | `src/sources/bilibili.ts` | B 站拉取最小间隔 |
| `BILI_SEED_TTL_DAYS` | `2` | `src/sources/bilibili.ts` | B 站素材有效期 |
| `REFILL_TOPIC_THRESHOLD` / `REFILL_MAX_PER_DAY` | `4` / `2` | `src/browse/browse.ts` | 补货触发与日上限 |
| `WEEKLY_INTERVAL_MS` | `604_800_000` | `src/weekly/report.ts` | 周报锚点间隔 |
| `MAX_CHAT_SEEDS_PER_RUN` | `3` | `src/profile/consolidate.ts` | 单轮聊天种子上限 |
| `COMM_BOUNDARY_MAX_ITEMS` / `COMM_BOUNDARY_MAX_CHARS` | `5` / `60` | `src/profile/comm-boundary.ts` | 沟通边界条数与单条码点上限 |
| `STYLE_HINT_MAX_CHARS` | `15` | `src/core/decision-filter.ts` | 风格提示单行码点上限 |

`TURN_TIMEOUT_MS` 虽有声明但当前未被引用；引擎室回合实际走 `IDLE_WAIT_TIMEOUT_MS`，表达回合走 `EXPRESSION_IDLE_WAIT_MS`。

### 4.5 RPC 与 CLI 接口

面板通过同一个 JSON-RPC 路由访问插件，共 33 个端点，按业务分组如下。

| 分组       | 端点                                                                                                              |
| ---------- | ----------------------------------------------------------------------------------------------------------------- |
| 状态与配置 | `status`、`config.get`、`config.set`                                                                              |
| 会话与专注 | `sessions.list`、`bindings.get`、`bindings.add`、`bindings.remove`、`focus.status`、`focus.pause`、`focus.resume` |
| 素材       | `seeds.list`、`seeds.archive`、`seeds.restore`、`seeds.delete`                                                    |
| B 站       | `bili.status`、`bili.login.start`、`bili.login.poll`                                                              |
| 兴趣       | `interests.list`、`interests.add`、`interests.remove`、`interests.setWindows`                                     |
| 画像       | `profile.digest`、`profile.partitions`、`profile.export`                                                          |
| 书籍       | `ledger.open`、`ledger.openDone`、`corrections.open`、`corrections.openDone`、`excerpt.open`                      |
| 周报       | `weekly.list`、`weekly.get`                                                                                       |
| 迁移       | `migrate.export`、`migrate.import`                                                                                |

宿主 API 闸门缺失时，只开放状态、读取配置、会话列表、绑定列表和周报列表五个低敏端点，其余端点失败关闭。

命令行提供 18 个一级子命令：`status`、`seeds`、`ledger`、`corrections`、`excerpt`、`weekly`、`logs`、`browse`、`focus`、`notify`、`profile`、`vault`、`burn`、`migrate`、`sessions`、`bind`、`preset`、`bili`。完整参数通过命令帮助查看。

## 5. 错误日志怎么看、怎么查

### 5.1 日志位置与查看方式

核心轨迹写入数据目录下的 `logs/heartbeat.jsonl`，环境脉冲单独写入 `logs/envpulse.jsonl`。维护阶段会自动清理：环境脉冲默认保留 48 小时，核心日志默认保留 30 天。

先看工作区状态，再预览清理操作，最后才决定是否执行。CLI 没有直接查看末尾若干行的参数，可以使用系统命令读取。

```bash
# 当前工作区路径与策略摘要
node dist/cli/index.js status

# 预览 / 执行日志保留清理
node dist/cli/index.js logs cleanup --dry-run
node dist/cli/index.js logs cleanup

# 看最近 30 条审计
tail -n 30 ~/.dsh/heartbeat-data/logs/heartbeat.jsonl

# 只看错误与失败
grep -E '"event":"([^"]*_failed|[^"]*_error|beat_watchdog|beat_aborted)"' ~/.dsh/heartbeat-data/logs/heartbeat.jsonl | tail -n 20

# 看为什么没搭话
grep -E '"event":"(silent|spoke|spoke_failed|spoke_deferred)"' ~/.dsh/heartbeat-data/logs/heartbeat.jsonl | tail -n 20
```

### 5.2 审计日志速查

每行至少包含时间戳和事件名。日志允许原因码、ID、计数、耗时、脱敏诊断字段，以及 `spoke` 的实际发声文本摘要（最多 80 字）；不记录完整聊天正文、画像正文、窗口标题、截图路径、Cookie、SESSDATA 或口令。

排障时不要从完整日志开头逐行读。先按事件名过滤，再看原因字段；多数“没说话”的情况都能在 `silent` 的 `reason` 中找到答案。

#### A. 启动、调度与单跳控制

| 事件                                              | 含义                                  |
| ------------------------------------------------- | ------------------------------------- |
| `plugin_init`                                     | 工作区初始化完成                      |
| `data_dir_relocated` / `data_dir_relocate_failed` | 旧包内数据搬迁成功 / 失败             |
| `preset_register` / `preset_install`              | 预设注册 / 写入文件系统               |
| `rpc_registered` / `rpc_host_gate_missing`        | RPC 就绪 / 宿主闸门缺失，进入只读模式 |
| `orchestrator_started` / `orchestrator_disposed`  | 调度器启动 / 卸载                     |
| `interval_changed` / `interval_scheduled`         | 间隔改变 / 下一次抖动延迟排定         |
| `beat_start`                                      | 单跳开始                              |
| `phase_done`                                      | 维护、采集、闲逛或补货阶段完成        |
| `beat_watchdog`                                   | 单跳超过 45 分钟，被取消              |
| `beat_aborted`                                    | 看门狗、宿主关闭或阶段超时导致取消    |
| `beat_error`                                      | 未捕获的单跳错误                      |
| `beat_agentless`                                  | 引擎室暂不可用，本拍只跑本地阶段      |
| `token_saver_resumed`                             | 省流结束，恢复正常心跳                |
| `status_written` / `status_write_failed`          | 状态卡写入结果                        |
| `turn_concluded`                                  | 空回合正常收尾                        |
| `turn_extraction_empty`                           | 回合结束但取不到正文的故障线          |

#### B. 为什么没说话

`silent` 的原因值就是第一排查入口。

| 原因                                   | 含义                           |
| -------------------------------------- | ------------------------------ |
| `focus-mode`                           | 专注模式暂停中                 |
| `token-saver`                          | 无活动省流命中                 |
| `home rotated, next beat starts fresh` | 引擎室刚旋转，本拍休息         |
| `no candidates`                        | 无候选素材且未启用空闲模式     |
| `quiet hours`                          | 当前在安静时段                 |
| `busy window (<why>)`                  | 前台忙碌进程或全屏游戏         |
| `master actively typing (front=<cls>)` | 用户正在活跃输入               |
| `daily cap reached (<cap>)`            | 今日表达额度已满               |
| `cooldown <N>min left`                 | 冷却未结束                     |
| `正文为空` / `正文只有沉默行`          | 回合正常结束但事实无发声       |
| `报账沉默:<reason>`                    | Agent 自报沉默且事实一致       |
| `按事实记沉默(...)`                    | 报账口径与事实不符，以事实为准 |

失败型回合不会进入 `silent`，而是进入 `spoke_failed`。常见原因包括目标回合被阻断、失败、中止、达到 token 上限、分叉、回合结束状态未知，以及非中文输出被丢弃。

决策轮输出若呈工具调用标记形状（无左花括号，且含全角竖线或 `parameter name=`），单独记 `decision_markup`，按延后/沉默处理，不记 `spoke_failed`，也不计入周报普通 `silent` 计数；审计只保留输出长度与两个形态标志，不记录正文、参数值或任何画像原文。

决策轮给出 `exclude` 时另记 `decision_exclude`：`dropped` 是本轮剔除的候选条数，`why` 是原因码到条数的计数，`invalid` 仅在存在 id 越权（不在本轮候选里）被丢弃的条目时写入（为 0 时该字段不出现）；不记录素材 id 列表、正文或任何画像原文。剔除后候选为空时按既有 `silent` 收尾（`reason=no material`），与素材池为空时的 `no candidates` 区分，不投递也不计表达额度。

#### C. 投递、报账与陪伴会话

| 事件                                                                       | 含义                             |
| -------------------------------------------------------------------------- | -------------------------------- |
| `delivered`                                                                | 素材包已送达陪伴会话             |
| `spoke`                                                                    | 陪伴 Agent 完成表达              |
| `deliver_target_preset` / `deliver_target_live` / `deliver_target_resumed` | 目标预设、活会话复用或恢复成功   |
| `deliver_target_resume_failed`                                             | 恢复失败，累计不可达振数         |
| `deliver_target_released` / `deliver_target_release_failed`                | 临时目标释放结果                 |
| `session_skipped`                                                          | 归档、子代理或坏会话被跳过       |
| `binding_auto_removed` / `binding_auto_remove_failed`                      | 自动摘绑结果                     |
| `no_deliver_target`                                                        | 绑定存在但全部被闸门拒绝         |
| `spoke_fallback`                                                           | 无活目标，声音回落引擎室         |
| `spoke_deferred`                                                           | 目标忙碌，本跳延后               |
| `spoke_late`                                                               | 已超时但已有正文，或二次复查失败 |
| `spoke_failed`                                                             | 投递或表达失败                   |
| `report_missing` / `report_read_failed`                                    | 漏报账 / 报账环读取失败          |
| `report_rejected`                                                          | 编号不符、重复、锁超时或写失败   |
| `spoken_mismatch`                                                          | 报账口径与正文事实不符           |
| `conclude_silent_requested` / `conclude_silent_failed`                     | 静默收尾请求结果                 |
| `decision_deferred`                                                        | 决策轮超时                       |
| `decision_markup`                                                          | 决策轮输出工具调用标记，延后处理 |
| `decision_exclude`                                                         | 决策轮排除本轮候选，只记条数与原因 |
| `expression_dropped` / `expression_dropped_streak`                         | 素材丢弃与连续告警               |
| `idle_fallback`                                                            | 空包走画像话题兜底               |
| `notepad_blocked` / `notepad_dropped`                                      | 心事匣越权拒绝 / 旧便签丢弃      |
| `notepad_read_failed` / `notepad_write_failed`                             | 心事匣读写失败                   |
| `preference_record_failed`                                                 | 话题偏好记账失败                 |

#### D. 引擎室生命周期

| 事件                                                            | 含义                                     |
| --------------------------------------------------------------- | ---------------------------------------- |
| `agent_reuse_live`                                              | 复用内存活实例                           |
| `agent_resume_start` / `agent_resume_ok`                        | 从磁盘恢复开始 / 成功                    |
| `agent_resume_failed` / `agent_resume_permanent`                | 瞬态恢复失败 / 永久损坏                  |
| `agent_create_start` / `agent_create_ok`                        | 新建引擎室                               |
| `agent_deferred` / `agent_acquire_failed`                       | 获取失败与退避                           |
| `agent_cache_discarded`                                         | 缓存句柄作废                             |
| `home_rotate_start` / `home_rotate_done` / `home_rotate_failed` | 自动旋转开始 / 完成 / 失败               |
| `home_rotate_archive`                                           | 旧正身归档结果                           |
| `home_reset`                                                    | 手动重置正身                             |
| `tool_policy`                                                   | 引擎室工具白名单生效                     |
| `person_tool_registered`                                        | 画像工具按作用域、全局条件或全局闸门注册 |
| `person_tool_when_unsupported`                                  | 旧宿主不支持声明层条件                   |
| `person_tool_register_failed`                                   | 画像工具注册失败                         |
| `person_tool_fallback_already`                                  | 回退注册幂等守卫命中                     |
| `person_blocked`                                                | 非引擎室会话调用画像工具被拒绝           |

#### E. 素材、闲逛、B 站与画像

| 事件                                           | 含义                                                 |
| ---------------------------------------------- | ---------------------------------------------------- |
| `seed_added`                                   | 素材入池或合并                                       |
| `seed_retired`                                 | 素材因消费、过期、冷板凳、池满、来源超限或完成而退役 |
| `seed_duplicate`                               | 完全一致、归一化一致或相似度去重命中                 |
| `seed_archive_trimmed`                         | 归档区超限裁剪                                       |
| `seed_restored` / `seed_deleted`               | 恢复 / 删除素材                                      |
| `wander` / `refill_wander`                     | 闲逛 / 补货完成                                      |
| `wander_parse_error`                           | 闲逛返回内容不合法                                   |
| `bili_login`                                   | B 站扫码登录结果                                     |
| `consolidation`                                | 画像整合成功                                         |
| `consolidation_empty`                          | 两次空轮次，收件箱保留                               |
| `consolidation_turn_context_busy`              | 画像轮次上下文未能建立                               |
| `inbox_locked`                                 | 收件箱锁冲突，观察保留                               |
| `profile_schema_fallback`                      | 画像结构回退                                         |
| `profile_op`                                   | 单条画像操作落盘，不含正文                           |
| `profile_snapshot` / `profile_snapshot_failed` | 流水折叠结果                                         |
| `profile_snapshot_pruned`                      | 过期历史快照裁剪                                     |
| `observed` / `observe_error`                   | 会话观察结果                                         |
| `binding_auto_focus`                           | 自动跟随绑定：`sessionId`、`bound`、`released`       |
| `binding_auto_release`                         | 关闭自动跟随时释放：`reason`、`released`              |
| `cursor_format_discarded`                      | 旧游标格式作废                                       |
| `weekly_anchored` / `weekly_skipped`           | 周报锚点建立 / 跳过                                  |
| `weekly_generated`                             | 周报生成                                             |
| `weekly_llm_failed` / `weekly_failed`          | 模型失败回落 / 周报失败                              |
| `weekly_pruned`                                | 周报保留裁剪                                         |
| `weekly_anchor_corrupt`                        | 周报锚点损坏                                         |
| `pulse`                                        | 环境脉冲，位于独立日志                               |

#### F. 账本、错题本与屏幕视觉

| 事件                                                 | 含义                               |
| ---------------------------------------------------- | ---------------------------------- |
| `book_done_deduped`                                  | 归档去重吞掉一次重复完成           |
| `ledger_done_migrated` / `corrections_done_migrated` | 首跑迁移完成行                     |
| `book_done_migration_failed`                         | 首跑迁移失败                       |
| `screen_vision`                                      | 桌面读图结果，不记画面、标题或路径 |
| `vision_engine_invalid`                              | 非法读图引擎值被忽略               |
| `vision_modality_probe_failed`                       | 原生图片能力探测失败               |

#### G. 面板、配置与维护

| 事件                                       | 含义                                |
| ------------------------------------------ | ----------------------------------- |
| `ui_config_set`                            | 面板设置保存                        |
| `interests_edit` / `interests_edit_failed` | 兴趣编辑结果                        |
| `${name}_tool_when_unsupported` / `${name}_tool_registered` / `${name}_tool_register_failed` | `notepad` 支持 when 三态；其他工具通常只有 registered / register_failed 两态 |
| `focus_paused` / `focus_resumed`           | 命令行专注操作；面板 RPC 不写这两条 |
| `statusbar_skipped` / `statusbar_track`    | 状态栏跳过 / 轨道选择               |
| `time_inject_skipped` / `time_injected`    | 时间注入门控                        |
| `migrate_export` / `migrate_import`        | 口令迁移结果                        |
| `retention`                                | 命令行日志清理                      |
| `vault_upgraded` / `vault_upgrade_failed`  | 旧加密升级结果                      |

`burn` 的焚毁事件写入画像流水，不写入核心审计日志。

### 5.3 审计关键字段索引

事件名说明“发生了什么”，字段说明“当时的具体状态”。下表按排障用途列出常用字段，完整字段以源码中的 `appendAuditLine` 调用为准。

| 事件 / 分组 | 关键字段 | 排障用途 |
| --- | --- | --- |
| `plugin_init` | `dataDir` | 确认实际工作区 |
| `data_dir_relocated` | `from`、`to`、`files`、`bytes`、`warnings`、`leftovers` | 核对旧数据搬迁结果 |
| `data_dir_relocate_failed` | `stage`、`problems` | 定位搬迁失败阶段 |
| `preset_register` / `preset_install` | `action`、`id` | 确认预设注册或自装 |
| `rpc_registered` | `route` | 确认 RPC 路由 |
| `rpc_host_gate_missing` | `detail`、`allowed` | 确认宿主闸门缺失与只读白名单 |
| `orchestrator_started` / `orchestrator_disposed` | `intervalMin`、`beatCancelled` | 确认调度器生命周期 |
| `interval_changed` / `interval_scheduled` | `intervalMin`、`jitterPct`、`delayMs` | 确认间隔与抖动 |
| `beat_start` | `trigger` | 区分 `startup` / `interval` / `wake` / `retry` |
| `phase_done` | `phase` | 确认维护、采集、闲逛或补货阶段 |
| `beat_watchdog` | `reason` | 定位单跳卡死原因 |
| `beat_aborted` | `stage`、`why`、`error?` | 区分主动取消与真实错误 |
| `beat_error` | `error` | 查看未捕获异常 |
| `token_saver_resumed` | `via`、`heldMin`、`checks?` | 确认省流恢复路径 |
| `status_written` / `status_write_failed` | `scene`、`error` | 确认状态卡写入 |
| `turn_concluded` | `label`、`kind`、`window` | 确认空回合正常收尾 |
| `turn_extraction_empty` | `label`、`window`、`turnError?` | 定位取不到正文的故障 |
| `silent` | `reason`、`until?`、`turnEndKind?`、`reportedSpoken?` | 第一排障入口 |
| `delivered` | `sessionId` | 确认陪伴会话 |
| `spoke` | `text≤80`、`seeds`、`profile_ids`、`source`、`spoken`、`reason?`、`reportedSpoken?` | 对账实际发声与素材 |
| `deliver_target_preset` | `sessionId`、`policy` | 确认投递目标预设 |
| `deliver_target_live` / `deliver_target_resumed` | `sessionId`、`model?` | 确认活会话复用或恢复 |
| `deliver_target_resume_failed` | `sessionId`、`error` | 定位恢复失败 |
| `deliver_target_released` / `deliver_target_release_failed` | `sessionId`、`error?` | 确认临时目标释放 |
| `session_skipped` | `sessionId`、`reason` | 确认归档、子代理或坏会话 |
| `binding_auto_removed` / `binding_auto_remove_failed` | `sessionId`、`reason`、`error?` | 确认自动摘绑 |
| `no_deliver_target` | `targets` | 查看被拒绝的绑定目标 |
| `spoke_deferred` / `spoke_failed` | `reason`、`length?`（仅 `spoke_failed`） | 区分忙碌延后与真正失败，失败行附输出长度 |
| `report_missing` | `offered` | 确认漏报账 |
| `report_read_failed` | `error` | 定位报账环读取失败 |
| `report_rejected` | `reason`、`deliveryId`、`currentDeliveryId?` | 区分编号不符、重复、锁超时、写失败 |
| `spoken_mismatch` | `reported`、`actual` | 对账 Agent 自报与正文事实 |
| `conclude_silent_requested` / `conclude_silent_failed` | `deliveryId`、`reason`、`error?` | 确认静默收尾请求 |
| `decision_deferred` | `reason` | 定位决策轮超时 |
| `decision_markup` | `length`、`flags.uff5c`、`flags.paramName` | 识别工具调用标记形状，不记录正文 |
| `decision_exclude` | `dropped`、`why`，以及仅在 id 越权时出现的 `invalid` | 确认本轮剔除条数与原因分布；不记 id 列表、正文或任何画像原文 |
| `expression_dropped` / `expression_dropped_streak` | `why`、`requested?`、`consecutive` | 定位素材丢弃 |
| `notepad_blocked` | `sessionId` | 确认心事匣越权 |
| `notepad_dropped` | `beatNo` | 确认旧便签丢弃 |
| `notepad_read_failed` / `notepad_write_failed` | `where`、`error` | 定位心事匣读写阶段 |
| `agent_reuse_live` | `sessionId` | 确认引擎室复用 |
| `agent_resume_start` / `agent_resume_ok` | `sessionId`、`model?` | 确认磁盘恢复 |
| `agent_resume_failed` / `agent_resume_permanent` | `sessionId`、`error` | 区分瞬态与永久损坏 |
| `agent_create_start` / `agent_create_ok` | `sessionId`、`model`、`selfHealed?`、`fresh?` | 确认新建引擎室 |
| `agent_deferred` / `agent_acquire_failed` | `sessionId?`、`reason?`、`error?` | 定位获取失败与退避 |
| `home_rotate_start` / `home_rotate_done` | `from`、`to`、`reason` | 确认旋转触发与结果 |
| `home_rotate_failed` | `error` | 定位旋转失败 |
| `home_rotate_archive` | `ok`、`sessionId`、`why`、`error?` | 确认旧正身归档 |
| `home_reset` | `oldSessionId` | 确认手动重置 |
| `tool_policy` | `policy` | 确认引擎室工具白名单 |
| `person_tool_registered` | `mode`、`registered`、`reason?` | 确认 scoped / global-when / global-gate |
| `person_tool_when_unsupported` | `tool`、`reason` | 确认旧宿主能力降级 |
| `person_tool_register_failed` | `tool?`、`error` | 定位画像工具注册失败 |
| `person_tool_fallback_already` | `reason` | 确认幂等守卫命中 |
| `person_blocked` | `sessionId` | 确认越权调用画像工具 |
| `seed_added` | `id`、`kind`、`tag`、`source`、`category`、`confidence`、`mergedFrom?` | 确认素材入池或合并 |
| `seed_retired` | `id`、`reason`、`via?`、`used?`、`into?` | 确认退役素材与原因 |
| `seed_duplicate` | `id`、`reason`、`similarity` | 确认去重层级 |
| `seed_archive_trimmed` | `count`、`ids` | 确认归档裁剪 |
| `wander` / `refill_wander` | `focus`、`registered` | 确认闲逛或补货结果 |
| `wander_parse_error` | `label`、`error` | 定位闲逛返回解析失败 |
| `consolidation` | `runId`、`applied`、`rejected`、`noop`、`volatileExpired`、`lowActivityMarked`、`chatSeeds`、`inboxKept`、`inboxConflicted?` | 确认画像整合结果 |
| `consolidation_empty` | `runId`、`error`、`rejected`、`chatSeeds` | 确认两次空轮次 |
| `consolidation_turn_context_busy` | `runId`、`error` | 定位整合上下文冲突 |
| `inbox_locked` | `runId`、`drained`、`reason` | 确认收件箱锁冲突 |
| `profile_op` | `runId`、`op`、`id?`、`chars?` | 确认单条画像操作 |
| `profile_snapshot` | `why`、`lines`、`daily`、`ok`、`reason?`、`baselineTs?`、`folded?`、`archiveFile?`、`liveRemaining?`、`snapshotArchive?` | 确认流水折叠结果 |
| `profile_snapshot_failed` | `why`、`error` | 定位流水折叠失败 |
| `profile_snapshot_pruned` | `why`、`pruned`、`files` | 确认历史快照裁剪 |
| `observed` / `observe_error` | `sessionId`、`added`、`cursor`、`error` | 确认会话观察 |
| `weekly_generated` | `source`、`chars` | 确认周报来源与长度 |
| `weekly_pruned` | `keep`、`removed` | 确认周报保留裁剪 |
| `weekly_anchor_corrupt` | `file`、`bytes` | 定位周报锚点损坏 |
| `book_done_deduped` | `id?`、`archive`、`rowDate`、`rowTime`、`doneDate`、`doneTime`、`reason` | 定位归档去重吞行 |
| `ledger_done_migrated` / `corrections_done_migrated` | `count`、`found` | 对账首跑迁移 |
| `screen_vision` | `ok`、`engine?`、`error?`、`nativeError?` | 定位读图结果与回退；不记录画面摘要 |
| `vision_engine_invalid` | `source`、`value` | 确认非法引擎值来源 |
| `vision_modality_probe_failed` | `provider`、`model`、`error` | 定位原生图片能力探测失败 |
| `ui_config_set` | `keys` | 确认面板保存字段 |
| `interests_edit` / `interests_edit_failed` | `action`、`detail` | 确认兴趣编辑 |
| `focus_paused` / `focus_resumed` | `via:'cli'`、`minutes`、`until` | 确认命令行专注操作 |
| `statusbar_skipped` | `sessionId`、`reason` | 确认状态栏跳过原因 |
| `statusbar_track` | `sessionId`、`track`（`system-prompt` / `pre-step` / `off`） | 确认状态栏轨道选择 |
| `time_inject_skipped` / `time_injected` | `sessionId`、`reason`、`intervalMin` | 确认时间注入门控 |
| `migrate_export` / `migrate_import` | `files` / `restored`、`backedUp`、`skipped`、`rolledBack` | 确认口令迁移 |
| `vault_upgraded` / `vault_upgrade_failed` | `file` / `reason` | 确认旧加密升级 |

---

## 6. 高频故障排查速查表（Troubleshooting）

先定位最近一条相关事件，再判断是正常门禁、状态等待还是真正故障。不要一看到沉默就重启插件。

| 现象                             | 第一步查什么                           | 根因与处理                                                                                                   |
| -------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| 心跳完全不说话                   | 最新 `silent` 或 `spoke_failed` 的原因 | 安静时段、每日上限、冷却是正常门禁；专注模式需关闭；省流等待恢复；无素材等闲逛或开空闲模式；正身旋转等下一拍 |
| 绑定莫名消失                     | 是否有 `binding_auto_removed`          | 归档和子代理首次即摘绑；坏会话或不可达累计三拍才摘；重新绑定即可                                             |
| 报账被拒                         | `report_rejected` 的原因               | 编号未知需回填当前编号；重复编号视为同号重报；锁超时或写失败查锁与磁盘                                       |
| 沉默回合同时出现取不到正文和沉默 | 静默收尾开关与收尾请求事件             | 未开启或本轮未请求收尾时会双记；四道检查全过才是正常收尾                                                     |
| 恢复画像后校验报差异             | 恢复输出与画像流水                     | 恢复只改投影、不改流水，属于预期；执行重建回到最新                                                           |
| 快照还原点太少                   | 快照生成与裁剪事件                     | 达到 5000 条或当天首份非空流水才折叠；同日只留最后一份；保留天数读用户策略，且只在成功折叠后裁剪 |
| 画像工具在日常会话出现           | 画像工具注册模式                       | 应为作用域注册；旧宿主回退全局条件或全局闸门，检查调用拒绝与回退审计                                         |
| 侧栏出现很多后台会话             | 正身旋转与归档事件                     | `archiveRotatedHome` 控制是否自动归档，不控制历史删除；关闭后旧会话仍保留，归档失败时检查宿主工作区注册表 |
| B 站历史不进池                   | 面板状态与 B 站源文件                  | 未登录或凭据过期；未满两小时节流；重复素材；来源上限 6；有效期 2 天                                          |
| 看图失败或编造屏幕内容           | 读图事件中的错误字段                   | 引擎值非法、模型不支持图片、ModLens 未装或提供方配置错误；失败时画面与标题不应进入提示词                     |
| 子代理被塞时间提示               | 时间注入跳过或注入事件                 | 检查子代理判定与用户来源门控                                                                                 |
| 面板空白或只读                   | RPC 注册与宿主闸门事件                 | 确认 DSH 版本支持面板槽位；只读态修改策略后重启；晚注册时切走再切回设置页                                    |
| 面板空闲模式重启后无效           | `ui.idleMode` 与 `policy.heartbeat.idleMode` | 当前启动路径只同步间隔和上限；检查可选 `settings` 回调是否执行，或直接修改用户策略层 |
| 换机后加密文件读不出             | 加密状态命令                           | 旧加密绑定 Windows 用户与机器；使用口令迁移包，不要直接复制主密钥                                            |
| 引擎室哑火或单跳报错             | 恢复、获取失败与看门狗事件             | 上下文溢出会触发旋转；瞬态失败退避；永久损坏重建                                                             |
| 卸载后数据还在                   | 数据目录是否仍存在                     | 这是设计行为；普通卸载不删数据，彻底清除才使用焚毁命令                                                       |
