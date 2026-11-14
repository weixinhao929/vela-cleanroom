/**
 * 跨屏布局复制：把 fromScreen 的视图列表 / 每视图实例与编组 / 活动视图
 * 整体搬到 toScreen。此前副屏首用只有手动「导出布局 JSON → 切屏 → 导入」
 * （且导出仅当前视图），用户预期的「把主屏搬过来」没有直达路径。
 *
 * 复制范围与理由：
 *  - 复制：views 列表、每视图 instances/groups、活动视图；
 *  - 不复制：dock（岛配置按屏独立，覆盖目标屏的岛偏好属越权）、模板、
 *    回收站（布局结构语义，跟屏没有意义）。
 * 实例 id 保留：两屏实例共用同一数据桶（便签等 per-instance 数据在两屏
 * 同步呈现）——「同一块便签放两块屏」即本特性的预期语义；需要独立副本
 * 时用布局模板（applyTemplate 会重造 id 并搬数据，见 instance-data.ts）。
 *
 * 落盘：localStorage 启动缓存 + 后端 layout 写命令（与 saveInstances /
 * saveViews 同键型，键型定义集中在 store/persist/keys，此处按同构复刻并
 * 注明对应关系）；目标屏窗口冷启动 hydrate 即读到快照。
 * 实时性：目标屏窗口若存活，Rust 的 `state:layout` 事件把新视图/实例投影
 * 到该窗（活动视图随后由 view-switch 指令或下一次 hydrate 补齐）。
 */
import { isTauri } from "../lib/tauri";
import { isPersistSuspended } from "../lib/persist-gate";
import { useWidgetStore, type ViewDef, type WidgetInstance } from "./widget-store";
import { groupsKeyFor, layoutKeyFor, viewKeyFor, viewsKeyFor } from "./store/persist/keys";
import { isValidGroup, sanitizeGroups, type WidgetGroup } from "./widget-groups";
import { replaceGroups, replaceInstances, writeShelf, writeViews } from "./store/persist/backend";
import { scheduleWidgetWindowReconcile } from "./window-reconcile";

type CopyResult = { views: number; instances: number } | null;

/**
 * localStorage 布局键族：一律取 `store/persist/keys.ts` 的同一份 builder
 * （此前这里另抄了一份字符串，键族改版要两处同步——漂移即"复制布局丢数据"）。
 */
const lsKeys = {
  views: viewsKeyFor,
  activeView: viewKeyFor,
  layout: layoutKeyFor,
  groups: groupsKeyFor
};

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}

/**
 * 执行复制。源屏没有任何视图（从未使用过）时返回 null（调用方提示）；
 * 目标屏原有视图与布局被整体替换——与「导出→导入」语义一致，且布局
 * 时间线（timeline 键按屏独立）不受影响，源屏可随时再来一次。
 */
export function copyScreenLayout(fromScreen: string, toScreen: string): CopyResult {
  if (!fromScreen || !toScreen || fromScreen === toScreen) return null;
  const views = readJson<{ id: string; name: string }[]>(lsKeys.views(fromScreen), []);
  if (views.length === 0) return null;
  const activeView = (() => {
    try {
      return localStorage.getItem(lsKeys.activeView(fromScreen)) ?? views[0].id;
    } catch {
      return views[0].id;
    }
  })();

  let instanceTotal = 0;
  const perView: { view: string; instances: string; groups: string | null }[] = [];
  for (const v of views) {
    const instances = readJson<unknown[]>(lsKeys.layout(fromScreen, v.id), []);
    const groups = localStorage.getItem(lsKeys.groups(fromScreen, v.id));
    instanceTotal += Array.isArray(instances) ? instances.length : 0;
    perView.push({
      view: v.id,
      instances: JSON.stringify(Array.isArray(instances) ? instances : []),
      groups
    });
  }
  const targetViews = readJson<{ id: string }[]>(lsKeys.views(toScreen), []);

  /* P3-18（第三轮审查修复）：整表写挂闸门（N-13 口径）——恢复备份进行中，
     迟到的跨屏复制不得把恢复前的布局整表盖回共享 LS 与后端权威；
     下方的内存 setState 照常（内存态短暂跟进无害，恢复以 reload 收尾）。 */
  const persistAllowed = !isPersistSuspended();
  if (persistAllowed) {
    try {
      localStorage.setItem(lsKeys.views(toScreen), JSON.stringify(views));
      localStorage.setItem(lsKeys.activeView(toScreen), activeView);
      for (const pv of perView) {
        localStorage.setItem(lsKeys.layout(toScreen, pv.view), pv.instances);
        if (pv.groups !== null) localStorage.setItem(lsKeys.groups(toScreen, pv.view), pv.groups);
        else localStorage.removeItem(lsKeys.groups(toScreen, pv.view));
      }
    } catch {
      // localStorage 不可用（极端）时 SQLite 镜像仍可救；上抛由调用方提示。
    }

    if (isTauri()) {
      writeViews(toScreen, views as ViewDef[], activeView);
      for (const pv of perView) {
        replaceInstances(toScreen, pv.view, JSON.parse(pv.instances) as WidgetInstance[]);
        replaceGroups(toScreen, pv.view, pv.groups ? (JSON.parse(pv.groups) as WidgetGroup[]) : []);
      }
      /* 目标屏原有而源屏没有的视图：整表替换语义下清空其布局/编组/侧栏，
         避免不可达的孤儿键。 */
      const live = new Set(views.map((v) => v.id));
      for (const gone of targetViews) {
        if (live.has(gone.id)) continue;
        replaceInstances(toScreen, gone.id, []);
        replaceGroups(toScreen, gone.id, []);
        writeShelf(toScreen, gone.id, null);
      }
    }
  }

  // 设置窗口自身的 widgets store 若正管理目标屏分区（screenId === toScreen），
  // 直接刷新内存态：侧栏「视图/小组件」列表立即反映新视图（与
  // state:layout 投影同款直接 setState——不经 action，不触发落盘钩子）。
  if (useWidgetStore.getState().screenId === toScreen) {
    const active = perView.find((pv) => pv.view === activeView) ?? perView[0];
    // groups 必须随 instances 一起整替：LS/后端两路都带，唯独内存漏掉
    // 会让旧编组（成员 id 已全部换新）悬空到下次水合才被 sanitizeGroups 洗掉。
    const groupsRaw = active.groups ? (JSON.parse(active.groups) as unknown[]) : [];
    const clean = sanitizeGroups(
      Array.isArray(groupsRaw) ? groupsRaw.filter(isValidGroup) : [],
      JSON.parse(active.instances) as WidgetInstance[]
    );
    useWidgetStore.setState({
      views: views as ViewDef[],
      activeView,
      instances: clean.instances,
      groups: clean.groups
    });
  }
  // P1：目标屏可能还没有 widget-N 窗口（空屏不建窗，state:layout 事件无人
  // 接收）——排一次窗口对账让 Rust 按刚写入的布局内容建窗。此前此路径不排
  // 对账，复制成功后目标屏要等重启 / 下次热插拔才出现桌面层。
  //（scheduleWidgetWindowReconcile 自带 isTauri 门控，浏览器模式 no-op。）
  scheduleWidgetWindowReconcile();

  return { views: views.length, instances: instanceTotal };
}
