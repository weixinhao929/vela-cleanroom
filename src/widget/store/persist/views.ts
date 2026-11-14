/**
 * 视图清单与活动视图键的读写机器（R1 拆分第 2 步，零行为变化）。
 *
 * DEFAULT_VIEWS / 种子名本地化 / 主备两段读取 / 写前 .bak 轮换。
 * 屏号经 ./screen 在调用时取（分区 retarget 即刻生效）；不依赖 widget-store，
 * 依赖方向 persist → (lib / store/settings-store / i18n) 单向。
 */
import { isPersistSuspended } from "../../../lib/persist-gate";
import { useSettingsStore } from "../../../store/settings-store";
import { localStorageWriteWithBackup, notifySaveFailure } from "./ls";
import { isReservedViewId, viewKeyFor, viewsKeyFor } from "./keys";
import { currentScreenId } from "./screen";
import { writeActiveView, writeViews } from "./backend";
import type { ViewDef } from "../types";

/** The three default views shipped with the app. */
export const DEFAULT_VIEWS: ViewDef[] = [
  { id: "home", name: "Home" },
  { id: "work", name: "Work" },
  { id: "focus", name: "Focus" }
];

/**
 * 默认视图名按界面语言本地化：中文界面首启不再看到英文 Home/Work/Focus。
 * 只在「无持久化视图」的种子路径生效——一经保存即为用户数据，不随语言切换
 * 改名。英文模式直接用 DEFAULT_VIEWS 原名：t() 的英文词典是异步 chunk，
 * 模块初始化期（initialViews = loadViews()）词典未到位会回退中文，而种子名
 * 保存后固化，不能赌词典时序；这里也不走 t() 的另一原因是部分测试以部分
 * 实现 mock settings-store，模块初始化期访问其 state 字段会先于 mock 就绪。
 */
function localizedDefaultViews(): ViewDef[] {
  let isZh = true;
  try {
    isZh = useSettingsStore.getState()?.general?.language !== "English";
  } catch {
    // mock 环境缺 getState：按中文处理（测试都会显式 setState views，不影响）。
  }
  if (!isZh) return DEFAULT_VIEWS;
  const zh: Record<string, string> = { home: "主页", work: "工作", focus: "专注" };
  return DEFAULT_VIEWS.map((v) => ({ ...v, name: zh[v.id] ?? v.name }));
}

/** 视图清单载荷解析：非空合法数组 = 合法；其余按损坏处理（null）。
 *  FS-03：与元数据键同名的保留视图 id（view/views/trash/templates）一律剔除
 *  ——放行会让布局键与元数据键互相踩写（见 keys.ts 的 RESERVED_VIEW_IDS）。 */
function parseViewsPayload(raw: string | null): ViewDef[] | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const list = parsed.filter(
        (v): v is ViewDef =>
          !!v &&
          typeof v.id === "string" &&
          typeof v.name === "string" &&
          !isReservedViewId((v as unknown as { id: string }).id)
      );
      if (list.length > 0) return list;
    }
  } catch {
    // fallthrough：按损坏处理
  }
  return null;
}

export function loadViews(): ViewDef[] {
  try {
    const main = parseViewsPayload(localStorage.getItem(viewsKeyFor(currentScreenId())));
    if (main !== null) return main;
    /* X-1：主键损坏/缺失退回 .bak（loadInstances 同款两段判定；views 至少
       一条有效，不存在 loadInstances 那种「合法空表」歧义）。主备俱坏由
       hydrate 的 viewsAdopt 分支读 DB 镜像兜底，此处才回落默认表。 */
    const bakRaw = localStorage.getItem(`${viewsKeyFor(currentScreenId())}.bak`);
    const bak = parseViewsPayload(bakRaw);
    if (bak !== null) {
      /* 主键损坏而备份完好：回写主键就地自愈——下一次 saveViews 的轮换会把
         自愈后的内容转存 .bak，DB 镜像由 viewsHeal 随后收敛到好值。 */
      try {
        localStorage.setItem(viewsKeyFor(currentScreenId()), bakRaw as string);
      } catch {
        // best-effort
      }
      return bak;
    }
  } catch {
    // ignore
  }
  return localizedDefaultViews();
}

export function saveViews(views: ViewDef[]): void {
  /* N-13：恢复期间不写 LS/DB（旧视图清单不得盖回刚导入的数据；恢复以
     reload 收尾，跳过的写在恢复后由新内存态接管）。 */
  if (isPersistSuspended()) return;
  const json = JSON.stringify(views);
  try {
    /* X-1（第五轮审查修复）：写前 .bak 轮换——views 是 E18 轮换批四键
       （layout/groups/trash/dock）之后唯一没跟上的布局权威键。单键损坏从
       「整屏视图结构静默丢失 + viewsHeal 污染 DB 镜像」退化为「退一步用
       上一份好数据」。 */
    localStorageWriteWithBackup(viewsKeyFor(currentScreenId()), json);
  } catch (err) {
    /* F2-03：视图表写失败此前是空 catch——配额满 / 存储被拒时自建视图的清单
       静默丢失（LS 权威，DB 镜像不参与读取），且用户看不到任何提示。与布局/
       编组/dock 同口径上报；`.bak` 轮换已在上面（X-1）。 */
    console.error("[widgets] 视图表落盘失败", err);
    notifySaveFailure();
  }
  writeViews(currentScreenId(), views);
}

/** 活动视图切走时单独上报（视图表不变，只改指针）。 */
export function saveActiveView(view: string): void {
  if (isPersistSuspended()) return;
  writeActiveView(currentScreenId(), view);
}

export function loadView(): string {
  try {
    const raw = localStorage.getItem(viewKeyFor(currentScreenId()));
    /* FS-03：活动视图键被写成保留 id（view/views/trash/templates）时它的
       「布局键」就是元数据键本身——读它等于读视图表/回收站，写它会把实例
       数组盖进元数据。这种指针按损坏处理，回落默认视图。 */
    if (raw && !isReservedViewId(raw)) return raw;
  } catch {
    // ignore
  }
  return "home";
}
