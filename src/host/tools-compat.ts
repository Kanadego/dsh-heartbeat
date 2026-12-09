// Host tool-service compatibility layer (v2.5.0：DSH 0.2.3-alpha.3 适配).
//
// 两代宿主 tools 服务的公共面完全不同（已实测，不是推测）：
//   rc5 dsh-tools@0.2.2-rc.5 → register, restrict, view, get, executable,
//     resolve, definitions, schemas, setExecutor, selectExecutor, execute,
//     guard, checkGuards
//   a3  dsh-tools@0.2.3-alpha.3 → register, guidanceText, include, ownLayer,
//     read, restrict, visible, names, registered, get, getAll, callRoot,
//     setRoot, selectRoot, execute, guard, checkGuards
// a3 删掉了 schemas()/view()/definitions()/executable()，读可见工具改走
// getAll(scope?)/get(name, scope?)；并且 register(tool) 只声明一个参数
// （ToolRegistrationOptions 在 a3 已不存在），多传的第二个参数被 JS 静默
// 忽略、不抛错。
//
// 本模块把「读可见工具」与「register 是否吃 options」两件事收成一层纯函数：
// 零 I/O、零 import（不依赖 dsh 包，宿主对象只按结构判断）。这段代码跑在
// 启动路径上，任何宿主形状变化都不许把启动搞挂——所有读取一律 fail-open
// （异常吞掉、返回空列表/保守值），审计由调用方决定，本模块不写任何日志。
//
// rc5 行为逐字不变是硬约束：legacy-schemas 路径上的调用次数（schemas 只调
// 一次）、取值格式（`String(entry?.name ?? '')`，不过滤空串）都与改造前
// 的那行 `(tools.schemas?.() ?? []).map((s) => String(s?.name ?? ''))` 一致。

/** 宿主 tools 服务的最小结构化视图（两版 API 的公共面）。 */
export interface ToolsApiView {
  schemas?: (scope?: unknown) => readonly unknown[] | undefined;
  getAll?: (scope?: unknown) => readonly unknown[] | undefined;
  register?: (definition: unknown, options?: unknown) => unknown;
}

/** rc5：schemas + ToolRegistrationOptions；a3：getAll、register 无 options。 */
export type ToolsApiFlavor = 'legacy-schemas' | 'registry-getAll' | 'none';

/** 把未知宿主对象收成可读的属性袋；null/undefined/原始值一律 undefined。 */
function asRecord(tools: unknown): Record<string, unknown> | undefined {
  if (tools === null || tools === undefined) return undefined;
  const kind = typeof tools;
  // 函数也带属性（class 实例的服务对象），一并接受。
  if (kind !== 'object' && kind !== 'function') return undefined;
  return tools as Record<string, unknown>;
}

/** 判定宿主 tools 服务属于哪一代 API。
 *
 * 判据只认能力指纹：有 `schemas` 函数 = rc5；没有 `schemas` 但有 `getAll`
 * = a3；两者都没有 = none（宿主的 tools 服务不可读，调用方据此降级）。
 * 这个指纹同时是 `supportsRegistrationOptions` 的判据——两版里它是唯一
 * 稳定区分「register 吃不吃第二个参数」的信号。 */
export function detectToolsApi(tools: unknown): ToolsApiFlavor {
  const api = asRecord(tools);
  if (!api) return 'none';
  // R16：属性读取本身也会抛（宿主服务换成 getter / Proxy 时），两个属性
  // 各自包 try——不能把整段包成一个 try 返回 'none'，那会丢掉「schemas
  // 坏了但 getAll 可用」的宿主：schemas 读失败只当「没有 schemas」，接着
  // 试 getAll；两者都读不到才是 'none'。这个函数在启动路径上（makeHomeSetup
  // → waitForVisibleTool 之前），一旦向外抛就会整体 reject、引擎室 agent
  // 永远拿不到，所以必须 fail-open。
  let schemas: unknown;
  try {
    schemas = api['schemas'];
  } catch {
    schemas = undefined;
  }
  if (typeof schemas === 'function') return 'legacy-schemas';
  let getAll: unknown;
  try {
    getAll = api['getAll'];
  } catch {
    getAll = undefined;
  }
  if (typeof getAll === 'function') return 'registry-getAll';
  return 'none';
}

/** 取某作用域可见工具的完整定义列表；任何异常都返回 []（fail-open）。
 *
 * 读取优先级：`schemas(scope)` 存在就照旧用它（rc5 语义、只调一次）；
 * 否则退到 `getAll(scope)`（a3）。两个都没有、或返回值不是数组（含
 * throw / undefined / 非数组对象），一律 []。 */
export function listVisibleTools(tools: unknown, scope?: unknown): readonly unknown[] {
  const api = asRecord(tools);
  if (!api) return [];
  try {
    // R15：属性读取本身也可能抛（宿主服务换成了 getter / Proxy 之类），
    // 所以「读属性」与「调用」必须一起进 try——只包住调用是不够的，
    // getter 的异常会直接穿透到调用方，与上面承诺的 fail-open 不符。
    const schemas = api['schemas'];
    // 先定读法再碰无关属性：只在确定没有 schemas 时才去读 getAll。宿主可能
    // 只坏了一半（schemas 正常、getAll 的 getter 抛），无关属性的异常不许
    // 把本来可用的那半边拖死。
    let read: ((scope?: unknown) => unknown) | undefined;
    if (typeof schemas === 'function') {
      read = schemas as (scope?: unknown) => unknown;
    } else {
      const getAll = api['getAll'];
      if (typeof getAll !== 'function') return [];
      read = getAll as (scope?: unknown) => unknown;
    }
    // `this` 必须绑定回宿主对象：两版实现都按实例读自己的层。
    const list = read.call(tools, scope);
    return Array.isArray(list) ? list : [];
  } catch {
    // 启动路径：读失败就是读不到，绝不向上抛。
    return [];
  }
}

/** 取某作用域可见工具的名字列表；任何异常都返回 []（fail-open）。
 *
 * 名字口径与 rc5 改造前逐字一致（`String(entry?.name ?? '')`）：不过滤空串、
 * 不去重、不排序——调用方拿这份顺序去拼 `visibleGlobal=` 审计行。 */
export function listVisibleToolNames(tools: unknown, scope?: unknown): string[] {
  const names: string[] = [];
  // R15：整段加保护（连遍历本身都可能抛——例如返回值是带坏 iterator 的
  // Proxy），再加逐条保护——一条坏条目（name 是抛错的 getter）不该让整份
  // 名字列表消失：位置/顺序是 visibleGlobal= 审计行的口径，缺一位就会把
  // rc5 那句审计行改掉。读不到的条目按 rc5 原来的空值口径落 ''（`?? ''`
  // 的下游行为），继续下一条。
  try {
    const entries = listVisibleTools(tools, scope);
    for (let i = 0; i < entries.length; i += 1) {
      try {
        names.push(String((entries[i] as { name?: unknown } | null | undefined)?.name ?? ''));
      } catch {
        names.push('');
      }
    }
  } catch {
    // 遍历失败：能收多少算多少，绝不向上抛。
  }
  return names;
}

/** 该宿主是否认 `register(def, { when })` 这第二个参数。
 *
 * 判据固定为「有 schemas 函数」：这是两版唯一稳定的能力指纹——rc5 有
 * `schemas` 且吃 `ToolRegistrationOptions`；a3 无 `schemas` 且 register 只
 * 收一个参数（多传的会被静默忽略、**不抛错**，所以不能靠 try/catch 探测）。 */
export function supportsRegistrationOptions(tools: unknown): boolean {
  return detectToolsApi(tools) === 'legacy-schemas';
}

/** 一次注册该走哪种调用形态，以及 `when` 被丢时该落哪条审计。 */
export interface RegistrationPlan {
  /** true → `register(def, { when })`；false → 只传 `register(def)`。 */
  passOptions: boolean;
  /** `when` 因宿主不支持而被丢掉时立刻要落的审计事件名；没丢就是 null。
   *  事件名沿用既有 `${name}_tool_when_unsupported`，不新造。 */
  whenUnsupportedEvent: string | null;
}

/** 纯判定：注册动作的分支选择（index.ts 的 registerGlobalTool 与 person
 *  回退注册共用同一口径，避免「传了 when 但宿主忽略、且无审计」的静默路径）。
 *
 * - 没有 `when` → 纯注册，不落审计；
 * - 有 `when` 且宿主吃 options → 照旧传第二个参数（宿主抛错时的兜底由调用方
 *   处理，事件名同样是 `whenUnsupportedEvent`）；
 * - 有 `when` 且宿主不吃 options → 纯注册 + 落 `${name}_tool_when_unsupported`。 */
export function planToolRegistration(tools: unknown, name: string, hasWhen: boolean): RegistrationPlan {
  if (!hasWhen) return { passOptions: false, whenUnsupportedEvent: null };
  if (supportsRegistrationOptions(tools)) return { passOptions: true, whenUnsupportedEvent: null };
  return { passOptions: false, whenUnsupportedEvent: `${name}_tool_when_unsupported` };
}

/** 注册动作的执行体：rc5/a3 两种形态的分支与审计顺序都在这一处。
 *
 *  为什么要抽出来：`register(def, opts)` 抛错后的降级分支（声称吃 options、
 *  实际不认）只有在真调用时才走得到，而被 apply() 的闭包挡住了测试。这里
 *  只做代码搬移——分支判定仍由 planToolRegistration，审计事件名与先后顺序
 *  与改造前逐字一致；外层 try/catch（落 `${name}_tool_register_failed`）
 *  仍留在调用方，所以本函数允许向上抛。
 *
 *  审计顺序（不许变）：options 直通成功 → 只落 registered；降级 → 先落
 *  when_unsupported 再落 registered；无 when → 只落 registered。 */
export interface ToolRegistrationRun {
  /** 工具名，用于拼审计事件名。 */
  name: string;
  /** 定义工厂：**每次注册调用一次**（降级路径会重建一次，与改造前一致）。 */
  build: () => unknown;
  /** 可见性条件；宿主不吃 options 时会被丢弃并落审计。 */
  when?: (context: unknown) => boolean;
}

export function executeToolRegistration(
  tools: unknown,
  run: ToolRegistrationRun,
  audit: (entry: Record<string, unknown>) => void,
): void {
  const api = asRecord(tools);
  if (!api || typeof api['register'] !== 'function') {
    throw new Error('ToolRuntime.register unavailable on this host');
  }
  const register = api['register'] as (definition: unknown, options?: unknown) => unknown;
  const plan = planToolRegistration(tools, run.name, Boolean(run.when));
  if (plan.passOptions) {
    try {
      register.call(tools, run.build(), { when: run.when });
    } catch {
      // Old host without ToolRegistrationOptions: register plainly; the
      // tool's execute-time check enforces the same gate.
      register.call(tools, run.build());
      audit({ event: plan.whenUnsupportedEvent ?? `${run.name}_tool_when_unsupported` });
    }
  } else {
    register.call(tools, run.build());
    if (plan.whenUnsupportedEvent) audit({ event: plan.whenUnsupportedEvent });
  }
  audit({ event: `${run.name}_tool_registered` });
}

/** person 回退注册最终落哪档 mode（`person_tool_registered` 的 mode 字段）。
 *
 *  入参是循环里那个「options 真的被宿主吃下了」的标记（初值 = 宿主吃不吃
 *  options，任一条调用抛错降级就翻 false），不是重新推一遍能力指纹——这样
 *  「初值被改掉」这种写错法能被直接看见：a3 上初值一旦被改成 true，mode 就
 *  会从 global-gate 谎报成 global-when。 */
export function personFallbackMode(whenUsed: boolean): 'global-when' | 'global-gate' {
  return whenUsed ? 'global-when' : 'global-gate';
}


/** person 回退注册的整段循环：逐条注册并按宿主能力落审计。
 *
 *  为什么整段搬到这里：`mode` 记的是什么，是 a3 归因的核心（记反了就把
 *  「工具内部按会话判」说成「宿主按 when 过滤」）。只要这段留在 apply() 的
 *  闭包里，任何测试都只能对源码文本做字符串匹配——把 `whenUsed` 初值改一下
 *  照样全绿。搬出来之后，审计数组就是断言对象本身。
 *
 *  行为与改造前逐字一致（顺序、字段、事件名）：
 *   - 宿主吃 options → `register(def, { when })`；
 *   - 不吃 options（a3）→ `register(def)` + `person_tool_when_unsupported`；
 *   - 吃 options 但调用抛错 → 纯注册 + `person_tool_when_unsupported`（同一事件名）；
 *   - 单条纯注册再抛错 → `person_tool_register_failed{name,error}`，循环继续；
 *   - 末条 `person_tool_registered{mode, registered:true, reason}`。
 *  外层 catch（`person_tool_register_failed{error}` 无 tool 字段）仍留在调用方。 */
export function registerPersonToolsFallback(
  tools: unknown,
  defs: readonly unknown[],
  homeOnly: (context: unknown) => boolean,
  why: string,
  audit: (entry: Record<string, unknown>) => void,
): void {
  const api = asRecord(tools);
  if (!api || typeof api['register'] !== 'function') {
    throw new Error('ToolRuntime.register unavailable on this host');
  }
  const register = api['register'] as (definition: unknown, options?: unknown) => unknown;
  // a3 不吃 ToolRegistrationOptions（多传的参数被静默忽略、不抛错），
  // 所以只能靠能力指纹先判，不能靠 try/catch 试错。
  const passOptions = supportsRegistrationOptions(tools);
  let whenUsed = passOptions;
  for (const def of defs) {
    const name = (def as { name?: string }).name ?? 'person';
    if (passOptions) {
      try {
        register.call(tools, def, { when: homeOnly });
      } catch {
        // Old host without ToolRegistrationOptions: register plainly; the
        // tool's execute-time gate enforces the same boundary (P0-3 模式).
        whenUsed = false;
        try {
          register.call(tools, def);
          audit({ event: 'person_tool_when_unsupported', tool: name, reason: why });
        } catch (e2) {
          audit({ event: 'person_tool_register_failed', tool: name, error: String(e2).slice(0, 160) });
        }
      }
    } else {
      try {
        register.call(tools, def);
        audit({ event: 'person_tool_when_unsupported', tool: name, reason: why });
      } catch (e2) {
        audit({ event: 'person_tool_register_failed', tool: name, error: String(e2).slice(0, 160) });
      }
    }
  }
  audit({
    event: 'person_tool_registered',
    // 标记而不是重推：whenUsed 初值 = passOptions，任一条降级后翻 false。
    mode: personFallbackMode(whenUsed),
    registered: true,
    reason: why,
  });
}

