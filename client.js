// dsh-heartbeat client half: native bundle panel (v2.1.0+).
//
// Contract notes (verified against dsh-vision-router + dsh-client-ui-settings
// types on 0.1.1-rc.2; reworked for 0.1.7-rc.2 in v1.7.0):
//   - the client module is applied as a CLIENT-SIDE cordis plugin; the
//     ModuleLoader factory must return an object with an "apply" method;
//   - the panel is registered on 'plugins.bundle.config' under BOTH the short
//     key 'dsh-heartbeat' and the scoped key '@kanadego/dsh-heartbeat'
//     (install key differs between file: installs and npm installs; same
//     component, two keys); the old settings.section
//     card was retired in v2.1.0;
//   - the rhythm editor rides the /api RPC channel (host persists to
//     data/settings/ui.json and applies live) — no host settings API needed;
//   - custom host data flows through an exact Fetch route under /api:
//     ctx.get('connection').rpc.call('/api', 'heartbeat', { endpoint, ...payload }).
window.__ModuleLoader__.load({
	id: "@kanadego/dsh-heartbeat",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		const React = require("react");

		// Locale namespace and dictionary. zh is the source of truth: a host
		// without @deepseek-ai/dsh-client-locale falls back to it unchanged.
		// ── 原生面板样式（一次注入，类名统一 hb- 前缀）──────────────────
// 只依赖宿主主题变量 + 半透明叠色，深浅色主题下都不会糊成一团。
const PANEL_CSS = [
	".hb-panel{display:flex;flex-direction:column;gap:14px}",
	".hb-hero{position:relative;overflow:hidden;border-radius:16px;padding:16px 18px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25));background:linear-gradient(120deg,rgba(51,156,255,.20),rgba(124,92,255,.14) 46%,rgba(51,156,255,0) 82%)}",
	".hb-hero::after{content:\"\";position:absolute;right:-40px;top:-70px;width:220px;height:220px;border-radius:50%;background:radial-gradient(circle,rgba(51,156,255,.34),transparent 68%);filter:blur(6px);pointer-events:none}",
	".hb-heroTop{position:relative;display:flex;align-items:center;gap:12px}",
	".hb-logo{flex:none;width:40px;height:40px;border-radius:13px;display:grid;place-items:center;font-size:19px;line-height:1;background:linear-gradient(135deg,#339CFF,#7C5CFF);box-shadow:0 8px 20px rgba(51,156,255,.38)}",
	".hb-heroText{display:flex;flex-direction:column;gap:3px;min-width:0}",
	".hb-heroTitle{font-size:16px;font-weight:700;letter-spacing:.3px;color:var(--dsw-alias-label-primary)}",
	".hb-heroSub{font-size:11.5px;letter-spacing:.6px;color:var(--dsw-alias-label-tertiary)}",
	".hb-heroRight{margin-left:auto;display:flex;align-items:center;gap:8px;flex-wrap:wrap;justify-content:flex-end}",
	// hero 在蓝色渐变上，普通 hb-badgeInfo 的深蓝字对比不足，这里覆盖成白字半透明底
	".hb-heroRight .hb-badge{background:rgba(255,255,255,.22);color:#fff;border:1px solid rgba(255,255,255,.46)}",
	".hb-badge{display:inline-flex;align-items:center;gap:6px;height:24px;padding:0 10px;border-radius:999px;font-size:11.5px;font-weight:600;white-space:nowrap}",
	".hb-badgeOk{background:rgba(61,220,151,.16);color:#2fbf7f}",
	".hb-badgeInfo{background:rgba(51,156,255,.16);color:#2b8fe8}",
	".hb-badgeWarn{background:rgba(245,184,61,.20);color:#c98b12}",
	".hb-badgeOff{background:rgba(140,150,170,.18);color:var(--dsw-alias-label-tertiary)}",
	".hb-dot{width:7px;height:7px;border-radius:50%;background:currentColor;box-shadow:0 0 8px currentColor}",
	".hb-tabs{display:flex;flex-wrap:wrap;gap:5px;padding:5px;border-radius:14px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25));background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08))}",
	".hb-tab{height:30px;padding:0 14px;border-radius:10px;border:none;background:transparent;color:var(--dsw-alias-label-secondary);font-size:12.5px;cursor:pointer;transition:background .15s,color .15s,box-shadow .15s}",
	".hb-tab:hover{background:rgba(51,156,255,.12);color:var(--dsw-alias-label-primary)}",
	".hb-tabOn,.hb-tabOn:hover{background:linear-gradient(135deg,#339CFF,#6b8bff);color:#fff;font-weight:600;box-shadow:0 5px 16px rgba(51,156,255,.34)}",
	".hb-body{display:flex;flex-direction:column;gap:12px}",
	".hb-card{border-radius:14px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25));background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.06));padding:14px 16px;display:flex;flex-direction:column;gap:10px}",
	".hb-cardHead{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}",
	".hb-cardTitle{display:flex;align-items:center;gap:8px;font-size:13.5px;font-weight:600;color:var(--dsw-alias-label-primary)}",
	".hb-cardTitle::before{content:\"\";flex:none;width:3px;height:15px;border-radius:2px;background:linear-gradient(180deg,#339CFF,#7C5CFF)}",
	".hb-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(158px,1fr));gap:10px}",
	".hb-tile{border-radius:13px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.22));background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.04));padding:11px 13px;display:flex;flex-direction:column;gap:5px;transition:transform .16s,border-color .16s,box-shadow .16s}",
	".hb-tile:hover{transform:translateY(-2px);border-color:rgba(51,156,255,.55);box-shadow:0 8px 22px rgba(0,0,0,.16)}",
	".hb-tileWide{grid-column:span 2}",
	".hb-tileLabel{font-size:11px;letter-spacing:.5px;color:var(--dsw-alias-label-tertiary)}",
	".hb-tileValue{font-size:14.5px;font-weight:600;line-height:1.4;color:var(--dsw-alias-label-primary);word-break:break-word}",
	".hb-tileMono{font-family:ui-monospace,Consolas,monospace;font-size:12.5px;letter-spacing:-.2px}",
	".hb-tileHint{font-size:11.5px;color:var(--dsw-alias-label-tertiary);word-break:break-word}",
	".hb-tileAccent{background:linear-gradient(135deg,rgba(51,156,255,.16),rgba(124,92,255,.10))}",
	".hb-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
	".hb-hint{font-size:12px;color:var(--dsw-alias-label-tertiary)}",
	".hb-mono{font-family:ui-monospace,Consolas,monospace;font-size:12px;word-break:break-all}",
	".hb-btn{height:28px;padding:0 13px;border-radius:9px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.3));background:transparent;color:var(--dsw-alias-label-primary);font-size:12px;cursor:pointer;flex:none;transition:background .15s,border-color .15s,transform .1s}",
	".hb-btn:hover{border-color:rgba(51,156,255,.6);background:rgba(51,156,255,.10)}",
	".hb-btn:active{transform:translateY(1px)}",
	".hb-btnOn{border-color:rgba(51,156,255,.65);background:rgba(51,156,255,.18);color:#2b8fe8;font-weight:600}",
	".hb-btnPrimary{border:none;background:linear-gradient(135deg,#339CFF,#6b8bff);color:#fff;font-weight:600;box-shadow:0 5px 16px rgba(51,156,255,.32)}",
	".hb-btnPrimary:hover{background:linear-gradient(135deg,#2f8fe8,#5f7ff0)}",
	".hb-btnDanger{border:none;background:#e5484d;color:#fff;font-weight:600}",
	".hb-input{height:28px;border-radius:9px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.3));background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-primary);padding:0 9px;font-size:12.5px;outline:none;transition:border-color .15s,box-shadow .15s}",
	".hb-input:focus{border-color:rgba(51,156,255,.7);box-shadow:0 0 0 3px rgba(51,156,255,.18)}",
	".hb-chip{display:inline-flex;align-items:center;height:20px;padding:0 7px;border-radius:6px;font-size:11px;background:rgba(127,127,127,.16);color:var(--dsw-alias-label-secondary)}",
	".hb-divider{height:1px;background:var(--dsw-alias-border-l2,rgba(127,127,127,.2));margin:2px 0}",
	".hb-list{display:flex;flex-direction:column;gap:7px}",
	".hb-item{border-radius:10px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2));padding:8px 10px;display:flex;flex-direction:column;gap:5px;font-size:12px;transition:border-color .15s}",
	".hb-item:hover{border-color:rgba(51,156,255,.45)}",
	".hb-itemHead{display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
	".hb-bar{height:8px;border-radius:999px;overflow:hidden;background:rgba(127,127,127,.22)}",
	".hb-barFill{height:100%;border-radius:999px;background:linear-gradient(90deg,#339CFF,#7C5CFF);transition:width .3s}",
	".hb-barFillWarn{background:linear-gradient(90deg,#f5b83d,#e5484d)}",
	".hb-err{font-size:12px;color:#e5484d;border:1px solid rgba(229,72,77,.5);border-radius:9px;padding:6px 10px;word-break:break-all;background:rgba(229,72,77,.08)}",
	".hb-ok{font-size:12px;color:#2fbf7f;border:1px solid rgba(61,220,151,.5);border-radius:9px;padding:6px 10px;word-break:break-all;background:rgba(61,220,151,.08)}",
	".hb-scroll{max-height:340px;overflow-y:auto;padding:2px}",
	".hb-pre{margin:0;font-family:ui-monospace,Consolas,monospace;font-size:11px;line-height:1.6;white-space:pre-wrap;word-break:break-word;max-height:320px;overflow:auto;border-radius:9px;padding:8px 10px;background:rgba(127,127,127,.10)}",
	// B站扫码登录弹层（v2.3.0）：全屏半透明遮罩 + 居中小卡，二维码放白底上保证对比度
	".hb-modalMask{position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.45)}",
	".hb-modal{display:flex;flex-direction:column;align-items:center;gap:10px;max-width:320px;padding:18px 20px;border-radius:14px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.25));background:var(--dsw-alias-bg-layer-1,#fff);box-shadow:0 18px 50px rgba(0,0,0,.35)}",
	".hb-qrImg{width:240px;height:240px;border-radius:8px;background:#fff;padding:8px;box-sizing:border-box}",
].join("");
function ensurePanelStyle() {
	try {
		if (typeof document === "undefined" || !document.head) return;
		if (document.getElementById("dsh-heartbeat-style")) return;
		const tag = document.createElement("style");
		tag.id = "dsh-heartbeat-style";
		tag.textContent = PANEL_CSS;
		document.head.appendChild(tag);
	} catch { /* 非 DOM 环境（冒烟测试）忽略 */ }
}

const LOCALE_NS = "heartbeat";
		const DICT = {
			zh: {
				"common.loading": "加载中…",
				"common.loadFailed": "加载失败：{error}",
				"common.confirmDelete": "确认删除",
				"common.delete": "删除",
				"common.empty": "(空)",
				"common.labelWithCount": "{label}（{count}）",
				"common.off": "关闭",
				"common.on": "开启",
				"common.refresh": "刷新",
				"common.remove": "移除",
				"common.save": "保存",
				"common.unknown": "未知",
				"common.add": "添加",
				"error.rpcUnavailable": "RPC 通道不可用（请确认 DSH 正在运行）",
				"error.rpcFailed": "RPC 调用失败",
				"status.loadFailed": "状态获取失败：{error}",
				"status.spoke": "说了：{text}",
				"status.silent": "沉默（{reason}）",
				"status.spokeFailed": "投递失败（{reason}）",
				"status.error": "心跳异常（{reason}）",
				"status.none": "尚无记录",
				"status.currentWithNote": "心跳此刻：{scene}——{note}",
				"status.current": "心跳此刻：{scene}",
				"status.currentEmpty": "心跳此刻：（还没有状态记录）",
				"status.version": "插件版本：v{version}",
				"status.lastBeat": "上次心跳：",
				"status.result": "结果：",
				"status.today": "今日表达：{used} / {max} 条",
				"status.quiet": "当前：静默时段内",
				"status.rhythm": "当前：正常节律（间隔 {interval} 分钟）",
				"status.statusbarOff": "{status}（状态栏已关闭）",
				"status.timeInject": "时间注入：",
				"status.timeInjectOff": "已关闭",
				"status.lastBeatShort": "上次心跳",
				"status.resultShort": "上次结果",
				"status.versionShort": "插件版本",
				"status.todaySimple": "今日表达",
				"status.timeInjectShort": "时间注入",
				"status.currentShort": "此刻动态",
				"status.timeInjectEvery": "每 {interval} 分钟，最近 {last}",
				"status.never": "未发生过",
				"scene.quietHours": "静默时段，世界睡了",
				"scene.justSpoke": "刚去和你说过话",
				"scene.wandering": "正在闲逛看新东西",
				"scene.busy": "看到你在忙，不去打扰",
				"scene.present": "在场待着",
				"scene.away": "你不在，自己待着",
				"sessions.homeName": "心跳正身（引擎室）",
				"sessions.hint": "绑定 = 表达投递 + 对话观察（D13），两个开关可以同时开，也可以在下面逐个切换。心跳正身的思考轮次固定在其自身会话，不受绑定影响。",
				"sessions.autoObserve": "自动跟随当前会话",
				"sessions.autoObserveHint": "开启后你在哪个会话说话，它就自动成为观察目标；切走后上一条自动解除。只开观察、不碰投递，也不动你手动绑定的会话。",
				"sessions.autoObserveTitleOn": "点击关闭自动跟随",
				"sessions.autoObserveTitleOff": "点击开启自动跟随",
				"sessions.boundRow": "🔗 {name}（{modes}）",
				"sessions.deliverTitleOn": "点击关闭投递",
				"sessions.deliverTitleOff": "点击开启投递",
				"sessions.observeTitleOn": "点击关闭观察",
				"sessions.observeTitleOff": "点击开启观察",
				"sessions.deliver": "投递",
				"sessions.observe": "观察",
				"sessions.unbind": "解绑",
				"sessions.noBound": "（暂无绑定会话——表达只出现在心跳正身会话）",
				"sessions.collapseUnbound": "收起未绑定列表",
				"sessions.bindOthers": "绑定其他会话（{count}）",
				"sessions.filterPlaceholder": "按会话名或 id 过滤…",
				"sessions.noMatch": "（无匹配会话）",
				"sessions.homeNoBind": "（心跳正身，无需绑定）",
				"sessions.bindDeliver": "绑定投递",
				"sessions.bindObserve": "绑定观察",
				"sessions.modesBoth": "投递+观察",
				"seeds.activeSummary": "活跃 {active} / {cap} 条；归档 {archived} 条",
				"seeds.tabTopic": "话题素材",
				"seeds.tabChat": "聊天素材",
				"seeds.tabArchivedTopic": "话题·归档",
				"seeds.tabArchivedChat": "聊天·归档",
				"seeds.hintArchivedChat": "归档的聊天素材：不再被挑中，可以恢复",
				"seeds.hintArchivedTopic": "归档的话题素材：不再被挑中，可以恢复",
				"seeds.hintChat": "对话里长出来的：说过一次就算用掉",
				"seeds.hintTopic": "浏览流、手写、画像喂进来的：随机挑，可重复用",
				"seeds.emptyArchived": "（这类还没有归档条目）",
				"seeds.empty": "（这类还没有条目）",
				"seeds.filterPlaceholder": "关键字过滤（匹配 文本 / 标签 / 来源）",
				"seeds.filterClear": "清除",
				"seeds.filterNoMatch": "没有匹配关键字的条目，换个词试试",
				"seeds.filterHint": "过滤后剩 {n} 条",
				"seeds.usedCount": "已用 {n} 次",
				"seeds.restore": "恢复",
				"seeds.archive": "归档",
				"seeds.used": "  used:{used}",
				"bili.sourceTitle": "素材来源",
				"bili.status.loggedIn": "B站 · 已登录（保存于 {time}）",
				"bili.status.notLoggedIn": "B站 · 未登录",
				"bili.loginButton": "扫码登录",
				"bili.reloginButton": "重新登录",
				"bili.state.starting": "正在获取二维码…",
				"bili.state.waiting": "等待扫码…",
				"bili.state.scanned": "已扫码，请在手机上确认",
				"bili.state.success": "登录成功",
				"bili.state.expired": "二维码已过期，请重新获取",
				"bili.state.error": "登录失败",
				"bili.state.errorDetail": "失败原因：{error}",
				"bili.qrHeading": "B站扫码登录",
				"bili.qrHint": "用 B站 App 扫码，登录后才能抓取 B站素材",
				"bili.cancel": "取消",
				"interests.added": "已添加",
				"interests.addFailed": "添加失败：{error}",
				"interests.deleted": "已删除",
				"interests.deleteFailed": "删除失败：{error}",
				"interests.savedWindows": "浏览时段已保存",
				"interests.saveFailed": "保存失败：{error}",
				"interests.hint": "闲逛搜索按这份清单轮换挑焦点（同一条 3 天内不重复）。增删后即时生效，无需重启。",
				"interests.empty": "（清单是空的——闲逛将没有焦点可挑）",
				"interests.placeholder": "新兴趣，如：天文摄影",
				"interests.windowsHint": "浏览时段（闲逛只在这些窗口内发生；起始须早于结束，多个时段不能重叠）：",
				"interests.to": "到",
				"interests.addWindow": "加一个时段",
				"interests.saveWindows": "保存时段",
				"interests.stats": "当前兴趣 {n} 条 · 浏览时段 {m} 个",
				"interests.statsNote": "面板暂无法区分出厂默认与已改过（接口未返回该标记），以上为当前生效条数",
				"profile.tabInterest": "兴趣",
				"profile.tabProjects": "进行中",
				"profile.tabComm": "沟通偏好",
				"profile.tabPsy": "心理",
				"profile.exported": "已导出：{path}",
				"profile.engine": "引擎室输入",
				"profile.digest": "共 {total} / {budget} 字符（{budgetState}）；按预算省略：处境 {tact} 条、话题 {topic} 条、兴趣 {wander} 条",
				"profile.withinBudget": "在预算内",
				"profile.overBudget": "超预算",
				"profile.tactFacet": "处境切面",
				"profile.topicFacet": "话题切面",
				"profile.wanderFacet": "兴趣切面",
				"profile.valid": "有效 {valid} 条 / 历史 {historical} 条（过期条目不进引擎室输入，也不在这里列出）",
				"profile.emptyPartition": "（这个分区还没有条目）",
				"profile.conf": "　conf {value}",
				"profile.temporal": "　{value}",
				"profile.stale": "　久未验证",
				"profile.updated": "　更新 {date}",
				"profile.exportMarkdown": "导出 Markdown",
				"profile.expand": "展开全文",
				"profile.collapse": "收起",
				"config.saved": "已保存（即时生效，无需重启）",
				"config.saveFailed": "保存失败：{error}",
				"config.readonly": "当前宿主不支持在应用内改设置，请改 data/settings/policy.json 后重启",
				"config.interval": "心跳间隔（分钟）",
				"config.cap": "每日表达上限（条）",
				"config.timeInject": "时间注入间隔（分钟）",
				"config.timeInjectOff": "0 = 关闭",
				"config.quietHours": "静默时段",
				"config.quietHoursHint": "这段时间内不主动出声；保存后下一跳生效",
				"config.statusbar": "状态栏",
				"config.statusbarHint": "日常会话中的心跳状态感知（会额外消耗token）",
				"config.idle": "闲着模式",
				"config.idleHint": "素材池空时用画像话题兜底主动搭话（闸门仍生效）",
				"config.tokenSaver": "节省 token 模式",
				"config.tokenSaverHint": "你离开（闲置 ≥30 分钟）或锁屏时整跳暂停，回来自动恢复",
				"config.psy": "psy 分区",
				"config.psyHint": "允许画像记录 psy 分区（警告，开启后模型会主动猜测用户心理并计入用户画像，关闭时画像内容计入内容较少）",
				"config.saveHint": "全部参数保存后即时生效，无需重启",
				"config.focus": "专注模式",
				"config.focusHint": "暂停期间不心跳、不计每日条数、不耗 token，到点自动恢复",
				"config.focusPause": "暂停",
				"config.focusResume": "恢复",
				"config.focusPaused": "已暂停至 {clock}",
				"config.focusMinutes": "分钟",
				"config.focusFailed": "操作失败：{error}",
				"config.group.rhythm": "节律",
				"config.group.rhythmDesc": "心跳多久跳一次、一天最多说几条。",
				"config.group.time": "时间与状态栏",
				"config.group.timeDesc": "给日常会话注入精确时间、在会话里挂一条心跳状态。",
				"config.group.express": "表达",
				"config.group.expressDesc": "心跳说话的方式与开销。",
				"config.group.vision": "视觉识别",
				"config.group.visionDesc": "每跳截屏识别走哪个引擎：原生让心跳 agent 自己看图，ModLens 保留为回退。",
				"config.visionEngine": "识别引擎",
				"config.visionEngineHint": "本设置优先于 data/settings/vision.json",
				"config.visionEngine.follow": "跟随 vision.json（默认 auto）",
				"config.visionEngine.auto": "自动：先原生，失败回退 ModLens",
				"config.visionEngine.native": "只用原生（agent 自己看图）",
				"config.visionEngine.modlens": "只用 ModLens CLI",
				"config.group.silence": "静默收尾（实验性）",
				"config.group.silenceDesc": "模型决定不说话时，本轮怎么收尾。",
				"config.concludeSilent": "静默收尾开关",
				"config.concludeSilentHint": "打开后模型不再补白，报账完成即结束本轮，界面只留思考与工具块",
				"config.concludeSilentWarn": "若同时启用 dsh-client-auto-continue 等插件的自主循环/自动继续，空的 completed 回合可能被续跑，请先关闭那类模式",
				"config.group.focus": "专注模式",
				"config.group.focusDesc": "需要安静时手动暂停心跳，到点自动恢复。它是即时生效的独立开关：点按钮立刻暂停/恢复，不走下面的「保存」。",
				"config.effect.now": "多久生效：保存后定时器立刻按新间隔重排，下一次心跳就按新间隔走（无需重启）。",
				"config.effect.next": "多久生效：保存后从下一跳开始生效（无需重启）。",
				"weekly.intro": "每 7 天生成一份：本周表达与静默、新认识、账本、素材池与活跃高峰。报告只陈述事实，由后台「心跳」署名。",
				"weekly.empty": "（还没有周报——装好一周后自动出第一期）",
				"weekly.showBody": "展开查看报告正文",
				"migrate.processing": "处理中…",
				"migrate.failed": "失败：{error}",
				"migrate.pwMismatch": "两次口令不一致或为空",
				"migrate.exported": "已打包 {count} 个文件 → {path}（可拷贝到新机器，口令别丢）",
				"migrate.needInput": "需要容器路径与口令",
				"migrate.imported": "恢复 {restored} 个文件，备份 {backedUp} 个，跳过 {skipped} 个——重启 DSH 后生效",
				"migrate.intro": "换电脑/重装系统时把心跳的记忆带走：导出一个口令加密的迁移包，在新机器上导入。口令丢失无法破解，容器可安全走网盘。",
				"migrate.exportHeading": "① 在这台机器上导出",
				"migrate.pwPlaceholder": "设置口令",
				"migrate.pwAgainPlaceholder": "再输入一次",
				"migrate.exportButton": "导出迁移包",
				"migrate.importHeading": "② 在新机器上导入",
				"migrate.filePlaceholder": "迁移包完整路径（.hbmig）",
				"migrate.pwPlaceholderShort": "口令",
				"migrate.importButton": "导入",
				"migrate.confirmImport": "确认导入（覆盖本机数据）",
				"migrate.confirmHint": "⚠ 危险操作：导入会用迁移包覆盖本机的心跳数据（被替换的文件会自动备份）。确认路径和口令无误后，再点一次「确认导入」才会执行。",
				"section.status": "心跳状态",
				"section.sessions": "会话绑定",
				"section.seeds": "素材池",
				"section.interests": "兴趣范围",
				"section.profile": "用户画像（只读）",
				"section.ledger": "账本",
				"section.corrections": "错题本",
				"section.excerpt": "摘抄本",
				"section.weekly": "周报",
				"section.migrate": "换机迁移",
				"section.config": "节律配置",
				"ledger.opened": "已打开：{path}",
				"ledger.failed": "失败：{error}",
				"ledger.open": "一键打开账本",
				"ledger.openDone": "打开归档",
				"ledger.hint": "账本是心跳 agent 的待办与话题来源，可直接手编；勾掉的事项会移入归档",
				"corrections.opened": "已打开：{path}（待复盘 {pending} 条）",
				"corrections.failed": "失败：{error}",
				"corrections.open": "一键打开错题本",
				"corrections.openDone": "打开归档",
				"corrections.hint": "我出错时记一笔，提炼进人设卡或记忆后勾掉；勾掉的会移入归档",
				"excerpt.opened": "已打开：{path}",
				"excerpt.failed": "失败：{error}",
				"excerpt.open": "一键打开摘抄本",
				"excerpt.hint": "留句子和小事的地方：只增不减，直接手编也不会被覆盖",
				"panel.title": "心跳",
				"panel.subtitle": "dsh-heartbeat",
				"panel.badgeNative": "原生面板",
				"panel.tab.status": "状态",
				"panel.tab.sessions": "会话",
				"panel.tab.seeds": "素材",
				"panel.tab.interests": "兴趣",
				"panel.tab.profile": "画像",
				"panel.tab.weekly": "周报",
				"panel.tab.config": "设置",
				// ── 进行中项目（批次5 s3）：画像页项目视图 + 设置页 TTL ──
				"section.projects": "进行中项目",
				"projects.counts": "活跃 {active} ／ 休眠 {dormant} ／ 已结案 {closed}",
				"projects.unsupported": "当前版本不支持进行中项目视图",
				"projects.retry": "重试",
				"projects.showClosed": "显示已结案",
				"projects.hideClosed": "隐藏已结案",
				"projects.emptyRows": "暂无进行中项目",
				"projects.status.active": "活跃",
				"projects.status.dormant": "休眠",
				"projects.status.closed": "已结案",
				"projects.until": "到期：{date}",
				"projects.close": "结案",
				"projects.closeConfirm": "确认结案：{topic}",
				"projects.wake": "唤醒",
				"projects.actionFailed": "失败：{error}",
				"config.group.projects": "项目",
				"config.group.projectsDesc": "进行中项目的活跃窗口：到期自动休眠",
				"config.projectsTtl": "项目活跃天数",
				"config.projectsTtlHint": "默认 14；到期自动休眠，范围 1–60 天",
				"config.projectsTtlInvalid": "项目活跃天数需为 1–60 的整数，已拦截本次保存",
			},
			en: {
				"common.loading": "Loading…",
				"common.loadFailed": "Failed to load: {error}",
				"common.confirmDelete": "Confirm delete",
				"common.delete": "Delete",
				"common.empty": "(empty)",
				"common.labelWithCount": "{label} ({count})",
				"common.off": "Off",
				"common.on": "On",
				"common.refresh": "Refresh",
				"common.remove": "Remove",
				"common.save": "Save",
				"common.unknown": "unknown",
				"common.add": "Add",
				"error.rpcUnavailable": "RPC channel unavailable (make sure DSH is running)",
				"error.rpcFailed": "RPC call failed",
				"status.loadFailed": "Failed to fetch status: {error}",
				"status.spoke": "Said: {text}",
				"status.silent": "Silent ({reason})",
				"status.spokeFailed": "Delivery failed ({reason})",
				"status.error": "Heartbeat error ({reason})",
				"status.none": "No record yet",
				"status.currentWithNote": "Heartbeat now: {scene} — {note}",
				"status.current": "Heartbeat now: {scene}",
				"status.currentEmpty": "Heartbeat now: (no status record yet)",
				"status.version": "Plugin version: v{version}",
				"status.lastBeat": "Last heartbeat:",
				"status.result": "Result:",
				"status.today": "Expressions today: {used} / {max}",
				"status.quiet": "Now: in quiet hours",
				"status.rhythm": "Now: normal rhythm (every {interval} min)",
				"status.statusbarOff": "{status} (status bar off)",
				"status.timeInject": "Time injection:",
				"status.timeInjectOff": "Off",
				"status.lastBeatShort": "Last beat",
				"status.resultShort": "Last result",
				"status.versionShort": "Version",
				"status.todaySimple": "Spoken today",
				"status.timeInjectShort": "Time injection",
				"status.currentShort": "Right now",
				"status.timeInjectEvery": "Every {interval} min, last {last}",
				"status.never": "never",
				"scene.quietHours": "Quiet hours — the world is asleep",
				"scene.justSpoke": "Just talked to you",
				"scene.wandering": "Wandering around, looking at something new",
				"scene.busy": "You look busy, so I am staying out of the way",
				"scene.present": "Here with you",
				"scene.away": "You are away, so I am on my own",
				"sessions.homeName": "Heartbeat itself (engine room)",
				"sessions.hint": "Binding = expression delivery + conversation observation (D13). Both switches can be on at once, or toggled individually below. The heartbeat itself always thinks in its own session, regardless of bindings.",
				"sessions.autoObserve": "Follow the active session",
				"sessions.autoObserveHint": "When on, whichever session you speak in becomes the observation target; the previous automatic one is released as you move on. It only turns on observation — delivery and your manual bindings stay untouched.",
				"sessions.autoObserveTitleOn": "Click to stop following the active session",
				"sessions.autoObserveTitleOff": "Click to follow the active session",
				"sessions.boundRow": "🔗 {name} ({modes})",
				"sessions.deliverTitleOn": "Click to turn delivery off",
				"sessions.deliverTitleOff": "Click to turn delivery on",
				"sessions.observeTitleOn": "Click to turn observation off",
				"sessions.observeTitleOff": "Click to turn observation on",
				"sessions.deliver": "Deliver",
				"sessions.observe": "Observe",
				"sessions.unbind": "Unbind",
				"sessions.noBound": "(No bound sessions — expressions only appear in the heartbeat's own session)",
				"sessions.collapseUnbound": "Hide unbound sessions",
				"sessions.bindOthers": "Bind other sessions ({count})",
				"sessions.filterPlaceholder": "Filter by session name or id…",
				"sessions.noMatch": "(No matching sessions)",
				"sessions.homeNoBind": "(The heartbeat itself does not need binding)",
				"sessions.bindDeliver": "Bind delivery",
				"sessions.bindObserve": "Bind observation",
				"sessions.modesBoth": "Deliver + observe",
				"seeds.activeSummary": "Active {active} / {cap} entries; archived {archived}",
				"seeds.tabTopic": "Topics",
				"seeds.tabChat": "Chat",
				"seeds.tabArchivedTopic": "Topics · archived",
				"seeds.tabArchivedChat": "Chat · archived",
				"seeds.hintArchivedChat": "Archived chat material: no longer picked, but can be restored",
				"seeds.hintArchivedTopic": "Archived topic material: no longer picked, but can be restored",
				"seeds.hintChat": "Grown from conversations: used once and then spent",
				"seeds.hintTopic": "From browsing, handwriting, and the profile: picked at random and reusable",
				"seeds.emptyArchived": "(No archived entries of this kind yet)",
				"seeds.empty": "(No entries of this kind yet)",
				"seeds.filterPlaceholder": "Keyword filter (matches text / tag / source)",
				"seeds.filterClear": "Clear",
				"seeds.filterNoMatch": "No entries match this keyword — try another word",
				"seeds.filterHint": "{n} entries after filtering",
				"seeds.usedCount": "Used {n} times",
				"seeds.restore": "Restore",
				"seeds.archive": "Archive",
				"seeds.used": "  used: {used}",
				"bili.sourceTitle": "Material sources",
				"bili.status.loggedIn": "Bilibili · logged in (saved {time})",
				"bili.status.notLoggedIn": "Bilibili · not logged in",
				"bili.loginButton": "Scan to log in",
				"bili.reloginButton": "Log in again",
				"bili.state.starting": "Fetching QR code…",
				"bili.state.waiting": "Waiting for scan…",
				"bili.state.scanned": "Scanned — confirm on your phone",
				"bili.state.success": "Logged in",
				"bili.state.expired": "QR code expired — please start again",
				"bili.state.error": "Login failed",
				"bili.state.errorDetail": "Reason: {error}",
				"bili.qrHeading": "Bilibili QR login",
				"bili.qrHint": "Scan with the Bilibili app; the login is used for fetching Bilibili material",
				"bili.cancel": "Cancel",
				"interests.added": "Added",
				"interests.addFailed": "Failed to add: {error}",
				"interests.deleted": "Deleted",
				"interests.deleteFailed": "Failed to delete: {error}",
				"interests.savedWindows": "Browsing windows saved",
				"interests.saveFailed": "Failed to save: {error}",
				"interests.hint": "Wandering searches rotate through this list for focus (the same entry is not reused within 3 days). Changes take effect immediately, no restart needed.",
				"interests.empty": "(The list is empty — wandering will have no focus to pick)",
				"interests.placeholder": "New interest, e.g. astrophotography",
				"interests.windowsHint": "Browsing windows (wandering only happens inside these; start must be before end, and windows must not overlap):",
				"interests.to": "to",
				"interests.addWindow": "Add a window",
				"interests.saveWindows": "Save windows",
				"interests.stats": "{n} interests · {m} browsing windows",
				"interests.statsNote": "The panel cannot tell factory defaults from edited entries (the API does not expose that marker); the counts above are what is currently in effect",
				"profile.tabInterest": "Interests",
				"profile.tabProjects": "In progress",
				"profile.tabComm": "Communication preferences",
				"profile.tabPsy": "Psychology",
				"profile.exported": "Exported: {path}",
				"profile.engine": "Engine room input",
				"profile.digest": "{total} / {budget} characters ({budgetState}); omitted to fit the budget — situation: {tact}, topic: {topic}, interest: {wander}",
				"profile.withinBudget": "within budget",
				"profile.overBudget": "over budget",
				"profile.tactFacet": "Situation facet",
				"profile.topicFacet": "Topic facet",
				"profile.wanderFacet": "Interest facet",
				"profile.valid": "Valid {valid} / historical {historical} entries (expired entries are neither sent to the engine room nor listed here)",
				"profile.emptyPartition": "(This partition has no entries yet)",
				"profile.conf": " · confidence {value}",
				"profile.temporal": " · {value}",
				"profile.stale": " · not verified for a while",
				"profile.updated": " · updated {date}",
				"profile.exportMarkdown": "Export Markdown",
				"profile.expand": "Show full text",
				"profile.collapse": "Collapse",
				"config.saved": "Saved (takes effect immediately, no restart needed)",
				"config.saveFailed": "Failed to save: {error}",
				"config.readonly": "This host cannot change settings in the app — edit data/settings/policy.json and restart",
				"config.interval": "Heartbeat interval (minutes)",
				"config.cap": "Daily expression limit",
				"config.timeInject": "Time injection interval (minutes)",
				"config.timeInjectOff": "0 = off",
				"config.quietHours": "Quiet hours",
				"config.quietHoursHint": "No proactive messages during this window; takes effect on the next beat after saving",
				"config.statusbar": "Status bar",
				"config.statusbarHint": "Show heartbeat status in everyday conversations (uses extra tokens)",
				"config.idle": "Idle mode",
				"config.idleHint": "When the material pool is empty, fall back to profile topics and start a conversation (gates still apply)",
				"config.tokenSaver": "Token-saver mode",
				"config.tokenSaverHint": "Pause all beats while you are away (idle for 30+ min) or the screen is locked, and resume automatically when you return",
				"config.psy": "Psychology partition",
				"config.psyHint": "Allow the profile to record the psychology partition (warning: when enabled, the model will guess your psychology and add it to your profile; when disabled, the profile contains less content)",
				"config.saveHint": "All settings take effect immediately after saving, no restart needed",
				"config.focus": "Focus mode",
				"config.focusHint": "While paused: no beats, no daily count, no tokens; resumes automatically at the lift time",
				"config.focusPause": "Pause",
				"config.focusResume": "Resume",
				"config.focusPaused": "Paused until {clock}",
				"config.focusMinutes": "min",
				"config.focusFailed": "Failed: {error}",
				"config.group.rhythm": "Rhythm",
				"config.group.rhythmDesc": "How often the heartbeat beats, and how many messages it may send per day.",
				"config.group.time": "Time & status bar",
				"config.group.timeDesc": "Inject precise time into everyday sessions and pin a heartbeat status there.",
				"config.group.express": "Expression",
				"config.group.expressDesc": "How the heartbeat talks, and what it costs.",
				"config.group.vision": "Screen vision",
				"config.group.visionDesc": "Which engine reads each beat's screenshot: native lets the heartbeat agent look at it itself, ModLens stays as the fallback.",
				"config.visionEngine": "Vision engine",
				"config.visionEngineHint": "This setting takes precedence over data/settings/vision.json",
				"config.visionEngine.follow": "Follow vision.json (default auto)",
				"config.visionEngine.auto": "Auto: native first, ModLens on failure",
				"config.visionEngine.native": "Native only (agent reads the image)",
				"config.visionEngine.modlens": "ModLens CLI only",
				"config.group.silence": "Silent turn close (experimental)",
				"config.group.silenceDesc": "How a beat ends when the model decides not to speak.",
				"config.concludeSilent": "Conclude silent turn",
				"config.concludeSilentHint": "When on, the model no longer fills the silence: once the report is filed the turn ends, leaving only the thinking and tool blocks in the UI",
				"config.concludeSilentWarn": "If autonomous loops / auto-continue from plugins such as dsh-client-auto-continue are also enabled, the empty completed turn may be resumed — turn those modes off first",
				"config.group.focus": "Focus mode",
				"config.group.focusDesc": "Pause the heartbeat manually when you need quiet; it resumes automatically when time is up. This is an instant, independent switch: clicking the button pauses/resumes right away, without going through Save below.",
				"config.effect.now": "When it takes effect: after saving, the timer is rescheduled to the new interval immediately, so the very next heartbeat follows it (no restart needed).",
				"config.effect.next": "When it takes effect: after saving, changes apply from the next heartbeat on (no restart needed).",
				"weekly.intro": "Generated every 7 days: this week's expressions and silences, new acquaintances, ledger, material pool, and activity peaks. The report states facts only and is signed by the background Heartbeat.",
				"weekly.empty": "(No weekly report yet — the first one appears a week after installation)",
				"weekly.showBody": "Show report body",
				"migrate.processing": "Working…",
				"migrate.failed": "Failed: {error}",
				"migrate.pwMismatch": "The two passphrases do not match, or are empty",
				"migrate.exported": "Packed {count} files → {path} (copy it to the new machine, and do not lose the passphrase)",
				"migrate.needInput": "A container path and passphrase are required",
				"migrate.imported": "Restored {restored} files, backed up {backedUp}, skipped {skipped} — restart DSH to apply",
				"migrate.intro": "Take the heartbeat's memory with you when changing computers or reinstalling: export a passphrase-encrypted migration package, then import it on the new machine. A lost passphrase cannot be cracked, and the container is safe to put on cloud storage.",
				"migrate.exportHeading": "1. Export on this machine",
				"migrate.pwPlaceholder": "Set a passphrase",
				"migrate.pwAgainPlaceholder": "Enter it again",
				"migrate.exportButton": "Export migration package",
				"migrate.importHeading": "2. Import on the new machine",
				"migrate.filePlaceholder": "Full path to the migration package (.hbmig)",
				"migrate.pwPlaceholderShort": "Passphrase",
				"migrate.importButton": "Import",
				"migrate.confirmImport": "Confirm import (overwrites local data)",
				"migrate.confirmHint": "⚠ Dangerous operation: importing overwrites this machine's heartbeat data with the migration package (replaced files are backed up automatically). Once the path and passphrase are verified, click Confirm import one more time to proceed.",
				"section.status": "Heartbeat status",
				"section.sessions": "Session bindings",
				"section.seeds": "Material pool",
				"section.interests": "Interest scope",
				"section.profile": "User profile (read-only)",
				"section.ledger": "Ledger",
				"section.corrections": "Corrections",
				"section.excerpt": "Excerpt book",
				"section.weekly": "Weekly report",
				"section.migrate": "Migrate to a new machine",
				"section.config": "Rhythm settings",
				"ledger.opened": "Opened: {path}",
				"ledger.failed": "Failed: {error}",
				"ledger.open": "Open the ledger",
				"ledger.openDone": "Open archive",
				"ledger.hint": "The ledger is the heartbeat agent's source of todos and topics, and can be edited by hand; checked-off items move to the archive",
				"corrections.opened": "Opened: {path} ({pending} awaiting review)",
				"corrections.failed": "Failed: {error}",
				"corrections.open": "Open the corrections book",
				"corrections.openDone": "Open archive",
				"corrections.hint": "When I get something wrong, log it here; once folded into the persona card or memory, check it off — reviewed items move to the archive",
				"excerpt.opened": "Opened: {path}",
				"excerpt.failed": "Failed: {error}",
				"excerpt.open": "Open the excerpt book",
				"excerpt.hint": "A place for sentences and small things: it only grows, and hand edits are never overwritten",
				"panel.title": "Heartbeat",
				"panel.subtitle": "dsh-heartbeat",
				"panel.badgeNative": "Native panel",
				"panel.tab.status": "Status",
				"panel.tab.sessions": "Sessions",
				"panel.tab.seeds": "Material",
				"panel.tab.interests": "Interests",
				"panel.tab.profile": "Profile",
				"panel.tab.weekly": "Weekly",
				"panel.tab.config": "Settings",
				// ── Ongoing projects (batch5 s3): profile view + settings TTL ──
				"section.projects": "Ongoing projects",
				"projects.counts": "Active {active} / Dormant {dormant} / Closed {closed}",
				"projects.unsupported": "This DSH version does not support the ongoing-projects view",
				"projects.retry": "Retry",
				"projects.showClosed": "Show closed",
				"projects.hideClosed": "Hide closed",
				"projects.emptyRows": "No ongoing projects",
				"projects.status.active": "Active",
				"projects.status.dormant": "Dormant",
				"projects.status.closed": "Closed",
				"projects.until": "Until {date}",
				"projects.close": "Close",
				"projects.closeConfirm": "Confirm close: {topic}",
				"projects.wake": "Wake",
				"projects.actionFailed": "Failed: {error}",
				"config.group.projects": "Projects",
				"config.group.projectsDesc": "Active window of ongoing projects: auto-dormant when due",
				"config.projectsTtl": "Project active days",
				"config.projectsTtlHint": "Default 14; auto-dormant when due, 1-60 days",
				"config.projectsTtlInvalid": "Project active days must be an integer within 1-60; save blocked",
			},
		};
		const fill = (text, params) => String(text).replace(/\{(\w+)\}/g, (match, key) => (params && key in params ? String(params[key]) : match));
		let localeSvc = null;
		// 宿主能力探测结果（模块级）：apply 时探一次，设置页挂载时若仍不可用再强探一次。
		// 只记 rpc 是否可用；只升不降（见过可用之后不再因一次取不到而回落）。
		const hostCaps = { probed: false, rpc: false };
		const t = (key, params) => {
			if (localeSvc) return localeSvc.bind(LOCALE_NS)(key, params);
			const text = DICT.zh[key];
			return text === undefined ? key : fill(text, params);
		};
		const L = (key, params) => t(key, params);

		const rowStyle = { display: "flex", alignItems: "center", gap: 8, margin: "6px 0" };
		const labelStyle = { minWidth: 140, fontSize: 13, color: "var(--dsw-alias-label-secondary)", flex: "none" };
		const inputStyle = { width: 90, height: 30, borderRadius: 9, border: "1px solid var(--dsw-alias-border-l2)", background: "var(--dsw-specific-input-bg, rgba(127,127,127,.08))", color: "var(--dsw-alias-label-primary)", padding: "0 10px", fontSize: 12.5, outline: "none" };
		const buttonStyle = { height: 28, padding: "0 14px", borderRadius: 9, border: "none", background: "linear-gradient(135deg, #339CFF, #5b8cff)", color: "#fff", fontSize: 12, fontWeight: 600, cursor: "pointer", flex: "none", boxShadow: "0 4px 14px rgba(51,156,255,.26)" };
		const buttonGhost = { ...buttonStyle, background: "rgba(127,127,127,.14)", color: "var(--dsw-alias-label-primary)", border: "1px solid var(--dsw-alias-border-l2)", boxShadow: "none" };
		const hintStyle = { fontSize: 12, lineHeight: 1.6, color: "var(--dsw-alias-label-tertiary)", margin: "5px 0" };

		const summaryStyle = { fontSize: 13, fontWeight: 600, color: "var(--dsw-alias-label-primary)", cursor: "pointer", padding: "6px 0" };
		const listStyle = { listStyle: "none", margin: "4px 0", padding: 0, fontSize: 12.5, color: "var(--dsw-alias-label-secondary)", display: "flex", flexDirection: "column", gap: 6 };
		const rowList = { display: "flex", alignItems: "center", gap: 10, padding: "5px 0" };
		const panelBox = { padding: "2px 0" };
		const panelHead = { display: "flex", alignItems: "baseline", justifyContent: "space-between", margin: "2px 0 8px" };
		const panelTitle = { fontSize: 15, fontWeight: 600, color: "var(--dsw-alias-label-primary)" };
		const panelSub = { fontSize: 12, color: "var(--dsw-alias-label-tertiary)" };
		const panelTabs = { display: "flex", flexWrap: "wrap", gap: 6, margin: "0 0 8px", borderBottom: "1px solid var(--dsw-alias-border-l2)", paddingBottom: 8 };
		const panelTab = { height: 27, padding: "0 13px", borderRadius: 9, border: "1px solid var(--dsw-alias-border-l2)", background: "transparent", color: "var(--dsw-alias-label-secondary)", fontSize: 12, cursor: "pointer" };
		const panelTabOn = { ...panelTab, background: "#339CFF", borderColor: "#339CFF", color: "#fff" };
		const blockHead = { fontSize: 13, fontWeight: 600, color: "var(--dsw-alias-label-primary)", margin: "14px 0 6px", paddingLeft: 9, borderLeft: "3px solid #339CFF" };

		function apply(ctx) {
			// settingsScope was removed in DSH 0.1.7 — never bound here again.
			// The rhythm editor rides the RPC channel (data/settings/ui.json on
			// the host), so the card works identically on every host generation.
			const locale = ctx.get("locale");
			if (locale && typeof locale.register === "function" && typeof locale.bind === "function") {
				localeSvc = locale;
				ctx.effect(() => locale.register(LOCALE_NS, { zh: DICT.zh, en: DICT.en }));
			}
			const getConnection = () => {
				try { return ctx.get("connection"); } catch { return undefined; }
			};
			// 探测一次；force 用于设置页挂载时复探（每个挂载只探一次）。
			// 只允许「不可用 → 可用」升级：已可用后即使这次取不到 connection 也不降级。
			const probeHost = (opts) => {
				const force = !!(opts && opts.force);
				if (hostCaps.probed && !force) return hostCaps;
				hostCaps.probed = true;
				const conn = getConnection();
				if (!hostCaps.rpc) {
					hostCaps.rpc = !!(conn && conn.rpc && typeof conn.rpc.call === "function");
				}
				return hostCaps;
			};
			probeHost();
			// connection 每次调用现取（晚注册的宿主照样能用）；没有闸门缓存。
			const rpc = async (endpoint, payload) => {
				const conn = getConnection();
				if (!conn || !conn.rpc || typeof conn.rpc.call !== "function") {
					throw new Error(t("error.rpcUnavailable"));
				}
				// C21：0.1.5 起自定义 rpc.handle 通道不可用，宿主侧改为 /api 下的精确
				// Fetch 路由；端点名走 payload.endpoint 字段（信封与 /api 同构）。
				const result = await conn.rpc.call("/api", "heartbeat", { endpoint, ...(payload ?? {}) }, undefined);
				if (!result || result.ok !== true) {
				 throw new Error((result && result.error && result.error.message) || t("error.rpcFailed"));
				}
				return result.value;
			};

			// ── 通用小组件 ────────────────────────────────────────────────

			function useAsync(fetcher, deps) {
				const [state, setState] = React.useState({ loading: true, error: null, value: null });
				React.useEffect(() => {
					let alive = true;
					setState({ loading: true, error: null, value: null });
					fetcher().then(
						(value) => { if (alive) setState({ loading: false, error: null, value }); },
						(error) => { if (alive) setState({ loading: false, error: String(error).slice(0, 120), value: null }); },
					);
					return () => { alive = false; };
				}, deps || []);
				return state;
			}
			// 时间格式跟随界面语言：宿主 locale 服务的快照带 active（'zh' | 'en'），
			// zh 映射成 zh-CN，其余直接当 BCP 47 用。取不到就退回 zh-CN——和旧行为一致，
			// 不会因为宿主版本差异把时间显示成空。
			const localeTag = () => {
				try {
					const snap = localeSvc && typeof localeSvc.getLocale === "function" ? localeSvc.getLocale() : null;
					const active = snap && snap.active;
					if (!active) return "zh-CN";
					return active === "zh" ? "zh-CN" : String(active);
				} catch { return "zh-CN"; }
			};
			const fmtTime = (iso) => {
				try {
					const d = new Date(iso);
					if (Number.isNaN(d.getTime())) return String(iso);
					return d.toLocaleString(localeTag(), { hour12: false });
				} catch { return String(iso); }
			};
			// MM-DD HH:mm（本地时区），用于「保存于 …」这类紧凑时间戳
			const fmtMonthDayClock = (ms) => {
				try {
					const d = new Date(ms);
					if (Number.isNaN(d.getTime())) return String(ms);
					const two = (n) => String(n).padStart(2, "0");
					return two(d.getMonth() + 1) + "-" + two(d.getDate()) + " " + two(d.getHours()) + ":" + two(d.getMinutes());
				} catch { return String(ms); }
			};

			// ── 心跳状态卡片 ──────────────────────────────────────────────
			function StatusCard() {
				const { loading, error, value } = useAsync(() => rpc("status"), []);
				React.useEffect(() => {
					const timer = setInterval(() => { rpc("status").then((v) => setStateSafe(v)).catch(() => {}); }, 30000);
					return () => clearInterval(timer);
				}, []);
				const stateRef = React.useRef(null);
				function setStateSafe(v) { stateRef.current = v; force(); }
				const [, force] = React.useReducer((x) => x + 1, 0);
				const view = stateRef.current || value;
				if (loading && !view) return React.createElement("div", { style: hintStyle }, t("common.loading"));
				if (error) return React.createElement("div", { style: hintStyle }, L("status.loadFailed", { error }));
				const lb = view.lastBeat || {};
				const verdictText = lb.verdict === "spoke" ? L("status.spoke", { text: (lb.text || "").slice(0, 60) })
					: lb.verdict === "silent" ? L("status.silent", { reason: lb.reason || "" })
					: lb.verdict === "spoke_failed" ? L("status.spokeFailed", { reason: lb.reason || "" })
					: lb.verdict === "error" ? L("status.error", { reason: lb.reason || "" }) : t("status.none");
				const sb = view.statusbar || {};
				const SCENE_KEYS = {
					"quiet-hours": "scene.quietHours",
					"just-spoke": "scene.justSpoke",
					"wandering": "scene.wandering",
					"busy": "scene.busy",
					"present": "scene.present",
					"away": "scene.away",
				};
				const sceneLabel = sb.lastStatus ? (SCENE_KEYS[sb.lastStatus.scene] ? t(SCENE_KEYS[sb.lastStatus.scene]) : sb.lastStatus.scene) : "";
				const statusText = sb.lastStatus
					? (sb.lastStatus.note
						? L("status.currentWithNote", { scene: sceneLabel, note: sb.lastStatus.note })
						: L("status.current", { scene: sceneLabel }))
					: t("status.currentEmpty");
				const usedNum = (view.cap && Number(view.cap.used)) || 0;
				const maxNum = (view.cap && Number(view.cap.max)) || 0;
				const ratio = maxNum > 0 ? Math.min(1, usedNum / maxNum) : 0;
				const tile = (label, value, hint, extra) => React.createElement(
					"div",
					{ className: "hb-tile" + (extra ? " " + extra : "") },
					React.createElement("span", { className: "hb-tileLabel" }, label),
					React.createElement("span", { className: "hb-tileValue" }, value),
					hint ? React.createElement("span", { className: "hb-tileHint" }, hint) : null,
				);
				const mood = view.quiet
					? { cls: "hb-badgeOff", text: t("status.quiet") }
					: { cls: "hb-badgeOk", text: L("status.rhythm", { interval: view.intervalMin }) };
				const timeInjectText = sb.timeInjectMin === 0 ? t("status.timeInjectOff")
					: L("status.timeInjectEvery", { interval: sb.timeInjectMin, last: sb.lastTimeInjectAt ? fmtTime(sb.lastTimeInjectAt) : t("status.never") });
				const barClass = ratio >= 1 ? "hb-barFill hb-barFillWarn" : "hb-barFill";
				return React.createElement(
					"div",
					{ className: "hb-body" },
					React.createElement(
						"div",
						{ className: "hb-card" },
						React.createElement("div", { className: "hb-cardHead" },
							React.createElement("span", { className: "hb-cardTitle" }, t("section.status")),
							React.createElement("span", { className: "hb-badge " + mood.cls },
								React.createElement("i", { className: "hb-dot" }),
								mood.text)),
						React.createElement("div", { className: "hb-grid" },
							tile(t("status.lastBeatShort"), lb.at ? fmtTime(lb.at) : t("common.unknown")),
							tile(t("status.versionShort"), "v" + (view.version || t("common.unknown"))),
							React.createElement("div", { className: "hb-tile" },
								React.createElement("span", { className: "hb-tileLabel" }, t("status.todaySimple")),
								React.createElement("span", { className: "hb-tileValue" }, usedNum + " / " + maxNum),
								React.createElement("div", { className: "hb-bar" },
									React.createElement("div", { className: barClass, style: { width: Math.round(ratio * 100) + "%" } }))),
							tile(t("status.timeInjectShort"), timeInjectText),
							tile(t("status.resultShort"), verdictText, null, "hb-tileWide"),
							tile(t("status.currentShort"),
								sb.enabled === false ? L("status.statusbarOff", { status: statusText }) : statusText,
								null, "hb-tileWide hb-tileAccent"),
						),
					),
				);
			}

			// ── 会话绑定 ──────────────────────────────────────────────────
			function SessionsSection() {
				const [data, setData] = React.useState(null);
				const [error, setError] = React.useState(null);
				const [showUnbound, setShowUnbound] = React.useState(false);
				const [query, setQuery] = React.useState("");
				const reload = React.useCallback(() => {
					Promise.all([rpc("sessions.list"), rpc("bindings.get"), rpc("config.get")]).then(
						([sessions, bindings, cfg]) => setData({ sessions: sessions.sessions, bindings: bindings.bindings, autoObserve: !!(cfg && cfg.autoObserve) }),
						(e) => setError(String(e).slice(0, 100)),
					);
				}, []);
				React.useEffect(() => { reload(); }, [reload]);
				if (error) return React.createElement("div", { style: hintStyle }, L("common.loadFailed", { error }));
				if (!data) return React.createElement("div", { style: hintStyle }, t("common.loading"));
				const bound = data.sessions.filter((s) => s.deliver || s.observe);
				const doUnbind = (id) => rpc("bindings.remove", { sessionId: id }).then(reload, (e) => setError(String(e).slice(0, 100)));
				const doBind = (id, deliver, observe) => rpc("bindings.add", { sessionId: id, deliver, observe }).then(reload, (e) => setError(String(e).slice(0, 100)));
				// 已绑定的会话照样能改开关：D13 允许投递 + 观察同时开，所以这里按字段单独
				// 翻转，而不是把会话当成"已绑定就锁死"。两个都关 = 真正解绑。
				const setFlags = (id, deliver, observe) => {
					const call = (!deliver && !observe)
						? rpc("bindings.remove", { sessionId: id })
						: rpc("bindings.add", { sessionId: id, deliver, observe });
					return call.then(reload, (e) => setError(String(e).slice(0, 100)));
				};
				const flagStyle = (on) => (on ? buttonGhost : { ...buttonGhost, opacity: 0.5 });
				// 会话名：宿主从 projcache 取 title；无 title 时回退 id 前缀
				const nameOf = (s) => s.title || (s.home ? t("sessions.homeName") : s.id.slice(0, 19) + "…");
				const q = query.trim().toLowerCase();
				const matches = (s) => !q || nameOf(s).toLowerCase().includes(q) || s.id.toLowerCase().includes(q);
				const unbound = data.sessions.filter((s) => !s.deliver && !s.observe && matches(s));
				const modesOf = (s) => (s.deliver && s.observe ? t("sessions.modesBoth") : s.deliver ? t("sessions.deliver") : t("sessions.observe"));
				return React.createElement(
					"div",
					null,
					React.createElement("div", { style: blockHead }, t("section.sessions")),
					React.createElement("div", { style: hintStyle }, t("sessions.hint")),
					// v2.5 自动跟随：开关存 policy 用户层（config.set 的 autoObserve 键），
					// 不放会话行里——它不是某个会话的 flag，而是"当前焦点"这一机制的开关。
					React.createElement("div", { style: rowList },
						React.createElement("span", { style: { flex: 1, fontSize: 12 } }, t("sessions.autoObserve")),
						React.createElement("button", {
							style: flagStyle(data.autoObserve),
							title: data.autoObserve ? t("sessions.autoObserveTitleOn") : t("sessions.autoObserveTitleOff"),
							onClick: () => rpc("config.set", { autoObserve: !data.autoObserve }).then(reload, (e) => setError(String(e).slice(0, 100))),
						}, (data.autoObserve ? "☑ " : "☐ ") + t(data.autoObserve ? "common.on" : "common.off")),
					),
					React.createElement("div", { style: hintStyle }, t("sessions.autoObserveHint")),
					bound.map((s) => React.createElement("div", { key: s.id, style: rowList },
						React.createElement("span", { style: { flex: 1, fontSize: 12 } },
							L("sessions.boundRow", { name: nameOf(s), modes: modesOf(s) })),
						React.createElement("span", { style: { display: "flex", gap: 4 } },
							React.createElement("button", { style: flagStyle(s.deliver), title: s.deliver ? t("sessions.deliverTitleOn") : t("sessions.deliverTitleOff"), onClick: () => setFlags(s.id, !s.deliver, s.observe) }, (s.deliver ? "☑ " : "☐ ") + t("sessions.deliver")),
							React.createElement("button", { style: flagStyle(s.observe), title: s.observe ? t("sessions.observeTitleOn") : t("sessions.observeTitleOff"), onClick: () => setFlags(s.id, s.deliver, !s.observe) }, (s.observe ? "☑ " : "☐ ") + t("sessions.observe")),
							React.createElement("button", { style: buttonGhost, onClick: () => doUnbind(s.id) }, t("sessions.unbind")),
						),
					)),
					bound.length === 0 ? React.createElement("div", { style: hintStyle }, t("sessions.noBound")) : null,
					React.createElement("div", { style: rowStyle },
						React.createElement("button", { style: buttonGhost, onClick: () => setShowUnbound(!showUnbound) }, showUnbound ? t("sessions.collapseUnbound") : L("sessions.bindOthers", { count: unbound.length }))),
					showUnbound ? React.createElement(
						"div",
						null,
						React.createElement("input", { style: { ...inputStyle, width: "100%", margin: "4px 0", boxSizing: "border-box" }, placeholder: t("sessions.filterPlaceholder"), value: query, onChange: (e) => setQuery(e.target.value) }),
						unbound.length === 0 ? React.createElement("div", { style: hintStyle }, t("sessions.noMatch")) : null,
						unbound.map((s) => React.createElement("div", { key: s.id, style: rowList },
							React.createElement("span", { style: { flex: 1, fontSize: 12 } }, nameOf(s), s.home ? t("sessions.homeNoBind") : ""),
							s.home ? null : React.createElement(
								"span",
								{ style: { display: "flex", gap: 4 } },
								React.createElement("button", { style: buttonStyle, onClick: () => doBind(s.id, true, false) }, t("sessions.bindDeliver")),
								React.createElement("button", { style: buttonGhost, onClick: () => doBind(s.id, false, true) }, t("sessions.bindObserve")),
								React.createElement("button", { style: buttonGhost, onClick: () => doBind(s.id, true, true) }, t("sessions.modesBoth")),
							),
						)),
					) : null,
				);
			}

			// ── 素材来源：B站扫码登录（v2.3.0）─────────────────────────────
			// 素材 tab 顶部的登录入口：状态行走 bili.status；扫码流程走
			// bili.login.start 拿 dataURL 二维码（弹层展示），之后每 2 秒
			// bili.login.poll 轮询一次。成功/过期/出错即停表并收起弹层，
			// 成功后刷新登录状态；弹层有「取消」按钮、点遮罩空白也能关。
			// 卸载时清掉轮询定时器。所有文案走 DICT。
			function BiliLoginCard() {
				const [status, setStatus] = React.useState(null);
				const [phase, setPhase] = React.useState("idle"); // idle|starting|waiting|scanned|success|expired|error
				const [errMsg, setErrMsg] = React.useState("");
				const [qrDataUrl, setQrDataUrl] = React.useState(null);
				const [modal, setModal] = React.useState(false);
				const pollTimer = React.useRef(null);
				// 竞态守卫：sessionRef 记当前有效的 sessionId，startSeqRef 给每次 start
				// 发号。连点/旧流程晚归时，过期的 start 结果与 poll 回调一律忽略，
				// 不会误关新弹层。
				const sessionRef = React.useRef(null);
				const startSeqRef = React.useRef(0);
				const stopPolling = React.useCallback(() => {
					if (pollTimer.current !== null) { clearInterval(pollTimer.current); pollTimer.current = null; }
				}, []);
				// 组件卸载：轮询定时器必须跟着走，不留后台请求
				React.useEffect(() => () => stopPolling(), [stopPolling]);
				const reload = React.useCallback(() => {
					rpc("bili.status").then(setStatus, () => setStatus({ loggedIn: false, savedAt: null }));
				}, []);
				React.useEffect(() => { reload(); }, [reload]);
				const closeLogin = (next, message) => {
					stopPolling();
					sessionRef.current = null;
					setQrDataUrl(null);
					setModal(false);
					setPhase(next);
					setErrMsg(message || "");
					if (next === "success") reload();
				};
				// 用户主动放弃：会话留在服务端内存里自然过期，不为此新增 rpc 调用
				const cancelLogin = () => {
					stopPolling();
					startSeqRef.current += 1; // 让在途的 start 结果作废
					sessionRef.current = null;
					setQrDataUrl(null);
					setModal(false);
					setPhase("idle");
					setErrMsg("");
				};
				const startLogin = async () => {
					stopPolling();
					const seq = ++startSeqRef.current;
					setErrMsg("");
					setPhase("starting");
					let v;
					try {
						v = await rpc("bili.login.start");
					} catch (e) {
						if (startSeqRef.current !== seq) return; // 已被更新的启动/取消取代
						setPhase("error");
						setErrMsg(String(e).slice(0, 80));
						return;
					}
					if (startSeqRef.current !== seq) return; // 晚归的旧结果：丢弃
					sessionRef.current = v.sessionId;
					setQrDataUrl(v.qrDataUrl);
					setModal(true);
					setPhase("waiting");
					stopPolling();
					pollTimer.current = setInterval(() => {
						rpc("bili.login.poll", { sessionId: v.sessionId }).then(
							(r) => {
								if (sessionRef.current !== v.sessionId) return; // 非当前会话：忽略
								if (r.state === "waiting" || r.state === "scanned") { setPhase(r.state); return; }
								if (r.state === "success") closeLogin("success");
								else if (r.state === "expired") closeLogin("expired");
								else closeLogin("error", r.message || "");
							},
							(e) => {
								if (sessionRef.current !== v.sessionId) return;
								closeLogin("error", String(e).slice(0, 80));
							},
						);
					}, 2000);
				};
				const loggedIn = !!(status && status.loggedIn);
				const savedAt = status && status.loggedIn && typeof status.savedAt === "number" ? status.savedAt : null;
				const stateLine = status === null ? t("common.loading")
					: loggedIn ? L("bili.status.loggedIn", { time: savedAt !== null ? fmtMonthDayClock(savedAt) : t("common.unknown") })
					: t("bili.status.notLoggedIn");
				const phaseText = phase === "starting" ? t("bili.state.starting")
					: phase === "waiting" ? t("bili.state.waiting")
					: phase === "scanned" ? t("bili.state.scanned")
					: phase === "success" ? t("bili.state.success")
					: phase === "expired" ? t("bili.state.expired")
					: phase === "error" ? t("bili.state.error")
					: null;
				const badgeCls = loggedIn ? "hb-badge hb-badgeOk" : "hb-badge hb-badgeOff";
				return React.createElement(
					"div",
					{ className: "hb-card" },
					React.createElement("div", { className: "hb-cardHead" },
						React.createElement("span", { className: "hb-cardTitle" }, t("bili.sourceTitle")),
						React.createElement("span", { className: badgeCls },
							React.createElement("i", { className: "hb-dot" }),
							stateLine)),
					React.createElement("div", { className: "hb-row" },
						React.createElement("button", {
							className: phase === "starting" ? "hb-btn" : "hb-btn hb-btnPrimary",
							disabled: phase === "starting",
							onClick: () => { void startLogin(); },
						}, loggedIn ? t("bili.reloginButton") : t("bili.loginButton")),
						phaseText ? React.createElement("span", { className: phase === "error" ? "hb-err" : "hb-ok" },
							phase === "error" && errMsg ? L("bili.state.errorDetail", { error: errMsg }) : phaseText) : null),
					modal ? React.createElement(
						"div",
						{ className: "hb-modalMask", onClick: (e) => { if (e.target === e.currentTarget) cancelLogin(); } },
						React.createElement(
							"div",
							{ className: "hb-modal" },
							React.createElement("div", { className: "hb-cardTitle" }, t("bili.qrHeading")),
							React.createElement("img", { className: "hb-qrImg", src: qrDataUrl, alt: t("bili.qrHeading") }),
							React.createElement("div", { className: "hb-hint" },
								phase === "scanned" ? t("bili.state.scanned") : t("bili.state.waiting")),
							React.createElement("div", { className: "hb-hint" }, t("bili.qrHint")),
							React.createElement("button", { className: "hb-btn", onClick: cancelLogin }, t("bili.cancel")),
						),
					) : null,
				);
			}

			// ── 素材池（v1.9.3 三版）：话题 / 聊天 × 活跃 / 归档，四个按钮各看一类 ──
			// 和画像分区同一套 tab 交互，风格统一；一次只看一类。
			function SeedsSection() {
				const [data, setData] = React.useState(null);
				const [error, setError] = React.useState(null);
				const [tab, setTab] = React.useState("topic");
				const [confirmId, setConfirmId] = React.useState(null);
				const [filter, setFilter] = React.useState("");
				const reload = React.useCallback(() => {
					rpc("seeds.list").then(setData, (e) => setError(String(e).slice(0, 100)));
				}, []);
				React.useEffect(() => { reload(); }, [reload]);
				if (error) return React.createElement("div", { style: hintStyle }, L("common.loadFailed", { error }));
				if (!data) return React.createElement("div", { style: hintStyle }, t("common.loading"));
				const act = (endpoint, id) => rpc(endpoint, { id }).then(reload, (e) => setError(String(e).slice(0, 100)));
				// 两栏行：左侧标签行（tag/source 徽标 + 使用次数）+ 截断正文，
				// 右侧操作按钮组；鼠标悬停正文可通过 title 看全文。
				const seedRow = { ...rowList, alignItems: "flex-start", padding: "5px 0", borderBottom: "1px solid var(--dsw-alias-border-l2)" };
				const chip = { flex: "none", fontSize: 11, lineHeight: "18px", padding: "0 6px", borderRadius: 6, background: "var(--dsw-alias-interactive-bg-hover, #444)", color: "var(--dsw-alias-label-secondary)" };
				const row = (s, archived) => React.createElement("div", { key: s.id, style: seedRow },
					React.createElement("div", { style: { flex: 1, minWidth: 0 } },
						React.createElement("div", { style: { display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", marginBottom: 2 } },
							React.createElement("span", { style: chip }, String(s.tag)),
							React.createElement("span", { style: chip }, String(s.source)),
							React.createElement("span", { style: hintStyle }, t("seeds.usedCount", { n: s.used || 0 })),
						),
						React.createElement("div", { style: { fontSize: 12.5, wordBreak: "break-word", color: "var(--dsw-alias-label-secondary)" }, title: s.text },
							String(s.text || "").length > 80 ? String(s.text).slice(0, 80) + "…" : String(s.text || "")),
					),
					React.createElement("span", { style: { display: "flex", gap: 4, flex: "none", paddingTop: 2 } },
						archived
							? React.createElement("button", { style: buttonGhost, onClick: () => act("seeds.restore", s.id) }, t("seeds.restore"))
							: React.createElement("button", { style: buttonGhost, onClick: () => act("seeds.archive", s.id) }, t("seeds.archive")),
						confirmId === s.id
							? React.createElement("button", { style: { ...buttonStyle, background: "#e5484d" }, onClick: () => { setConfirmId(null); act("seeds.delete", s.id); } }, t("common.confirmDelete"))
							: React.createElement("button", { style: buttonGhost, onClick: () => setConfirmId(s.id) }, t("common.delete")),
					),
				);
				const isChat = (s) => (s.category || "topic") === "chat";
				const topics = data.active.filter((s) => !isChat(s));
				const chats = data.active.filter(isChat);
				const arcTopics = data.archived.filter((s) => !isChat(s));
				const arcChats = data.archived.filter(isChat);
				const archived = tab.indexOf("arc") === 0;
				const chat = tab.indexOf("chat") >= 0;
				const fullList = archived ? (chat ? arcChats : arcTopics) : (chat ? chats : topics);
				// 本地关键字过滤：匹配 text / tag / source，大小写不敏感，不发请求
				const kw = filter.trim().toLowerCase();
				const hit = (s) => !kw
					|| String(s.text || "").toLowerCase().indexOf(kw) >= 0
					|| String(s.tag || "").toLowerCase().indexOf(kw) >= 0
					|| String(s.source || "").toLowerCase().indexOf(kw) >= 0;
				const list = fullList.filter(hit);
				const tabButton = (key, label, count) => React.createElement("button", {
					key,
					style: tab === key ? buttonStyle : buttonGhost,
					onClick: () => setTab(key),
				}, L("common.labelWithCount", { label, count }));
				// 空态二分：分类本身为空 vs 有关键字过滤后无结果，文案分开
				const categoryEmpty = fullList.length === 0;
				return React.createElement(
					"div",
					null,
					React.createElement("div", { style: hintStyle }, L("seeds.activeSummary", { active: data.active.length, cap: data.cap, archived: data.archived.length })),
					React.createElement("div", { style: rowStyle },
						React.createElement("input", { style: { ...inputStyle, width: "100%", boxSizing: "border-box" }, placeholder: t("seeds.filterPlaceholder"), value: filter, onChange: (e) => setFilter(e.target.value) }),
						kw ? React.createElement("button", { style: buttonGhost, onClick: () => setFilter("") }, t("seeds.filterClear")) : null,
					),
					React.createElement("div", { style: tabRow },
						tabButton("topic", t("seeds.tabTopic"), topics.length),
						tabButton("chat", t("seeds.tabChat"), chats.length),
						tabButton("arc-topic", t("seeds.tabArchivedTopic"), arcTopics.length),
						tabButton("arc-chat", t("seeds.tabArchivedChat"), arcChats.length)),
					React.createElement("div", { style: hintStyle }, archived
						? (chat ? t("seeds.hintArchivedChat") : t("seeds.hintArchivedTopic"))
						: (chat ? t("seeds.hintChat") : t("seeds.hintTopic"))),
					list.length === 0
						? React.createElement("div", { style: hintStyle },
							categoryEmpty
								? (archived ? t("seeds.emptyArchived") : t("seeds.empty"))
								: t("seeds.filterNoMatch"))
						: React.createElement("div", { style: scrollBox },
							kw ? React.createElement("div", { style: { ...hintStyle, padding: "2px 0" } }, t("seeds.filterHint", { n: list.length })) : null,
							list.map((s) => row(s, archived))),
				);
			}

			// ── 兴趣范围 + 浏览时段（v1.4.0）──────────────────────────────
			// 首编继承出厂：第一次增删/存时段时，插件自动把出厂 interests.json
			// 完整复制进 data/settings/interests.json，之后卡片就是唯一入口。
			function InterestsSection() {
				const [data, setData] = React.useState(null);
				const [error, setError] = React.useState(null);
				const [status, setStatus] = React.useState("");
				const [confirmText, setConfirmText] = React.useState(null);
				const [draft, setDraft] = React.useState("");
				const [draftWindows, setDraftWindows] = React.useState(null);
				const reload = React.useCallback(() => {
					rpc("interests.list").then((doc) => {
						setData(doc);
						setDraftWindows((prev) => prev || (doc._schedule?.windows || []).map((w) => ({ id: w.id || (w.start + "-" + w.end), start: w.start, end: w.end })));
					}, (e) => setError(String(e).slice(0, 100)));
				}, []);
				React.useEffect(() => { reload(); }, [reload]);
				if (error) return React.createElement("div", { style: hintStyle }, L("common.loadFailed", { error }));
				if (!data) return React.createElement("div", { style: hintStyle }, t("common.loading"));
				const interests = data.interests || [];
				const windowsCount = (data._schedule?.windows || []).length;
				const doAdd = () => {
					const text = draft.trim();
					if (!text) return;
					rpc("interests.add", { text }).then(
						() => { setDraft(""); setStatus(t("interests.added")); reload(); },
						(e) => setStatus(L("interests.addFailed", { error: String(e).slice(0, 80) })),
					);
				};
				const doRemove = (text) => rpc("interests.remove", { text }).then(
					() => { setConfirmText(null); setStatus(t("interests.deleted")); reload(); },
					(e) => { setConfirmText(null); setStatus(L("interests.deleteFailed", { error: String(e).slice(0, 80) })); },
				);
				const saveWindows = () => {
					rpc("interests.setWindows", { windows: draftWindows }).then(
						() => { setStatus(t("interests.savedWindows")); reload(); },
						(e) => setStatus(L("interests.saveFailed", { error: String(e).slice(0, 80) })),
					);
				};
				const editWindow = (idx, field, value) => setDraftWindows((ws) => ws.map((w, i) => (i === idx ? { ...w, [field]: value } : w)));
				return React.createElement(
					"div",
					null,
					React.createElement("div", { style: { ...hintStyle, fontWeight: 600, color: "var(--dsw-alias-label-secondary)" } },
						t("interests.stats", { n: interests.length, m: windowsCount })),
					React.createElement("div", { style: hintStyle }, t("interests.statsNote")),
					React.createElement("div", { style: hintStyle }, t("interests.hint")),
					interests.map((item) => React.createElement("div", { key: item, style: rowList },
						React.createElement("span", { style: { flex: 1, fontSize: 12 } }, item),
						confirmText === item
							? React.createElement("button", { style: { ...buttonStyle, background: "#e5484d" }, onClick: () => doRemove(item) }, t("common.confirmDelete"))
							: React.createElement("button", { style: buttonGhost, onClick: () => setConfirmText(item) }, t("common.delete")),
					)),
					interests.length === 0 ? React.createElement("div", { style: hintStyle }, t("interests.empty")) : null,
					React.createElement("div", { style: rowStyle },
						React.createElement("input", { style: { ...inputStyle, width: 240 }, placeholder: t("interests.placeholder"), value: draft, onChange: (e) => setDraft(e.target.value), onKeyDown: (e) => { if (e.key === "Enter") doAdd(); } }),
						React.createElement("button", { style: buttonStyle, onClick: doAdd }, t("common.add")),
					),
					React.createElement("div", { style: { ...hintStyle, marginTop: 10 } }, t("interests.windowsHint")),
					(draftWindows || []).map((w, idx) => React.createElement("div", { key: idx, style: rowList },
						React.createElement("input", { style: inputStyle, type: "time", value: w.start, onChange: (e) => editWindow(idx, "start", e.target.value) }),
						React.createElement("span", { style: hintStyle }, t("interests.to")),
						React.createElement("input", { style: inputStyle, type: "time", value: w.end, onChange: (e) => editWindow(idx, "end", e.target.value) }),
						(draftWindows.length > 1) ? React.createElement("button", { style: buttonGhost, onClick: () => setDraftWindows((ws) => ws.filter((_, i) => i !== idx)) }, t("common.remove")) : null,
					)),
					React.createElement("div", { style: rowStyle },
						React.createElement("button", { style: buttonGhost, onClick: () => setDraftWindows((ws) => [...(ws || []), { id: "", start: "11:00", end: "13:00" }]) }, t("interests.addWindow")),
						React.createElement("button", { style: buttonStyle, onClick: saveWindows }, t("interests.saveWindows")),
					),
					status ? React.createElement("div", { style: hintStyle }, status) : null,
				);
			}

			// ── 画像入口共享常量（仅 ProfileSection 使用）────────────────────
			const PARTITIONS = [
				{ key: "interest", labelKey: "profile.tabInterest" },
				{ key: "projects", labelKey: "profile.tabProjects" },
				{ key: "comm", labelKey: "profile.tabComm" },
				{ key: "psy", labelKey: "profile.tabPsy" },
			];
			const entryBox = { borderLeft: "2px solid var(--dsw-alias-border-l2)", paddingLeft: 8, margin: "6px 0" };
			// v1.9.3：分区条目一多就顶到屏幕外，给个固定高度的滚动区。
			const scrollBox = { maxHeight: 320, overflowY: "auto", padding: "4px 6px", border: "1px solid var(--dsw-alias-border-l2)", borderRadius: 6 };

			const entryHead = { fontSize: 12, color: "var(--dsw-alias-label-tertiary)", marginBottom: 2, wordBreak: "break-word" };
			const entryBody = { fontSize: 12.5, lineHeight: 1.65, whiteSpace: "pre-wrap", wordBreak: "break-word", color: "var(--dsw-alias-label-secondary)", margin: "2px 0" };
			const tabRow = { display: "flex", flexWrap: "wrap", gap: 6, margin: "6px 0" };

			// ── 画像入口（v2.0 → v2.1.0 面板版）：四个分区 + 引擎室输入 ─────
			// 一次只看一个分区，条目一条一块、正文自动换行；另给一个只读的
			// 「引擎室输入」视图。新增：单条正文过长（约超 4 行）时默认收起，
			// 点「展开全文」看全文；刷新 / 导出按钮保留。
			function ProfileSection() {
				const [data, setData] = React.useState(null);
				const [digest, setDigest] = React.useState(null);
				const [tab, setTab] = React.useState("interest");
				const [error, setError] = React.useState(null);
				const [status, setStatus] = React.useState("");
				const [expanded, setExpanded] = React.useState({});
				const load = React.useCallback(() => {
					rpc("profile.partitions").then(setData, (e) => setError(String(e).slice(0, 120)));
					rpc("profile.digest").then(setDigest, () => { /* 引擎室输入是附加视图，失败不挡分区 */ });
				}, []);
				React.useEffect(() => { load(); }, [load]);
				const doExport = () => rpc("profile.export").then(
					(v) => setStatus(L("profile.exported", { path: v.path })),
					(e) => setError(String(e).slice(0, 120)),
				);
				if (error) return React.createElement("div", { style: hintStyle }, L("common.loadFailed", { error }));
				if (!data) return React.createElement("div", { style: hintStyle }, t("common.loading"));
				const groups = data.partitions || {};
				const group = groups[tab] || { total: 0, valid: 0, entries: [] };
				const entries = group.entries || [];
				const tabButton = (key, label, count) => React.createElement("button", {
					key,
					style: tab === key ? buttonStyle : buttonGhost,
					onClick: () => setTab(key),
				}, count === undefined ? label : L("common.labelWithCount", { label, count }));
				// 单条折叠：超过约 4 行（>160 字符或 >4 个换行）才给折叠按钮；
				// 展开状态按条目 key 记在组件 state，切换 tab / 刷新后回到收起态。
				const isLong = (str) => { const s = String(str || ""); return s.length > 160 || s.split("\n").length > 4; };
				const bodyStyle = (open) => open ? entryBody : {
					...entryBody, display: "-webkit-box", WebkitLineClamp: 4, WebkitBoxOrient: "vertical", overflow: "hidden",
				};
				const entryKey = (e) => e.id || (String(e.topic) + String(e.content).slice(0, 12));
				const entryView = (e) => {
					const key = entryKey(e);
					const open = expanded[key] === true;
					return React.createElement("div", { key, style: entryBox },
						React.createElement("div", { style: entryHead },
							(e.topic || "") + "/" + (e.subTopic || "")
							+ L("profile.conf", { value: Number(e.confidence || 0).toFixed(2) })
							+ (e.temporal ? L("profile.temporal", { value: e.temporal }) : "")
							+ (e.lowActivity ? t("profile.stale") : "")
							+ (e.updatedAt ? L("profile.updated", { date: String(e.updatedAt).slice(0, 10) }) : "")),
						React.createElement("div", { style: bodyStyle(open) }, e.content || ""),
						isLong(e.content) ? React.createElement("button", {
							style: { ...buttonGhost, height: 20, fontSize: 11, padding: "0 8px", marginTop: 2 },
							onClick: () => setExpanded((m) => ({ ...m, [key]: !open })),
						}, open ? t("profile.collapse") : t("profile.expand")) : null,
					);
				};
				const om = (digest && digest.omitted) || { tact: 0, topic: 0, wander: 0 };
				return React.createElement(
					"div",
					{ style: listStyle },
					React.createElement("div", { style: tabRow },
						PARTITIONS.map((p) => tabButton(p.key, t(p.labelKey), (groups[p.key] || {}).valid || 0)),
						tabButton("__engine", t("profile.engine"))),
					tab === "__engine"
						? React.createElement("div", null,
							React.createElement("div", { style: hintStyle }, digest
								? L("profile.digest", { total: digest.totalChars, budget: digest.budgetChars, budgetState: digest.withinBudget ? t("profile.withinBudget") : t("profile.overBudget"), tact: om.tact, topic: om.topic, wander: om.wander })
								: t("common.loading")),
							React.createElement("div", { style: scrollBox },
								React.createElement("div", null,
									React.createElement("b", null, t("profile.tactFacet")),
									React.createElement("div", { style: entryBody }, (digest && digest.tact) || t("common.empty"))),
								React.createElement("div", null,
									React.createElement("b", null, t("profile.topicFacet")),
									React.createElement("div", { style: entryBody }, (digest && digest.topic) || t("common.empty"))),
								React.createElement("div", null,
									React.createElement("b", null, t("profile.wanderFacet")),
									React.createElement("div", { style: entryBody }, (digest && digest.wander) || t("common.empty")))))
						: React.createElement("div", null,
							React.createElement("div", { style: hintStyle }, L("profile.valid", { valid: group.valid, historical: group.total - group.valid })),
							entries.length === 0
								? React.createElement("div", { style: hintStyle }, t("profile.emptyPartition"))
								: React.createElement("div", { style: scrollBox }, entries.map((e) => entryView(e)))),
					React.createElement("div", { style: rowStyle },
						React.createElement("button", { style: buttonGhost, onClick: () => { load(); } }, t("common.refresh")),
						React.createElement("button", { style: buttonGhost, onClick: () => { void doExport(); } }, t("profile.exportMarkdown"))),
					status ? React.createElement("div", { style: hintStyle }, status) : null,
				);
			}


			// ── 进行中项目（批次5 s3）：projects.list / close / wake ─────────
			// 旧宿主没有这三个端点：projects.list 首拉失败 → 整块降级为「当前
			// 版本不支持」一行（附错误详情与重试按钮），不抛未捕获异常；行字段
			// 逐个防御，缺什么显示「—」。不做轮询：挂载 / 开关切换 / 操作成功 /
			// 手动重试时才拉。RPC 形状以宿主实现为准：
			// value = { projects: rows, total, counts:{active,dormant,closed} }。
			function ProjectsBlock() {
				const [rows, setRows] = React.useState(null);        // null = 尚未成功拉到
				const [counts, setCounts] = React.useState(null);
				const [loadErr, setLoadErr] = React.useState(null);  // 首拉失败 → 不支持档
				const [listErr, setListErr] = React.useState("");    // 已加载后的重拉失败 → 错误行 + 重试
				const [includeClosed, setIncludeClosed] = React.useState(false);
				const [confirmId, setConfirmId] = React.useState(null);
				const [actionErr, setActionErr] = React.useState({}); // { [id]: message }
				// 迟到响应守卫：开关/操作连发时，旧请求的结果不许覆盖新请求的。
				const seqRef = React.useRef(0);
				const load = React.useCallback((inc) => {
					const seq = ++seqRef.current;
					return rpc("projects.list", { limit: 20, includeClosed: inc === true }).then(
						(v) => {
							if (seq !== seqRef.current) return v;
							const list = v && Array.isArray(v.projects) ? v.projects : [];
							setRows(list);
							setCounts(v && v.counts && typeof v.counts === "object" ? v.counts : null);
							setLoadErr(null);
							setListErr("");
							return v;
						},
					);
				}, []);
				React.useEffect(() => {
					let alive = true;
					load(false).catch((e) => { if (alive) setLoadErr(String(e).slice(0, 120)); });
					return () => { alive = false; };
				}, [load]);
				const retryFirst = () => {
					setRows(null); setLoadErr(null); setListErr("");
					load(false).catch((e) => setLoadErr(String(e).slice(0, 120)));
				};
				const retryList = () => {
					setListErr("");
					load(includeClosed).catch((e) => setListErr(String(e).slice(0, 120)));
				};
				const toggleClosed = () => {
					const next = !includeClosed;
					setIncludeClosed(next);
					setListErr("");
					load(next).catch((e) => setListErr(String(e).slice(0, 120)));
				};
				const act = (endpoint, id) => {
					if (!id) return;
					setActionErr((m) => ({ ...m, [id]: "" }));
					rpc(endpoint, { id }).then(
						() => { load(includeClosed).catch((e) => setListErr(String(e).slice(0, 120))); },
						(e) => setActionErr((m) => ({ ...m, [id]: String(e).slice(0, 80) })),
					);
				};
				const onCloseClick = (row) => {
					const id = row && row.id != null && String(row.id) !== "" ? String(row.id) : "";
					if (!id) return;
					// 二次确认：第一次点只进确认态（按钮变红、文案带 topic），不发
					// projects.close；再点一次才真发。
					if (confirmId === id) {
						setConfirmId(null);
						act("projects.close", id);
						return;
					}
					setConfirmId(id);
				};
				const onWakeClick = (row) => {
					const id = row && row.id != null && String(row.id) !== "" ? String(row.id) : "";
					act("projects.wake", id);
				};
				const fmtUntil = (v) => {
					const s = v == null ? "" : String(v);
					return /^\d{4}-\d{2}-\d{2}/.test(s) ? L("projects.until", { date: s.slice(0, 10) }) : "—";
				};
				const badgeFor = (status) => {
					// closed 红：现有徽标类只有绿/蓝/橙黄/灰，沿用 hb-badge 体系 + 内联红，
					// 不新发明 CSS 变量、不新增类名。
					if (status === "active") return React.createElement("span", { className: "hb-badge hb-badgeOk" }, t("projects.status.active"));
					if (status === "dormant") return React.createElement("span", { className: "hb-badge hb-badgeOff" }, t("projects.status.dormant"));
					if (status === "closed") return React.createElement("span", { className: "hb-badge", style: { background: "rgba(229,72,77,.16)", color: "#e5484d" } }, t("projects.status.closed"));
					return React.createElement("span", null, "—");
				};
				const rowView = (row, idx) => {
					const r = row && typeof row === "object" ? row : {};
					const id = r.id != null && String(r.id) !== "" ? String(r.id) : "";
					const topic = r.topic != null && String(r.topic) !== "" ? String(r.topic) : "—";
					const sub = r.subTopic != null && String(r.subTopic) !== "" ? String(r.subTopic) : "—";
					const content = r.content != null && String(r.content) !== "" ? String(r.content) : "—";
					const status = r.status != null && String(r.status) !== "" ? String(r.status) : "";
					const canClose = status === "active" || status === "dormant";
					// 休眠行也要能手动续期（DESIGN-NEXT §9-B9）：文案复用 projects.wake。
					const canWake = status === "closed" || status === "dormant";
					const errText = id && actionErr[id] ? actionErr[id] : "";
					return React.createElement("div", { key: id || "row-" + idx, style: entryBox },
						React.createElement("div", { style: entryHead },
							topic + "/" + sub,
							" ",
							badgeFor(status),
							" ",
							fmtUntil(r.activeUntil)),
						React.createElement("div", { style: entryBody }, content),
						canClose || canWake ? React.createElement("div", { style: rowStyle },
							canClose ? React.createElement("button", {
								style: confirmId === id ? { ...buttonStyle, background: "#e5484d" } : buttonGhost,
								onClick: () => onCloseClick(r),
							}, confirmId === id ? L("projects.closeConfirm", { topic }) : t("projects.close")) : null,
							canWake ? React.createElement("button", {
								style: buttonGhost,
								onClick: () => onWakeClick(r),
							}, t("projects.wake")) : null,
						) : null,
						errText ? React.createElement("div", { style: { ...hintStyle, color: "#e5484d" } }, L("projects.actionFailed", { error: errText })) : null,
					);
				};
				const countsText = counts
					? L("projects.counts", {
						active: counts.active == null ? "—" : String(counts.active),
						dormant: counts.dormant == null ? "—" : String(counts.dormant),
						closed: counts.closed == null ? "—" : String(counts.closed),
					})
					: "—";
				const head = React.createElement("div", { style: blockHead }, t("section.projects"));
				if (rows === null && !loadErr) {
					return React.createElement("div", null, head, React.createElement("div", { style: hintStyle }, t("common.loading")));
				}
				if (rows === null) {
					// 旧宿主 / 首拉失败：整块降级为「不支持」一行，附错误详情与重试。
					return React.createElement("div", null,
						head,
						React.createElement("div", { style: { ...hintStyle, fontWeight: 600 } }, t("projects.unsupported")),
						React.createElement("div", { style: { ...hintStyle, color: "#e5484d" } }, L("common.loadFailed", { error: loadErr })),
						React.createElement("div", { style: rowStyle },
							React.createElement("button", { style: buttonGhost, onClick: retryFirst }, t("projects.retry"))),
					);
				}
				return React.createElement("div", null,
					head,
					React.createElement("div", { style: hintStyle }, countsText),
					React.createElement("div", { style: rowStyle },
						React.createElement("button", { style: includeClosed ? buttonStyle : buttonGhost, onClick: toggleClosed }, includeClosed ? t("projects.hideClosed") : t("projects.showClosed")),
						rows.length === 0 ? React.createElement("span", { style: hintStyle }, t("projects.emptyRows")) : null),
					listErr ? React.createElement("div", { style: rowStyle },
						React.createElement("span", { style: { ...hintStyle, color: "#e5484d" } }, L("common.loadFailed", { error: listErr })),
						React.createElement("button", { style: buttonGhost, onClick: retryList }, t("projects.retry"))) : null,
					rows.length === 0 ? null : React.createElement("div", { style: scrollBox }, rows.map(rowView)),
				);
			}
			// ── 配置 + 账本 ───────────────────────────────────────────────
			// 节律配置走 RPC + 宿主侧 data/settings/ui.json（v1.7.0）：
			// 三代宿主（0.1.1 scope / 0.1.5 installSection / 0.1.7 profile
			// 表单）行为统一，保存即时生效、无需重载。
			function ConfigSection() {
				// 每次挂载强制重探一次（apply 时 connection 可能还没注册）；这是整张卡的
				// 唯一重探时机——挂载后才注册 connection 的宿主，要切走再回来才会升级。
				// 只有「本不可用、这次探到可用」才推进 state 触发重渲染。
				const [, recheck] = React.useReducer((x) => x + 1, 0);
				const readonly = !hostCaps.rpc;
				React.useEffect(() => {
					const was = hostCaps.rpc;
					probeHost({ force: true });
					if (!was && hostCaps.rpc) recheck();
				}, []);
				const [value, setValue] = React.useState(null);
				const [loadErr, setLoadErr] = React.useState(null);
				React.useEffect(() => {
					if (readonly) return;
					// alive 守卫与 focus.status 同款：deps 变化/卸载后旧请求迟到不许覆盖新值。
					let alive = true;
					rpc("config.get").then(
						(v) => { if (alive) setValue(v); },
						(e) => { if (alive) setLoadErr(String(e).slice(0, 100)); },
					);
					return () => { alive = false; };
				}, [readonly]);
				const interval = value && Number(value.intervalMin) > 0 ? Number(value.intervalMin) : 60;
				const cap = value && Number(value.maxDailySend) > 0 ? Number(value.maxDailySend) : 10;
				const timeInject = value && value.timeInjectMin === 0 ? 0 : (value && Number(value.timeInjectMin) > 0 ? Number(value.timeInjectMin) : 25);
				const statusbar = !!value && value.statusbar === true;
				const idleMode = !!value && value.idleMode === true;
				const tokenSaver = !!value && value.tokenSaver === true;
				// 视觉引擎（v2.2.1-native.1）：'' = 跟随 vision.json / 内置 auto。
				const visionEngine = value && typeof value.visionEngine === "string" ? value.visionEngine : "";
				// 静默收尾（2.3.0 实验性）：默认关。
				const concludeSilent = !!value && value.concludeSilentTurn === true;
				const psyEnabled = !!value && value.psyEnabled === true;
					// 项目活跃 TTL（批次5 s3）：新宿主 uiGet 带 projectsTtlDays（1–60）。
					// 旧宿主没有该键：known=false → 展示默认 14，但保存时不带该键
					// （老 config.set 的键白名单拒收未知键，整单保存会跟着失败）。
					const ttlRaw = value ? Number(value.projectsTtlDays) : NaN;
					const ttlKnown = Number.isFinite(ttlRaw);
					const projectsTtl = ttlKnown ? ttlRaw : 14;
				// 静默时段（v2.2）：policy 用户层字段（gate.quietHours），保存后下一跳生效。
				const quietStart = value && typeof value.quietStart === "string" ? value.quietStart : "01:30";
				const quietEnd = value && typeof value.quietEnd === "string" ? value.quietEnd : "06:30";
				const [draftInterval, setDraftInterval] = React.useState(interval);
				const [draftCap, setDraftCap] = React.useState(cap);
				const [draftTimeInject, setDraftTimeInject] = React.useState(timeInject);
				const [draftStatusbar, setDraftStatusbar] = React.useState(statusbar);
				const [draftIdle, setDraftIdle] = React.useState(idleMode);
				const [draftTokenSaver, setDraftTokenSaver] = React.useState(tokenSaver);
				const [draftVisionEngine, setDraftVisionEngine] = React.useState(visionEngine);
				const [draftConcludeSilent, setDraftConcludeSilent] = React.useState(concludeSilent);
				const [draftPsy, setDraftPsy] = React.useState(psyEnabled);
				const [draftQuietStart, setDraftQuietStart] = React.useState(quietStart);
				const [draftQuietEnd, setDraftQuietEnd] = React.useState(quietEnd);
					const [draftProjectsTtl, setDraftProjectsTtl] = React.useState(projectsTtl);
				const [status, setStatus] = React.useState("");
				// 保存失败单独一行红字：不再只靠按钮旁的 status 一行灰字（issue #7）。
				const [saveErr, setSaveErr] = React.useState("");
				React.useEffect(() => { setDraftInterval(interval); setDraftCap(cap); setDraftTimeInject(timeInject); setDraftStatusbar(statusbar); setDraftIdle(idleMode); setDraftTokenSaver(tokenSaver); setDraftVisionEngine(visionEngine); setDraftConcludeSilent(concludeSilent); setDraftPsy(psyEnabled); setDraftQuietStart(quietStart); setDraftQuietEnd(quietEnd); setDraftProjectsTtl(projectsTtl); }, [interval, cap, timeInject, statusbar, idleMode, tokenSaver, visionEngine, concludeSilent, psyEnabled, quietStart, quietEnd, projectsTtl]);
				// v2.1.0 面板改造：分组小节文案走 DICT 的 config.group.*。
				// 「多久生效」依据 src/rpc.ts 的 config.set 实现判定：
				//   intervalMin → applyHeartbeatInterval 立即重排定时器（保存后立刻生效）；
				//   其余字段写入活引用/运行时 policy，每跳判定时读取（下一跳生效）。详见 manifest.md。
				const EFFECT_NOW = t("config.effect.now");
				const EFFECT_NEXT = t("config.effect.next");
				// 专注模式（v2.1.0 ①）：即时动作，不走「保存」，和上面那堆参数分开。
				// 状态取 rpc 合并值（内存 + data/focus.json），所以 CLI 设的暂停这里也看得见。
				const [focus, setFocus] = React.useState(null);
				const [draftFocusMin, setDraftFocusMin] = React.useState(30);
				const [focusBusy, setFocusBusy] = React.useState(false);
				// 专注动作失败单独一格：不能借 status（那格会显示「已保存」），
				// 否则成功一次就把不相干的保存回执误清掉。
				const [focusErr, setFocusErr] = React.useState("");
				React.useEffect(() => {
					// 只读挂载也要跑这一次首拉：只读态同样要渲染「恢复」分支，跳过它
					// 只读界面就永远只剩「暂停」。deps 是 [readonly]，升级成可编辑后补拉一次。
					// alive 守卫：旧请求迟到（deps 变化或卸载）不许覆盖新一轮的状态。
					let alive = true;
					rpc("focus.status").then(
						(v) => { if (alive) setFocus(v); },
						() => { /* 旧宿主无此端点：不显示状态，按钮仍可试 */ },
					);
					return () => { alive = false; };
				}, [readonly]);
				const toggleFocus = async (pause) => {
					if (focusBusy) return;
					setFocusBusy(true);
					try {
						if (pause) {
							const minutes = Math.max(1, Math.min(1440, Math.floor(Number(draftFocusMin) || 30)));
							setFocus(await rpc("focus.pause", { minutes }));
						} else {
							await rpc("focus.resume");
							setFocus({ paused: false });
						}
						// 成功只清专注自己的失败文案，不碰 status（保存回执）。
						setFocusErr("");
					} catch (e) {
						setFocusErr(L("config.focusFailed", { error: String(e).slice(0, 80) }));
					} finally {
						setFocusBusy(false);
					}
				};
				const save = async () => {
					if (readonly) return;
					try {
						const di = Math.max(1, Math.min(1440, Math.floor(Number(draftInterval) || 0)));
						const dc = Math.max(1, Math.min(50, Math.floor(Number(draftCap) || 0)));
						const dt = Math.max(0, Math.min(1440, Math.floor(Number(draftTimeInject) || 0)));
						// 项目活跃 TTL（批次5 s3）：前端先拦——非整数/越界不发 config.set；
						// 旧宿主（config.get 无 projectsTtlDays 键）不带该键，见上方 ttlKnown 注释。
						let payload = {
							intervalMin: di,
							maxDailySend: dc,
							timeInjectMin: dt,
							statusbar: !!draftStatusbar,
							idleMode: !!draftIdle,
							tokenSaver: !!draftTokenSaver,
							visionEngine: draftVisionEngine,
							concludeSilentTurn: !!draftConcludeSilent,
							psyEnabled: !!draftPsy,
							quietStart: draftQuietStart,
							quietEnd: draftQuietEnd,
						};
						if (ttlKnown) {
							const dttl = Number(draftProjectsTtl);
							if (!Number.isInteger(dttl) || dttl < 1 || dttl > 60) {
								setStatus("");
								setSaveErr(L("config.projectsTtlInvalid"));
								return;
							}
							payload.projectsTtlDays = dttl;
						}
						const v = await rpc("config.set", payload);
						setValue(v);
						setStatus(t("config.saved"));
						// 成功必须清掉上一次的失败红字，否则红绿并存。
						setSaveErr("");
					} catch (e) {
						setStatus("");
						setSaveErr(L("config.saveFailed", { error: String(e).slice(0, 80) }));
					}
				};
				if (!readonly) {
					if (loadErr && !value) return React.createElement("div", { style: hintStyle }, L("common.loadFailed", { error: loadErr }));
					if (!value) return React.createElement("div", { style: hintStyle }, t("common.loading"));
				}
				// 分组小节的标题 + 一句人话说明；生效说明按 label 宽度（140 + gap 8）缩进对齐。
				const groupTitle = (title, desc) => React.createElement(
					"div",
					null,
					React.createElement("div", { style: { fontSize: 13, fontWeight: 600, margin: "10px 0 0" } }, title),
					React.createElement("div", { style: { ...hintStyle, margin: "2px 0" } }, desc));
				const paramRow = (label, control, hint, effect) => React.createElement(
					"div",
					{ style: { margin: "4px 0" } },
					React.createElement("div", { style: rowStyle },
						React.createElement("span", { style: labelStyle }, label),
						control,
						hint ? React.createElement("span", { style: hintStyle }, hint) : null),
					effect ? React.createElement("div", { style: { ...hintStyle, marginLeft: 148 } }, effect) : null);
				// 只读态拿不到真实配置：输入框空着 + 占位符，开关与引擎下拉显示「—」，
				// 不把兜底值（60/10/25/01:30、statusbar 关闭、follow auto）当配置事实展示。
				const inputValue = (draft) => (readonly ? "" : draft);
				const inputPlaceholder = readonly ? "—" : undefined;
				// 只读态下拉用一个占位选项占住选中位；真实引擎选项照常列出但不可选。
				const VISION_UNSET = "__unset__";
				// 只读态不挂 onClick：disabled 只是 DOM 闸门，程序化触发仍会改 draft。
				// 样式也按 (!readonly && on) 选，避免只读态整排灰底透出「都关着」的暗示。
				const toggleBtn = (on, set) => React.createElement("button", {
					style: !readonly && on ? buttonStyle : buttonGhost,
					disabled: readonly,
					onClick: readonly ? undefined : () => set(!on),
				}, readonly ? "—" : (on ? "☑ " + t("common.on") : "☐ " + t("common.off")));
				return React.createElement(
					"div",
					{ className: "hb-config" },
					// ── 非 Web 宿主：设置卡只读，顶部说明改法（issue #7）──
					readonly
						? React.createElement("div", {
							className: "hb-configReadonly",
							style: { ...hintStyle, padding: "8px 10px", borderRadius: 9, border: "1px solid rgba(245,184,61,.5)", background: "rgba(245,184,61,.14)", color: "var(--dsw-alias-label-primary)", fontWeight: 600 },
						}, t("config.readonly"))
						: null,
					// ── 节律 ──
					groupTitle(t("config.group.rhythm"), t("config.group.rhythmDesc")),
					paramRow(t("config.interval"),
						React.createElement("input", { style: inputStyle, type: "number", min: 1, max: 1440, disabled: readonly, placeholder: inputPlaceholder, value: inputValue(draftInterval), onChange: (e) => setDraftInterval(e.target.value) }),
						null, EFFECT_NOW),
					paramRow(t("config.cap"),
						React.createElement("input", { style: inputStyle, type: "number", min: 1, max: 50, disabled: readonly, placeholder: inputPlaceholder, value: inputValue(draftCap), onChange: (e) => setDraftCap(e.target.value) }),
						null, EFFECT_NEXT),
					// ── 时间与状态栏 ──
					groupTitle(t("config.group.time"), t("config.group.timeDesc")),
					paramRow(t("config.timeInject"),
						React.createElement("input", { style: inputStyle, type: "number", min: 0, max: 1440, disabled: readonly, placeholder: inputPlaceholder, value: inputValue(draftTimeInject), onChange: (e) => setDraftTimeInject(e.target.value) }),
						t("config.timeInjectOff"), EFFECT_NEXT),
					paramRow(t("config.quietHours"),
						React.createElement(
							"span",
							null,
							React.createElement("input", { style: inputStyle, type: "time", disabled: readonly, value: inputValue(draftQuietStart), onChange: (e) => setDraftQuietStart(e.target.value) }),
							"–",
							React.createElement("input", { style: inputStyle, type: "time", disabled: readonly, value: inputValue(draftQuietEnd), onChange: (e) => setDraftQuietEnd(e.target.value) })),
						t("config.quietHoursHint"), EFFECT_NEXT),
					// ── 项目（批次5 s3）：projectsTtlDays，1–60，默认 14 ──
					groupTitle(t("config.group.projects"), t("config.group.projectsDesc")),
					paramRow(t("config.projectsTtl"),
						React.createElement("input", { style: inputStyle, type: "number", min: 1, max: 60, disabled: readonly, placeholder: inputPlaceholder, value: inputValue(draftProjectsTtl), onChange: (e) => setDraftProjectsTtl(e.target.value), "data-role": "projectsTtl" }),
						t("config.projectsTtlHint"), EFFECT_NEXT),
					paramRow(t("config.statusbar"), toggleBtn(draftStatusbar, setDraftStatusbar), t("config.statusbarHint"), EFFECT_NEXT),
					// ── 视觉（v2.2.1-native.1）：每跳截屏识别走哪个引擎 ──
					groupTitle(t("config.group.vision"), t("config.group.visionDesc")),
					paramRow(t("config.visionEngine"),
						React.createElement("select", { style: { ...inputStyle, width: 230 }, "data-role": "visionEngine", disabled: readonly, value: readonly ? VISION_UNSET : draftVisionEngine, onChange: (e) => setDraftVisionEngine(e.target.value) },
							readonly ? React.createElement("option", { value: VISION_UNSET }, "—") : null,
							React.createElement("option", { value: "" }, t("config.visionEngine.follow")),
							React.createElement("option", { value: "auto" }, t("config.visionEngine.auto")),
							React.createElement("option", { value: "native" }, t("config.visionEngine.native")),
							React.createElement("option", { value: "modlens" }, t("config.visionEngine.modlens"))),
						t("config.visionEngineHint"), EFFECT_NEXT),
					// ── 静默收尾（2.3.0 实验性）：默认关；警告始终可见 ──
					groupTitle(t("config.group.silence"), t("config.group.silenceDesc")),
					paramRow(t("config.concludeSilent"), toggleBtn(draftConcludeSilent, setDraftConcludeSilent), t("config.concludeSilentHint"), EFFECT_NEXT),
					React.createElement("div", { style: { ...hintStyle, marginLeft: 148, color: "#e5484d" } }, t("config.concludeSilentWarn")),
					// ── 表达 ──
					groupTitle(t("config.group.express"), t("config.group.expressDesc")),
					paramRow(t("config.tokenSaver"), toggleBtn(draftTokenSaver, setDraftTokenSaver), t("config.tokenSaverHint"), EFFECT_NEXT),
					paramRow(t("config.psy"), toggleBtn(draftPsy, setDraftPsy), t("config.psyHint"), EFFECT_NEXT),
					paramRow(t("config.idle"), toggleBtn(draftIdle, setDraftIdle), t("config.idleHint"), EFFECT_NEXT),
					// ── 专注模式：即时动作，不进 draft 体系 ──
					groupTitle(t("config.group.focus"), t("config.group.focusDesc")),
					React.createElement("div", { style: rowStyle },
						React.createElement("span", { style: labelStyle }, t("config.focus")),
						React.createElement("input", { style: inputStyle, type: "number", min: 1, max: 1440, disabled: readonly, placeholder: inputPlaceholder, value: inputValue(draftFocusMin), onChange: (e) => setDraftFocusMin(e.target.value) }),
						React.createElement("span", { style: hintStyle }, t("config.focusMinutes")),
						// 只读态不挂 onClick（同 toggleBtn）：disabled 只是 DOM 闸门，程序化调用会真发 focus RPC。
						focus && focus.paused
							? React.createElement("button", { style: buttonStyle, disabled: focusBusy || readonly, onClick: readonly ? undefined : () => { void toggleFocus(false); } }, t("config.focusResume"))
							: React.createElement("button", { style: buttonGhost, disabled: focusBusy || readonly, onClick: readonly ? undefined : () => { void toggleFocus(true); } }, t("config.focusPause"))),
					React.createElement("div", { style: { ...hintStyle, marginLeft: 148 } }, focus && focus.paused ? L("config.focusPaused", { clock: focus.clock || "" }) : t("config.focusHint")),
					focusErr ? React.createElement("div", { className: "hb-focusError", style: { ...hintStyle, marginLeft: 148, color: "#e5484d", fontWeight: 600 } }, focusErr) : null,
					// ── 保存失败：设置卡里单独一行可见报错（不再静默）──
					saveErr ? React.createElement("div", { className: "hb-configError", style: { ...hintStyle, color: "#e5484d", fontWeight: 600 } }, saveErr) : null,
					// ── 保存固定在分组最后；成功/失败提示沿用现有 status 逻辑 ──
					React.createElement("div", { style: rowStyle },
						React.createElement("button", { style: { ...buttonStyle, ...(readonly ? { opacity: 0.5, cursor: "not-allowed" } : null) }, disabled: readonly, title: readonly ? t("config.readonly") : undefined, onClick: () => { void save(); } }, t("common.save")),
						React.createElement("span", { style: status ? { ...hintStyle, fontWeight: 600 } : hintStyle }, status || (readonly ? t("config.readonly") : t("config.saveHint")))),
				);
			}

			// ── 周报（v1.8.0）────────────────────────────────────────────
			// 每 7 天一份：代码收集本周事实 → 引擎室写成中性叙述（自称「心跳」，
			// 不是会话里的 agent）。报告 DPAPI 加密落盘，这里解密展示。
			function WeeklySection() {
				const [data, setData] = React.useState(null);
				const [error, setError] = React.useState(null);
				const [selected, setSelected] = React.useState("");
				const [text, setText] = React.useState(null);
				// v2.1.0 面板改造：正文收进「展开查看」折叠块，默认收起；列表与加载逻辑原样保留。
				const loadReport = React.useCallback((file) => {
					setSelected(file);
					rpc("weekly.get", { file }).then((r) => setText(r.text), (e) => setError(String(e).slice(0, 100)));
				}, []);
				const reload = React.useCallback(() => {
					rpc("weekly.list").then(
						(v) => {
							setData(v.reports);
							setText(null);
							if (v.reports && v.reports.length > 0) loadReport(v.reports[0].file);
						},
						(e) => setError(String(e).slice(0, 100)),
					);
				}, [loadReport]);
				React.useEffect(() => { reload(); }, [reload]);
				if (error) return React.createElement("div", { style: hintStyle }, L("common.loadFailed", { error }));
				if (!data) return React.createElement("div", { style: hintStyle }, t("common.loading"));
				return React.createElement(
					"div",
					null,
					React.createElement("div", { style: hintStyle }, t("weekly.intro")),
					data.length === 0 ? React.createElement("div", { style: hintStyle }, t("weekly.empty")) : null,
					data.length > 1 ? React.createElement("div", { style: rowStyle },
						data.map((r) => React.createElement("button", {
							key: r.file,
							style: r.file === selected ? buttonStyle : buttonGhost,
							onClick: () => loadReport(r.file),
						}, r.end.slice(0, 10))),
					) : null,
					text ? React.createElement("details", { style: { margin: "4px 0" } },
						React.createElement("summary", { style: summaryStyle }, t("weekly.showBody")),
						React.createElement("pre", { style: { whiteSpace: "pre-wrap", margin: "4px 0", fontSize: 12 } }, text),
					) : null,
					React.createElement("div", { style: rowStyle },
						React.createElement("button", { style: buttonGhost, onClick: () => { void reload(); } }, t("common.refresh"))),
				);
			}

			// ── 换机迁移（v1.8.0）────────────────────────────────────────
			// 打包画像/账本/素材池等为口令加密容器（AES-256-GCM），新机器导入时
			// 用本机 DPAPI 重新加密。口令只在这一次调用里出现，不落盘不进日志。
			function MigrateSection() {
				const [pw1, setPw1] = React.useState("");
				const [pw2, setPw2] = React.useState("");
				const [importFile, setImportFile] = React.useState("");
				const [importPw, setImportPw] = React.useState("");
				const [status, setStatus] = React.useState("");
				const busy = React.useRef(false);
				// v2.1.0 面板改造：导入是危险操作（会用迁移包覆盖本机数据），加二次确认——
				// 第一次点只亮红色确认态并提示，再点一次才真正执行。
				const [confirmImport, setConfirmImport] = React.useState(false);
				const run = (fn) => {
					if (busy.current) return;
					busy.current = true;
					setStatus(t("migrate.processing"));
					fn().catch((e) => setStatus(L("migrate.failed", { error: String(e).slice(0, 120) }))).finally(() => { busy.current = false; });
				};
				const doExport = () => run(async () => {
					if (!pw1 || pw1 !== pw2) { setStatus(t("migrate.pwMismatch")); return; }
					const v = await rpc("migrate.export", { passphrase: pw1 });
					setPw1(""); setPw2("");
					setStatus(L("migrate.exported", { count: v.count, path: v.path }));
				});
				const doImport = () => run(async () => {
					if (!importFile || !importPw) { setStatus(t("migrate.needInput")); return; }
					const v = await rpc("migrate.import", { file: importFile.trim(), passphrase: importPw });
					setImportPw("");
					setStatus(L("migrate.imported", { restored: v.restored.length, backedUp: v.backedUp.length, skipped: v.skipped.length }));
				});
				const onImportClick = () => {
					if (!confirmImport) {
						setConfirmImport(true);
						setStatus(t("migrate.confirmHint"));
						return;
					}
					setConfirmImport(false);
					void doImport();
				};
				return React.createElement(
					"div",
					null,
					React.createElement("div", { style: hintStyle }, t("migrate.intro")),
					React.createElement("div", { style: { ...hintStyle, marginTop: 6, fontWeight: 600 } }, t("migrate.exportHeading")),
					React.createElement("div", { style: rowStyle },
						React.createElement("input", { style: inputStyle, type: "password", placeholder: t("migrate.pwPlaceholder"), value: pw1, onChange: (e) => setPw1(e.target.value) }),
						React.createElement("input", { style: inputStyle, type: "password", placeholder: t("migrate.pwAgainPlaceholder"), value: pw2, onChange: (e) => setPw2(e.target.value) }),
						React.createElement("button", { style: buttonStyle, onClick: () => { void doExport(); } }, t("migrate.exportButton")),
					),
					React.createElement("div", { style: { ...hintStyle, marginTop: 6, fontWeight: 600 } }, t("migrate.importHeading")),
					React.createElement("div", { style: rowStyle },
						React.createElement("input", { style: { ...inputStyle, width: 220 }, placeholder: t("migrate.filePlaceholder"), value: importFile, onChange: (e) => { setImportFile(e.target.value); setConfirmImport(false); } }),
						React.createElement("input", { style: inputStyle, type: "password", placeholder: t("migrate.pwPlaceholderShort"), value: importPw, onChange: (e) => { setImportPw(e.target.value); setConfirmImport(false); } }),
						confirmImport
							? React.createElement("button", { style: { ...buttonStyle, background: "#e5484d" }, onClick: onImportClick }, t("migrate.confirmImport"))
							: React.createElement("button", { style: buttonStyle, onClick: onImportClick }, t("migrate.importButton")),
					),
					status ? React.createElement("div", { style: hintStyle }, status) : null,
				);
			}

			// ── 主卡片 ────────────────────────────────────────────────────
			const PANEL_TABS = [
				{ id: "status", labelKey: "panel.tab.status" },
				{ id: "sessions", labelKey: "panel.tab.sessions" },
				{ id: "seeds", labelKey: "panel.tab.seeds" },
				{ id: "interests", labelKey: "panel.tab.interests" },
				{ id: "profile", labelKey: "panel.tab.profile" },
				{ id: "weekly", labelKey: "panel.tab.weekly" },
				{ id: "config", labelKey: "panel.tab.config" },
			];
			// 账本 + 错题本 + 摘抄本：原 HeartbeatSection 内联块原样迁出（含 rpc 调用）。
			// v2.3.0：账本与错题本各并排两个按钮——主按钮开 live 文件，第二个只读打开归档。
			function LedgerExcerptBlocks() {
				const [ledgerMsg, setLedgerMsg] = React.useState("");
				const openLedger = () => rpc("ledger.open").then(
					(v) => setLedgerMsg(L("ledger.opened", { path: v.path })),
					(e) => setLedgerMsg(L("ledger.failed", { error: String(e).slice(0, 80) })),
				);
				const openLedgerDone = () => rpc("ledger.openDone").then(
					(v) => setLedgerMsg(L("ledger.opened", { path: v.path })),
					(e) => setLedgerMsg(L("ledger.failed", { error: String(e).slice(0, 80) })),
				);
				const [correctionsMsg, setCorrectionsMsg] = React.useState("");
				const openCorrections = () => rpc("corrections.open").then(
					(v) => setCorrectionsMsg(L("corrections.opened", { path: v.path, pending: v.pending })),
					(e) => setCorrectionsMsg(L("corrections.failed", { error: String(e).slice(0, 80) })),
				);
				const openCorrectionsDone = () => rpc("corrections.openDone").then(
					(v) => setCorrectionsMsg(L("ledger.opened", { path: v.path })),
					(e) => setCorrectionsMsg(L("corrections.failed", { error: String(e).slice(0, 80) })),
				);
				const [excerptMsg, setExcerptMsg] = React.useState("");
				const openExcerpt = () => rpc("excerpt.open").then(
					(v) => setExcerptMsg(L("excerpt.opened", { path: v.path })),
					(e) => setExcerptMsg(L("excerpt.failed", { error: String(e).slice(0, 80) })),
				);
				return React.createElement(
					"div",
					null,
					React.createElement("div", { style: blockHead }, t("section.ledger")),
					React.createElement("div", { style: rowStyle },
						React.createElement("button", { style: buttonStyle, onClick: () => { void openLedger(); } }, t("ledger.open")),
						React.createElement("button", { style: buttonGhost, onClick: () => { void openLedgerDone(); } }, t("ledger.openDone")),
						React.createElement("span", { style: hintStyle }, ledgerMsg || t("ledger.hint"))),
					React.createElement("div", { style: blockHead }, t("section.corrections")),
					React.createElement("div", { style: rowStyle },
						React.createElement("button", { style: buttonStyle, onClick: () => { void openCorrections(); } }, t("corrections.open")),
						React.createElement("button", { style: buttonGhost, onClick: () => { void openCorrectionsDone(); } }, t("corrections.openDone")),
						React.createElement("span", { style: hintStyle }, correctionsMsg || t("corrections.hint"))),
					React.createElement("div", { style: blockHead }, t("section.excerpt")),
					React.createElement("div", { style: rowStyle },
						React.createElement("button", { style: buttonStyle, onClick: () => { void openExcerpt(); } }, t("excerpt.open")),
						React.createElement("span", { style: hintStyle }, excerptMsg || t("excerpt.hint"))),
				);
			}
			function HeartbeatSection(props) {
				ensurePanelStyle();
				const [tab, setTab] = React.useState("status");
				// 槽位契约（PluginConfigViewProps.view）：'page' 是主视图；'summary' 只回
				// 一行标题。shiori 参考实现完全忽略 view 且生产可用（契约也标注 page
				// only），这里防御性处理，不影响 page 路径。
				if (props && props.view === "summary") {
					return React.createElement("div", { className: "hb-row" },
						React.createElement("span", { className: "hb-badge hb-badgeInfo" }, t("panel.title")));
				}
				// 非状态页统一套一张卡（带卡头标题），视觉上和其他卡对齐
				const card = (title, node) => React.createElement("div", { className: "hb-card" },
					React.createElement("div", { className: "hb-cardHead" },
						React.createElement("span", { className: "hb-cardTitle" }, title)),
					node);
				return React.createElement(
					"div",
					{ className: "hb-panel" },
					React.createElement("div", { className: "hb-hero" },
						React.createElement("div", { className: "hb-heroTop" },
							React.createElement("div", { className: "hb-logo" },
								React.createElement("svg", { width: 21, height: 21, viewBox: "0 0 24 24", fill: "none" },
									React.createElement("path", {
										d: "M2 12h4l2.2-5.2 3.2 10.4 2.6-5.2H22",
										stroke: "#fff", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round",
									}))),
							React.createElement("div", { className: "hb-heroText" },
								React.createElement("span", { className: "hb-heroTitle" }, t("panel.title")),
								React.createElement("span", { className: "hb-heroSub" }, t("panel.subtitle"))),
							React.createElement("div", { className: "hb-heroRight" },
								React.createElement("span", { className: "hb-badge hb-badgeInfo" }, t("panel.badgeNative"))))),
					// tab 栏：状态 / 会话 / 素材 / 兴趣 / 画像 / 周报 / 设置，状态默认选中
					React.createElement("div", { className: "hb-tabs" }, PANEL_TABS.map((entry) =>
						React.createElement("button", {
							key: entry.id,
							className: tab === entry.id ? "hb-tab hb-tabOn" : "hb-tab",
							onClick: () => setTab(entry.id),
						}, t(entry.labelKey)))),
					// 内容区：容器只切换，不装业务逻辑
					React.createElement("div", { className: "hb-body" },
						tab === "status" ? React.createElement(StatusCard, null) : null,
						tab === "sessions" ? card(t("panel.tab.sessions"), React.createElement(SessionsSection, null)) : null,
						tab === "seeds" ? card(t("panel.tab.seeds"), React.createElement(
							"div",
							null,
							React.createElement(BiliLoginCard, { key: "bili-login" }),
							React.createElement(SeedsSection, null),
						)) : null,
						tab === "interests" ? card(t("panel.tab.interests"), React.createElement(InterestsSection, null)) : null,
					tab === "profile" ? card(t("panel.tab.profile"), React.createElement("div", null, React.createElement(ProfileSection, null), React.createElement(ProjectsBlock, null))) : null,
						tab === "weekly" ? card(t("panel.tab.weekly"), React.createElement(WeeklySection, null)) : null,
						tab === "config" ? React.createElement(
							"div",
							{ className: "hb-body" },
							React.createElement("div", { className: "hb-card" },
								React.createElement("div", { className: "hb-cardHead" },
									React.createElement("span", { className: "hb-cardTitle" }, t("section.config"))),
								React.createElement(ConfigSection, null)),
							React.createElement("div", { className: "hb-card" },
								React.createElement("div", { className: "hb-cardHead" },
									React.createElement("span", { className: "hb-cardTitle" }, t("section.migrate"))),
								React.createElement(MigrateSection, null)),
							React.createElement("div", { className: "hb-card" },
								React.createElement(LedgerExcerptBlocks, null)),
						) : null,
					),
				);
			}

			try {
				// 同时注册短名 + npm 全名：宿主 listBundles() 的 bundle 名取决于 profile 依赖的 key，
				// file: 安装时是短名 'dsh-heartbeat'，npm 安装时是 scoped 全名 '@kanadego/dsh-heartbeat'。
				// 双注册保证面板在两种安装方式下都不消失（v2.1.0 单短名只覆盖 file:，v2.1.1 单全名只覆盖 npm）。
				for (const key of ["dsh-heartbeat", "@kanadego/dsh-heartbeat"]) {
					ctx.slots.inject("plugins.bundle.config", function () {
						const disposer = ctx.slots.register(
							{ name: "plugins.bundle.config", key },
							HeartbeatSection,
						);
						return disposer;
					});
				}
			} catch (e) {
				// v2.1.0 起旧设置页面板退役：不再往 settings.section 挂第二份 UI。
				// 宿主 0.2.1 起就有 plugins.bundle.config，宿主过旧时面板不可用，
				// 这里只留下一条明确提示，不再造一个观感落后的降级副本。
				console.warn("[dsh-heartbeat] plugins.bundle.config 注册失败，面板不可用（需要 DSH 0.2.1 及以上）：" + ((e && e.message) || e));
			}
		}

		// settingsScope deliberately absent: removed in DSH 0.1.7 (its client
		// service no longer exists; declaring it stalls the whole client bundle
		// on a "waiting for service" and blocks the web UI from booting).
		exports.inject = ["slots", "sessions", "locale"];
		exports.apply = apply;
		return module.exports;
	},
});
