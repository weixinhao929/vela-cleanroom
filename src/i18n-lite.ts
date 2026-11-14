import { useCallback, useSyncExternalStore } from "react";
import { useSettingsStore } from "./store/settings-store";

/**
 * 轻量 i18n 运行时（原 i18n.ts 的 API 部分；词典已拆到 i18n.ts 并改为
 * 独立 chunk）：以中文为唯一键，实际语言为 English 时映射为英文，否则
 * 原样返回。这样无需改动既有字符串的调用位置，即可增量接入英文。
 * 「跟随系统」档（B9）在读取点按 OS locale 解析成两档实际语言。
 *
 * 词典按需加载：切到 English 时动态 import() 词典 chunk（约百 KB，中文
 * 用户与其余窗口的首屏关键路径不再解析整本词典）。加载完成前 t()/tr()
 * 回退中文原文（与缺键回退同语义），就位后经内部版本号触发订阅组件重渲。
 */
export type Lang = "跟随系统" | "简体中文" | "English";

/** 语言切换选项（供设置页选择器使用）。 */
export const LANGUAGES: Lang[] = ["跟随系统", "简体中文", "English"];

/**
 * 语言设置 → 实际生效语言（B9「跟随系统」档）：按 OS locale 解析，非
 * zh* 一律视为 English（应用只有两套词典）；解析失败回简体中文。
 */
function effectiveLang(lang: string): "简体中文" | "English" {
  if (lang === "English") return "English";
  if (lang === "跟随系统") {
    try {
      return /^en/i.test(navigator.language) ? "English" : "简体中文";
    } catch {
      return "简体中文";
    }
  }
  return "简体中文";
}

type Dict = Record<string, string>;

/** 词典缓存：null = 未加载（中文模式或英文词典仍在路上）。 */
let dict: Dict | null = null;
let dictVersion = 0;
let loading: Promise<void> | null = null;

/** 词典 chunk 加载器（默认真实动态 import；测试可替换以模拟 chunk 失败）。 */
let loadDictChunk = (): Promise<{ ZH_TO_EN: Dict }> => import("./i18n");

/* FL-12：词典 chunk 一次性加载失败后，此前只有「再次切语言」才会重试——
   英文模式下界面永久退回中文且无自愈路径。改为带退避的自动重试：
   2s → 4s → 8s → … 上限 60s，最多 6 次（再失败就等用户切语言重置预算）。 */
const DICT_RETRY_BASE_MS = 2_000;
const DICT_RETRY_MAX_MS = 60_000;
const DICT_RETRY_MAX_ATTEMPTS = 6;
/** 已排过的重试次数（成功或用户重新选语言时清零）。 */
let dictAttempts = 0;
/** 待触发的重试计时器（成功加载 / 切走英文时作废）。 */
let dictRetryTimer: ReturnType<typeof setTimeout> | null = null;

function clearDictRetry(): void {
  if (dictRetryTimer !== null) {
    clearTimeout(dictRetryTimer);
    dictRetryTimer = null;
  }
}

/** 按退避排下一次词典重试（幂等：已有计时器或预算耗尽时 no-op）。 */
function scheduleDictRetry(): void {
  if (dictRetryTimer !== null || dictAttempts >= DICT_RETRY_MAX_ATTEMPTS) return;
  const delay = Math.min(DICT_RETRY_MAX_MS, DICT_RETRY_BASE_MS * 2 ** dictAttempts);
  dictAttempts += 1;
  dictRetryTimer = setTimeout(() => {
    dictRetryTimer = null;
    // 已经切走英文：不必再拉半 MB 的词典 chunk，预算一并清零。
    if (effectiveLang(useSettingsStore.getState().general.language) !== "English") {
      dictAttempts = 0;
      return;
    }
    void ensureEnglishDict();
  }, delay);
}

/**
 * 重置词典重试预算（语言被显式切换时调用：用户主动选 English 不应被历史
 * 失败次数永久挡住）。
 *
 * @returns 无。
 */
function resetDictRetryBudget(): void {
  clearDictRetry();
  dictAttempts = 0;
}

const listeners = new Set<() => void>();
function notify() {
  dictVersion += 1;
  for (const fn of listeners) fn();
}
function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/**
 * 拉取英文词典（幂等；仅语言为 English 时真正加载）。
 *
 * 加载失败不阻断渲染（回退中文原文），并按 {@link scheduleDictRetry} 退避
 * 重试；成功后 `notify()` 触发全部 `useT()` 订阅组件换词。
 *
 * @returns 加载（或失败）完成后 resolve；永不 reject。
 */
export function ensureEnglishDict(): Promise<void> {
  if (dict || loading) return loading ?? Promise.resolve();
  /* 退避窗口内不另起 chunk 请求：本函数在每次 settings 写入时都会被调用，
     没有这道闸门就等于「任何 store 写入都把失败重试一次」，退避形同虚设。 */
  if (dictRetryTimer !== null) return Promise.resolve();
  /* P2-32（FL-12 修复不完整）：预算耗尽后计时器为 null、attempts 已到上限，
     入口若只看「有没有计时器」就会在每次 settings 写入时重新动态 import
     （失败的 chunk 立即 reject）并刷一条 warn——「最多 6 次」的承诺失效，
     日志被刷、白耗电，且每次都要走一遍模块解析。预算判定因此前移到入口；
     只有显式切语言（resetDictRetryBudget）才清零。 */
  if (dictAttempts >= DICT_RETRY_MAX_ATTEMPTS) return Promise.resolve();
  loading = loadDictChunk()
    .then((m) => {
      dict = m.ZH_TO_EN;
      loading = null;
      dictAttempts = 0;
      notify();
    })
    .catch((err: unknown) => {
      // 加载失败不阻断：保持中文回退，退避后自动重试（FL-12）。
      loading = null;
      /* P2-32：只在预算内 warn（降为 debug 级），预算耗尽后不再每次写入都刷。 */
      if (dictAttempts >= DICT_RETRY_MAX_ATTEMPTS) {
        console.debug("[i18n] 英文词典不可用，重试预算已耗尽（切语言可重置）");
      } else {
        console.warn("[i18n] 英文词典加载失败，将按退避重试：", err);
      }
      scheduleDictRetry();
    });
  return loading;
}

/**
 * 测试缝：替换英文词典的 chunk 加载器并清空既有缓存/重试状态。
 *
 * @param loader - 自定义加载器；传 `null` 恢复真实 `import("./i18n")`。
 * @returns 无。
 * @internal 仅供测试（模拟 chunk 首次失败、随后恢复）。
 */
export function setEnglishDictLoader(loader: (() => Promise<{ ZH_TO_EN: Dict }>) | null): void {
  loadDictChunk = loader ?? (() => import("./i18n"));
  dict = null;
  loading = null;
  resetDictRetryBudget();
  notify();
}

/**
 * 语言翻到 English 时补拉词典（含启动即英文的场景）。
 *
 * 惰性接线（首次 t()/useT() 调用时挂订阅）：不少测试用 vi.mock 替换
 * settings-store，模块初始化期访问 store 会在 mock 就位前炸（undefined
 * .getState）；原 i18n.ts 的实现同样只在调用期访问 store，保持该时序。
 */
let wired = false;
/* P3：上次写入 documentElement.lang 的值（同值跳过）——该订阅对每次 store
   写都触发，逐次重复赋值无谓且可能扰动 AT/拼写检查的重算。 */
let lastRootLang = "";
function wireLanguageWatch(): void {
  if (wired) return;
  wired = true;
  const syncRootLang = (lang: string) => {
    /* html lang 随应用内语言写入（三轮审查 L-3）：AT/拼写检查/字体回退
       跟随应用语言而非宿主 WebView 默认。跟随系统档先解析成实际语言。 */
    const next = effectiveLang(lang) === "English" ? "en" : "zh-CN";
    if (next === lastRootLang) return;
    lastRootLang = next;
    if (typeof document !== "undefined") document.documentElement.lang = next;
  };
  syncRootLang(useSettingsStore.getState().general.language);
  let watchedLang = useSettingsStore.getState().general.language;
  if (effectiveLang(watchedLang) === "English") {
    void ensureEnglishDict();
  }
  useSettingsStore.subscribe((s) => {
    syncRootLang(s.general.language);
    /* FL-12：语言被**显式切换**时重置词典重试预算——用户主动选 English
       不该被历史失败次数（退避预算耗尽）永久挡在中文回退上。 */
    if (s.general.language !== watchedLang) {
      watchedLang = s.general.language;
      resetDictRetryBudget();
    }
    if (effectiveLang(s.general.language) === "English") void ensureEnglishDict();
  });
}

/**
 * 翻译参数：整句模板里的 `{name}` 占位符替换值（G8 引入，G14 全面铺开）。
 * 中英文模板共用同一组占位符名，词典值保持 `{n} tasks` 形式。
 */
type TranslateParams = Record<string, string | number>;

/** 把 `{key}` 占位符替换为参数值；缺失的占位符原样保留（便于发现漏传）。 */
function fillParams(text: string, params?: TranslateParams): string {
  if (!params) return text;
  return text.replace(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/g, (m, k: string) => (k in params ? String(params[k]) : m));
}

/** 翻译函数签名（{@link t} 与 {@link useT} 返回值共用）。 */
export type TranslateFn = (zh: string, params?: TranslateParams) => string;

/**
 * 订阅「语言 / 英文词典」变化（命令式版 {@link useT}）。
 *
 * 供 class 组件（错误边界等无法用 hook 的常驻渲染面）与其它非 React 渲染面
 * 使用：回调内 `forceUpdate()` 即可让 `t()` 的旧文案换词（FL-12）。
 * 只在**实际语言档变化**或英文词典到达时触发，不是每次 store 写入都触发。
 *
 * @param cb - 变化回调（同一引用只登记一次；重复登记会重复调用）。
 * @returns 退订函数。
 * @example
 * ```ts
 * class Panel extends Component {
 *   private off = subscribeI18n(() => this.forceUpdate());
 *   componentWillUnmount() { this.off(); }
 * }
 * ```
 */
export function subscribeI18n(cb: () => void): () => void {
  wireLanguageWatch();
  let lastLang = effectiveLang(useSettingsStore.getState().general.language);
  const unsubStore = useSettingsStore.subscribe((s) => {
    const lang = effectiveLang(s.general.language);
    if (lang === lastLang) return;
    lastLang = lang;
    cb();
  });
  listeners.add(cb);
  return () => {
    unsubStore();
    listeners.delete(cb);
  };
}

/**
 * 翻译函数（非 hook 版）：中文原文 → 当前语言文本。
 * 实现为 O(1) 字典查找；映射缺失时原样返回中文（中文即 key，天然兜底）。
 * 带参数时先查词典再统一替换 `{name}` 占位符——拼接式翻译（"已选 " + n）
 * 的语序在英文里经常不成立，整句模板 + 占位符才能给出自然译文。
 *
 * 注意（FL-12）：`t()` **不订阅**语言变化，只适合「事件回调 / 命令式代码」
 * （toast、日志、错误上报——调用瞬间取当前语言即可）。常驻渲染面必须用
 * {@link useT}，否则切语言后那段界面要等下一次无关重渲才换词。
 *
 * @param zh - 中文原文（同时作为词典键；可含 `{name}` 占位符）。
 * @param params - 占位符替换值（可选）。
 * @returns 英文模式返回映射值（缺失回退原文）；中文模式原样返回。
 *
 * @example
 * ```ts
 * showToast(t("保存失败，请重试"), "error");
 * showToast(t("共 {n} 条", { n }), "success");
 * ```
 */
export function t(zh: string, params?: TranslateParams): string {
  wireLanguageWatch();
  const lang = effectiveLang(useSettingsStore.getState().general.language);
  return fillParams(lang === "English" ? (dict?.[zh] ?? zh) : zh, params);
}

/**
 * 应用内语言对应的 BCP-47 标签（E5）。
 * 供 Intl.DateTimeFormat / toLocaleString(locale) 使用——不传 locale 会
 * 跟随操作系统而非应用内设置，切英文后日期时间仍是中文格式。
 *
 * @returns `"en-US"` 或 `"zh-CN"`。O(1)。
 */
export function appLocale(): string {
  return effectiveLang(useSettingsStore.getState().general.language) === "English" ? "en-US" : "zh-CN";
}

/**
 * Hook 版 {@link appLocale}：语言切换时触发重渲。
 *
 * @returns 当前语言的 BCP-47 标签。
 * @throws 无。
 */
export function useAppLocale(): string {
  const lang = useSettingsStore((s) => effectiveLang(s.general.language));
  return lang === "English" ? "en-US" : "zh-CN";
}

/**
 * Hook：订阅语言变化，返回实时翻译函数（useCallback 引用稳定，可安全
 * 放入依赖数组；组件内取文案一律用它而非全局 t() 以获得响应性）。
 *
 * 词典就位（异步 chunk 到达）也会触发重渲——订阅内部版本号，避免英文
 * 词典迟到时界面停留在中文直到下一次无关重渲。
 *
 * @param zh - 中文原文（同时作为词典键；可含 `{name}` 占位符）。
 * @param params - 占位符替换值（可选）。
 * @returns `(zh, params?) => translated` 的翻译函数。
 *
 * @example
 * ```tsx
 * const tr = useT();
 * <button>{tr("保存")}</button>
 * <span>{tr("共 {n} 条", { n })}</span>
 * ```
 */
export function useT(): TranslateFn {
  wireLanguageWatch();
  /* 跟随系统档在此解析：订阅的是存储值，解析结果进 useCallback 依赖——
     存储 enum 切换即重渲换词（OS locale 运行期变化不跟随，重启后生效）。 */
  const lang = useSettingsStore((s) => effectiveLang(s.general.language));
  // 订阅词典版本：英文词典 chunk 到达时让全部订阅组件换词。
  useSyncExternalStore(subscribe, () => dictVersion);
  const d = dict;
  return useCallback((zh, params) => fillParams(lang === "English" ? (d?.[zh] ?? zh) : zh, params), [lang, d]);
}
