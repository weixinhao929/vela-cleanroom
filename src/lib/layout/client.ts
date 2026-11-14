/**
 * Layout 上下文前端客户端（M3）：快照 / 按实体写入 / `state:layout` 订阅。
 *
 * 所有共享布局状态的权威在 Rust SQLite；本模块只做 RPC 与事件分发，不含
 * 合并逻辑。浏览器 dev 模式由调用方保留 localStorage 路径，不进这里。
 */
import { invoke } from "../tauri";
import type { LayoutEvent, LayoutSnapshot, LayoutWriteResult } from "./types";

/** Rust 侧事件名（`layout::service::STATE_EVENT`）。 */
const LAYOUT_STATE_EVENT = "state:layout";

function layoutSnapshot(screen: string): Promise<LayoutSnapshot> {
  return invoke<LayoutSnapshot>("layout_snapshot", { screen });
}

export function layoutSetViews(screen: string, views: unknown, activeView?: string): Promise<LayoutWriteResult> {
  return invoke<LayoutWriteResult>("layout_set_views", { screen, views, activeView });
}

export function layoutSetActiveView(screen: string, activeView: string): Promise<LayoutWriteResult> {
  return invoke<LayoutWriteResult>("layout_set_active_view", { screen, activeView });
}

export function layoutApplyInstances(
  screen: string,
  view: string,
  upserts: unknown[],
  removes: string[],
  replace = false
): Promise<LayoutWriteResult> {
  return invoke<LayoutWriteResult>("layout_apply_instances", { screen, view, upserts, removes, replace });
}

export function layoutApplyGroups(
  screen: string,
  view: string,
  upserts: unknown[],
  removes: string[],
  replace = false
): Promise<LayoutWriteResult> {
  return invoke<LayoutWriteResult>("layout_apply_groups", { screen, view, upserts, removes, replace });
}

export function layoutSetTrash(screen: string, trash: unknown): Promise<LayoutWriteResult> {
  return invoke<LayoutWriteResult>("layout_set_trash", { screen, trash });
}

export function layoutSetTemplates(screen: string, templates: unknown): Promise<LayoutWriteResult> {
  return invoke<LayoutWriteResult>("layout_set_templates", { screen, templates });
}

export function layoutSetDock(screen: string, patch: Record<string, unknown>): Promise<LayoutWriteResult> {
  return invoke<LayoutWriteResult>("layout_set_dock", { screen, patch });
}

export function layoutSetShelf(screen: string, view: string, config: unknown | null): Promise<LayoutWriteResult> {
  return invoke<LayoutWriteResult>("layout_set_shelf", { screen, view, config });
}

export function layoutSetAppDock(config: unknown): Promise<LayoutWriteResult> {
  return invoke<LayoutWriteResult>("layout_set_appdock", { config });
}

export function layoutSetWidgetConfig(instanceId: string, config: unknown): Promise<LayoutWriteResult> {
  return invoke<LayoutWriteResult>("layout_set_widget_config", { instanceId, config });
}

const listeners = new Set<(event: LayoutEvent) => void>();
let unlisten: (() => void) | null = null;
let starting: Promise<void> | null = null;
/** 已收到的最新 layout revision：`layoutSnapshotStable` 用它判断快照是否已被事件超越。 */
let seenRevision = 0;

function ensureListening(): Promise<void> {
  /* 无 Tauri 运行时（浏览器 dev / 单测的 mocked isTauri）直接跳过：
     动态 import 的事件 API 在缺少 __TAURI_INTERNALS__ 时注册必失败。 */
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return Promise.resolve();
  if (unlisten) return Promise.resolve();
  if (starting) return starting;
  starting = import("@tauri-apps/api/event")
    .then(({ listen }) =>
      listen<LayoutEvent>(LAYOUT_STATE_EVENT, (event) => {
        const rev = Number(event.payload?.revision);
        if (Number.isFinite(rev) && rev > seenRevision) seenRevision = rev;
        for (const listener of listeners) listener(event.payload);
      })
    )
    .then((off) => {
      if (listeners.size === 0) off();
      else unlisten = off;
    })
    .catch((err: unknown) => {
      console.error(`[layout] listen ${LAYOUT_STATE_EVENT} failed`, err);
      // N6：监听失败时已有订阅方不能永久收不到事件；退避重试一次（后续
      // subscribe 也会再次触发），失败只留诊断，不阻塞 hydration。
      if (listeners.size > 0) {
        window.setTimeout(() => {
          if (!unlisten) void ensureListening();
        }, 1000);
      }
    })
    .finally(() => {
      starting = null;
    });
  return starting;
}

/** 等待 `state:layout` 监听真正就绪（hydrate 取快照前调用，避免监听晚于写入）。 */
export function ensureLayoutListening(): Promise<void> {
  return ensureListening();
}

/**
 * 取一份**不会倒退**的布局快照：先确认监听已就绪再读快照；若读的过程中
 * 收到了比快照 revision 更新的事件，重读直到追平（最多 3 次）。
 *
 * 空库首启的播种/迁移写入可能早于某窗口的快照：只靠「订阅在 App effect、
 * 水合在子组件 effect」的时序会漏掉这批事件，窗口随后永远停在空布局
 * （2026-11-06 真机 E2E 复现：设置窗侧栏计数全 0 而缓存已有 9 张卡）。
 */
export async function layoutSnapshotStable(screen: string): Promise<LayoutSnapshot & { caughtUp: boolean }> {
  await ensureListening();
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) {
      // N4：首次快照失败（读库忙/IPC 抖动）不能留在 console 里；有限退避
      // 重试，仍失败则抛给调用方保留本地缓存（绝不按空库处理）。
      await new Promise((resolve) => setTimeout(resolve, 150 * attempt * attempt));
    }
    let snap: LayoutSnapshot;
    try {
      snap = await layoutSnapshot(screen);
    } catch (err) {
      lastError = err;
      continue;
    }
    let caughtUp = seenRevision <= snap.revision;
    for (let i = 0; i < 3 && !caughtUp; i++) {
      snap = await layoutSnapshot(screen);
      caughtUp = seenRevision <= snap.revision;
    }
    return { ...snap, caughtUp };
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/** 订阅布局变更事件；返回退订函数（多订阅方共享一条 listen）。 */
export function subscribeLayout(listener: (event: LayoutEvent) => void): () => void {
  listeners.add(listener);
  ensureListening();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && unlisten) {
      unlisten();
      unlisten = null;
    }
  };
}
