/**
 * domain 层对 store 单例的访问缝（R1 第 3 步）。
 *
 * 共享件里少数几个函数（markEntering / markPulse）必须由组件层直接调用，
 * 又要写内存态。直接 import useWidgetStore 会造出 domain → widget-store 的
 * 回环，所以沿用 persist/runtime 的同款注入模式：widget-store 在 create()
 * **之后**注册本单例，domain 侧在调用时取用。
 *
 * 注册点放在 create() 之后而不是初始化函数内：初始状态求值期
 * （purgeExpiredTrash / loadDock 等）不会经过任何共享件回调。
 */
import type { StoreApi } from "zustand";
import type { WidgetState } from "../state";

let storeApi: StoreApi<WidgetState> | null = null;

export function registerWidgetStoreApi(api: StoreApi<WidgetState> | null): void {
  storeApi = api;
}

/** 取注入的 store api；未注册时抛出（调用早于 create 属编程错误）。 */
export function widgetStoreApi(): StoreApi<WidgetState> {
  if (!storeApi) throw new Error("[widget-store] store api not registered");
  return storeApi;
}
