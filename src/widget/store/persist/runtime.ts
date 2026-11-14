/**
 * persist 层对 widget-store 的注入缝（R1 拆分第 2 步）。
 *
 * 落盘机器（writeInstancesNow 等）在写前要读内存态做「过期快照守卫」、写后
 * 要推进 layoutRev / 排窗口对账 / 收尾磁贴对账——这些都是 store 的职责。
 * 直接 import useWidgetStore 会造出 persist → widget-store 的回连环，所以用
 * 注入模式：widget-store 创建 store 后注册本单例，persist 侧在**调用时**取用。
 */
import type { DockConfig, LayoutTemplate, TrashWidget, ViewDef, WidgetInstance } from "../types";
import type { WidgetGroup } from "../../widget-groups";
import type { ShelfConfig } from "../../shelf/shelf-config";
import type { AppDockConfig } from "../../appdock/appdock-model";

type PersistRuntime = {
  /** 过期快照守卫用：当前活动视图 id。 */
  getActiveView: () => string;
  /** 过期快照守卫用：当前内存实例表（活动视图）。 */
  getInstances: () => WidgetInstance[];
  /** 过期快照守卫用：当前内存编组（活动视图）。 */
  getGroups: () => WidgetGroup[];
  /** 对账门控要读**完成时刻**的 dock（镜像异步，在飞期间可能已改）。 */
  getDock: () => DockConfig;
  /** 回收站读写（removeInstancesInViewNow / 恢复路径的对账）。 */
  getTrash: () => TrashWidget[];
  setTrash: (trash: TrashWidget[]) => void;
  /** 布局落盘入口统一推进的修订号（P2-5）。 */
  bumpLayoutRev: () => void;
  /** 磁贴收尾对账（删除的实例可能绑定岛上磁贴）。 */
  reconcileDockTiles: () => void;
  /** 回收站保留期天数（设置 store 的 extra.recycleRetentionDays）。 */
  getRecycleRetentionDays: () => number;
  /* M3：layout 事件投影入口。只更新内存 + 本地缓存，不再回调任何写路径。 */
  applyRemoteInstances(view: string, instances: WidgetInstance[]): void;
  applyRemoteGroups(view: string, groups: WidgetGroup[]): void;
  applyRemoteViews(views: ViewDef[], activeView?: string): void;
  applyRemoteActiveView(view: string): void;
  applyRemoteTrash(trash: TrashWidget[]): void;
  applyRemoteTemplates(templates: LayoutTemplate[]): void;
  applyRemoteDock(dock: DockConfig): void;
  applyRemoteShelf(view: string, shelf: ShelfConfig | null): void;
  applyRemoteAppDock(config: AppDockConfig): void;
};

let runtime: PersistRuntime | null = null;

export function registerPersistRuntime(rt: PersistRuntime | null): void {
  runtime = rt;
}

/** 取注入的 store 访问器；未注册时抛出（说明调用早于 store 创建，属编程错误）。 */
export function persistRuntime(): PersistRuntime {
  if (!runtime) throw new Error("[widget-store] persist runtime not registered");
  return runtime;
}

/** 宽松读取（后台事件可能在测试未注册 runtime 时到达，按 no-op 处理）。 */
export function tryPersistRuntime(): PersistRuntime | null {
  return runtime;
}
