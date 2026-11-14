import type { LayoutSnapshot } from "../../types/bindings/LayoutSnapshot";

export type { LayoutSnapshot };

type LayoutKind =
  | "views"
  | "active-view"
  | "instances"
  | "groups"
  | "trash"
  | "templates"
  | "dock"
  | "shelf"
  | "appdock"
  | "widget-config";

/** `state:layout` 载荷：一种实体变更一条，带全局单调 revision。 */
export type LayoutEvent = {
  revision: number;
  kind: LayoutKind;
  /** 发送方窗口 label；本窗回声与对端事件同形，消费方按 pending 决定是否采纳。 */
  source?: string;
  /** null/缺省 = 全局实体（appdock / widget-config）。 */
  screen?: string | null;
  view?: string | null;
  activeView?: string;
  views?: unknown;
  instances?: unknown;
  groups?: unknown;
  trash?: unknown;
  templates?: unknown;
  dock?: unknown;
  shelf?: unknown;
  presence?: unknown;
  appdock?: unknown;
  instanceId?: string;
  config?: unknown;
};

export type LayoutWriteResult = {
  revision: number;
  instances?: unknown;
  groups?: unknown;
  dock?: unknown;
  presence?: unknown;
};
