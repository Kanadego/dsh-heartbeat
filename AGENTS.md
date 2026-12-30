# @kanadego/dsh-heartbeat — Coding Agent 操作索引

> AOCI-CODE 公开格式：https://github.com/aoci-spec/aoci-code

> 本文面向编码 Agent，采用 AOCI-CODE 的 FRAS v2 认知条目写法：F 表示核心职责，R 表示修改时必须一起理解的对象，A 表示稳定外部契约，S 表示不能由前三项推断、但违反会导致错误的高熵约束。
>
> 本项目**未接入 AOCI MCP**，因此不要虚构或调用 `aoci_*` 工具。当前代码、测试与机器可执行契约优先于本文；本文负责缩短定位路径，不替代直接源码证据。

---

## 0. 先读什么

1. 需要架构、参数、数据布局与事件字典：读 [DESIGN.md](DESIGN.md)。
2. 需要验证用户可见行为：读 [USAGE-GUIDE.md](USAGE-GUIDE.md)。
3. 需要发布说明与升级动作：读 [CHANGELOG.md](CHANGELOG.md)。
4. 本文用于定位源码、工具契约与红线；路径比行号稳定。

项目是 Cordis 插件，Node `>=22.19.0`，TypeScript + tsup，产物为 `dist/index.js`、`dist/cli/index.js` 与 `dist/mcp/books-server.js`（供 Antigravity 等外部 MCP 宿主通过 `antigravity/` 薄壳共享三本明文册子）。浏览器端入口是仓库根目录 `client.js`。

---

## 1. 架构速览与任务路由

### 1.1 一分钟架构速览

```text
用户会话（observe）→ 增量观察 → 加密收件箱 → 画像整合 → journal / profile
用户会话（deliver）← 素材包投递 ← 引擎室决策 ← 素材池 / 画像摘要
定时 beat → 维护 → 周报 → 采集 → 闲逛/补货 → 表达闸门 → 投递与报账
```

- **引擎室**：后台专用会话，只挂心跳预设，负责搜索、读图、画像整理、周报和表达决策；上下文会按阈值或损坏情况旋转。
- **陪伴会话**：用户日常会话，通过 `observe` / `deliver` 绑定；真正开口和调用日常工具的是这里的 Agent。
- **数据主线**：画像 journal 是唯一权威，`profile.json` 是可重建投影；素材池、报账环、账本和快照各自有独立生命周期。
- **周边能力**：环境与截屏采集、忙闲闸门、B 站源、通知、作息统计、状态栏、审计和跨平台 PowerShell 降级都围绕主循环协作。

### 1.2 最短任务路由

| 任务 | 第一站 | 接着必须看 |
| --- | --- | --- |
| 新增/修改宿主配置字段 | `src/index.ts` 的 `Config` / `HeartbeatConfig` | `src/config/schema.ts`、`src/config/ui-config.ts`、`src/rpc.ts`、`client.js`、对应测试 |
| 改心跳节律或单跳顺序 | `src/core/orchestrator.ts` | `src/gate/gate.ts`、`src/core/material.ts`、`src/core/focus-store.ts`、orchestrator 测试 |
| 改会话绑定/闸门 | `src/core/bindings.ts` / `src/core/session-gate.ts` | `src/core/archived-sessions.ts`、`src/rpc.ts`、`client.js`、session-gate 测试 |
| 改素材池/去重/配额 | `src/seeds/pool.ts` | `src/seeds/types.ts`、`src/core/material.ts`、`src/sources/bilibili.ts`、seeds 测试 |
| 改画像写入 | `src/profile/commit.ts` | `src/profile/store.ts`、`src/profile/person-tool.ts`、`src/profile/consolidate.ts`、commit/person 测试 |
| 改画像快照/恢复 | `src/profile/snapshot.ts` / `src/profile/store.ts` | `src/cli/index.ts`、`src/vault/migrate.ts`、`src/vault/burn-list.ts`、snapshot/replay 测试 |
| 新增模型工具 | 对应 `src/*/tool.ts` 或 `src/profile/person-tool.ts` | `src/index.ts` 注册、`src/core/orchestrator.ts` 作用域、工具 schema 与集成测试 |
| 改工具参数 | 工具定义文件的 `parameters` | execute 校验、超时、并发安全标记、调用方提示词、测试 |
| 改面板 | `client.js` | `src/rpc.ts`、locale、`scripts/panel-smoke.mjs`、真实 RPC 响应形状 |
| 改加密/迁移/焚毁 | `src/vault/` | `src/core/path-guard.ts`、`src/core/atomic-fs.ts`、`src/profile/store.ts`、migrate/burn/vault 测试 |
| 改 B 站源 | `src/sources/bilibili.ts` | `src/cli/bili-login.ts`、`src/seeds/pool.ts`、`src/rpc.ts`、B 站测试 |
| 改周报 | `src/weekly/` | `src/core/orchestrator.ts`、`src/profile/store.ts`、weekly 测试 |
| 改环境/忙闲/截屏 | `src/env/` / `src/screen/` | `src/gate/busy-rules.ts`、`src/core/ps.ts`、`src/gate/gate.ts`、对应采集测试 |
| 改桌面通知 | `src/notify/` | `src/core/orchestrator.ts`、`src/core/open-path.ts`、通知测试 |
| 改作息统计 | `src/rhythm/` | `src/env/envpulse.ts`、`src/profile/digest.ts`、rhythm 测试 |
| 改审计/日志 | `src/core/audit-log.ts` | 各审计调用点、`src/cli/index.ts` 的日志清理、audit-log 测试 |
| 改状态栏/时间注入 | `src/statusbar/` | `src/core/session-gate.ts`、`src/index.ts`、statusbar/time-inject 测试 |
| 发布打包 | `package.json` / `tsup.config.ts` | `npm run typecheck`、`npm run build`、`npm run check:client`、`npm run check:panel`、`npm test` |

---

## 2. 固定契约速查

- 当前包版本：`2.5.3`；Node：`>=22.19.0`；DSH peer：`^0.2.2-rc.1 || ^0.2.3-0 || ^0.3.0-rc.1 || ^0.4.0-0`。
- Cordis 入口：`name="heartbeat"`，模块级 `inject=["agents"]`；`settings`、`tools`、`connection`、`agentPresets` 延迟挂载。
- 数据目录优先级：`HEARTBEAT_DATA_DIR` > `config.dataDir` > `$DSH_HOME/heartbeat-data`；`DSH_HOME` 未设置时回退 `~/.dsh`；显式目录不自动搬迁；旧包内数据搬迁失败时会暂时继续使用原目录。
- 插件声明 7 个模型工具：日常会话 5 个（`ledger`、`corrections`、`seed_report`、`notepad`、`excerpt`），引擎室 2 个（`person_write`、`person_read`）；实际注册受开关、宿主能力和会话作用域影响。
- 引擎室基础白名单：`web_search` + 实际存在的 `compress` / `decompress` / `acp_status` / `seed_report` + `extraTools`；person 工具靠作用域注册豁免白名单。提示词里硬要求调用的工具必须在这份名单里（`tests/engine-room-allowlist.test.ts` 守着；`seed_report` 曾因漏改导致默认安装每跳都算未投递，issue #16）。
- RPC：`POST /api/heartbeat`，33 个端点；宿主闸门缺失时只开 `status`、`config.get`、`sessions.list`、`bindings.get`、`weekly.list`。
- 会话绑定：`bindings.json` 的 `observe` / `deliver` 两个 flag 独立；`bindings.autoObserve` 打开后，用户真实发言的会话自动加入观察（只观察不投递），全表最多一条 `auto: true` 行，焦点移动释放上一条；手动解绑写 `autoExcluded` 挡住回加；开关关闭释放自动行，`deliver: true` 的行只摘观察。
- CLI：18 个一级子命令；入口 `node dist/cli/index.js <command>`。
- 画像唯一权威：`profile_journal.jsonl`；`profile.json` 是可重建投影；运行时画像裁决与 aging 写入必须经过 `commitOps`，`rebuild` / `restore` 是受控投影重写例外。
- 加密：KHBV2 = AES-256-GCM；Windows 主密钥由 DPAPI 保护，Linux/macOS 为 `0600` 文件；KHBV1 只属于 Windows。
- 审计日志允许事件、原因码、ID、计数、耗时、脱敏诊断字段，以及 `spoke` 的实际发声文本摘要（最多 80 字）；禁止记录完整聊天正文、画像正文、窗口标题、截图路径、Cookie、SESSDATA 或口令。
- 跨平台：`win32` / `linux` / `darwin`；PowerShell 能力在非 Windows 必须安静降级。

---

## 3. 模型工具参数卡

`?` 表示可选。所有工具定义都是普通对象，`parameters` 是原始 JSON Schema；不要从文档反推必填项，以工具文件当前实现为准。

| 工具 | 输入要点 | 实现与特殊约束 |
| --- | --- | --- |
| `ledger` | `action=add/list/done`；`text?`；`key?` | `src/ledger/tool.ts`；单条 ≤120 字，超长输入会截断；`done` 接受 `#id` 或唯一文本子串；非并发安全 |
| `corrections` | 同 `ledger` | 同一开关 `ledgerTool`；超长输入会截断；`done` 表示已复盘并移入归档 |
| `notepad` | `action=write/read/clear`；`text?` | `src/notepad/tool.ts`；单条 ≤160 字，超长输入会截断；只在投递会话可见；同文本保留年龄 |
| `excerpt` | `action=add/list/remove`；`text?`；`key?` | `src/excerpt/tool.ts`；单条 ≤300 字，超长输入会截断；`list` 最近 10 条；非并发安全 |
| `seed_report` | `spoken=material/heartfelt/silent`；`delivery_id`；`seed_ids?`；`profile_ids?`；`reason?` | `src/seeds/report.ts`；`material` 必须给 `seed_ids`；`delivery_id` 必须等于当前投递；超时 15 秒；同号只能报一次 |
| `person_write` | `op=ADD/UPDATE/INVALIDATE/NOOP/CHAT_SEED`；`partition?`；`topic?`；`subTopic?`；`content?`；`temporal?`；`confidence?`；`id?`；`changes?`；`why?`；`evidenceRefs?`；`text?`；`topicHint?` | `src/profile/person-tool.ts`；只能在 consolidation turn 上下文调用；一次一条；错误当场返回 reason，并尽可能给出 hint；写操作非并发安全 |
| `person_read` | `partition?`；`keyword?`；`includeInvalidated?`；`limit?` | 默认 20、上限 50；只回条目字段，不回证据原文；只允许引擎室会话 |

`person_write` 的字段规则：

- `ADD`：`partition` / `topic` / `subTopic` / `content` / `evidenceRefs` 必填；`temporal` 为 `stable` 或 `volatile`；`confidence` 在 0–1。
- `UPDATE`：`id` + `changes` 必填；`changes` 至少含 `content` 或 `confidence`。
- `INVALIDATE`：`id` + `evidenceRefs` 必填；stable 条目需要更新的矛盾观察；volatile 失效由代码负责。
- `NOOP`：只表示本轮无画像变化，不写盘。
- `CHAT_SEED`：`text` 必填且 ≤60 字，超长输入会截断；`topicHint` 可选，每轮最多 3 条。

---

## 4. AOCI FRAS 模块卡

#====dsh-heartbeat-v2 代码索引====
#Locale: zh-CN
#Meta: A/B/C/E字典如下；A+B+C+[D]+E为紧凑标签
#段根: /<repository> 代表本仓库根，不是真实机器路径
#【系统】dsh-heartbeat 是 Node.js / TypeScript Cordis 插件；模块分层承担入口装配、心跳编排、领域状态、持久化与宿主集成；画像 journal 为逻辑权威，project 状态由 journal 与加密投影协作
#【整体规范】
#条目格式: 文件名[标签]: F:功能 | R:关联 | A:接口 | S:信息；单行；四段齐备；无内容用 -
#F 口径: 一个简短明确的核心功能锚点
#R 口径: 只列跨文件强关联，使用逗号分隔的 code:<仓库相对路径>；不列工具性依赖
#A 口径: 只列对外稳定契约、导出符号、命令或端点；内部函数不列
#S 纪律: 仅写从文件名、标签、F、R、A 推不出且删除会导致修改错误的约束；禁时间、版本与演进叙事
#【Tag dictionary】
#A Layer: C-共享基础 E-入口边界 A-应用编排 D-领域逻辑 K-算法计算 M-中间件 P-持久化 I-集成适配 R-运行基础 L-库与SDK F-声明配置 O-运维交付 T-测试验证 S-文档规范 X-开发工具 Z-其他
#B Domain: G-跨域通用 U-用户交互 B-核心业务 D-数据状态 I-身份权限 N-网络协议 M-消息事件 S-安全隐私 C-配置策略 O-可观测性 R-可靠性恢复 P-性能资源 W-流程调度 A-分析智能 H-硬件设备 L-本地化 V-构建发布 Q-质量保障 E-扩展插件 Z-其他
#C Importance: 9-最高 8-很高 7-高 5-中 3-辅助
#E Scale: L-大>400行 M-中200-400行 S-小100-200行 T-微<100行
#S配额: C9-8≤600 C7-4≤200 C3-1≤50；其余C8/C5每条≤100
#【标签形态】A+B+C+[D]+E 紧凑连写；E 按 wc -l 行数定档；逗号分隔标签非标

===/<repository>/===
client.js[AU8L]: F:渲染七标签原生面板 | R:code:src/rpc.ts,code:scripts/panel-smoke.mjs | A:plugins.bundle.config | S:面板文案以内联 DICT.zh/DICT.en 为准；同时注册短名与 scoped 全名；只读态不得显示兜底默认值；迟到 RPC 不得覆盖新挂载

===/<repository>/src/===
index.ts[AE8L]: F:装配心跳插件运行时 | R:code:src/core/orchestrator.ts,code:src/rpc.ts,code:src/config/schema.ts,code:src/profile/person-tool.ts | A:Cordis apply,Config,inject | S:仅 agents 是硬注入；settings/tools/connection/agentPresets 延迟挂载；person 工具只在作用域注册失败时回退全局且必须幂等
rpc.ts[IN7L]: F:暴露面板 JSON-RPC 端点 | R:code:src/index.ts,code:src/core/orchestrator.ts,code:src/config/ui-config.ts,code:src/core/bindings.ts,code:src/cli/bili-login.ts,code:src/weekly/report.ts,code:src/browse/interests-edit.ts | A:POST /api/heartbeat,33 endpoints | S:宿主闸门缺失只开 5 个只读端点；端点表必须无原型链；写入全经 path guard

===/<repository>/src/core/===
orchestrator.ts[AW9M]: F:编排心跳单跳与引擎室生命周期 | R:code:src/core/material.ts,code:src/gate/gate.ts,code:src/core/session-gate.ts,code:src/profile/consolidate.ts | A:beat,startOrchestrator,attachPersonTools | S:focus 在单飞锁前短路；token-saver 在维护前短路；旋转拍不表达；confirmSend 必须在投递成功后调用
material.ts[AD7L]: F:组装素材包并裁决表达事实 | R:code:src/seeds/report.ts,code:src/seeds/pool.ts,code:src/core/orchestrator.ts | A:assembleCandidates,buildMaterialPrompt,deliveryVerdict | S:只有 completed 回合可判事实沉默；报账口径不得覆盖正文事实；B 站素材单包软上限为 2
session-gate.ts[AS8M]: F:统一会话健康与绑定闸门 | R:code:src/core/archived-sessions.ts,code:src/core/bindings.ts,code:src/core/orchestrator.ts | A:checkSessionGate,gateBoundSession,checkDeliverySession | S:archived/subagent 首次摘绑；broken/unreachable 满 3 拍；缓存命中不得重复审计
bindings.ts[CS7T]: F:管理会话观察与投递绑定 | R:code:src/core/session-gate.ts,code:src/rpc.ts,code:src/cli/index.ts | A:loadBindings,addBinding,removeBinding | S:RPC 拒绝绑定 home；CLI 当前未拦但投递阶段会过滤；两个 flag 可独立；removeBinding 只改绑定表，RPC/CLI 解绑 home 时另调 resetHomeSession；autoObserve 视图最多一条 auto 行，手动解绑写 autoExcluded，关开关释放自动行
paths.ts[CR7S]: F:解析数据目录与包资源路径 | R:code:src/core/data-relocate.ts,code:src/core/path-guard.ts | A:initWorkspace,defaultDataDir,dshHomeDir | S:显式 dataDir 永不自动搬迁；默认数据以包外为优先，搬迁失败时临时回退包内；DSH_HOME 是宿主根的唯一来源
path-guard.ts[CS8T]: F:限制运行时写入 dataDir | R:code:src/core/paths.ts,code:src/core/atomic-fs.ts | A:createPathGuard,assert | S:所有 dataDir 读写必须过守卫；必须阻止 .. 与 symlink 越界
atomic-fs.ts[CR7S]: F:提供原子写与安全删除基础 | R:code:src/core/path-guard.ts,code:src/core/file-lock.ts | A:atomicWriteFileSync,shredFileSync | S:临时文件必须与目标同目录；先 flush 再 rename；失败必须保留原件
preset-definition.ts[FE7S]: F:定义心跳预设与工具边界 | R:code:src/core/orchestrator.ts,code:src/core/preset-install.ts,code:assets/presets/heartbeat/agent.cordis.yml | A:heartbeatPresetDefinition,registerHeartbeatPreset | S:预设无 persona 行；只启用 web_search 与折叠；定义必须与随包资产保持一致；运行时不依赖宿主 preset 包

===/<repository>/src/config/===
schema.ts[FC7S]: F:定义策略形状与运行时校验 | R:code:src/config/load.ts,code:config/policy.json | A:Policy,assertPolicy,deepMerge | S:用户层深度合并；非法配置启动失败关闭；retentionDays 不属于 Policy
ui-config.ts[FC7T]: F:净化并保存面板运行时配置 | R:code:src/index.ts,code:src/rpc.ts,code:src/core/atomic-fs.ts | A:loadUiConfig,saveUiConfig | S:损坏文件回退空配置；只接受范围内数值与合法引擎值

===/<repository>/src/gate/===
gate.ts[AW7M]: F:执行表达分寸闸门与记账 | R:code:src/gate/busy-rules.ts,code:src/env/envpulse.ts,code:src/screen/screenpulse.ts | A:evaluateGate,canSendLive,confirmSend | S:confirmSend 即使复查拒绝也记账，因为话已投递；失败投递不得调用

===/<repository>/src/seeds/===
pool.ts[DD7L]: F:管理素材池生命周期与配额 | R:code:src/seeds/report.ts,code:src/core/orchestrator.ts,code:src/sources/bilibili.ts | A:addSeed,loadPool,archiveSeedById,restoreSeed | S:去重包含近 30 天归档且最多 50 条；短文本跳过相似度；B 站来源上限为 6
report.ts[DM7M]: F:接收投递报账并绑定 delivery_id | R:code:src/core/material.ts,code:src/core/file-lock.ts,code:src/core/orchestrator.ts | A:buildSeedReportTool,readSeedReports | S:重复检查与追加同锁；unknown delivery 不回显活编号；silent 收尾只认当前投递

===/<repository>/src/profile/===
commit.ts[PD7S]: F:统一画像写入与审计 | R:code:src/profile/store.ts,code:src/profile/person-tool.ts,code:src/profile/consolidate.ts | A:commitOps | S:每次现读 profile.json；空 ops 只有 age 才写盘；审计只记 op/id/chars
store.ts[PD9L]: F:维护画像投影、流水、重放与恢复 | R:code:src/profile/commit.ts,code:src/profile/snapshot.ts,code:src/profile/types.ts | A:loadProfile,replayJournal,restoreAt,verifyProfile,rebuildProfile | S:journal 是唯一权威；restore 只改投影；verify 差异可能是恢复后的预期状态
snapshot.ts[PR7M]: F:折叠 journal 并管理还原点 | R:code:src/profile/store.ts,code:src/profile/commit.ts | A:snapshotProfile,snapshotIfDue,pruneSnapshots | S:canonical 快照永不删；同日只留最后一份 dated；retentionDays 只从用户策略读取
person-tool.ts[DE7L]: F:提供引擎室画像裁决与读取工具 | R:code:src/profile/commit.ts,code:src/profile/turn-context.ts,code:src/profile/consolidate.ts | A:person_write,person_read | S:person_write 只能在 consolidation turn 上下文调用；证据编号由代码物化；读写都受 home session 边界约束
consolidate.ts[DW7M]: F:调度画像整合轮次与收件箱结算 | R:code:src/profile/person-tool.ts,code:src/profile/commit.ts,code:src/profile/inbox.ts | A:runConsolidation,shouldConsolidate | S:零交单重试一次并保留 inbox；只移除本轮 drained ids；结算 aging 走空 ops commitOps

===/<repository>/src/screen/===
vision.ts[IN7L]: F:路由原生与 ModLens 截图识别 | R:code:src/core/orchestrator.ts,code:src/screen/screenpulse.ts,code:src/vault/vault.ts | A:describeScreenVision,resolveVisionEnginePrecedence | S:原生图片进入宿主附件库并发送 provider；取消不得记 screen_vision 失败；错误必须脱敏

===/<repository>/src/vault/===
vault.ts[PS9L]: F:管理 KHBV2 加密与平台密钥 | R:code:src/core/path-guard.ts,code:src/core/atomic-fs.ts,code:src/core/file-lock.ts | A:loadJson,saveJson,masterKey,upgradeVaultTree | S:已有密钥不可读时不得换新；非 Windows 拒绝 KHBV1；明文临时文件用完即焚
migrate.ts[PS7M]: F:打包与恢复口令加密记忆 | R:code:src/vault/vault.ts,code:src/profile/snapshot.ts,code:src/profile/store.ts | A:collectMigrationEntries,encryptContainer,applyMigrationEntries | S:导入白名单闭合；settings/gate/screen/vault.key 不迁移；解密失败整包不落地
burn-list.ts[PR7M]: F:定义并执行运行时数据焚毁 | R:code:src/vault/vault.ts,code:src/profile/snapshot.ts,code:src/core/atomic-fs.ts | A:planBurn,executeBurn | S:settings 默认保留；快照归档与恢复前备份必须覆盖；BURN_EVENT 写 journal

===/<repository>/src/sources/===
bilibili.ts[IN7L]: F:拉取并过滤 B 站观看历史 | R:code:src/seeds/pool.ts,code:src/vault/vault.ts,code:src/cli/bili-login.ts | A:startBilibiliSource,runBilibiliSource | S:独立 2 小时定时器；失败静默不阻塞 beat；凭据不写审计

===/<repository>/src/cli/===
index.ts[XG7L]: F:提供 18 个运维命令 | R:code:src/core/paths.ts,code:src/profile/store.ts,code:src/vault/migrate.ts,code:src/seeds/pool.ts | A:heartbeat <command> | S:CLI 独立进程；focus 必须落盘；直接执行守卫用 pathToFileURL；迁移口令只走 stdin

===/<repository>/src/ledger/===
ledger.ts[DD7L]: F:管理账本与错题本及归档 | R:code:src/ledger/tool.ts,code:src/ledger/archive.ts,code:src/index.ts | A:appendEntry,markDone,scanPending | S:先归档后改写活页；去重窗含 DST 宽限；手写无法识别行必须保留
tool.ts[DE5S]: F:注册账本与错题本模型工具 | R:code:src/ledger/ledger.ts,code:src/index.ts | A:buildLedgerTool,buildCorrectionsTool | S:两工具共用 ledgerTool 开关；写操作非并发安全；单条 120 字

===/<repository>/src/notepad/===
tool.ts[DE5S]: F:注册单格心事匣工具 | R:code:src/notepad/store.ts,code:src/index.ts,code:src/core/session-gate.ts | A:buildNotepadTool | S:只在投递会话可见；同文本保留年龄；写新盖旧

===/<repository>/src/excerpt/===
excerpt.ts[DD5S]: F:管理明文摘抄本持久化与跨进程锁 | R:code:src/excerpt/tool.ts,code:src/core/file-lock.ts,code:src/vault/vault.ts | A:appendExcerpt,removeExcerpt,readExcerpts,recentExcerpts | S:写路径持 .lock 跨进程锁且失败关闭；手写无法识别行原样保留
tool.ts[DE3T]: F:注册明文摘抄本工具 | R:code:src/excerpt/excerpt.ts,code:src/index.ts | A:buildExcerptTool | S:单条 300 字；list 最近 10 条；remove 必须显式

===/<repository>/src/mcp/===
books-server.ts[IE5M]: F:暴露三本明文册子的 stdio MCP 服务 | R:code:src/ledger/tool.ts,code:src/excerpt/tool.ts,code:antigravity/server.mjs | A:createBooksMcpHandler,startBooksMcpServer | S:仅暴露 ledger/corrections/excerpt；stdout 严格只写 JSON-RPC 行；零内存缓存实时共用 dataDir

===/<repository>/src/weekly/===
report.ts[DW5M]: F:管理周报锚点、生成与保留 | R:code:src/weekly/collect.ts,code:src/core/orchestrator.ts,code:src/vault/vault.ts | A:weeklyDue,saveWeeklyReport,listWeeklyReports | S:首份在锚点满 7 天后；LLM 失败回落模板；默认保留 3 份

===/<repository>/src/statusbar/===
time-inject.ts[AU5M]: F:注入用户轮次时间并节流 | R:code:src/statusbar/track.ts,code:src/core/orchestrator.ts,code:src/index.ts | A:registerTimeInjection,shouldInjectTime | S:仅 step1 且用户来源；子代理跳过；0 分钟关闭
track.ts[AU5M]: F:选择状态栏传输轨道并渲染 | R:code:src/statusbar/store.ts,code:src/statusbar/time-inject.ts,code:src/core/session-gate.ts | A:registerStatusbarSection,renderStatusText | S:仅投递会话渲染；Track A 不渲染 note；Track B 可渲染 note，专注模式 note 含 HH:MM；精确时间注入另由 time-inject 负责


---

## 5. 红线与验证

### 5.1 不要做

- 运行时画像裁决与 aging 写入必须经过 `commitOps`；`rebuild` / `restore` 是 `store.ts` 内的受控投影重写例外，不得改写 journal，也不要绕过恢复路径直接写 `profile.json`。
- 不要把 journal 当缓存删除；`profile.json` 可以重建，journal 才是权威。
- 不要把 `person_write` / `person_read` 无条件注册成全局工具；只有旧宿主回退路径可以加 `when` 或执行层 home 校验。
- 不要放宽引擎室白名单，或把 `search_context` 当 `web_search` 的替代品。
- 不要绕过 `PathGuard`、原子写和文件锁直接操作 dataDir。
- 不要把完整聊天正文、画像正文、窗口标题、截图路径、Cookie、SESSDATA 或口令写进审计日志；发声文本只允许已有的 `spoke` 摘要（最多 80 字）。
- 不要新增未声明的静默截断；超预算条目按整条省略并记录原因。现有闲置兜底会把画像条目切到 60 字、反刍候选会把素材切到 50 字，修改这些路径时不要误以为完整正文已进入模型；工具输入截断见工具卡。
- 不要根据本地化文案做程序分支；使用稳定错误码与原因字段。
- 不要在非 Windows 上 spawn PowerShell；能力探测失败必须安静降级。
- 不要在用户未明确要求时提交、推送、改依赖、清理未提交工作或改写 Git 历史。

### 5.2 验证命令

- 任何代码变更在提交前必须跑完整验证链。
- 当插件链接到 DSH profile 时，修改 `dist/` 或 `client.js` 后必须重启 DSH；宿主不会自重启。

从仓库根目录运行：

```bash
npm run typecheck
npm run build
npm run check:client
npm run check:panel
npm test
```

- `typecheck`：TypeScript strict 检查。
- `build`：生成 `dist/index.js`、`dist/cli/index.js`、`dist/mcp/books-server.js` 与类型声明；会改动 `dist/`。
- `check:client`：浏览器客户端语法检查。
- `check:panel`：七标签面板、只读态、晚注册 RPC 与点击面冒烟测试。
- `test`：全部 `tests/*.test.ts`。

修改宿主工具面、RPC 形状或面板时，至少跑对应模块测试、`check:panel` 与全量测试。发布前再跑类型检查、构建、客户端检查、面板冒烟和全量测试。

---

## 6. 任务收尾

1. 行为或参数变化：更新 [DESIGN.md](DESIGN.md) 与相关工具卡。
2. 用户操作路径变化：更新 [USAGE-GUIDE.md](USAGE-GUIDE.md)。
3. 发布或升级动作：更新 [CHANGELOG.md](CHANGELOG.md)。
4. 源码导航或契约变化：更新本文件。
5. 报告实际修改的文件、运行的命令与真实结果；未运行的检查必须明确说明。
6. 证据不足时标注不确定，不要把文档愿望写成已实现能力。
