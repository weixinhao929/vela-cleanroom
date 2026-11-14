/**
 * 在场事实源：presence:state 的单监听 + 派生事实。
 *
 * 此前 6 个消费者各自 listen presence:state、各自解析快照字段：
 *  - 空闲淡化 / 降玻璃 / 装饰降级（app/handlers/presence.tsx）
 *  - 空闲暂停 / 等活动门（app/handlers/focus.tsx）
 *  - 遮挡门（lib/use-covered.ts）
 *  - 游戏时暂停（widget/WidgetCanvas.tsx）
 * 每个消费者都要重复 covered_slots 的窗口归属判断、fullscreen 真值拉取与
 * 空闲阈值比较。这里收成一份快照 + 订阅面：
 *  - `subscribePresence`（事件驱动，不触发 React 渲染）；
 *  - `usePresenceFacts`（渲染型消费）；
 *  - `refreshPresence`（隐藏期间的兜底复核）。
 */
import { useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { currentWindowLabel, invoke, isTauri } from "./tauri";

/** presence:state 事件载荷（presence.rs PresenceSnapshot）。 */
export type PresenceSnapshot = {
  state: "active" | "idle" | "fullscreen";
  idle_secs: number;
  fullscreen: boolean;
  covered?: boolean;
  covered_slots?: number[];
  process_name: string;
  window_title: string;
};

type PresenceFacts = {
  /** 是否已收到过快照（挂载拉取失败时为 false）。 */
  known: boolean;
  state: PresenceSnapshot["state"];
  idleSecs: number;
  /** 前台全屏（游戏 / 全屏视频）：与「本窗是否被遮挡」无关的原始事实。 */
  fullscreen: boolean;
  /** 任一屏幕的桌面层被完全遮挡（全局口径）。 */
  covered: boolean;
  /** 本窗所在画布是否被遮挡（widget-* 按 covered_slots 认领，其余窗读全局）。 */
  coveredHere: boolean;
  /** 空闲秒数是否达到阈值。 */
  idleFor(secs: number): boolean;
};

/** presence covered 只对 widget-* 画布窗按槽位认领；全屏窗是遮挡源本身。 */
const label = currentWindowLabel() ?? "";
export const PRESENCE_GATE_APPLIES = label.startsWith("widget-") && !label.startsWith("widget-top-");
const slotMatch = /^widget-(\d+)$/.exec(label);
const slot = slotMatch ? Number(slotMatch[1]) : null;

const INITIAL_FACTS: PresenceFacts = {
  known: false,
  state: "active",
  idleSecs: 0,
  fullscreen: false,
  covered: false,
  coveredHere: false,
  idleFor: () => false
};

let facts: PresenceFacts = INITIAL_FACTS;
const listeners = new Set<(facts: PresenceFacts) => void>();

function apply(snapshot: PresenceSnapshot | null | undefined): void {
  if (!snapshot) return;
  const slots = snapshot.covered_slots;
  const coveredHere =
    PRESENCE_GATE_APPLIES && slot !== null && Array.isArray(slots) && slots.length > 0
      ? slots.includes(slot)
      : !!snapshot.covered;
  const next: PresenceFacts = {
    known: true,
    state: snapshot.state === "idle" || snapshot.state === "fullscreen" ? snapshot.state : "active",
    idleSecs: typeof snapshot.idle_secs === "number" && Number.isFinite(snapshot.idle_secs) ? snapshot.idle_secs : 0,
    fullscreen: snapshot.fullscreen === true,
    covered: !!snapshot.covered,
    coveredHere,
    idleFor: (secs) => next.state === "idle" && next.idleSecs >= secs
  };
  facts = next;
  for (const fn of [...listeners]) fn(next);
}

let installed = false;
let unlisten: (() => void) | undefined;

function install(): void {
  if (installed || !isTauri()) return;
  installed = true;
  void listen<PresenceSnapshot>("presence:state", (e) => apply(e.payload))
    .then((f) => {
      unlisten = f;
    })
    /* U-18：监听失败兜底，不留未处理 rejection（presence 降级只是缺席增强）。 */
    .catch((err: unknown) => console.error("[presence] listen presence:state failed:", err));
  /* 启动时拉一次：应用启动瞬间已处于全屏 / 空闲时，首拍事件可能早于监听注册。 */
  void invoke<PresenceSnapshot>("get_presence_state")
    .then((p) => apply(p))
    .catch((err: unknown) => console.warn("[presence] pull presence state failed:", err));
}

function uninstall(): void {
  unlisten?.();
  unlisten = undefined;
  installed = false;
}

/** 幂等安装（各消费面首次取用时自动调用）。 */
export function ensurePresenceFacts(): void {
  install();
}

/** 主动复核一次快照（隐藏期间的兜底轮询用；非 Tauri 环境 no-op）。 */
export function refreshPresence(): void {
  if (!isTauri()) return;
  void invoke<PresenceSnapshot>("get_presence_state")
    .then((p) => apply(p))
    .catch(() => {});
}

/** 事件驱动订阅：返回退订函数。不立即回调当前值（保留「只对变化反应」语义）。 */
export function subscribePresence(fn: (facts: PresenceFacts) => void): () => void {
  install();
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
    /* 最后一个订阅者离开即摘监听（测试隔离也依赖这条：重挂后重新注册）。 */
    if (listeners.size === 0) uninstall();
  };
}

function subscribeStore(cb: () => void): () => void {
  return subscribePresence(cb);
}

/** 渲染型消费：快照变化即重渲（presence 事件本身低频）。 */
export function usePresenceFacts(): PresenceFacts {
  return useSyncExternalStore(
    subscribeStore,
    () => facts,
    () => INITIAL_FACTS
  );
}
